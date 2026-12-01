mod common;

use std::{
    process::Command,
    time::{Duration, Instant},
};

#[test]
fn publishes_first_frame_before_showing_and_keeps_visible_minimum() {
    let case = common::Case::new();
    #[cfg(not(feature = "test-trust"))]
    let case = {
        let mut case = case;
        case.job.authorization.payload.channel = "production".into();
        case
    };
    let trace_path = case.dir.path().join("ui-trace.json");
    let mut helper = Command::new(env!("CARGO_BIN_EXE_CastoriceWish-Updater"))
        .arg("--job")
        .arg(case.job_file())
        .env("CW_UPDATER_TEST_TRACE", &trace_path)
        .spawn()
        .unwrap();
    let started = Instant::now();
    let status = loop {
        if let Some(status) = helper.try_wait().unwrap() {
            break status;
        }
        if started.elapsed() > Duration::from_secs(20) {
            let _ = helper.kill();
            let _ = helper.wait();
            panic!("更新助手未在 20 秒内结束");
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    assert!(status.success(), "{status}");
    assert!(started.elapsed() >= Duration::from_secs(3));
    #[cfg(feature = "test-trust")]
    {
        use std::fs;
        let trace: serde_json::Value =
            serde_json::from_slice(&fs::read(trace_path).unwrap()).unwrap();
        eprintln!("startupMilliseconds={}", trace["startupMilliseconds"]);
        assert_eq!(trace["firstFrameBeforeShow"], true);
        assert_eq!(trace["failed"], false);
        assert!(trace["shownSeconds"].as_f64().unwrap() >= 3.0);
        let frames = trace["frames"].as_array().unwrap();
        assert!(frames.len() > 10, "动画没有持续刷新：{trace}");
        assert!(frames.iter().any(|frame| frame[1].as_f64().unwrap() > 6.0));
        assert!(frames.iter().any(|frame| frame[1].as_f64().unwrap() < -6.0));
    }
    #[cfg(not(feature = "test-trust"))]
    assert!(!trace_path.exists(), "正式助手不能写入测试 trace");
    assert_eq!(common::sha(&case.job.original_exe), case.job.sha256);
    case.assert_data();
}
