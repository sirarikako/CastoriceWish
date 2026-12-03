//! Version-one archives are deliberately rebuilt from known fields before writing.
use chrono::{DateTime, NaiveDateTime, Timelike};
use serde_json::{json, Map, Value};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::sync::Mutex;
use uuid::Uuid;

pub const MAX_STATE_BYTES: u64 = 100 * 1024 * 1024;
type AppResult<T> = Result<T, String>;

fn object(value: &Value) -> AppResult<&Map<String, Value>> {
    value.as_object().ok_or_else(|| "档案包含无效对象。".into())
}
fn text(value: &Value, max: usize, empty: bool) -> AppResult<String> {
    let value = value.as_str().ok_or("档案包含无效文本。")?;
    if value.encode_utf16().count() > max || (!empty && value.trim().is_empty()) {
        return Err("档案包含无效文本。".into());
    }
    Ok(value.to_owned())
}
fn optional_text(value: Option<&Value>, max: usize) -> AppResult<String> {
    value
        .map(|v| text(v, max, true))
        .unwrap_or_else(|| Ok(String::new()))
}
fn choice(value: &Value, choices: &[&str]) -> AppResult<String> {
    let value = value.as_str().ok_or("档案包含无效选项。")?;
    if !choices.contains(&value) {
        return Err("档案包含无效选项。".into());
    }
    Ok(value.into())
}
fn digits(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max && value.bytes().all(|b| b.is_ascii_digit())
}
fn timezone(value: &Value, nullable: bool) -> AppResult<Value> {
    if nullable && value.is_null() {
        return Ok(Value::Null);
    }
    let number = value.as_f64().ok_or("时区不正确。")?;
    if !(-12.0..=14.0).contains(&number) || number.fract() != 0.0 {
        return Err("时区不正确。".into());
    }
    Ok(json!(number as i32))
}
fn boolean(value: &Value) -> AppResult<bool> {
    value.as_bool().ok_or_else(|| "档案包含无效布尔值。".into())
}
fn calendar(value: &Value) -> AppResult<String> {
    let raw = text(value, 40, false)?;
    let date = NaiveDateTime::parse_from_str(&raw, "%Y-%m-%d %H:%M:%S")
        .map_err(|_| "服务器原始时间无效。")?;
    if raw.len() != 19
        || date.nanosecond() >= 1_000_000_000
        || date.format("%Y-%m-%d %H:%M:%S").to_string() != raw
    {
        return Err("服务器原始时间无效。".into());
    }
    Ok(raw)
}
fn https(raw: &str) -> AppResult<()> {
    let url = url::Url::parse(raw).map_err(|_| "图片或来源链接无效。")?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || raw.to_lowercase().contains("authkey")
        || url
            .query_pairs()
            .any(|(k, _)| k.to_lowercase().contains("authkey"))
    {
        return Err("图片或来源必须是没有授权信息的 HTTPS 链接。".into());
    }
    Ok(())
}
fn source_url(value: &Value) -> AppResult<String> {
    let raw = text(value, 2000, true)?;
    if !raw.is_empty() {
        https(&raw)?;
    }
    Ok(raw)
}
fn image(value: &Value) -> AppResult<String> {
    let raw = text(value, 14 * 1024 * 1024, true)?;
    if raw.is_empty() {
        return Ok(raw);
    }
    if let Some((prefix, payload)) = raw.split_once(',') {
        if [
            "data:image/png;base64",
            "data:image/jpeg;base64",
            "data:image/webp;base64",
            "data:image/gif;base64",
        ]
        .contains(&prefix)
            && !payload.is_empty()
            && payload
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b))
        {
            return Ok(raw);
        }
    }
    https(&raw)?;
    Ok(raw)
}
fn appearance(value: Option<&Value>) -> Value {
    appearance_with_defaults(
        value,
        serde_json::from_str(include_str!("../../appearance.defaults.json")).unwrap(),
    )
}
fn appearance_with_defaults(value: Option<&Value>, mut result: Value) -> Value {
    let Some(source) = value.and_then(Value::as_object) else {
        return result;
    };
    for (key, choices) in [
        ("scope", vec!["records", "full", "header", "side"]),
        ("palette", vec!["midnight", "violet", "rose"]),
    ] {
        if let Some(value) = source.get(key).and_then(Value::as_str) {
            if choices.contains(&value) {
                result[key] = json!(value);
            }
        }
    }
    for key in [
        "panelOpacity",
        "cardOpacity",
        "blur",
        "positionX",
        "positionY",
    ] {
        if let Some(value) = source.get(key).and_then(Value::as_f64) {
            if value.is_finite() {
                result[key] = json!(value.clamp(0.0, if key == "blur" { 20.0 } else { 100.0 }));
            }
        }
    }
    result
}
fn auto_up(value: &Value) -> AppResult<Value> {
    object(value)?;
    Ok(
        json!({"status":choice(&value["status"], &["up","lost","unknown"])?,
        "reason":text(&value["reason"],500,false)?,"bannerId":text(&value["bannerId"],160,true)?,
        "bannerName":text(&value["bannerName"],200,true)?,"sourceUrl":source_url(&value["sourceUrl"])?,
        "checkedAt":text(&value["checkedAt"],40,false)?,"signature":text(&value["signature"],500,false)?}),
    )
}
fn banner(value: &Value) -> AppResult<Value> {
    let input = object(value)?;
    let game = choice(&value["game"], &["genshin", "starrail"])?;
    let types = if game == "genshin" {
        &["100", "200", "301", "400", "302", "500"][..]
    } else {
        &["1", "2", "11", "12", "21", "22"][..]
    };
    let gacha_type = choice(&value["gachaType"], types)?;
    let region = choice(
        &value["region"],
        &[
            "utc8",
            "cn",
            "cn_official",
            "cn_channel",
            "asia",
            "cht",
            "america",
            "europe",
            "unknown",
        ],
    )?;
    let zone = timezone(&value["timezone"], true)?;
    let start = calendar(&value["start"])?;
    let end = calendar(&value["end"])?;
    if start >= end {
        return Err("卡池结束时间必须晚于开始时间。".into());
    }
    let precision = choice(&value["precision"], &["exact", "date"])?;
    let complete = boolean(&value["complete"])?;
    let rows = value["up5"].as_array().ok_or("五星 UP 名单无效。")?;
    if rows.len() > 30 {
        return Err("五星 UP 名单过长。".into());
    }
    let mut seen = std::collections::HashSet::new();
    let mut up5 = Vec::new();
    for row in rows {
        let id = text(&row["id"], 20, false)?;
        if !digits(&id, 20) || !seen.insert(id.clone()) {
            return Err("五星 UP 物品编号无效或重复。".into());
        }
        up5.push(json!({"id":id,"name":text(&row["name"],200,false)?}));
    }
    if complete && (up5.is_empty() || precision != "exact" || region == "unknown" || zone.is_null())
    {
        return Err("完整卡池需要名单、区服、时区及准确时间。".into());
    }
    let gacha_id = optional_text(input.get("gachaId"), 80)?;
    if !gacha_id.is_empty() && !digits(&gacha_id, 80) {
        return Err("真实卡池编号必须为数字。".into());
    }
    let mut result = json!({"id":text(&value["id"],160,false)?,"game":game,"name":text(&value["name"],200,false)?,
        "gachaType":gacha_type,"region":region,"timezone":zone,"start":start,"end":end,"precision":precision,
        "complete":complete,"enabled":boolean(&value["enabled"])?,"up5":up5,
        "source":choice(&value["source"], &["builtin","network","manual"])?,"sourceUrl":source_url(&value["sourceUrl"])?,
        "updatedAt":text(&value["updatedAt"],40,false)?,"gachaId":gacha_id,"notes":optional_text(input.get("notes"),2000)?});
    if let Some(open_ended) = input.get("openEnded") {
        result["openEnded"] = json!(boolean(open_ended)?);
    }
    if let Some(metadata) = input.get("publicData") {
        crate::banner_metadata::validate(metadata, &game)?;
        result["publicData"] = metadata.clone();
    }
    if let Some(revision) = input.get("revisionOf") {
        result["revisionOf"] = json!(text(revision, 160, false)?);
    }
    if let Some(version) = input.get("gameVersion") {
        result["gameVersion"] = if version.is_null() {
            Value::Null
        } else {
            json!(text(version, 80, false)?)
        };
    }
    if let Some(unresolved) = input.get("unresolvedUp5") {
        let rows = unresolved.as_array().ok_or("待核实物品名单无效。")?;
        if rows.len() > 30 {
            return Err("待核实物品名单过长。".into());
        }
        if complete && !rows.is_empty() {
            return Err("完整卡池不能包含 ID 待核实的物品。".into());
        }
        result["unresolvedUp5"] = json!(rows
            .iter()
            .map(|v| text(v, 200, false))
            .collect::<AppResult<Vec<_>>>()?);
    }
    if let Some(identity) = input.get("identityComplete") {
        let identity = boolean(identity)?;
        if identity && (gacha_id.is_empty() || up5.is_empty() || game != "starrail") {
            return Err("按编号校准需要星铁真实卡池编号和完整名单。".into());
        }
        result["identityComplete"] = json!(identity);
    }
    Ok(result)
}
fn library(value: &Value) -> AppResult<Value> {
    object(value)?;
    let mut result = json!({"network":[],"manual":[],"fetchedAt":{}});
    for source in ["network", "manual"] {
        let rows = value[source].as_array().ok_or("卡池列表无效。")?;
        if rows.len() > 10000 {
            return Err("卡池数量过多。".into());
        }
        let mut ids = std::collections::HashSet::new();
        let mut clean = Vec::new();
        for row in rows {
            let row = banner(row)?;
            if row["source"] != source || !ids.insert(row["id"].as_str().unwrap().to_owned()) {
                return Err("卡池来源不一致或编号重复。".into());
            }
            clean.push(row);
        }
        result[source] = json!(clean);
    }
    for game in ["genshin", "starrail"] {
        if let Some(at) = value.get("fetchedAt").and_then(|v| v.get(game)) {
            result["fetchedAt"][game] = json!(text(at, 40, false)?);
        }
    }
    if let Some(cache) = value.get("publicCache") {
        object(cache)?;
        result["publicCache"] = json!({});
        for game in ["genshin", "starrail"] {
            if let Some(entry) = cache.get(game) {
                let hash = text(&entry["sha256"], 64, false)?;
                if hash.len() != 64
                    || !hash
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                {
                    return Err("卡池缓存摘要无效。".into());
                }
                let source =
                    crate::banners::manifest_url(&text(&entry["manifestUrl"], 2000, false)?)?;
                result["publicCache"][game] = json!({"manifestUrl":source,"sha256":hash});
                if let Some(manifest) = entry.get("manifest") {
                    crate::banners::validate_manifest(manifest)?;
                    if manifest["games"][game]["sha256"] != hash {
                        return Err("本地 manifest 与卡池缓存摘要不一致。".into());
                    }
                    result["publicCache"][game]["manifest"] = manifest.clone();
                }
            }
        }
    }
    Ok(result)
}
fn calibration(value: &Value) -> AppResult<Value> {
    object(value)?;
    let rows = value["entries"].as_array().ok_or("校准备份无效。")?;
    if rows.len() > 1000000 {
        return Err("校准备份数量过多。".into());
    }
    let mut clean = Vec::new();
    for row in rows {
        object(row)?;
        let mut entry = json!({"key":text(&row["key"],200,false)?});
        for field in ["before", "after"] {
            if let Some(v) = row.get(field) {
                entry[field] = auto_up(v)?;
            }
        }
        clean.push(entry);
    }
    Ok(json!({"createdAt":text(&value["createdAt"],40,false)?,"entries":clean}))
}

