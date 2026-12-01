mod common;

use castoricewish_updater::startup::{ReadyEvent, READY_TIMEOUT_MS};
use std::{
    process::{Child, Command},
    time::{Duration, Instant},
};

struct Process(Child);
impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn case() -> common::Case {
    let case = common::Case::new();
    #[cfg(not(feature = "test-trust"))]
    let case = {
        let mut case = case;
        case.job.authorization.payload.channel = "production".into();
        case
    };
    case
}
fn helper(case: &common::Case, ready: &ReadyEvent, delay: u64) -> Process {
    Process(
        Command::new(env!("CARGO_BIN_EXE_CastoriceWish-Updater"))
            .arg("--job")
            .arg(case.job_file())
            .arg("--ready-event")
            .arg(ready.name())
            .env("CW_UPDATER_TEST_STARTUP_DELAY_MS", delay.to_string())
            .spawn()
            .unwrap(),
    )
}

#[test]
fn ready_window_precedes_old_process_exit_and_actual_replacement() {
    let mut case = case();
    let mut old = Process(case.hold());
    let ready = ReadyEvent::create().unwrap();
    let mut child = helper(&case, &ready, 0);
    let started = Instant::now();
    ready.wait(&child.0, READY_TIMEOUT_MS).unwrap();
    eprintln!(
        "spawnToReadyMilliseconds={}",
        started.elapsed().as_secs_f64() * 1000.0
    );
    assert!(old.0.try_wait().unwrap().is_none());
    case.assert_old();
    assert!(!castoricewish_updater::replace::job_transaction_dir(&case.job).exists());
    common::release(old.0.id());
    old.0.wait().unwrap();
    let started = Instant::now();
    while child.0.try_wait().unwrap().is_none() {
        assert!(started.elapsed() < Duration::from_secs(15));
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(child.0.wait().unwrap().success());
    assert_eq!(common::sha(&case.job.original_exe), case.job.sha256);
    case.assert_data();
}

#[cfg(feature = "test-trust")]
#[test]
fn slow_initialization_times_out_without_touching_old_program_or_data() {
    let mut case = case();
    let mut old = Process(case.hold());
    let ready = ReadyEvent::create().unwrap();
    let mut child = helper(&case, &ready, 1000);
    let started = Instant::now();
    assert!(ready.wait(&child.0, 100).unwrap_err().contains("超时"));
    assert!(started.elapsed() < Duration::from_millis(900));
    assert!(old.0.try_wait().unwrap().is_none());
    case.assert_old();
    assert!(!castoricewish_updater::replace::job_transaction_dir(&case.job).exists());
    // Matches the host's rejected-handoff path while the old process is alive.
    child.0.kill().unwrap();
    child.0.wait().unwrap();
    case.assert_old();
}

#[test]
fn helper_exit_and_foreign_or_missing_event_are_not_ready() {
    let ready = ReadyEvent::create().unwrap();
    let mut child = Process(
        Command::new(common::fixtures().join("fail.exe"))
            .spawn()
            .unwrap(),
    );
    assert!(ready.wait(&child.0, 5000).unwrap_err().contains("退出"));
    child.0.wait().unwrap();
    assert!(ReadyEvent::open("Local\\foreign").is_err());
    let name = ready.name().to_owned();
    let opened = ReadyEvent::open(&name).unwrap();
    opened.signal().unwrap();
    drop(opened);
    drop(ready);
    assert!(
        ReadyEvent::open(&name).is_err(),
        "所有句柄关闭后不能留下内核事件"
    );
}
