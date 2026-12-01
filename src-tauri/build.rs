fn main() {
    use sha2::{Digest, Sha256};
    use std::{path::PathBuf, process::Command};
    let root = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap())
        .parent()
        .unwrap()
        .to_owned();
    let testing = std::env::var_os("CARGO_FEATURE_INTEGRATION_TEST").is_some();
    let release = std::env::var("PROFILE").unwrap() == "release";
    assert!(!testing || !release, "隔离测试禁止进入 release");
    // Both executables compile src/update_trust.rs; no second JSON trust table.
    for source in [
        "updater/src",
        "public/castorice-buns-icon-simple.png",
        "public/castorice-buns-icon-simple.ico",
        "updater/build.rs",
        "updater/Cargo.toml",
        "updater/Cargo.lock",
        "src-tauri/src/update_trust.rs",
        "package.json",
    ] {
        println!("cargo:rerun-if-changed={}", root.join(source).display());
    }
    let target = root.join(if testing {
        ".qa/embedded-updater-test-target"
    } else {
        ".qa/embedded-updater-target"
    });
    let mut cargo = Command::new(std::env::var_os("CARGO").unwrap());
    cargo
        .args(["build", "--locked", "--manifest-path"])
        .arg(root.join("updater/Cargo.toml"))
        .args([
            "--target",
            "x86_64-pc-windows-msvc",
            "--bin",
            "CastoriceWish-Updater",
        ])
        .env("CARGO_TARGET_DIR", &target)
        .env("RUSTFLAGS", "-C target-feature=+crt-static")
        .env_remove("CARGO_ENCODED_RUSTFLAGS");
    if release {
        cargo.arg("--release");
    }
    if testing {
        cargo.args(["--features", "test-unsigned"]);
    }
    assert!(
        cargo.status().expect("无法构建独立助手").success(),
        "独立助手构建失败"
    );
    let bytes = std::fs::read(
        target
            .join("x86_64-pc-windows-msvc")
            .join(if release { "release" } else { "debug" })
            .join("CastoriceWish-Updater.exe"),
    )
    .unwrap();
    let out = PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    std::fs::write(out.join("embedded-updater.exe"), &bytes).unwrap();
    std::fs::write(
        out.join("embedded-updater.sha256"),
        format!("{:x}", Sha256::digest(&bytes)),
    )
    .unwrap();
    tauri_build::build()
}