pub fn validate_state(input: Value) -> AppResult<Value> {
    let root = object(&input)?;
    if input["version"].as_f64() != Some(1.0) {
        return Err("不支持的档案版本。".into());
    }
    let accounts = input["accounts"].as_array().ok_or("账号列表无效。")?;
    if accounts.len() > 100 {
        return Err("账号数量过多。".into());
    }
    let settings = object(&input["settings"])?;
    let opacity = input["settings"]["backgroundOpacity"]
        .as_f64()
        .ok_or("背景透明度无效。")?;
    if !(0.0..=100.0).contains(&opacity) {
        return Err("背景透明度无效。".into());
    }
    let mut paths = json!({});
    for field in ["gamePaths", "logPaths"] {
        let path_values = settings
            .get(field)
            .and_then(Value::as_object)
            .ok_or("路径设置无效。")?;
        paths[field] = json!({});
        for game in ["genshin", "starrail"] {
            let raw = text(path_values.get(game).unwrap_or(&Value::Null), 1024, true)?;
            let lower = raw.to_lowercase();
            if lower.starts_with("http:")
                || lower.starts_with("https:")
                || lower.contains("authkey=")
            {
                return Err("游戏和日志路径不能保存授权链接。".into());
            }
            paths[field][game] = json!(raw);
        }
    }
    let avatar_values = settings
        .get("avatarOverrides")
        .and_then(Value::as_object)
        .ok_or("头像设置无效。")?;
    if avatar_values.len() > 2000 {
        return Err("头像数量过多。".into());
    }
    let mut avatars = Map::new();
    for (key, value) in avatar_values {
        text(&json!(key), 200, false)?;
        if !["__proto__", "constructor", "prototype"].contains(&key.as_str()) {
            avatars.insert(key.clone(), json!(image(value)?));
        }
    }
    let background = input["settings"]["background"]
        .as_str()
        .ok_or("背景设置无效。")?;
    let background = if background == "builtin:castorice" {
        background.into()
    } else {
        image(&json!(background))?
    };
    let mut cleaned = Vec::new();
    for account in accounts {
        object(account)?;
        let game = choice(&account["game"], &["genshin", "starrail"])?;
        let uid = text(&account["uid"], 30, false)?;
        if !digits(&uid, 30) {
            return Err("UID 格式不正确。".into());
        }
        let types = if game == "genshin" {
            &["100", "200", "301", "400", "302", "500"][..]
        } else {
            &["1", "2", "11", "12", "21", "22"][..]
        };
        let rows = account["records"].as_array().ok_or("账号记录无效。")?;
        if rows.len() > 1000000 {
            return Err("账号记录过多。".into());
        }
        let mut records = Vec::new();
        for row in rows {
            let record = object(row)?;
            let rank = match record.get("rank") {
                Some(Value::Null) => None,
                Some(value) => {
                    let rank = value.as_f64().ok_or("星级无效。")?;
                    if ![3.0, 4.0, 5.0].contains(&rank) {
                        return Err("星级无效。".into());
                    }
                    Some(rank as u8)
                }
                None => return Err("星级无效。".into()),
            };
            if row["game"] != game || row["uid"] != uid {
                return Err("抽卡记录与账号不匹配。".into());
            }
            let id = text(&row["id"], 19, false)?;
            if !digits(&id, 19) {
                return Err("抽卡编号必须为 1 至 19 位数字字符串。".into());
            }
            let mut clean = json!({"id":id,"game":game,"uid":uid,"gachaType":choice(&row["gachaType"],types)?,
                "itemId":text(&row["itemId"],80,true)?,"name":text(&row["name"],200,true)?,
                "itemType":text(&row["itemType"],80,true)?,"rank":rank,"time":calendar(&row["time"])?});
            if let Some(v) = record.get("isUp") {
                clean["isUp"] = json!(boolean(v)?);
            }
            if let Some(v) = record.get("autoUp") {
                if rank != Some(5) {
                    return Err("仅五星记录可保存自动 UP 判定。".into());
                }
                clean["autoUp"] = auto_up(v)?;
            }
            if let Some(v) = record.get("gachaId") {
                clean["gachaId"] = json!(text(v, 80, true)?);
            }
            if let Some(v) = record.get("count") {
                let count = text(v, 20, false)?;
                if !digits(&count, 20) || count.starts_with('0') {
                    return Err("抽卡数量必须为正整数字符串。".into());
                }
                clean["count"] = json!(count);
            }
            records.push(clean);
        }
        let mut clean = json!({"game":game,"uid":uid,"lang":text(&account["lang"],20,true)?,"timezone":timezone(&account["timezone"],false)?,"records":records});
        if let Some(value) = account.get("updatedAt") {
            let time = text(value, 40, false)?;
            DateTime::parse_from_rfc3339(&time).map_err(|_| "账号更新时间无效。")?;
            clean["updatedAt"] = json!(time);
        }
        cleaned.push(clean);
    }
    let mut result = json!({"version":1,"accounts":cleaned,"settings":{
        "appName":text(&input["settings"]["appName"],80,false)?,"background":background,"backgroundOpacity":opacity,
        "appearance":appearance(settings.get("appearance")),"gamePaths":paths["gamePaths"],"logPaths":paths["logPaths"],"avatarOverrides":avatars},
        "updatedAt":if input["updatedAt"].is_null() && root.contains_key("updatedAt") { Value::Null } else {json!(text(&input["updatedAt"],40,true)?)} });
    let presets: Vec<Value> =
        serde_json::from_str(include_str!("../../appearance.presets.json")).unwrap();
    if let Some(seen) = settings.get("appearanceIntroSeen") {
        result["settings"]["appearanceIntroSeen"] =
            json!(seen.as_bool().ok_or("首次外观引导设置无效。")?);
    }
    if let Some(source) = settings.get("bannerManifestUrl") {
        result["settings"]["bannerManifestUrl"] = json!(crate::banners::settings_manifest_url(
            &text(source, 2000, false)?
        )?);
    }
    if let Some(names) = settings.get("accountNames") {
        let names = object(names)?;
        if names.len() > 2000 {
            return Err("账号名称数量过多。".into());
        }
        let mut cleaned = Map::new();
        for (key, value) in names {
            let (game, uid) = key.split_once(':').ok_or("账号名称索引无效。")?;
            if !["genshin", "starrail"].contains(&game) || !digits(uid, 30) {
                return Err("账号名称索引无效。".into());
            }
            cleaned.insert(key.clone(), json!(text(value, 80, true)?));
        }
        result["settings"]["accountNames"] = Value::Object(cleaned);
    }
    if let Some(theme) = settings.get("appearanceTheme").and_then(Value::as_str) {
        if presets.iter().any(|preset| preset["id"] == theme) {
            result["settings"]["appearanceTheme"] = json!(theme);
        }
    }
    if let Some(profiles) = settings.get("appearanceProfiles") {
        let mut cleaned = Map::new();
        for preset in &presets {
            let id = preset["id"].as_str().unwrap();
            if let Some(profile) = profiles.get(id).and_then(Value::as_object) {
                let opacity = profile
                    .get("backgroundOpacity")
                    .and_then(Value::as_f64)
                    .filter(|value| value.is_finite())
                    .map(|value| value.clamp(0.0, 100.0))
                    .unwrap_or_else(|| preset["opacity"].as_f64().unwrap());
                cleaned.insert(
                    id.into(),
                    json!({"backgroundOpacity":opacity,"appearance":appearance_with_defaults(profile.get("appearance"),preset["appearance"].clone())}),
                );
            }
        }
        result["settings"]["appearanceProfiles"] = Value::Object(cleaned);
    }
    if let Some(value) = root.get("bannerLibrary") {
        result["bannerLibrary"] = library(value)?;
    }
    if let Some(value) = root.get("calibrationBackup").filter(|v| !v.is_null()) {
        result["calibrationBackup"] = calibration(value)?;
    }
    Ok(result)
}

