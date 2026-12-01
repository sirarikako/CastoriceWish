fn main() {
    let root = std::path::PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap())
        .parent()
        .unwrap()
        .to_owned();
    if std::env::var_os("CARGO_FEATURE_TEST_TRUST").is_some() {
        assert_eq!(
            std::env::var("PROFILE").unwrap(),
            "debug",
            "测试信任只能进入 debug profile"
        );
    }
    for source in [
        "package.json",
        "src-tauri/src/update_trust.rs",
        "public/castorice-buns-icon-simple.png",
        "public/castorice-buns-icon-simple.ico",
    ] {
        println!("cargo:rerun-if-changed={}", root.join(source).display());
    }
    let package: serde_json::Value =
        serde_json::from_slice(&std::fs::read(root.join("package.json")).unwrap()).unwrap();
    let version = package["version"].as_str().unwrap();
    // Both native executables compile the same Rust trust table; no runtime trust file.
    assert_eq!(
        version,
        std::env::var("CARGO_PKG_VERSION").unwrap(),
        "助手 Cargo 版本必须同步 package.json"
    );
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    let parts: Vec<_> = version.split('.').collect();
    let numeric = format!("{},{},{},0", parts[0], parts[1], parts[2]);
    let icon = std::fs::canonicalize(root.join("public/castorice-buns-icon-simple.ico"))
        .unwrap()
        .to_string_lossy()
        .replace('\\', "/");
    let rc = format!(
        r#"
#pragma code_page(65001)
1 ICON "{icon}"
1 24 {{ "<assembly xmlns='urn:schemas-microsoft-com:asm.v1' manifestVersion='1.0'><trustInfo xmlns='urn:schemas-microsoft-com:asm.v3'><security><requestedPrivileges><requestedExecutionLevel level='asInvoker' uiAccess='false'/></requestedPrivileges></security></trustInfo></assembly>" }}
1 VERSIONINFO
FILEVERSION {numeric}
PRODUCTVERSION {numeric}
FILEOS 0x40004
FILETYPE 1
BEGIN
 BLOCK "StringFileInfo"
 BEGIN
  BLOCK "040904b0"
  BEGIN
   VALUE "ProductName", "CastoriceWish Updater\0"
   VALUE "FileDescription", "CastoriceWish 独立更新助手\0"
   VALUE "OriginalFilename", "CastoriceWish-Updater.exe\0"
   VALUE "FileVersion", "{version}\0"
   VALUE "ProductVersion", "{version}\0"
  END
 END
 BLOCK "VarFileInfo"
 BEGIN
  VALUE "Translation", 0x409, 1200
 END
END
"#
    );
    let path = out.join("updater.rc");
    std::fs::write(&path, rc).unwrap();
    embed_resource::compile(&path, embed_resource::NONE)
        .manifest_required()
        .unwrap();
}
