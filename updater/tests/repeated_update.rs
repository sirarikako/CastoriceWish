#![cfg(feature = "test-trust")]
mod common;
use castoricewish_updater::replace::{execute, transaction_dir};
use std::{fs, path::PathBuf};

fn histories(case: &common::Case) -> Vec<PathBuf> {
    let prefix = ".CastoriceWish-Portable.exe.update.history-";
    fs::read_dir(case.dir.path())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(prefix)
        })
        .collect()
}

#[test]
fn completed_update_can_repeat_after_manual_downgrade_using_same_download() {
    let case = common::Case::new();
    let first = execute(case.job.clone(), || {}).unwrap();
    let transaction = transaction_dir(&case.job.original_exe);
    let journal = fs::read(transaction.join("journal.json")).unwrap();
    let download = fs::read(&case.job.staged_exe).unwrap();
    let backup = fs::read(&first.backup).unwrap();

    // Simulate copying the original portable EXE back before startup cleanup ran.
    fs::copy(common::fixtures().join("old.exe"), &case.job.original_exe).unwrap();
    let second = execute(case.job.clone(), || {}).unwrap();
    assert_eq!(common::sha(&case.job.original_exe), case.job.sha256);
    assert_eq!(fs::read(&case.job.staged_exe).unwrap(), download);
    assert_eq!(fs::read(second.backup).unwrap(), backup);
    let history = histories(&case);
    assert_eq!(history.len(), 1);
    assert_eq!(fs::read(history[0].join("journal.json")).unwrap(), journal);
    assert_eq!(fs::read(history[0].join("old.exe")).unwrap(), backup);
    assert_eq!(fs::read(history[0].join("displaced.exe")).unwrap(), backup);
    case.assert_data();
}

#[test]
fn terminal_history_accepts_another_verified_current_version() {
    let mut case = common::Case::new();
    fs::copy(common::fixtures().join("later.exe"), &case.job.staged_exe).unwrap();
    case.job.target_version = "1.0.2".into();
    case.job.sha256 = common::sha(&case.job.staged_exe);
    case.job.authorization.payload.target_version = case.job.target_version.clone();
    case.job.authorization.payload.target_sha256 = case.job.sha256.clone();
    case.job.authorization.payload.target_size = fs::metadata(&case.job.staged_exe).unwrap().len();
    common::sign(&mut case.job);
    execute(case.job.clone(), || {}).unwrap();

    // This current EXE matches neither end of the historical 1.0.0 -> 1.0.2 job.
    fs::copy(common::fixtures().join("new.exe"), &case.job.original_exe).unwrap();
    case.job.current_version = "1.0.1".into();
    case.job.authorization.payload.current_version = case.job.current_version.clone();
    case.job.authorization.payload.current_sha256 = common::sha(&case.job.original_exe);
    common::sign(&mut case.job);
    let outcome = execute(case.job.clone(), || {}).unwrap();
    assert_eq!(common::sha(&case.job.original_exe), case.job.sha256);
    assert_eq!(
        common::sha(&outcome.backup),
        case.job.authorization.payload.current_sha256
    );
    assert_eq!(histories(&case).len(), 1);
    case.assert_data();
}

#[test]
fn invalid_current_or_download_preserves_terminal_history_and_all_backups() {
    for change in [
        "currentHash",
        "currentVersion",
        "downloadHash",
        "downloadVersion",
        "downloadSize",
        "missingDownload",
        "replayedJob",
    ] {
        let mut case = common::Case::new();
        execute(case.job.clone(), || {}).unwrap();
        let transaction = transaction_dir(&case.job.original_exe);
        let journal = fs::read(transaction.join("journal.json")).unwrap();
        let backup = fs::read(transaction.join("old.exe")).unwrap();
        if change != "replayedJob" {
            fs::copy(common::fixtures().join("old.exe"), &case.job.original_exe).unwrap();
        }
        match change {
            "currentHash" => fs::write(&case.job.original_exe, b"damaged EXE").unwrap(),
            "currentVersion" => {
                case.job.current_version = "0.9.0".into();
                case.job.authorization.payload.current_version = "0.9.0".into();
            }
            "downloadHash" => fs::write(&case.job.staged_exe, b"damaged download").unwrap(),
            "downloadVersion" => {
                case.job.target_version = "1.0.2".into();
                case.job.authorization.payload.target_version = "1.0.2".into();
            }
            "downloadSize" => case.job.authorization.payload.target_size += 1,
            "missingDownload" => fs::remove_file(&case.job.staged_exe).unwrap(),
            "replayedJob" => {}
            _ => unreachable!(),
        }
        common::sign(&mut case.job);
        let current = fs::read(&case.job.original_exe).unwrap();
        assert!(execute(case.job.clone(), || {}).is_err(), "{change}");
        assert_eq!(
            fs::read(&case.job.original_exe).unwrap(),
            current,
            "{change}"
        );
        assert_eq!(
            fs::read(transaction.join("journal.json")).unwrap(),
            journal,
            "{change}"
        );
        assert_eq!(
            fs::read(transaction.join("old.exe")).unwrap(),
            backup,
            "{change}"
        );
        assert_eq!(
            fs::read(transaction.join("displaced.exe")).unwrap(),
            backup,
            "{change}"
        );
        assert!(histories(&case).is_empty(), "{change}");
        case.assert_data();
    }
}
