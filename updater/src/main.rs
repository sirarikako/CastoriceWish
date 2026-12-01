#![windows_subsystem = "windows"]
mod ui;

fn main() {
    let mut ready = None;
    let loaded = (|| {
        let mut args = std::env::args_os().skip(1);
        if args.next().as_deref() != Some(std::ffi::OsStr::new("--job")) {
            return Err("启动方式：CastoriceWish-Updater.exe --job <job.json绝对路径>".into());
        }
        let path = std::path::PathBuf::from(args.next().ok_or("缺少任务文件路径")?);
        if let Some(flag) = args.next() {
            if flag != "--ready-event" {
                return Err("存在多余启动参数".into());
            }
            let name = args
                .next()
                .and_then(|value| value.into_string().ok())
                .ok_or("缺少窗口交接标识")?;
            ready = Some(castoricewish_updater::startup::ReadyEvent::open(&name)?);
            if args.next().is_some() {
                return Err("存在多余启动参数".into());
            }
        }
        castoricewish_updater::job::validate_absolute(&path)?;
        let _parents = castoricewish_updater::platform::pin_parents(&path)?;
        castoricewish_updater::job::read_json(&path)
    })();
    let cleanup: Option<castoricewish_updater::job::Job> = loaded
        .as_ref()
        .ok()
        .filter(|job: &&castoricewish_updater::job::Job| job.ephemeral)
        .cloned();
    let mut result = ui::run(move || loaded, ready);
    if let Some(job) = cleanup {
        let cleaning = (|| {
            job.validate()?;
            let p = &job.authorization.payload;
            castoricewish_updater::platform::verify_exe(
                &job.original_exe,
                &p.current_sha256,
                &p.current_version,
                None,
            )
            .or_else(|_| {
                castoricewish_updater::platform::verify_exe(
                    &job.original_exe,
                    &p.target_sha256,
                    &p.target_version,
                    Some(p.target_size),
                )
            })?;
            let session = job.staged_exe.parent().unwrap();
            castoricewish_updater::session::remove_transaction(session, &job.original_exe)?;
            castoricewish_updater::session::spawn_cleaner(
                session,
                &job.original_exe,
                &std::env::current_exe().map_err(|e| e.to_string())?,
            )
        })();
        if let Err(error) = cleaning {
            result = ui::run(move || Err(format!("更新清理未完成：{error}")), None);
        }
    }
    std::process::exit(if result.is_ok() { 0 } else { 1 });
}
