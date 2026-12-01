#![cfg(feature = "test-trust")]
mod common;
use castoricewish_updater::{
    job, platform,
    replace::{execute, transaction_dir},
};
use std::{
    fs,
    io::Write,
    os::windows::fs::OpenOptionsExt,
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

#[test]
fn replaces_real_exe_and_retains_backup_and_data() {
    let case = common::Case::new();
    let outcome = execute(case.job.clone(), || {}).unwrap();
    assert_eq!(common::sha(&case.job.original_exe), case.job.sha256);
    assert_eq!(
        common::sha(&outcome.backup),
        case.job.authorization.payload.current_sha256
    );
    assert!(!outcome.health_confirmed);
    assert!(outcome.restarted_pid.is_none());
    case.assert_data();
}

#[test]
fn restarts_new_exe_and_does_not_claim_health() {
    let mut case = common::Case::new();
    case.job.restart = true;
    let start = Instant::now();
    let outcome = execute(case.job.clone(), || {}).unwrap();
    assert!(start.elapsed() >= Duration::from_secs(2));
    assert!(!outcome.health_confirmed);
    assert!(case.dir.path().join("fixture-started.txt").exists());
    let pid = outcome.restarted_pid.unwrap();
    let (_, creation_time, path) = platform::process_info(pid).unwrap();
    assert!(platform::same_path(&path, &case.job.original_exe));
    common::release(pid);
    platform::wait_process(
        &job::Process { pid, creation_time },
        &case.job.original_exe,
        5000,
    )
    .unwrap();
    case.assert_data();
}

#[test]
fn waits_on_actual_old_process_handle_and_rejects_concurrency() {
    let mut case = common::Case::new();
    let mut old = case.hold();
    let job = case.job.clone();
    let completed = Arc::new(AtomicBool::new(false));
    let flag = completed.clone();
    let worker = std::thread::spawn(move || {
        let result = execute(job, || {});
        flag.store(true, Ordering::SeqCst);
        result
    });
    let lock_path = case
        .job
        .original_exe
        .with_file_name(".CastoriceWish-Portable.exe.update.lock");
    let start = Instant::now();
    while !lock_path.exists() {
        assert!(start.elapsed() < Duration::from_secs(5));
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(!completed.load(Ordering::SeqCst));
    case.assert_old();
    let error = execute(case.job.clone(), || {}).unwrap_err();
    assert!(error.contains("更新锁"), "{error}");
    common::release(old.id());
    old.wait().unwrap();
    worker.join().unwrap().unwrap();
    assert_eq!(common::sha(&case.job.original_exe), case.job.sha256);
    case.assert_data();
}

#[test]
fn incorrect_process_creation_time_refuses_replacement() {
    let mut case = common::Case::new();
    let mut child = case.hold();
    case.job.process.creation_time = "1".into();
    let error = execute(case.job.clone(), || {}).unwrap_err();
    common::release(child.id());
    child.wait().unwrap();
    assert!(error.contains("不匹配"), "{error}");
    case.assert_old();
}

#[test]
fn still_running_old_process_times_out_without_forced_termination() {
    let mut case = common::Case::new();
    let mut old = case.hold();
    let error = platform::wait_process(&case.job.process, &case.job.original_exe, 0).unwrap_err();
    assert!(error.contains("尚未退出"), "{error}");
    assert!(old.try_wait().unwrap().is_none());
    case.assert_old();
    common::release(old.id());
    old.wait().unwrap();
}

#[test]
fn locked_exe_and_hash_tampering_leave_old_intact() {
    let case = common::Case::new();
    let locked = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&case.job.original_exe)
        .unwrap();
    assert!(execute(case.job.clone(), || {}).is_err());
    drop(locked);
    case.assert_old();
    fs::OpenOptions::new()
        .append(true)
        .open(&case.job.staged_exe)
        .unwrap()
        .write_all(b"tamper")
        .unwrap();
    assert!(execute(case.job.clone(), || {})
        .unwrap_err()
        .contains("摘要"));
    case.assert_old();
}

#[test]
fn hardlinks_and_directory_junctions_are_rejected() {
    let case = common::Case::new();
    fs::hard_link(&case.job.staged_exe, case.dir.path().join("alias.exe")).unwrap();
    assert!(execute(case.job.clone(), || {})
        .unwrap_err()
        .contains("硬链接"));
    case.assert_old();
    let junction = case.dir.path().join("junction");
    // cmd is only used to create a test junction; no shell deletion or user path operations.
    let output = Command::new("cmd.exe")
        .args(["/d", "/c", "mklink", "/J"])
        .arg(&junction)
        .arg(case.dir.path())
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(platform::pin_parents(&junction.join("target.exe"))
        .unwrap_err()
        .contains("重解析点"));
    fs::remove_dir(junction).unwrap();
}

#[test]
fn real_directory_acl_denies_writes_without_touching_old() {
    let case = common::Case::new();
    let user = Command::new("whoami.exe").output().unwrap();
    let user = String::from_utf8(user.stdout).unwrap().trim().to_string();
    let denied = format!("{user}:(WD,AD)");
    assert!(Command::new("icacls.exe")
        .arg(case.dir.path())
        .arg("/deny")
        .arg(&denied)
        .output()
        .unwrap()
        .status
        .success());
    let result = execute(case.job.clone(), || {});
    let restored = Command::new("icacls.exe")
        .arg(case.dir.path())
        .arg("/remove:d")
        .arg(user)
        .output()
        .unwrap();
    assert!(restored.status.success());
    assert!(result.is_err());
    case.assert_old();
}

fn run_child(case: &common::Case, name: &str, crash: bool) -> std::process::Output {
    let path = case.job_file();
    let stdout = case.dir.path().join("child-stdout.txt");
    let stderr = case.dir.path().join("child-stderr.txt");
    // A crash test deliberately leaves a grandchild alive. Wait for the direct child,
    // not EOF on a pipe that can be inherited by that still-running GUI fixture.
    let status = Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", "isolated_child", "--nocapture"])
        .env("CW_UPDATER_CHILD_JOB", path)
        .env(
            if crash {
                "CW_UPDATER_TEST_CRASH"
            } else {
                "CW_UPDATER_TEST_FAILPOINT"
            },
            name,
        )
        .stdout(fs::File::create(&stdout).unwrap())
        .stderr(fs::File::create(&stderr).unwrap())
        .status()
        .unwrap();
    std::process::Output {
        status,
        stdout: fs::read(stdout).unwrap(),
        stderr: fs::read(stderr).unwrap(),
    }
}

#[test]
#[ignore = "only run in a fresh child process with an explicit synthetic job"]
fn isolated_child() {
    let path = std::env::var_os("CW_UPDATER_CHILD_JOB").unwrap();
    let result = execute(job::read_json(std::path::Path::new(&path)).unwrap(), || {});
    // Failure is expected for injected errors, but the real rollback must have completed.
    let error = result.unwrap_err();
    assert!(error.contains("已校验并恢复"), "{error}");
}

#[test]
fn replacement_and_spawn_failures_roll_back_actual_bytes() {
    for point in ["replace", "afterReplace", "installed", "spawn"] {
        let mut case = common::Case::new();
        case.job.restart = true;
        let output = run_child(&case, point, false);
        assert!(
            output.status.success(),
            "{point}: {} {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        case.assert_old();
        assert_eq!(
            common::sha(&transaction_dir(&case.job.original_exe).join("old.exe")),
            case.job.authorization.payload.current_sha256
        );
    }
}

#[test]
fn crash_at_durable_boundaries_recovers_on_next_invocation() {
    for point in ["prepared", "afterReplace", "installed"] {
        let case = common::Case::new();
        let output = run_child(&case, point, true);
        assert_eq!(
            output.status.code(),
            Some(86),
            "{point}: {} {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let error = execute(case.job.clone(), || {}).unwrap_err();
        assert!(error.contains("已从中断任务恢复"), "{point}: {error}");
        case.assert_old();
        execute(case.job.clone(), || {}).unwrap();
        assert_eq!(common::sha(&case.job.original_exe), case.job.sha256);
        case.assert_data();
    }
}

#[test]
fn missing_target_after_interrupted_replace_recovers_verified_backup() {
    let case = common::Case::new();
    assert_eq!(
        run_child(&case, "afterReplace", true).status.code(),
        Some(86)
    );
    fs::rename(
        &case.job.original_exe,
        case.dir.path().join("simulated-displaced.exe"),
    )
    .unwrap();
    assert!(execute(case.job.clone(), || {})
        .unwrap_err()
        .contains("已从中断任务恢复"));
    case.assert_old();
}

#[test]
fn journal_and_backup_tampering_cannot_redirect_recovery() {
    for change in 0..2 {
        let case = common::Case::new();
        assert_eq!(
            run_child(&case, "afterReplace", true).status.code(),
            Some(86)
        );
        let dir = transaction_dir(&case.job.original_exe);
        if change == 0 {
            let file = dir.join("journal.json");
            let mut json: serde_json::Value =
                serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
            json["job"]["originalExe"] = case
                .dir
                .path()
                .join("other.exe")
                .display()
                .to_string()
                .into();
            fs::write(file, serde_json::to_vec(&json).unwrap()).unwrap();
        } else {
            fs::write(dir.join("old.exe"), b"bad backup").unwrap();
        }
        assert!(execute(case.job.clone(), || {}).is_err());
        assert_eq!(common::sha(&case.job.original_exe), case.job.sha256);
        case.assert_data();
    }
}

#[test]
fn actual_early_exit_rolls_back_and_preserves_user_data() {
    let mut case = common::Case::new();
    case.job.restart = true;
    fs::copy(common::fixtures().join("fail.exe"), &case.job.staged_exe).unwrap();
    case.job.sha256 = common::sha(&case.job.staged_exe);
    case.job.authorization.payload.target_sha256 = case.job.sha256.clone();
    case.job.authorization.payload.target_size = fs::metadata(&case.job.staged_exe).unwrap().len();
    common::sign(&mut case.job);
    let error = execute(case.job.clone(), || {}).unwrap_err();
    assert!(
        error.contains("提前退出") && error.contains("已校验并恢复"),
        "{error}"
    );
    case.assert_old();
}

#[test]
fn real_createprocess_access_denied_rolls_back() {
    let mut case = common::Case::new();
    case.job.restart = true;
    let target = case.job.original_exe.clone();
    let user = String::from_utf8(Command::new("whoami.exe").output().unwrap().stdout)
        .unwrap()
        .trim()
        .to_string();
    let error = execute(case.job.clone(), || {
        let result = Command::new("icacls.exe")
            .arg(&target)
            .arg("/deny")
            .arg(format!("{user}:(X)"))
            .output()
            .unwrap();
        assert!(result.status.success());
    })
    .unwrap_err();
    // Restore permissions even if a future platform change prevents automatic rollback.
    Command::new("icacls.exe")
        .arg(&target)
        .arg("/remove:d")
        .arg(user)
        .output()
        .unwrap();
    assert!(
        error.contains("新版无法启动") && error.contains("已校验并恢复"),
        "{error}"
    );
    case.assert_old();
}

#[test]
fn actual_sharing_violation_during_replace_keeps_old_exe() {
    use windows_sys::Win32::{
        Foundation::CloseHandle,
        System::Threading::{OpenEventW, SetEvent, EVENT_MODIFY_STATE},
    };
    let case = common::Case::new();
    let path = case.job_file();
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", "isolated_child", "--nocapture"])
        .env("CW_UPDATER_CHILD_JOB", path)
        .env("CW_UPDATER_TEST_GATE", "prepared")
        .spawn()
        .unwrap();
    let name = platform::wide(format!("Local\\CastoriceWishUpdaterGate-{}", child.id()));
    let start = Instant::now();
    let event = loop {
        let event = unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, name.as_ptr()) };
        if !event.is_null() {
            break event;
        }
        assert!(start.elapsed() < Duration::from_secs(8));
        std::thread::sleep(Duration::from_millis(10));
    };
    let locked = fs::OpenOptions::new()
        .read(true)
        .share_mode(windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ)
        .open(&case.job.original_exe)
        .unwrap();
    unsafe {
        SetEvent(event);
        CloseHandle(event);
    }
    let status = child.wait().unwrap();
    drop(locked);
    assert!(status.success());
    case.assert_old();
    let journal: serde_json::Value = serde_json::from_slice(
        &fs::read(transaction_dir(&case.job.original_exe).join("journal.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(journal["phase"], "rolledBack");
}

#[test]
fn crash_after_spawn_preserves_running_new_process_until_it_exits() {
    let mut case = common::Case::new();
    case.job.restart = true;
    assert_eq!(run_child(&case, "afterSpawn", true).status.code(), Some(86));
    let marker = case.dir.path().join("fixture-started.txt");
    let start = Instant::now();
    let pid = loop {
        if let Ok(text) = fs::read_to_string(&marker) {
            if let Some(pid) = text
                .split_whitespace()
                .last()
                .and_then(|s| s.parse::<u32>().ok())
            {
                break pid;
            }
        }
        assert!(start.elapsed() < Duration::from_secs(5));
        std::thread::sleep(Duration::from_millis(10));
    };
    let (_, creation, _) = platform::process_info(pid).unwrap();
    let error = execute(case.job.clone(), || {}).unwrap_err();
    assert!(error.contains("运行中的进程"), "{error}");
    assert_eq!(common::sha(&case.job.original_exe), case.job.sha256);
    common::release(pid);
    platform::wait_process(
        &job::Process {
            pid,
            creation_time: creation,
        },
        &case.job.original_exe,
        5000,
    )
    .unwrap();
    assert!(execute(case.job.clone(), || {})
        .unwrap_err()
        .contains("已从中断任务恢复"));
    case.assert_old();
}

#[test]
fn signed_wrong_product_or_non_pe_is_still_refused() {
    for change in 0..2 {
        let mut case = common::Case::new();
        let mut bytes = fs::read(&case.job.staged_exe).unwrap();
        if change == 0 {
            bytes[0] = b'X';
        } else {
            let needle: Vec<u8> = "CastoriceWish\0"
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect();
            let offset = bytes
                .windows(needle.len())
                .position(|v| v == needle)
                .unwrap();
            bytes[offset] = b'X';
        }
        fs::write(&case.job.staged_exe, bytes).unwrap();
        case.job.sha256 = common::sha(&case.job.staged_exe);
        case.job.authorization.payload.target_sha256 = case.job.sha256.clone();
        common::sign(&mut case.job);
        let error = execute(case.job.clone(), || {}).unwrap_err();
        assert!(
            error.contains("Windows EXE") || error.contains("产品"),
            "{error}"
        );
        case.assert_old();
    }
}
