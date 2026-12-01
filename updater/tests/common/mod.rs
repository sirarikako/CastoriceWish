#![allow(dead_code)]
use castoricewish_updater::{job::*, platform};
use ed25519_dalek::{Signer, SigningKey};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Child, Command},
    sync::OnceLock,
};

pub fn sign(job: &mut Job) {
    let seed: [u8; 32] =
        hex::decode("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
            .unwrap()
            .try_into()
            .unwrap();
    job.authorization.signature = hex::encode(
        SigningKey::from_bytes(&seed)
            .sign(&job.authorization.payload.signing_bytes())
            .to_bytes(),
    );
}

fn run(command: &mut Command) {
    let output = command
        .output()
        .expect("测试需要 scripts/dev-env.ps1 提供 MSVC/SDK");
    assert!(
        output.status.success(),
        "{:?}\n{}\n{}",
        command,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

pub fn fixtures() -> &'static Path {
    static DIR: OnceLock<PathBuf> = OnceLock::new();
    DIR.get_or_init(|| {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join(".qa")
            .join("updater-fixtures")
            .join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&root).unwrap();
        for (name, version, fail) in [
            ("old", "1.0.0", false),
            ("new", "1.0.1", false),
            ("later", "1.0.2", false),
            ("fail", "1.0.1", true),
        ] {
            let numeric = version.replace('.', ",") + ",0";
            let rc = format!(
                r#"1 VERSIONINFO
FILEVERSION {numeric}
PRODUCTVERSION {numeric}
FILEOS 0x40004
FILETYPE 1
BEGIN
 BLOCK "StringFileInfo"
 BEGIN
  BLOCK "040904b0"
  BEGIN
   VALUE "ProductName", "CastoriceWish\0"
   VALUE "FileDescription", "CastoriceWish\0"
   VALUE "FileVersion", "{version}\0"
  END
 END
 BLOCK "VarFileInfo"
 BEGIN
  VALUE "Translation", 0x409, 1200
 END
END"#
            );
            let resource = root.join(format!("{name}.rc"));
            fs::write(&resource, rc).unwrap();
            run(Command::new("rc.exe")
                .arg("/nologo")
                .arg(format!("/fo{}", root.join(format!("{name}.res")).display()))
                .arg(resource));
            let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixture.c");
            let mut command = Command::new("cl.exe");
            command
                .current_dir(&root)
                .args(["/nologo", "/O1", "/MT", "/DUNICODE", "/D_UNICODE"]);
            if fail {
                command.arg("/DFAIL_START");
            }
            run(command
                .arg(source)
                .arg(root.join(format!("{name}.res")))
                .arg(format!(
                    "/Fe:{}",
                    root.join(format!("{name}.exe")).display()
                ))
                .args(["/link", "/SUBSYSTEM:WINDOWS", "user32.lib"]));
        }
        root
    })
}

pub fn sha(path: &Path) -> String {
    hash_file(&mut platform::open_read(path, true).unwrap()).unwrap()
}

pub struct Case {
    pub dir: tempfile::TempDir,
    pub job: Job,
}
impl Case {
    pub fn new() -> Self {
        let parent = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join(".qa")
            .join("updater-runs");
        fs::create_dir_all(&parent).unwrap();
        let dir = tempfile::Builder::new()
            .prefix("isolated-")
            .tempdir_in(parent)
            .unwrap();
        let target = dir.path().join("CastoriceWish-Portable.exe");
        let staged = dir.path().join("download.exe");
        fs::copy(fixtures().join("old.exe"), &target).unwrap();
        fs::copy(fixtures().join("new.exe"), &staged).unwrap();
        let data = dir.path().join("CastoriceWish_Data");
        fs::create_dir(&data).unwrap();
        fs::write(
            data.join("sentinel.bin"),
            b"synthetic user data\0do not change",
        )
        .unwrap();
        let mut job = Job {
            protocol_version: 1,
            current_version: "1.0.0".into(),
            target_version: "1.0.1".into(),
            original_exe: target.clone(),
            staged_exe: staged.clone(),
            sha256: sha(&staged),
            process: Process {
                pid: u32::MAX - 1,
                creation_time: "1".into(),
            },
            restart: false,
            ephemeral: false,
            authorization: Authorization {
                key_id: "p4-isolated-test-v1".into(),
                payload: Payload {
                    product: "CastoriceWish".into(),
                    platform: "windows-x86_64".into(),
                    channel: "isolated-test".into(),
                    current_version: "1.0.0".into(),
                    target_version: "1.0.1".into(),
                    current_sha256: sha(&target),
                    target_sha256: sha(&staged),
                    target_size: fs::metadata(staged).unwrap().len(),
                },
                signature: String::new(),
            },
        };
        sign(&mut job);
        Self { dir, job }
    }
    pub fn assert_old(&self) {
        assert_eq!(
            sha(&self.job.original_exe),
            self.job.authorization.payload.current_sha256
        );
        self.assert_data();
    }
    pub fn assert_data(&self) {
        assert_eq!(
            fs::read(self.dir.path().join("CastoriceWish_Data/sentinel.bin")).unwrap(),
            b"synthetic user data\0do not change"
        );
        assert_eq!(
            fs::read_dir(self.dir.path().join("CastoriceWish_Data"))
                .unwrap()
                .count(),
            1
        );
    }
    pub fn hold(&mut self) -> Child {
        let child = Command::new(&self.job.original_exe)
            .arg("--hold")
            .spawn()
            .unwrap();
        let (_, creation, _) = platform::process_info(child.id()).unwrap();
        self.job.process = Process {
            pid: child.id(),
            creation_time: creation,
        };
        child
    }
    pub fn job_file(&self) -> PathBuf {
        let file = self.dir.path().join("job.json");
        fs::write(&file, serde_json::to_vec_pretty(&self.job).unwrap()).unwrap();
        file
    }
}

pub fn release(pid: u32) {
    use windows_sys::Win32::{
        Foundation::CloseHandle,
        System::Threading::{OpenEventW, SetEvent, EVENT_MODIFY_STATE},
    };
    let name = platform::wide(format!("Local\\CastoriceWishFixture-{pid}"));
    for _ in 0..100 {
        let event = unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, name.as_ptr()) };
        if !event.is_null() {
            unsafe {
                SetEvent(event);
                CloseHandle(event);
            };
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    panic!("fixture 未创建退出事件");
}
