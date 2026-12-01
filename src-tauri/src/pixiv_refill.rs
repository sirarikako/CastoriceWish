//! Daily thumbnail top-up from discovery provenance; never performs a search.
use super::*;

const PENDING_MAX: usize = 12;
const REFILL_LIMIT: u64 = 32 * 1024;

#[derive(Clone, Serialize, Deserialize)]
struct Pending {
    id: String,
    key: String,
    added_at: u64,
}
#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct RefillState {
    attempted_at: u64,
    finished_at: u64,
    status: String,
    selected: [Vec<String>; 2],
    downloaded: [Vec<String>; 2],
    failed: Vec<String>,
    pending: Vec<Pending>,
}

impl Disk {
    fn refill_state(&mut self) -> Result<RefillState> {
        self.init()?;
        let mut state: RefillState = self.read_gallery_json("refill", REFILL_LIMIT)?;
        let old_count = state.pending.len();
        let mut seen = HashSet::new();
        state.pending.retain(|p| {
            valid_id(&p.id)
                && now().saturating_sub(p.added_at) <= 30 * DAY
                && self.cached_thumbnail(&p.id).is_some_and(|key| key == p.key)
                && self
                    .index
                    .entries
                    .get(&p.key)
                    .is_some_and(|entry| now().saturating_sub(entry.last_access) <= 30 * DAY)
                && seen.insert(p.id.clone())
        });
        state.pending.truncate(PENDING_MAX);
        if old_count != state.pending.len() {
            self.save_refill(&state)?;
        }
        Ok(state)
    }
    fn save_refill(&mut self, state: &RefillState) -> Result<()> {
        self.save_gallery_json("refill", state, REFILL_LIMIT)
    }
    pub(super) fn pending_ids(&mut self) -> Result<Vec<String>> {
        let state = self.refill_state()?;
        Ok(state.pending.into_iter().map(|p| p.id).collect())
    }
    pub(super) fn consume_pending(&mut self, ids: &[String]) -> Result<()> {
        let mut state = self.refill_state()?;
        let previous = state.pending.len();
        state.pending.retain(|p| !ids.contains(&p.id));
        if previous != state.pending.len() {
            self.save_refill(&state)?;
        }
        Ok(())
    }
    pub(in crate::pixiv) fn invalidate_pending(&mut self, id: &str) -> Result<()> {
        self.consume_pending(&[id.to_owned()])
    }
}

/// Interleave games with a random starting game, balance tiers and known artists.
/// Every ID is assigned once, using only its game/tier source bits.
fn select_refill(
    candidates: Vec<Candidate>,
    cached: &[String],
    capacity: usize,
) -> [Vec<String>; 2] {
    let mut pool: Vec<_> = candidates
        .into_iter()
        .filter(|c| !c.unavailable && c.sources != 0 && !cached.contains(&c.id))
        .map(|c| (uuid::Uuid::new_v4(), c))
        .collect();
    let mut selected: [Vec<String>; 2] = Default::default();
    let mut tiers = [[0; 3]; 2];
    let mut authors = HashSet::new();
    let mut game_authors: [HashSet<String>; 2] = Default::default();
    let first = (uuid::Uuid::new_v4().as_u128() % 2) as usize;
    for turn in 0..6 {
        if selected.iter().map(Vec::len).sum::<usize>() >= capacity {
            break;
        }
        let game = (first + turn) % 2;
        let other = 1 - game;
        let reserve_shared = pool
            .iter()
            .filter(|(_, c)| c.sources & (7 << (other * 3)) != 0)
            .count()
            <= 3 - selected[other].len();
        let choice = pool
            .iter()
            .enumerate()
            .flat_map(|(index, (salt, c))| {
                let tiers = &tiers;
                let authors = &authors;
                let game_authors = &game_authors;
                (0..3).filter_map(move |tier| {
                    (c.sources & (1 << (game * 3 + tier)) != 0).then_some((
                        (
                            reserve_shared && c.sources & (7 << (other * 3)) != 0,
                            tiers[game][tier],
                            !c.author.is_empty() && game_authors[game].contains(&c.author),
                            !c.author.is_empty() && authors.contains(&c.author),
                            *salt,
                        ),
                        index,
                        tier,
                    ))
                })
            })
            .min_by_key(|(rank, _, _)| *rank);
        if let Some((_, index, tier)) = choice {
            let (_, c) = pool.swap_remove(index);
            tiers[game][tier] += 1;
            if !c.author.is_empty() {
                game_authors[game].insert(c.author.clone());
                authors.insert(c.author);
            }
            selected[game].push(c.id.clone());
            pool.retain(|(_, other)| other.id != c.id);
        }
    }
    selected
}

