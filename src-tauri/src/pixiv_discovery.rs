//! Optional anonymous discovery; curated IDs and downloaded images are never evicted here.
use super::*;
#[path = "pixiv_refill.rs"]
mod refill;

// Exact Pixiv tags use an ASCII colon in Star Rail's prefix; display names are not tags.
const TAGS: [[&str; 3]; 2] = [
    [
        "原神1000users入り",
        "原神5000users入り",
        "原神10000users入り",
    ],
    [
        "崩壊:スターレイル1000users入り",
        "崩壊:スターレイル5000users入り",
        "崩壊:スターレイル10000users入り",
    ],
];
const DISCOVERY_LIMIT: u64 = 256 * 1024;
const DISCOVERY_POOL: usize = 240;
const QUOTAS: [usize; 3] = [96, 84, 60];
const REPLACEMENTS: usize = 24;
const RECENT: usize = 60;

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Candidate {
    pub id: String,
    #[serde(default)]
    pub author: String,
    /// Bit game*3+tier records exact search provenance, never a bookmark count.
    #[serde(default)]
    sources: u8,
    #[serde(default)]
    first_seen: u64,
    #[serde(default)]
    last_seen: u64,
    #[serde(default)]
    pub unavailable: bool,
}
impl Candidate {
    fn tier(&self) -> usize {
        (0..3)
            .rev()
            .find(|tier| self.sources & (1 << tier | 1 << (tier + 3)) != 0)
            .unwrap_or(0)
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct DiscoveryState {
    checked_at: u64,
    round: u64,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    ids: Vec<String>, // Legacy cache, migrated without inventing tag provenance.
    candidates: Vec<Candidate>,
}
impl DiscoveryState {
    fn normalize(&mut self) {
        self.candidates
            .extend(self.ids.drain(..).map(|id| Candidate {
                id,
                ..Default::default()
            }));
        let mut merged: BTreeMap<String, Candidate> = BTreeMap::new();
        for mut candidate in self.candidates.drain(..) {
            if !valid_id(&candidate.id) {
                continue;
            }
            if !valid_id(&candidate.author) {
                candidate.author.clear();
            }
            candidate.sources &= 63;
            if let Some(old) = merged.get_mut(&candidate.id) {
                old.sources |= candidate.sources;
                if old.author.is_empty() {
                    old.author = candidate.author;
                }
                old.first_seen = old.first_seen.min(candidate.first_seen);
                old.last_seen = old.last_seen.max(candidate.last_seen);
            } else {
                merged.insert(candidate.id.clone(), candidate);
            }
        }
        self.candidates = merged.into_values().collect();
        if self.candidates.len() > DISCOVERY_POOL {
            self.candidates = merge_pool(Vec::new(), std::mem::take(&mut self.candidates), &[]);
        }
    }
    fn list(&self, recent: Vec<String>, source: &'static str) -> List {
        List {
            ids: self
                .candidates
                .iter()
                .filter(|c| !c.unavailable)
                .map(|c| c.id.clone())
                .collect(),
            source,
            candidates: self.candidates.clone(),
            recent,
            cached: Vec::new(),
            pending: Vec::new(),
        }
    }
}

impl Disk {
    fn read_gallery_json<T: serde::de::DeserializeOwned + Default>(
        &self,
        name: &str,
        limit: u64,
    ) -> Result<T> {
        for suffix in [".json", ".backup.json"] {
            let file = self.root.join(format!("{name}{suffix}"));
            checked_file(&file)?;
            if let Ok(bytes) = storage::read_bounded(&file, limit) {
                if let Ok(value) = serde_json::from_slice(&bytes) {
                    return Ok(value);
                }
            }
        }
        Ok(T::default())
    }
    fn save_gallery_json<T: Serialize + serde::de::DeserializeOwned>(
        &mut self,
        name: &str,
        value: &T,
        limit: u64,
    ) -> Result<()> {
        self.init()?;
        let file = self.root.join(format!("{name}.json"));
        let backup = self.root.join(format!("{name}.backup.json"));
        checked_file(&file)?;
        checked_file(&backup)?;
        let bytes = serde_json::to_vec(value).map_err(|e| e.to_string())?;
        if bytes.len() as u64 > limit {
            return Err("画廊记录过大。".into());
        }
        if let Ok(old) = storage::read_bounded(&file, limit) {
            if serde_json::from_slice::<T>(&old).is_ok() {
                storage::atomic_write(&backup, &old)?;
            } else {
                storage::atomic_write(
                    &self
                        .root
                        .join(format!("{name}.damaged-{}.json", uuid::Uuid::new_v4())),
                    &old,
                )?;
            }
        }
        storage::atomic_write(&file, &bytes)
    }
    fn discovery_state(&mut self) -> Result<DiscoveryState> {
        self.init()?;
        let mut state: DiscoveryState = self.read_gallery_json("discovery", DISCOVERY_LIMIT)?;
        state.normalize();
        Ok(state)
    }
    fn save_discovery(&mut self, state: &DiscoveryState) -> Result<()> {
        self.save_gallery_json("discovery", state, DISCOVERY_LIMIT)
    }
    fn recent(&mut self) -> Result<Vec<String>> {
        self.init()?;
        let mut ids: Vec<String> = self.read_gallery_json("recent", 8192)?;
        let mut seen = HashSet::new();
        ids.retain(|id| valid_id(id) && seen.insert(id.clone()));
        ids.truncate(RECENT);
        Ok(ids)
    }
    pub(super) fn gallery_list(&mut self, source: &'static str) -> Result<List> {
        let cached = self.discovery_state()?;
        let pending = self.pending_ids()?;
        Ok(List {
            ids: self.list().unwrap_or_else(|_| parse_list(SEED).unwrap()),
            source,
            candidates: cached.candidates,
            recent: self.recent()?,
            cached: self.cached_thumbnails(),
            pending,
        })
    }
    pub(super) fn candidate_status(&mut self, id: &str, unavailable: bool) -> Result<()> {
        let mut state = self.discovery_state()?;
        if let Some(candidate) = state
            .candidates
            .iter_mut()
            .find(|c| c.id == id && c.unavailable != unavailable)
        {
            candidate.unavailable = unavailable;
            self.save_discovery(&state)?;
        }
        Ok(())
    }
}

/// Keep most incumbents. Deficits get first choice; missing tiers use available works.
/// Within a tier replace recently shown/older works first, with a random tie break.
fn merge_pool(old: Vec<Candidate>, found: Vec<Candidate>, recent: &[String]) -> Vec<Candidate> {
    let mut pool: Vec<_> = old.into_iter().filter(|c| !c.unavailable).collect();
    let incumbents: HashSet<_> = pool.iter().map(|c| c.id.clone()).collect();
    let mut incoming: BTreeMap<String, Candidate> = BTreeMap::new();
    for candidate in found {
        let old = pool
            .iter_mut()
            .find(|c| c.id == candidate.id)
            .or_else(|| incoming.get_mut(&candidate.id));
        if let Some(old) = old {
            old.sources |= candidate.sources;
            old.last_seen = old.last_seen.max(candidate.last_seen);
            if !candidate.author.is_empty() {
                old.author = candidate.author;
            }
        } else {
            incoming.insert(candidate.id.clone(), candidate);
        }
    }
    let mut incoming: Vec<_> = incoming
        .into_values()
        .map(|c| (uuid::Uuid::new_v4(), c))
        .collect();
    let mut replaced = 0;
    while !incoming.is_empty() {
        let mut counts = [0; 3];
        for c in &pool {
            counts[c.tier()] += 1;
        }
        let next = incoming
            .iter()
            .enumerate()
            .max_by_key(|(_, (salt, c))| {
                let tier = c.tier();
                (
                    ((QUOTAS[tier] as i64 - counts[tier] as i64) * 10000 / QUOTAS[tier] as i64),
                    tier,
                    *salt,
                )
            })
            .unwrap()
            .0;
        let (_, candidate) = incoming.swap_remove(next);
        if pool.len() < DISCOVERY_POOL {
            pool.push(candidate);
            continue;
        }
        if replaced >= REPLACEMENTS {
            break;
        }
        let tier = candidate.tier();
        let deficit = counts[tier] < QUOTAS[tier];
        let victim = pool
            .iter()
            .enumerate()
            .filter(|(_, c)| incumbents.contains(&c.id))
            .filter(|(_, c)| {
                if deficit {
                    counts[c.tier()] > QUOTAS[c.tier()] || c.tier() == tier
                } else {
                    c.tier() == tier
                }
            })
            .map(|(i, c)| {
                (
                    i,
                    (
                        deficit && counts[c.tier()] > QUOTAS[c.tier()],
                        recent.contains(&c.id),
                        std::cmp::Reverse(c.first_seen),
                        uuid::Uuid::new_v4(),
                    ),
                )
            })
            .max_by_key(|(_, rank)| *rank)
            .map(|(i, _)| i);
        if let Some(index) = victim {
            pool[index] = candidate;
            replaced += 1;
        }
    }
    pool
}

fn search_url(base: &str, tag: &str) -> Result<String> {
    let mut url = Url::parse(base).map_err(|_| "Pixiv 搜索地址无效。")?;
    url.path_segments_mut()
        .map_err(|_| "Pixiv 搜索地址无效。")?
        .extend(["ajax", "search", "artworks", tag]);
    url.query_pairs_mut()
        .append_pair("word", tag)
        .append_pair("order", "date_d")
        .append_pair("mode", "safe")
        .append_pair("p", "1")
        .append_pair("s_mode", "s_tag_full")
        .append_pair("type", "all");
    Ok(url.into())
}
fn search_results(bytes: &[u8], game: usize, tier: usize, time: u64) -> Result<Vec<Candidate>> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| "Pixiv 搜索返回无效 JSON。")?;
    if value["error"] != false {
        return Err("Pixiv 搜索不可用。".into());
    }
    let rows = value
        .pointer("/body/illustManga/data")
        .and_then(Value::as_array)
        .ok_or("Pixiv 搜索结果结构不匹配。")?;
    let mut found = Vec::new();
    let mut seen = HashSet::new();
    let number = |v: &Value| {
        v.as_u64()
            .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
    };
    for row in rows.iter().take(100) {
        if row["isAdContainer"] == true
            || number(&row["illustType"]).is_some_and(|n| n > 1)
            || number(&row["xRestrict"]).is_some_and(|n| n != 0)
            || number(&row["aiType"]).is_some_and(|n| n >= 2)
        {
            continue;
        }
        if let Some(id) = row["id"].as_str().or_else(|| row["illustId"].as_str()) {
            if valid_id(id) && seen.insert(id.to_owned()) {
                let author = row["userId"]
                    .as_str()
                    .map(str::to_owned)
                    .or_else(|| row["userId"].as_u64().map(|n| n.to_string()))
                    .filter(|id| valid_id(id))
                    .unwrap_or_default();
                found.push(Candidate {
                    id: id.into(),
                    author,
                    sources: 1 << (game * 3 + tier),
                    first_seen: time,
                    last_seen: time,
                    unavailable: false,
                });
            }
        }
    }
    Ok(found)
}

