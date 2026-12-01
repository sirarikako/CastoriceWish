//! A ready message is not proof of health. Require three fresh event-loop challenges.
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
const PROBE_INTERVAL: Duration = Duration::from_secs(5);
const STALE: Duration = Duration::from_secs(30);
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Failure {
    None,
    Fatal,
    Unresponsive,
    BrowserExited,
    RenderExited,
}
pub struct Health(Mutex<Tracker>);
pub struct Tracker {
    session: String,
    ready: bool,
    nonce: u64,
    outstanding: bool,
    last_probe: Instant,
    last_good: Instant,
    grace: Instant,
    misses: u8,
    good: u8,
    pub failure: Failure,
    modal: usize,
    offered: bool,
}
impl Default for Health {
    fn default() -> Self {
        Self(Mutex::new(Tracker::new(Instant::now())))
    }
}
impl Tracker {
    pub fn navigated(&mut self) {
        self.ready = false;
        self.outstanding = false;
        self.good = 0;
        self.misses = 0;
        self.grace = Instant::now() + STALE;
    }
    fn new(now: Instant) -> Self {
        Self {
            session: String::new(),
            ready: false,
            nonce: 0,
            outstanding: false,
            last_probe: now,
            last_good: now,
            grace: now + STALE,
            misses: 0,
            good: 0,
            failure: Failure::None,
            modal: 0,
            offered: false,
        }
    }
    pub fn ready(&mut self, session: String, now: Instant) {
        self.session = session;
        self.ready = true;
        self.outstanding = false;
        self.good = 0;
        self.misses = 0;
        self.grace = now + STALE;
    }
    pub fn fail(&mut self, failure: Failure) {
        self.failure = failure;
        self.good = 0;
        if failure != Failure::Unresponsive {
            self.ready = false;
        }
    }
    pub fn reply(&mut self, session: &str, nonce: u64, now: Instant) -> bool {
        if !self.ready || self.session != session || nonce != self.nonce || !self.outstanding {
            return false;
        }
        self.outstanding = false;
        self.last_good = now;
        self.misses = 0;
        self.good = self.good.saturating_add(1);
        if self.good >= 3 {
            self.failure = Failure::None;
            self.offered = false;
        }
        true
    }
    pub fn confirmed(&self) -> bool {
        self.ready && self.good >= 3 && self.misses == 0 && self.failure == Failure::None
    }
    pub fn tick(&mut self, now: Instant, minimized: bool) -> (Option<u64>, bool) {
        if minimized || self.modal > 0 {
            self.grace = now + STALE;
            self.misses = 0;
            self.outstanding = false;
            return (None, false);
        }
        if now.duration_since(self.last_probe) < PROBE_INTERVAL {
            return (None, false);
        }
        self.last_probe = now;
        if self.outstanding {
            self.misses = self.misses.saturating_add(1);
            self.good = 0;
        }
        let crashed = matches!(
            self.failure,
            Failure::Fatal | Failure::BrowserExited | Failure::RenderExited
        );
        let stale =
            now >= self.grace && now.duration_since(self.last_good) >= STALE && self.misses >= 3;
        if stale && !crashed {
            self.failure = Failure::Unresponsive;
        }
        let offer = (crashed || stale) && !self.offered;
        if offer {
            self.offered = true;
        }
        // Don't replace outstanding challenges: delayed IPC cannot masquerade as fresh health.
        if !self.outstanding {
            self.nonce += 1;
            self.outstanding = true;
        }
        (Some(self.nonce), offer)
    }
}
impl Health {
    pub fn lock(&self) -> std::sync::MutexGuard<'_, Tracker> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn failed(&self) -> bool {
        self.lock().failure != Failure::None
    }
    pub fn modal(&self) -> Modal<'_> {
        self.lock().modal += 1;
        Modal(self)
    }
}
pub struct Modal<'a>(&'a Health);
impl Drop for Modal<'_> {
    fn drop(&mut self) {
        let mut s = self.0.lock();
        s.modal -= 1;
        s.grace = Instant::now() + STALE;
        s.misses = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ready_alone_never_clears_fatal_and_stale_or_duplicate_replies_do_not_heal() {
        let now = Instant::now();
        let mut s = Tracker::new(now);
        s.fail(Failure::Fatal);
        s.ready("new".into(), now);
        assert_eq!(s.failure, Failure::Fatal);
        assert!(!s.confirmed());
        for i in 1..=3 {
            let at = now + PROBE_INTERVAL * i;
            let nonce = s.tick(at, false).0.unwrap();
            assert!(!s.reply("old", nonce, at));
            assert!(!s.reply("new", nonce + 1, at));
            assert!(s.reply("new", nonce, at));
            assert!(!s.reply("new", nonce, at));
            if i < 3 {
                assert_eq!(s.failure, Failure::Fatal);
                assert!(!s.confirmed());
            }
        }
        assert_eq!(s.failure, Failure::None);
        assert!(s.confirmed());
        s.navigated();
        assert!(!s.confirmed());
    }
    #[test]
    fn sustained_silence_requires_threshold_and_healthy_event_loop_recovers() {
        let now = Instant::now();
        let mut s = Tracker::new(now);
        s.ready("page".into(), now);
        for i in 1..6 {
            assert!(!s.tick(now + PROBE_INTERVAL * i, false).1);
        }
        assert!(s.tick(now + STALE, false).1);
        assert_eq!(s.failure, Failure::Unresponsive);
        assert!(!s.tick(now + STALE + PROBE_INTERVAL, false).1);
        for i in 8..=10 {
            let at = now + PROBE_INTERVAL * i;
            let nonce = s.tick(at, false).0.unwrap();
            assert!(s.reply("page", nonce, at));
        }
        assert_eq!(s.failure, Failure::None);
    }
    #[test]
    fn minimized_and_modal_dialogs_suppress_false_positives_and_resume_with_grace() {
        let now = Instant::now();
        let mut s = Tracker::new(now);
        s.ready("page".into(), now);
        assert!(!s.tick(now + STALE * 10, true).1);
        assert!(!s.tick(now + STALE * 10 + PROBE_INTERVAL, false).1);
        s.modal = 1;
        assert!(!s.tick(now + STALE * 20, false).1);
        s.modal = 0;
        assert!(!s.tick(now + STALE * 20 + PROBE_INTERVAL, false).1);
    }
}
