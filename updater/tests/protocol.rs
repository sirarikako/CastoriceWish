mod common;
use castoricewish_updater::{job::*, replace::execute};

#[test]
fn invalid_json_and_unknown_fields() {
    let case = common::Case::new();
    let path = case.job_file();
    std::fs::write(&path, b"{bad").unwrap();
    assert!(read_json::<Job>(&path).is_err());
    let mut json = serde_json::to_value(&case.job).unwrap();
    json["command"] = "calc.exe".into();
    assert!(serde_json::from_value::<Job>(json).is_err());
    case.assert_old();
}

#[test]
fn unsafe_paths_are_rejected() {
    for value in [
        "relative.exe",
        "C:\\a\\..\\CastoriceWish.exe",
        "C:\\a\\.\\CastoriceWish.exe",
        "\\\\server\\a.exe",
        "\\\\?\\C:\\a.exe",
        "C:\\a.exe:stream",
        "C:\\CastoriceWish_Data\\a.exe",
        "C:\\a \\a.exe",
        "C:\\NUL\\a.exe",
    ] {
        assert!(
            validate_absolute(std::path::Path::new(value)).is_err(),
            "{value}"
        );
    }
}

#[test]
fn rejects_changed_job_hash_version_and_pid() {
    let base = common::Case::new();
    for change in 0..5 {
        let mut job = base.job.clone();
        match change {
            0 => job.protocol_version = 2,
            1 => job.sha256 = "0".repeat(64),
            2 => job.target_version = "99.0.0".into(),
            3 => job.original_exe = base.dir.path().join("other.exe"),
            _ => job.process.pid = 0,
        }
        assert!(execute(job, || {}).is_err());
        base.assert_old();
    }
}

#[test]
#[cfg(not(feature = "test-trust"))]
fn production_accepts_unsigned_metadata_and_retains_channel_checks() {
    let mut case = common::Case::new();
    let error = case.job.validate().unwrap_err();
    assert!(error.contains("测试通道"));
    case.job.authorization.payload.channel = "production".into();
    case.job.authorization.key_id.clear();
    case.job.authorization.signature.clear();
    case.job.validate().unwrap();
    let mut json = serde_json::to_value(&case.job).unwrap();
    let auth = json["authorization"].as_object_mut().unwrap();
    auth.remove("keyId");
    auth.remove("signature");
    serde_json::from_value::<Job>(json)
        .unwrap()
        .validate()
        .unwrap();
    case.job.authorization.key_id = "unknown".into();
    case.job.authorization.signature = "invalid signature".into();
    case.job.validate().unwrap();
    case.assert_old();
}

#[test]
#[cfg(not(feature = "test-trust"))]
fn unsigned_production_update_checks_real_bytes_and_preserves_backup_and_data() {
    let mut case = common::Case::new();
    let renamed = case.dir.path().join("我的抽卡工具 0.3.12.exe");
    std::fs::rename(&case.job.original_exe, &renamed).unwrap();
    case.job.original_exe = renamed;
    case.job.authorization.payload.channel = "production".into();
    case.job.authorization.key_id.clear();
    case.job.authorization.signature.clear();
    case.job.authorization.payload.target_size += 1;
    assert!(execute(case.job.clone(), || {}).is_err());
    case.assert_old();
    case.job.authorization.payload.target_size -= 1;
    std::fs::write(&case.job.staged_exe, b"incorrect download").unwrap();
    assert!(execute(case.job.clone(), || {}).is_err());
    case.assert_old();
    std::fs::copy(common::fixtures().join("new.exe"), &case.job.staged_exe).unwrap();
    let outcome = execute(case.job.clone(), || {}).unwrap();
    assert_eq!(common::sha(&case.job.original_exe), case.job.sha256);
    assert_eq!(
        common::sha(&outcome.backup),
        case.job.authorization.payload.current_sha256
    );
    case.assert_data();
}

#[cfg(feature = "test-trust")]
#[test]
fn signatures_bind_both_exes_product_channel_and_versions() {
    let base = common::Case::new();
    base.job.validate().unwrap();
    for change in 0..6 {
        let mut job = base.job.clone();
        match change {
            0 => job.authorization.signature = "0".repeat(128),
            1 => job.authorization.payload.current_sha256 = "0".repeat(64),
            2 => job.authorization.payload.product = "OtherProduct".into(),
            3 => job.authorization.payload.channel = "production".into(),
            4 => job.authorization.payload.target_size += 1,
            _ => job.authorization.key_id = "untrusted".into(),
        }
        assert!(execute(job, || {}).is_err());
        base.assert_old();
    }
}