impl Service {
    pub async fn record_shown(&self, ids: Vec<String>) -> Result<()> {
        if ids.len() > 3 || ids.iter().any(|id| !valid_id(id)) {
            return Err("画廊展示记录无效。".into());
        }
        self.disk(move |disk| {
            disk.consume_pending(&ids)?;
            let old = disk.recent()?;
            let mut recent = ids;
            recent.extend(old);
            let mut seen = HashSet::new();
            recent.retain(|id| seen.insert(id.clone()));
            recent.truncate(RECENT);
            disk.save_gallery_json("recent", &recent, 8192)
        })
        .await
    }
    /// One tag per game per 24h attempt, persisted before network access, even on failure.
    pub async fn discover(&self, task_id: &str) -> Result<List> {
        let request = self.begin(task_id)?;
        let work = async {
            let _guard = self.discovery_gate.lock().await;
            let cached = self.disk(|disk| disk.discovery_state()).await?;
            if cached.checked_at != 0 && now().saturating_sub(cached.checked_at) < DAY {
                return self
                    .disk(move |disk| Ok(cached.list(disk.recent()?, "local")))
                    .await;
            }
            let mut attempted = cached.clone();
            attempted.checked_at = now();
            attempted.round = cached.round.wrapping_add(1);
            self.disk(move |disk| disk.save_discovery(&attempted))
                .await?;
            #[cfg(test)]
            let base = &self.api_base;
            #[cfg(not(test))]
            let base = "https://www.pixiv.net";
            let mut found = Vec::new();
            for (game, tags) in TAGS.iter().enumerate() {
                let tier = ((cached.round % 3) as usize + game) % 3;
                let url = search_url(base, tags[tier])?;
                if let Ok((bytes, mime)) = self.get(&url, true, 512 * 1024).await {
                    if mime.starts_with("application/json") {
                        if let Ok(rows) = search_results(&bytes, game, tier, now()) {
                            found.extend(rows);
                        }
                    }
                }
            }
            let stop = self.stop.clone();
            let token = request.token.clone();
            self.disk(move |disk| {
                if stop.is_cancelled() || token.is_cancelled() {
                    return Err("画廊请求已取消。".into());
                }
                // Reload under the disk lock so foreground invalidation cannot be lost.
                let mut state = disk.discovery_state()?;
                let recent = disk.recent()?;
                let source = if found.is_empty() {
                    "local"
                } else {
                    "discovery"
                };
                if !found.is_empty() {
                    state.candidates = merge_pool(state.candidates, found, &recent);
                    disk.save_discovery(&state)?;
                }
                Ok(state.list(recent, source))
            })
            .await
        };
        tokio::select! { biased; _ = self.stop.cancelled() => Err("画廊已停止。".into()), _ = request.token.cancelled() => Err("画廊请求已取消。".into()), result = work => result }
    }
}

#[cfg(test)]
#[path = "pixiv_discovery_tests.rs"]
mod tests;
