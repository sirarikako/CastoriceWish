// This utility, including the public test seed, is never linked into the updater.
#[path = "../tests/common/mod.rs"]
mod common;
#[allow(clippy::zombie_processes)] // Deliberate handoff to the desktop tester; fixture has a 120s safety timeout.
fn main() {
    let mut case = common::Case::new();
    case.job.restart = true;
    let old = if std::env::args().any(|s| s == "--no-old") {
        None
    } else {
        Some(case.hold())
    };
    let job = case.job_file();
    let root = case.dir.keep();
    println!(
        "{}",
        serde_json::json!({"job":job,"oldPid":old.map(|p|p.id()),"directory":root})
    );
}