/// A bounded read also covers files that grow after metadata was inspected.
pub fn read_bounded(path: &Path, max: u64) -> AppResult<Vec<u8>> {
    let file = fs::File::open(path).map_err(|e| format!("无法读取 {}：{e}", path.display()))?;
    if file.metadata().map_err(|e| e.to_string())?.len() > max {
        return Err("本地数据文件过大。".into());
    }
    let mut data = Vec::new();
    file.take(max + 1)
        .read_to_end(&mut data)
        .map_err(|e| e.to_string())?;
    if data.len() as u64 > max {
        return Err("本地数据文件过大。".into());
    }
    Ok(data)
}
pub fn read_state(path: &Path) -> AppResult<Value> {
    let bytes = read_bounded(path, MAX_STATE_BYTES)?;
    validate_state(serde_json::from_slice(&bytes).map_err(|_| "本地档案不是有效 UTF-8 JSON。")?)
}

fn present(path: &Path) -> AppResult<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("无法检查本地档案，已暂停保存：{error}")),
    }
}

pub fn atomic_write(path: &Path, bytes: &[u8]) -> AppResult<()> {
    let parent = path.parent().ok_or("写入路径没有父目录。")?;
    fs::create_dir_all(parent).map_err(|e| format!("数据目录不可写：{e}"))?;
    let temporary = parent.join(format!(".write-{}.tmp", Uuid::new_v4()));
    let result = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|e| e.to_string())?;
        file.write_all(bytes).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        drop(file);
        replace_file(&temporary, path)
    })();
    let _ = fs::remove_file(&temporary);
    result
}
#[cfg(windows)]
fn replace_file(source: &Path, destination: &Path) -> AppResult<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let destination: Vec<u16> = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    // Same-directory temporary files guarantee same-volume atomic replacement.
    let ok = unsafe {
        MoveFileExW(
            source.as_ptr(),
            destination.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok == 0 {
        Err(format!(
            "原子替换档案失败：{}",
            std::io::Error::last_os_error()
        ))
    } else {
        Ok(())
    }
}
#[cfg(not(windows))]
fn replace_file(source: &Path, destination: &Path) -> AppResult<()> {
    fs::rename(source, destination).map_err(|e| e.to_string())?;
    if let Some(parent) = destination.parent() {
        fs::File::open(parent)
            .and_then(|f| f.sync_all())
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Default)]
struct StoreStatus {
    initialized: bool,
    blocked: bool,
    // Reading protection is independent of whether accepted edits failed to save.
    last_save_error: Option<String>,
}
#[derive(Clone)]
pub struct Store {
    directory: PathBuf,
    status: Arc<Mutex<StoreStatus>>,
}
impl Store {
    pub fn new(directory: PathBuf) -> Self {
        Self {
            directory,
            status: Arc::new(Mutex::new(StoreStatus::default())),
        }
    }
    pub fn directory(&self) -> &Path {
        &self.directory
    }
    fn load_locked(&self, status: &mut StoreStatus) -> AppResult<Option<Value>> {
        let main = self.directory.join("state.json");
        let backup = self.directory.join("state.backup.json");
        // Permission errors and dangling links must never be mistaken for an empty archive.
        let main_present = present(&main).inspect_err(|_| {
            status.blocked = true;
        })?;
        let backup_present = present(&backup).inspect_err(|_| {
            status.blocked = true;
        })?;
        status.initialized = true;
        match read_state(&main) {
            Ok(value) => {
                status.blocked = false;
                Ok(Some(value))
            }
            Err(_) => {
                if main_present {
                    let metadata = fs::symlink_metadata(&main).map_err(|error| {
                        status.blocked = true;
                        format!("无法留存损坏档案，已暂停保存：{error}")
                    })?;
                    if !metadata.is_file() || metadata.len() > MAX_STATE_BYTES {
                        status.blocked = true;
                        return Err("本地档案不是普通文件或超过 100 MiB。原文件保持不变，已暂停保存，请手动恢复备份。".into());
                    }
                    let name = self.directory.join(format!(
                        "state.corrupt-{}-{}.json",
                        chrono::Utc::now().timestamp_millis(),
                        Uuid::new_v4()
                    ));
                    fs::copy(&main, name).map_err(|e| {
                        status.blocked = true;
                        format!("损坏档案无法留存，已暂停保存：{e}")
                    })?;
                }
                match read_state(&backup) {
                    Ok(value) => {
                        let bytes = serde_json::to_vec_pretty(&value).map_err(|e| e.to_string())?;
                        atomic_write(&main, &bytes).inspect_err(|_| {
                            status.blocked = true;
                        })?;
                        status.blocked = false;
                        Ok(Some(value))
                    }
                    Err(_) if !main_present && !backup_present => {
                        status.blocked = false;
                        Ok(None)
                    }
                    Err(_) => {
                        status.blocked = true;
                        Err("本地数据及备份无法读取。原文件已保留，已暂停保存，请先恢复有效档案后重试。".into())
                    }
                }
            }
        }
    }
    pub async fn load(&self) -> AppResult<Option<Value>> {
        let mut status = self.status.lock().await;
        self.load_locked(&mut status)
    }
    pub async fn save(&self, input: Value) -> AppResult<()> {
        let started = std::time::Instant::now();
        crate::diagnostics::record(&self.directory, "store.wait", json!({}));
        let mut status = self.status.lock().await;
        crate::diagnostics::record(
            &self.directory,
            "store.start",
            json!({"ms":started.elapsed().as_millis()}),
        );
        let result = (|| {
            if !status.initialized {
                self.load_locked(&mut status)?;
            }
            if status.blocked {
                return Err("档案读取失败后保存已暂停，请先恢复有效档案。".into());
            }
            let valid = validate_state(input)?;
            let bytes = serde_json::to_vec_pretty(&valid).map_err(|e| e.to_string())?;
            if bytes.len() as u64 > MAX_STATE_BYTES {
                return Err("本地档案超过 100 MiB。".into());
            }
            let image_directory = self.directory.join("images");
            let kept_images = crate::local_images::prepare(&image_directory, &valid)?;
            let main = self.directory.join("state.json");
            if present(&main)? {
                match read_state(&main) {
                    Ok(previous) => atomic_write(
                        &self.directory.join("state.backup.json"),
                        &serde_json::to_vec_pretty(&previous).map_err(|e| e.to_string())?,
                    )?,
                    Err(_) => {
                        self.load_locked(&mut status)?;
                    }
                }
            }
            atomic_write(&main, &bytes)?;
            crate::diagnostics::record(
                &self.directory,
                "store.committed",
                json!({"ms":started.elapsed().as_millis(),"bytes":bytes.len()}),
            );
            crate::local_images::cleanup(&image_directory, &kept_images);
            Ok(())
        })();
        status.last_save_error = result.as_ref().err().cloned();
        crate::diagnostics::record(
            &self.directory,
            "store.done",
            json!({"ms":started.elapsed().as_millis(),"success":result.is_ok()}),
        );
        result
    }
    pub async fn flush(&self) -> AppResult<()> {
        let status = self.status.lock().await;
        status.last_save_error.clone().map_or(Ok(()), Err)
    }
    #[cfg(test)]
    pub(crate) async fn hold_for_close_test(&self) -> impl Drop + '_ {
        self.status.lock().await
    }
    /// The same mutex protects autosave and whole-archive migration.
    pub async fn import_legacy(&self, source: &Path) -> AppResult<()> {
        let mut status = self.status.lock().await;
        let result = crate::migration::apply_legacy(source, &self.directory);
        if result.is_ok() {
            status.initialized = false;
            status.blocked = false;
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn account_times_and_selected_image_cleanup_follow_successful_atomic_saves() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let mut state = sample();
        state["accounts"][0]["updatedAt"] = json!("2026-10-16T10:00:00.000Z");
        state["settings"]["background"] = json!("data:image/png;base64,b2xk");
        store.save(state.clone()).await.unwrap();
        let first = fs::read_dir(dir.path().join("images"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        assert!(first.is_file());
        let mut invalid = state.clone();
        invalid["accounts"][0]["updatedAt"] = json!("bad");
        assert!(store.save(invalid).await.is_err());
        assert!(first.is_file());
        state["settings"]["background"] = json!("data:image/png;base64,bmV3");
        store.save(state.clone()).await.unwrap();
        assert!(!first.exists());
        assert_eq!(fs::read_dir(dir.path().join("images")).unwrap().count(), 1);
        let loaded = store.load().await.unwrap().unwrap();
        assert_eq!(
            loaded["accounts"][0]["updatedAt"],
            state["accounts"][0]["updatedAt"]
        );
        assert_eq!(
            loaded["settings"]["background"],
            state["settings"]["background"]
        );
        let backup = read_state(&dir.path().join("state.backup.json")).unwrap();
        assert_eq!(
            backup["settings"]["background"],
            "data:image/png;base64,b2xk"
        );
        state["accounts"][0]
            .as_object_mut()
            .unwrap()
            .remove("updatedAt");
        assert!(validate_state(state).unwrap()["accounts"][0]
            .get("updatedAt")
            .is_none());
    }
    #[tokio::test]
    async fn public_banner_source_cache_regions_and_unknown_names_survive_atomic_save() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let mut state: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/storage-v1.json")).unwrap();
        let source = "http://127.0.0.1:8080/public/v1/manifest.json";
        state["settings"]["bannerManifestUrl"] = json!(source);
        let mut row = state["bannerLibrary"]["manual"][0].clone();
        row["source"] = json!("network");
        row["region"] = json!("cn_channel");
        row["complete"] = json!(false);
        row["unresolvedUp5"] = json!(["待核实角色"]);
        row["openEnded"] = json!(true);
        row["gameVersion"] = json!("月之一");
        state["bannerLibrary"]["network"] = json!([row]);
        state["bannerLibrary"]["publicCache"] =
            json!({"starrail":{"manifestUrl":source,"sha256":"a".repeat(64)}});
        store.save(state.clone()).await.unwrap();
        let loaded = store.load().await.unwrap().unwrap();
        assert_eq!(loaded["bannerLibrary"], state["bannerLibrary"]);
        assert_eq!(loaded["settings"]["bannerManifestUrl"], source);
        state["bannerLibrary"]["publicCache"]["starrail"]["sha256"] = json!("invalid");
        assert!(store.save(state).await.is_err());
        assert_eq!(
            store.load().await.unwrap().unwrap()["bannerLibrary"],
            loaded["bannerLibrary"]
        );
    }
    pub(crate) fn sample() -> Value {
        json!({"version":1,"accounts":[{"game":"starrail","uid":"100000001","lang":"zh-cn","timezone":8,"records":[{"id":"9223372036854775807","game":"starrail","uid":"100000001","gachaType":"11","itemId":"1407","name":"遐蝶","itemType":"角色","rank":5,"time":"2025-04-09 12:00:00","gachaId":"123","count":"1","isUp":true}]}],"settings":{"appName":"CastoriceWish","background":"builtin:castorice","backgroundOpacity":30,"gamePaths":{"genshin":"","starrail":"C:\\游戏"},"logPaths":{"genshin":"","starrail":""},"avatarOverrides":{}},"updatedAt":null})
    }
    #[test]
    fn renamed_banner_settings_keep_cache_origin_and_custom_sources() {
        let old = "https://raw.githubusercontent.com/sirarikako/CastoriceWishBannerData/main/public/v1/manifest.json";
        let new = "https://raw.githubusercontent.com/sirarikako/PolyxiaBannerData/main/public/v1/manifest.json";
        let mut state = sample();
        state["settings"]["bannerManifestUrl"] =
            json!("https://github.com/sirarikako/CastoriceWishBannerData/blob/main/public/v1/");
        state["bannerLibrary"] = json!({"network":[],"manual":[],"fetchedAt":{},"publicCache":{"genshin":{"manifestUrl":old,"sha256":"a".repeat(64)}}});
        let clean = validate_state(state.clone()).unwrap();
        assert_eq!(clean["settings"]["bannerManifestUrl"], new);
        assert_eq!(
            clean["bannerLibrary"]["publicCache"]["genshin"]["manifestUrl"],
            old
        );
        state["settings"]["bannerManifestUrl"] =
            json!("https://mirror.example/public/v1/manifest.json");
        assert_eq!(
            validate_state(state).unwrap()["settings"]["bannerManifestUrl"],
            "https://mirror.example/public/v1/manifest.json"
        );
    }
    #[test]
    fn game_version_is_optional_text_or_null_and_invalid_values_are_rejected() {
        let mut state: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/storage-v1.json")).unwrap();
        for version in [json!("6.0"), json!("月之一"), Value::Null] {
            state["bannerLibrary"]["manual"][0]["gameVersion"] = version.clone();
            assert_eq!(
                validate_state(state.clone()).unwrap()["bannerLibrary"]["manual"][0]["gameVersion"],
                version
            );
        }
        for version in [json!(6), json!(""), json!("v".repeat(81))] {
            state["bannerLibrary"]["manual"][0]["gameVersion"] = version;
            assert!(validate_state(state.clone()).is_err());
        }
    }
    #[test]
    fn rebuilds_known_fields_and_keeps_long_ids() {
        let mut value = sample();
        value["authkey"] = json!("secret");
        value["accounts"][0]["records"][0]["authkey"] = json!("secret");
        let clean = validate_state(value).unwrap();
        assert_eq!(
            clean["accounts"][0]["records"][0]["id"],
            "9223372036854775807"
        );
        assert!(!serde_json::to_string(&clean).unwrap().contains("secret"));
        assert_eq!(clean["settings"]["appearance"]["scope"], "header");
    }
    #[test]
    fn rejects_bad_dates_zones_and_account_mismatch() {
        for (field, value) in [
            ("time", json!("2025-02-29 00:00:00")),
            ("time", json!("2025-06-30 23:59:60")),
            ("uid", json!("999")),
            ("count", json!("0")),
            ("id", json!(9223372036854775807u64)),
        ] {
            let mut state = sample();
            state["accounts"][0]["records"][0][field] = value;
            assert!(validate_state(state).is_err());
        }
        let mut state = sample();
        state["accounts"][0]["timezone"] = json!(-13);
        assert!(validate_state(state).is_err());
    }
    #[tokio::test]
    async fn appearance_intro_survives_atomic_save_reload() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        let mut state = sample();
        assert!(validate_state(state.clone()).unwrap()["settings"]
            .get("appearanceIntroSeen")
            .is_none());
        for seen in [false, true] {
            state["settings"]["appearanceIntroSeen"] = json!(seen);
            store.save(state.clone()).await.unwrap();
            assert_eq!(
                store.load().await.unwrap().unwrap()["settings"]["appearanceIntroSeen"],
                seen
            );
        }
        state["settings"]["appearanceIntroSeen"] = json!("false");
        assert!(store.save(state).await.is_err());
        assert_eq!(
            store.load().await.unwrap().unwrap()["settings"]["appearanceIntroSeen"],
            true
        );
    }
    #[tokio::test]
    async fn account_names_survive_atomic_save_reload_and_clear() {
        let mut state = sample();
        state["settings"]["accountNames"] = json!({"genshin:100000001":"旅行者","starrail:100000001":"开拓者","starrail:100000002":"另一个账号"});
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        store.save(state.clone()).await.unwrap();
        let loaded = store.load().await.unwrap().unwrap();
        assert_eq!(
            loaded["settings"]["accountNames"],
            state["settings"]["accountNames"]
        );
        assert_eq!(loaded["accounts"], state["accounts"]);
        state["settings"]["accountNames"]
            .as_object_mut()
            .unwrap()
            .remove("starrail:100000001");
        store.save(state.clone()).await.unwrap();
        assert_eq!(
            store.load().await.unwrap().unwrap()["settings"]["accountNames"],
            state["settings"]["accountNames"]
        );
        assert_eq!(
            read_state(&dir.path().join("state.backup.json")).unwrap()["settings"]["accountNames"],
            loaded["settings"]["accountNames"]
        );
        assert!(validate_state(sample()).unwrap()["settings"]
            .get("accountNames")
            .is_none());
    }
    #[test]
    fn rejects_invalid_account_name_settings() {
        for names in [
            json!(null),
            json!([]),
            json!({"other:123":"错误游戏"}),
            json!({"genshin:abc":"错误UID"}),
            json!({"genshin:123":123}),
            json!({"starrail:123":"字".repeat(81)}),
        ] {
            let mut state = sample();
            state["settings"]["accountNames"] = names;
            assert!(validate_state(state).is_err());
        }
    }
    #[tokio::test]
    async fn theme_profiles_survive_atomic_save_and_reload() {
        let mut state = sample();
        state["settings"]["appearanceTheme"] = json!("sakura");
        state["settings"]["appearanceProfiles"] = json!({
            "canvas":{"backgroundOpacity":21.0,"appearance":{"scope":"side","palette":"rose","panelOpacity":31.0,"cardOpacity":41.0,"blur":5.0,"positionX":61.0,"positionY":71.0}},
            "sakura":{"backgroundOpacity":23.0,"appearance":{"scope":"records","palette":"violet","panelOpacity":33.0,"cardOpacity":43.0,"blur":7.0,"positionX":63.0,"positionY":73.0}}
        });
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        store.save(state.clone()).await.unwrap();
        let loaded = store.load().await.unwrap().unwrap();
        assert_eq!(loaded["settings"]["appearanceTheme"], "sakura");
        assert_eq!(
            loaded["settings"]["appearanceProfiles"],
            state["settings"]["appearanceProfiles"]
        );
        assert_eq!(loaded["accounts"], state["accounts"]);
        assert_eq!(validate_state(loaded.clone()).unwrap(), loaded);
    }
    #[test]
    fn normalizes_theme_profiles_and_drops_unknown_fields() {
        let mut state = sample();
        state["settings"]["appearanceTheme"] = json!("unknown");
        state["settings"]["appearanceProfiles"] = json!({
            "sakura":{"backgroundOpacity":-8,"appearance":{"blur":900,"panelOpacity":"42","authkey":"secret"},"authkey":"secret"},
            "glass":{"backgroundOpacity":null,"appearance":null},"banner":[],"unknown":{"authkey":"secret"}
        });
        let clean = validate_state(state).unwrap();
        assert!(clean["settings"].get("appearanceTheme").is_none());
        let profiles = &clean["settings"]["appearanceProfiles"];
        assert_eq!(profiles.as_object().unwrap().len(), 2);
        assert_eq!(profiles["sakura"]["backgroundOpacity"], 0.0);
        assert_eq!(profiles["sakura"]["appearance"]["blur"], 20.0);
        assert_eq!(profiles["sakura"]["appearance"]["panelOpacity"], 64);
        assert_eq!(profiles["glass"]["backgroundOpacity"], 65.0);
        assert!(!serde_json::to_string(&clean).unwrap().contains("secret"));
    }
    #[tokio::test]
    async fn shared_version_one_fixture_roundtrips_without_losing_business_data() {
        let original: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/storage-v1.json")).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        store.save(original.clone()).await.unwrap();
        let loaded = store.load().await.unwrap().unwrap();
        for key in [
            "accounts",
            "bannerLibrary",
            "calibrationBackup",
            "updatedAt",
        ] {
            assert_eq!(loaded[key], original[key]);
        }
        assert_eq!(loaded["settings"]["background"], "builtin:castorice");
        assert_eq!(
            loaded["settings"]["avatarOverrides"],
            original["settings"]["avatarOverrides"]
        );
        assert_eq!(validate_state(loaded.clone()).unwrap(), loaded);
    }
    #[test]
    fn rejects_credentials_in_known_urls() {
        let mut state = sample();
        state["settings"]["background"] = json!("https://example.com/image?%61uthkey=secret");
        assert!(validate_state(state).is_err());
    }
    #[tokio::test]
    async fn public_v1_rows_preserve_manual_revisions_records_and_undo_on_disk() {
        let mut original: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/storage-v1.json")).unwrap();
        original["bannerLibrary"]["network"] = serde_json::from_str(include_str!(
            "../../tests/fixtures/public-banner-history.json"
        ))
        .unwrap();
        let mut revision = original["bannerLibrary"]["network"][0].clone();
        revision["source"] = json!("manual");
        revision["enabled"] = json!(false);
        original["bannerLibrary"]["manual"]
            .as_array_mut()
            .unwrap()
            .push(revision);
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        store.save(original.clone()).await.unwrap();
        let loaded = store.load().await.unwrap().unwrap();
        for key in ["accounts", "bannerLibrary", "calibrationBackup"] {
            assert_eq!(loaded[key], original[key]);
        }
        store.save(loaded.clone()).await.unwrap();
        assert_eq!(
            read_state(&dir.path().join("state.backup.json")).unwrap(),
            loaded
        );
    }
    #[test]
    fn preserves_auto_evidence_and_undo_snapshot() {
        let evidence = json!({"status":"up","reason":"卡池完整","bannerId":"test","bannerName":"合成卡池","sourceUrl":"https://example.com/banner","checkedAt":"2026-10-13T00:00:00Z","signature":"合成证据"});
        let mut state = sample();
        state["accounts"][0]["records"][0]["autoUp"] = evidence.clone();
        state["calibrationBackup"] = json!({"createdAt":"2026-10-13T00:00:00Z","entries":[{"key":"starrail:100000001:9223372036854775807","after":evidence}]});
        let clean = validate_state(state.clone()).unwrap();
        assert_eq!(clean["calibrationBackup"], state["calibrationBackup"]);
        assert_eq!(
            clean["accounts"][0]["records"][0]["autoUp"],
            state["accounts"][0]["records"][0]["autoUp"]
        );
    }
    #[tokio::test]
    async fn serial_saves_back_up_previous_state() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        store.save(sample()).await.unwrap();
        let mut a = sample();
        a["settings"]["appName"] = json!("并发甲");
        let mut b = sample();
        b["settings"]["appName"] = json!("并发乙");
        let (a, b) = tokio::join!(store.save(a), store.save(b));
        a.unwrap();
        b.unwrap();
        store.flush().await.unwrap();
        assert_eq!(
            read_state(&dir.path().join("state.json")).unwrap()["settings"]["appName"],
            "并发乙"
        );
        assert_eq!(
            read_state(&dir.path().join("state.backup.json")).unwrap()["settings"]["appName"],
            "并发甲"
        );
    }
    #[tokio::test]
    async fn recovers_backup_and_preserves_damage() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("state.json"), b"broken").unwrap();
        atomic_write(
            &dir.path().join("state.backup.json"),
            &serde_json::to_vec(&sample()).unwrap(),
        )
        .unwrap();
        let store = Store::new(dir.path().into());
        assert!(store.load().await.unwrap().is_some());
        assert!(read_state(&dir.path().join("state.json")).is_ok());
        assert!(fs::read_dir(dir.path()).unwrap().any(|e| e
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with("state.corrupt-")));
    }
    #[tokio::test]
    async fn restores_unknown_rank_from_a_saved_backup() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        let mut state = sample();
        state["accounts"][0]["records"][0]["rank"] = Value::Null;
        store.save(state.clone()).await.unwrap();
        let mut next = state;
        next["settings"]["appName"] = json!("After backup");
        store.save(next).await.unwrap();

        fs::write(dir.path().join("state.json"), b"broken").unwrap();
        let restarted = Store::new(dir.path().into());
        let restored = restarted.load().await.unwrap().unwrap();
        let row = &restored["accounts"][0]["records"][0];
        assert_eq!(row["id"], "9223372036854775807");
        assert_eq!(row.get("rank"), Some(&Value::Null));
        assert_eq!(
            read_state(&dir.path().join("state.json")).unwrap(),
            restored
        );
    }
    #[tokio::test]
    async fn double_damage_blocks_overwrite_even_without_load() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("state.json"), b"broken main").unwrap();
        fs::write(dir.path().join("state.backup.json"), b"broken backup").unwrap();
        let store = Store::new(dir.path().into());
        assert!(store.save(sample()).await.is_err());
        assert!(store.flush().await.is_err());
        assert_eq!(
            fs::read(dir.path().join("state.json")).unwrap(),
            b"broken main"
        );
    }
    #[tokio::test]
    async fn read_only_load_failure_allows_exit_but_never_overwrites_damage() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("state.json"), b"broken main").unwrap();
        fs::write(dir.path().join("state.backup.json"), b"broken backup").unwrap();
        let store = Store::new(dir.path().into());
        assert!(store.load().await.is_err());
        store.flush().await.unwrap();
        assert_eq!(
            fs::read(dir.path().join("state.json")).unwrap(),
            b"broken main"
        );
        assert_eq!(
            fs::read(dir.path().join("state.backup.json")).unwrap(),
            b"broken backup"
        );
        // Once an actual save request fails, shutdown must report that failure.
        assert!(store.save(sample()).await.is_err());
        assert!(store.flush().await.is_err());
        assert_eq!(
            fs::read(dir.path().join("state.json")).unwrap(),
            b"broken main"
        );
    }
    #[tokio::test]
    async fn failed_save_survives_reload_until_a_successful_save() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        store.save(sample()).await.unwrap();
        let mut invalid = sample();
        invalid["version"] = json!(2);
        assert!(store.save(invalid).await.is_err());
        assert!(store.flush().await.is_err());
        assert!(store.load().await.unwrap().is_some());
        assert!(store.flush().await.is_err());
        store.save(sample()).await.unwrap();
        store.flush().await.unwrap();
    }
    #[cfg(windows)]
    #[tokio::test]
    async fn failed_io_save_is_not_cleared_by_recovering_the_read() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        store.save(sample()).await.unwrap();
        let locked = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(dir.path().join("state.json"))
            .unwrap();
        assert!(store.save(sample()).await.is_err());
        drop(locked);
        assert!(store.load().await.unwrap().is_some());
        assert!(store.flush().await.is_err());
        store.save(sample()).await.unwrap();
        store.flush().await.unwrap();
    }
    #[test]
    fn atomic_write_replaces_existing_file_in_unicode_path() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("中文 空格").join("state.json");
        atomic_write(&path, b"old").unwrap();
        atomic_write(&path, b"new").unwrap();
        assert_eq!(fs::read(path).unwrap(), b"new");
    }
    #[tokio::test]
    async fn full_banner_metadata_and_group_revision_survive_atomic_save_and_reload() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::new(directory.path().to_path_buf());
        let mut state: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/storage-v1.json")).unwrap();
        let data: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/banner-data-v1.json")).unwrap();
        let mut row = json!({"id":"v1:gi-000042:cn_official","game":"genshin","name":"合成完整卡池","gameVersion":"月之一","gachaType":"400","gachaId":"","region":"cn_official","timezone":8,"start":"2026-10-01 10:00:00","end":"2026-10-21 17:59:59","precision":"exact","complete":true,"enabled":true,"up5":[{"id":"10000022","name":"合成五星"}],"source":"manual","sourceUrl":"https://example.com/evidence","updatedAt":"2026-10-16T18:00:00+08:00","notes":"合成元数据往返"});
        row["publicData"] = data["banners"][0].clone();
        row["revisionOf"] = json!("v1:gi-000042");
        state["bannerLibrary"]["manual"] = json!([row]);
        store.save(state.clone()).await.unwrap();
        store.save(state.clone()).await.unwrap();
        let loaded = store.load().await.unwrap().unwrap();
        assert_eq!(loaded["bannerLibrary"], state["bannerLibrary"]);
        let mut invalid = state.clone();
        invalid["bannerLibrary"]["manual"][0]["publicData"]["regions"][0]["endAt"] = Value::Null;
        assert!(store.save(invalid).await.is_err());
        assert_eq!(
            store.load().await.unwrap().unwrap()["bannerLibrary"],
            state["bannerLibrary"]
        );
    }

    #[tokio::test]
    async fn complete_manifest_survives_atomic_reload_and_invalid_updates_keep_previous_state() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::new(directory.path().to_path_buf());
        let mut state: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/storage-v1.json")).unwrap();
        let hash = "a".repeat(64);
        let manifest = json!({"schemaVersion":1,"generatedAt":"2026-10-16T18:00:00+08:00","games":{"starrail":{"path":"starrail.json","sha256":hash,"bannerCount":1}}});
        state["bannerLibrary"]["publicCache"] = json!({"starrail":{"manifestUrl":"https://example.com/public/v1/manifest.json","sha256":hash,"manifest":manifest}});
        store.save(state.clone()).await.unwrap();
        let loaded = store.load().await.unwrap().unwrap();
        assert_eq!(loaded["bannerLibrary"], state["bannerLibrary"]);
        for field in ["generatedAt", "schemaVersion"] {
            let mut invalid = state.clone();
            invalid["bannerLibrary"]["publicCache"]["starrail"]["manifest"][field] =
                json!("invalid");
            assert!(store.save(invalid).await.is_err());
        }
        let mut invalid = state.clone();
        invalid["bannerLibrary"]["publicCache"]["starrail"]["manifest"]["games"]["starrail"]
            ["sha256"] = json!("b".repeat(64));
        assert!(store.save(invalid).await.is_err());
        assert_eq!(
            store.load().await.unwrap().unwrap()["bannerLibrary"],
            state["bannerLibrary"]
        );
    }
}