impl Service {
    pub async fn replenish(&self, task_id: &str) -> Result<()> {
        let request = self.begin(task_id)?;
        let _gate = tokio::select! { biased;
            _ = self.stop.cancelled() => return Err("画廊已停止。".into()),
            _ = request.token.cancelled() => return Err("画廊请求已取消。".into()),
            guard = self.refill_gate.lock() => guard
        };
        *self.refill_task.lock().unwrap_or_else(|e| e.into_inner()) = Some(task_id.into());
        let result = self.run_refill(&request).await;
        *self.refill_task.lock().unwrap_or_else(|e| e.into_inner()) = None;
        result
    }
    async fn run_refill(&self, request: &Request) -> Result<()> {
        // Foreground reads preempt the entire round and release its network permit.
        let _priority = tokio::select! { biased;
            _ = self.stop.cancelled() => return Err("画廊已停止。".into()),
            _ = request.token.cancelled() => return Err("画廊请求已取消。".into()),
            guard = self.image_priority.write() => guard
        };
        let stop = self.stop.clone();
        let token = request.token.clone();
        let selected = self
            .disk(move |disk| {
                if stop.is_cancelled() || token.is_cancelled() {
                    return Err("画廊请求已取消。".into());
                }
                let mut state = disk.refill_state()?;
                if (state.attempted_at != 0 && now().saturating_sub(state.attempted_at) < DAY)
                    || state.pending.len() >= PENDING_MAX
                {
                    return Ok(None);
                }
                state.selected = select_refill(
                    disk.discovery_state()?.candidates,
                    &disk.cached_thumbnails(),
                    PENDING_MAX - state.pending.len(),
                );
                state.attempted_at = now();
                state.finished_at = 0;
                state.status = "running".into();
                state.downloaded = Default::default();
                state.failed.clear();
                disk.save_refill(&state)?; // Gate survives failure, cancellation and restarts.
                Ok(Some(state.selected))
            })
            .await?;
        let Some(selected) = selected else {
            return Ok(());
        };
        let first = (uuid::Uuid::new_v4().as_u128() % 2) as usize;
        let schedule: Vec<_> = (0..3)
            .flat_map(|index| {
                let selected = &selected;
                (0..2).filter_map(move |offset| {
                    let game = (first + offset) % 2;
                    selected[game].get(index).cloned().map(|id| (game, id))
                })
            })
            .collect();
        for (game, id) in schedule {
            if self.stop.is_cancelled() || request.token.is_cancelled() {
                break;
            }
            let result = self.resolve_request(&id, false, request, false).await;
            self.disk(move |disk| {
                let released = match &result {
                    Ok(image) => disk.release(&image.lease),
                    Err(_) => Ok(()),
                };
                let mut state = disk.refill_state()?;
                match result {
                    Ok(image) => {
                        // Always release, including when persisting the pending pool fails.
                        if state.pending.len() < PENDING_MAX
                            && !state.pending.iter().any(|p| p.id == id)
                        {
                            state.pending.push(Pending {
                                id: id.clone(),
                                key: image.key,
                                added_at: now(),
                            });
                            state.downloaded[game].push(id);
                        }
                        disk.save_refill(&state)?;
                        released?;
                    }
                    Err(error) => {
                        if error == "画廊服务器返回 HTTP 404。"
                            || error == "画廊服务器返回 HTTP 410。"
                        {
                            disk.candidate_status(&id, true)?;
                        }
                        state.failed.push(id);
                        disk.save_refill(&state)?;
                    }
                }
                Ok(())
            })
            .await?;
        }
        let cancelled = self.stop.is_cancelled() || request.token.is_cancelled();
        self.disk(move |disk| {
            let mut state = disk.refill_state()?;
            state.finished_at = now();
            state.status = if cancelled { "cancelled" } else { "completed" }.into();
            disk.save_refill(&state)
        })
        .await
    }
}

#[cfg(test)]
#[path = "pixiv_refill_tests.rs"]
mod tests;
