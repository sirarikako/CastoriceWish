//! 官方记录同步。授权只驻留内存，错误与进度不包含链接或服务器正文。
use regex::Regex;
use reqwest::{Client, StatusCode};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
    time::{Duration, SystemTime},
};
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncSeekExt},
};
use tokio_util::sync::CancellationToken;
use url::Url;

const CANCELLED: &str = "同步已取消，原有记录已保留。";
const MAX_PAGE_BYTES: usize = 2 * 1024 * 1024;
const GENSHIN_BANNERS: [&str; 6] = ["301", "400", "302", "500", "200", "100"];
const STARRAIL_BANNERS: [&str; 6] = ["11", "12", "21", "22", "1", "2"];
const PARAMS: [&str; 10] = [
    "authkey",
    "authkey_ver",
    "sign_type",
    "auth_appid",
    "init_type",
    "lang",
    "region",
    "game_biz",
    "gacha_id",
    "timestamp",
];
pub type Progress = Arc<dyn Fn(String) + Send + Sync>;

#[derive(Clone)]
struct Authorization {
    endpoint: String,
    params: BTreeMap<String, String>,
}

fn valid_game(game: &str) -> Result<(), String> {
    if matches!(game, "genshin" | "starrail") {
        Ok(())
    } else {
        Err("游戏类型无效。".into())
    }
}

fn check_cancel(cancel: &CancellationToken) -> Result<(), String> {
    if cancel.is_cancelled() {
        Err(CANCELLED.into())
    } else {
        Ok(())
    }
}

async fn pause(duration: Duration, cancel: &CancellationToken) -> Result<(), String> {
    tokio::select! { biased; _ = cancel.cancelled() => Err(CANCELLED.into()), _ = tokio::time::sleep(duration) => Ok(()) }
}

fn auth_url(input: &str, game: &str) -> Result<Authorization, String> {
    valid_game(game)?;
    if input.len() > 24000 || input.is_empty() || input.chars().any(|c| c.is_control()) {
        return Err("记录链接格式不正确。".into());
    }
    let clean = input.trim().replace("&amp;", "&");
    static KEY_RE: OnceLock<Result<Regex, regex::Error>> = OnceLock::new();
    let re = KEY_RE
        .get_or_init(|| Regex::new(r"(?i)([?&]authkey=)([^&#]+)"))
        .as_ref()
        .map_err(|_| "无法初始化官方链接解析。".to_string())?;
    // URLSearchParams 将原始 '+' 解成空格；百分号编码和原始 '+' 混用也须保留。
    let fixed = re.replace(&clean, |caps: &regex::Captures<'_>| {
        let value = &caps[2];
        let encoded = if value.contains('%') {
            value.replace('+', "%2B")
        } else {
            url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
        };
        format!("{}{}", &caps[1], encoded)
    });
    let url = Url::parse(&fixed).map_err(|_| "记录链接格式不正确。".to_string())?;
    let host = url.host_str().unwrap_or("");
    let cn: &[&str] = if game == "genshin" {
        &[
            "public-operation-hk4e.mihoyo.com",
            "hk4e-api.mihoyo.com",
            "webstatic.mihoyo.com",
        ]
    } else {
        &[
            "public-operation-hkrpg.mihoyo.com",
            "api-takumi.mihoyo.com",
            "hkrpg-api.mihoyo.com",
            "webstatic.mihoyo.com",
        ]
    };
    let global: &[&str] = if game == "genshin" {
        &[
            "public-operation-hk4e-sg.hoyoverse.com",
            "hk4e-api-os.hoyoverse.com",
            "hk4e-api-os.mihoyo.com",
            "webstatic-sea.mihoyo.com",
            "webstatic-sea.hoyoverse.com",
            "webstatic.hoyoverse.com",
        ]
    } else {
        &[
            "public-operation-hkrpg-sg.hoyoverse.com",
            "api-os-takumi.mihoyo.com",
            "api-os-takumi.hoyoverse.com",
            "hkrpg-api-os.hoyoverse.com",
            "webstatic-sea.mihoyo.com",
            "webstatic-sea.hoyoverse.com",
            "webstatic.hoyoverse.com",
        ]
    };
    let international = global.contains(&host);
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some_and(|port| port != 443)
        || (!international && !cn.contains(&host))
    {
        return Err("仅支持该游戏的官方 HTTPS 抽卡记录链接。".into());
    }
    let all: BTreeMap<String, String> = url.query_pairs().into_owned().collect();
    if !all
        .get("authkey")
        .is_some_and(|key| !key.is_empty() && key.len() <= 16000)
    {
        return Err("链接缺少有效授权，请在游戏内重新打开抽卡历史。".into());
    }
    if let Some(biz) = all.get("game_biz") {
        let accepted = if game == "genshin" {
            ["hk4e_cn", "hk4e_global"]
        } else {
            ["hkrpg_cn", "hkrpg_global"]
        };
        if !accepted.contains(&biz.as_str()) {
            return Err("记录链接与所选游戏不匹配。".into());
        }
    }
    let mut params: BTreeMap<String, String> = all
        .into_iter()
        .filter(|(k, _)| PARAMS.contains(&k.as_str()))
        .collect();
    for (key, default) in [("authkey_ver", "1"), ("sign_type", "2")] {
        if !params.get(key).is_some_and(|v| !v.is_empty()) {
            params.insert(key.into(), default.into());
        }
    }
    params.insert("auth_appid".into(), "webview_gacha".into());
    params.insert("lang".into(), "zh-cn".into());
    let endpoint = if game == "genshin" {
        format!(
            "https://{}/gacha_info/api/",
            if international {
                "public-operation-hk4e-sg.hoyoverse.com"
            } else {
                "public-operation-hk4e.mihoyo.com"
            }
        )
    } else {
        format!(
            "https://{}/common/hkrpg_gacha_record/api/",
            if international {
                "public-operation-hkrpg-sg.hoyoverse.com"
            } else {
                "public-operation-hkrpg.mihoyo.com"
            }
        )
    };
    Ok(Authorization { endpoint, params })
}

fn extract_urls(text: &str, game: &str) -> Vec<String> {
    static URL_RE: OnceLock<Result<Regex, regex::Error>> = OnceLock::new();
    static BIZ_RE: OnceLock<Result<Regex, regex::Error>> = OnceLock::new();
    // 上限通过运行时判断；巨大的有界重复会扩展成超出 Regex 编译上限的自动机。
    let Ok(url_re) = URL_RE
        .get_or_init(|| Regex::new(r#"https://[^\s\x00-\x1f"'<>]+"#))
        .as_ref()
    else {
        return vec![];
    };
    let Ok(biz_re) = BIZ_RE
        .get_or_init(|| Regex::new(r"&game_biz=(?:hk4e|hkrpg)_(?:cn|global)"))
        .as_ref()
    else {
        return vec![];
    };
    let normalized = text.replace(r"\/", "/").replace("&amp;", "&");
    url_re
        .find_iter(&normalized)
        .filter_map(|m| {
            let mut candidate = m.as_str();
            if let Some(biz) = biz_re.find(candidate) {
                candidate = &candidate[..biz.end()];
            }
            if candidate.len() < 19 || candidate.len() > 24000 {
                return None;
            }
            auth_url(candidate, game)
                .ok()
                .map(|_| candidate.to_string())
        })
        .collect()
}

fn installation_paths(text: &str, game: &str) -> Vec<PathBuf> {
    let names = if game == "genshin" {
        "(?:YuanShen_Data|GenshinImpact_Data)"
    } else {
        "StarRail_Data"
    };
    let Ok(re) = Regex::new(&format!(r#"[A-Za-z]:[\\/][^\r\n\x00"<>|]*?{names}"#)) else {
        return vec![];
    };
    re.find_iter(text)
        .map(|m| PathBuf::from(m.as_str().replace('/', "\\")))
        .collect()
}

fn default_logs(home: &Path, game: &str) -> Vec<PathBuf> {
    let vendors: &[(&str, &str)] = if game == "genshin" {
        &[
            ("miHoYo", "原神"),
            ("miHoYo", "Genshin Impact"),
            ("Cognosphere", "Genshin Impact"),
        ]
    } else {
        &[("miHoYo", "崩坏：星穹铁道"), ("Cognosphere", "Star Rail")]
    };
    vendors
        .iter()
        .flat_map(|(vendor, title)| {
            ["output_log.txt", "Player.log", "Player-prev.log"].map(|name| {
                home.join("AppData")
                    .join("LocalLow")
                    .join(vendor)
                    .join(title)
                    .join(name)
            })
        })
        .collect()
}

fn cache_roots(path: &Path, game: &str) -> Vec<PathBuf> {
    if path.as_os_str().is_empty() {
        return vec![];
    }
    let base = if path
        .extension()
        .is_some_and(|v| v.to_string_lossy().eq_ignore_ascii_case("exe"))
    {
        path.parent().unwrap_or(path)
    } else {
        path
    };
    let names: &[&str] = if game == "genshin" {
        &["YuanShen_Data", "GenshinImpact_Data"]
    } else {
        &["StarRail_Data"]
    };
    let mut roots = vec![if base
        .file_name()
        .is_some_and(|v| v.to_string_lossy().eq_ignore_ascii_case("webCaches"))
    {
        base.to_path_buf()
    } else {
        base.join("webCaches")
    }];
    // 日志中通常直接出现 *_Data，不要再追加一个 *_Data。
    if names
        .iter()
        .any(|n| base.file_name().is_some_and(|v| v == *n))
    {
        roots.push(base.join("webCaches"));
    }
    for parent in [
        base.to_path_buf(),
        base.join("Games"),
        base.join("Genshin Impact game"),
    ] {
        roots.extend(names.iter().map(|name| parent.join(name).join("webCaches")));
    }
    let mut seen = HashSet::new();
    roots.retain(|p| seen.insert(p.clone()));
    roots
}

async fn read_tail(path: &Path, bytes: u64, cancel: &CancellationToken) -> Result<Vec<u8>, String> {
    check_cancel(cancel)?;
    let meta = fs::symlink_metadata(path)
        .await
        .map_err(|_| "无法读取游戏日志。".to_string())?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Ok(vec![]);
    }
    let amount = meta.len().min(bytes);
    let mut file = fs::File::open(path)
        .await
        .map_err(|_| "无法读取游戏日志。".to_string())?;
    tokio::select! { biased; _ = cancel.cancelled() => return Err(CANCELLED.into()), result = file.seek(std::io::SeekFrom::Start(meta.len() - amount)) => { result.map_err(|_| "无法读取游戏日志。".to_string())?; } }
    let mut result = Vec::with_capacity(amount as usize);
    let mut buffer = vec![0; 1024 * 1024];
    while result.len() < amount as usize {
        let limit = buffer.len().min(amount as usize - result.len());
        let n = tokio::select! { biased; _ = cancel.cancelled() => return Err(CANCELLED.into()), value = file.read(&mut buffer[..limit]) => value.map_err(|_| "无法读取游戏日志。".to_string())? };
        if n == 0 {
            break;
        }
        result.extend_from_slice(&buffer[..n]);
    }
    Ok(result)
}

async fn existing(
    paths: Vec<PathBuf>,
    cancel: &CancellationToken,
) -> Result<Vec<(PathBuf, SystemTime)>, String> {
    let mut result = vec![];
    let mut seen = HashSet::new();
    for path in paths {
        check_cancel(cancel)?;
        if !seen.insert(path.clone()) {
            continue;
        }
        if let Ok(meta) = fs::symlink_metadata(&path).await {
            if meta.is_file() && !meta.file_type().is_symlink() {
                result.push((path, meta.modified().unwrap_or(SystemTime::UNIX_EPOCH)));
            }
        }
    }
    result.sort_by_key(|(_, time)| std::cmp::Reverse(*time));
    Ok(result)
}

async fn cache_files(
    roots: Vec<PathBuf>,
    cancel: &CancellationToken,
) -> Result<Vec<(PathBuf, SystemTime)>, String> {
    static CACHE_RE: OnceLock<Result<Regex, regex::Error>> = OnceLock::new();
    let names = CACHE_RE
        .get_or_init(|| Regex::new(r"(?i)^(?:data_[0-9]+|[a-f0-9]{8,}_?[0-9]*)$"))
        .as_ref()
        .map_err(|_| "无法初始化游戏缓存扫描。".to_string())?;
    let mut stack: Vec<_> = roots.into_iter().rev().map(|p| (p, 0usize)).collect();
    let mut visited = HashSet::new();
    let mut result = vec![];
    while let Some((directory, depth)) = stack.pop() {
        check_cancel(cancel)?;
        if depth > 6 || visited.len() >= 600 || result.len() >= 100 {
            continue;
        }
        if !visited.insert(directory.clone()) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&directory).await else {
            continue;
        };
        if !meta.is_dir() || meta.file_type().is_symlink() {
            continue;
        }
        let Ok(mut entries) = fs::read_dir(&directory).await else {
            continue;
        };
        for _ in 0..600 {
            check_cancel(cancel)?;
            let Ok(Some(entry)) = entries.next_entry().await else {
                break;
            };
            let Ok(kind) = entry.file_type().await else {
                continue;
            };
            if kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                if stack.len() + visited.len() < 600 {
                    stack.push((entry.path(), depth + 1));
                }
            } else if kind.is_file() && names.is_match(&entry.file_name().to_string_lossy()) {
                if let Ok(meta) = entry.metadata().await {
                    result.push((
                        entry.path(),
                        meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                    ));
                }
            }
            if result.len() >= 100 {
                break;
            }
        }
    }
    result.sort_by_key(|(_, time)| std::cmp::Reverse(*time));
    Ok(result)
}

async fn scan_cache(
    path: &Path,
    game: &str,
    remaining: u64,
    cancel: &CancellationToken,
) -> Result<(Option<String>, u64), String> {
    check_cancel(cancel)?;
    let Ok(meta) = fs::symlink_metadata(path).await else {
        return Ok((None, 0));
    };
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Ok((None, 0));
    }
    let limit = meta.len().min(remaining).min(96 * 1024 * 1024);
    let mut file = fs::File::open(path)
        .await
        .map_err(|_| "无法读取游戏缓存。".to_string())?;
    file.seek(std::io::SeekFrom::Start(meta.len() - limit))
        .await
        .map_err(|_| "无法读取游戏缓存。".to_string())?;
    let mut carry = String::new();
    let mut latest = None;
    let mut used = 0u64;
    let mut buffer = vec![0u8; 1024 * 1024];
    while used < limit {
        let amount = buffer.len().min((limit - used) as usize);
        let n = tokio::select! { biased; _ = cancel.cancelled() => return Err(CANCELLED.into()), value = file.read(&mut buffer[..amount]) => value.map_err(|_| "无法读取游戏缓存。".to_string())? };
        if n == 0 {
            break;
        }
        // 缓存按 Latin-1 扫描避免二进制中的无效 UTF-8 打断授权字符串。
        let mut text = carry;
        text.extend(buffer[..n].iter().map(|byte| char::from(*byte)));
        check_cancel(cancel)?;
        if let Some(found) = extract_urls(&text, game).last() {
            latest = Some(found.clone());
        }
        let start = text
            .char_indices()
            .rev()
            .nth(23999)
            .map(|(i, _)| i)
            .unwrap_or(0);
        carry = text[start..].to_string();
        used += n as u64;
    }
    Ok((latest, used))
}

async fn discover_url(
    game: &str,
    options: &Value,
    home: &Path,
    cancel: &CancellationToken,
    progress: &Progress,
) -> Result<(String, &'static str), String> {
    let mut logs = default_logs(home, game);
    if let Some(path) = options
        .get("logPath")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        let path = PathBuf::from(path);
        if fs::symlink_metadata(&path)
            .await
            .is_ok_and(|m| m.is_dir() && !m.file_type().is_symlink())
        {
            logs.splice(
                0..0,
                ["Player.log", "Player-prev.log", "output_log.txt"].map(|name| path.join(name)),
            );
        } else {
            logs.insert(0, path);
        }
    }
    let mut roots = cache_roots(
        Path::new(
            options
                .get("gamePath")
                .and_then(Value::as_str)
                .unwrap_or(""),
        ),
        game,
    );
    progress("正在查找游戏日志和抽卡历史缓存…".into());
    for (filename, _) in existing(logs, cancel).await? {
        match read_tail(&filename, 16 * 1024 * 1024, cancel).await {
            Ok(bytes) => {
                let text = String::from_utf8_lossy(&bytes);
                check_cancel(cancel)?;
                if let Some(found) = extract_urls(&text, game).last() {
                    return Ok((found.clone(), "游戏日志"));
                }
                for directory in installation_paths(&text, game) {
                    roots.extend(cache_roots(&directory, game));
                }
            }
            Err(_) if cancel.is_cancelled() => return Err(CANCELLED.into()),
            Err(_) => {}
        }
    }
    let mut remaining = 384 * 1024 * 1024;
    for (filename, _) in cache_files(roots, cancel).await? {
        if remaining == 0 {
            break;
        }
        match scan_cache(&filename, game, remaining, cancel).await {
            Ok((url, used)) => {
                remaining = remaining.saturating_sub(used);
                if let Some(url) = url {
                    return Ok((url, "游戏抽卡历史缓存"));
                }
            }
            Err(_) if cancel.is_cancelled() => return Err(CANCELLED.into()),
            Err(_) => {}
        }
    }
    check_cancel(cancel)?;
    Err("未找到抽卡记录链接。请先在游戏内打开抽卡历史页面，再设置正确的游戏目录或日志路径并重试，也可粘贴官方记录链接。".into())
}

async fn response_body(
    mut response: reqwest::Response,
    cancel: &CancellationToken,
) -> Result<Value, String> {
    if response
        .content_length()
        .is_some_and(|n| n > MAX_PAGE_BYTES as u64)
    {
        return Err("官方接口响应过大。".into());
    }
    let mut bytes = Vec::new();
    loop {
        let chunk = tokio::select! { biased; _ = cancel.cancelled() => return Err(CANCELLED.into()), result = response.chunk() => result.map_err(|_| "连接官方抽卡接口失败，请检查网络后重试。".to_string())? };
        let Some(chunk) = chunk else {
            break;
        };
        if bytes.len() + chunk.len() > MAX_PAGE_BYTES {
            return Err("官方接口响应过大。".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| "官方接口返回的格式不正确。".into())
}

async fn request_page(
    client: &Client,
    url: Url,
    cancel: &CancellationToken,
    retry_delay: Duration,
) -> Result<Value, String> {
    for attempt in 0..3u32 {
        check_cancel(cancel)?;
        let response = tokio::select! { biased; _ = cancel.cancelled() => return Err(CANCELLED.into()), response = client.get(url.clone()).header("Accept", "application/json").send() => response };
        match response {
            Err(_) => {
                if attempt == 2 {
                    return Err("连接官方抽卡接口失败，请检查网络后重试。".into());
                }
            }
            Ok(response) => {
                let status = response.status();
                if !status.is_success() {
                    if !(status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error())
                        || attempt == 2
                    {
                        return Err(format!("官方接口暂时不可用（HTTP {}）。", status.as_u16()));
                    }
                } else {
                    let body = match response_body(response, cancel).await {
                        Ok(body) => body,
                        Err(error) if error.contains("连接官方抽卡接口失败") && attempt < 2 =>
                        {
                            pause(retry_delay * (attempt + 1), cancel).await?;
                            continue;
                        }
                        Err(error) => return Err(error),
                    };
                    let code = body.get("retcode").and_then(Value::as_i64);
                    if code == Some(0) {
                        let data = body
                            .get("data")
                            .filter(|d| d.get("list").is_some_and(Value::is_array))
                            .ok_or_else(|| "官方接口缺少抽卡列表。".to_string())?;
                        return Ok(data.clone());
                    }
                    let message = body
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_lowercase();
                    if matches!(code, Some(-101 | -100 | -110))
                        || ["authkey", "expired", "timeout"]
                            .iter()
                            .any(|word| message.contains(word))
                    {
                        return Err("抽卡授权已失效，请在游戏内重新打开抽卡历史页面后同步。".into());
                    }
                    let frequent = ["too many", "frequency", "频繁", "稍后"]
                        .iter()
                        .any(|word| message.contains(word));
                    if !frequent || attempt == 2 {
                        return Err(format!(
                            "官方接口未能读取记录（错误码 {}）。",
                            code.map(|v| v.to_string()).unwrap_or_else(|| "未知".into())
                        ));
                    }
                }
            }
        }
        pause(retry_delay * (attempt + 1), cancel).await?;
    }
    Err("连接官方抽卡接口失败，请检查网络后重试。".into())
}

fn field_string(row: &Value, name: &str) -> String {
    match row.get(name) {
        Some(Value::String(v)) => v.clone(),
        Some(Value::Number(v)) => v.to_string(),
        _ => String::new(),
    }
}

fn digits(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit())
}

fn normalize_row(
    row: &Value,
    banner: &str,
    auth: &Authorization,
    data: &Value,
) -> Result<(String, String, Value), String> {
    let id = row.get("id").and_then(Value::as_str).unwrap_or("");
    let uid = field_string(row, "uid");
    let rank = field_string(row, "rank_type");
    if !row.is_object() || !digits(id) || !digits(&uid) || !matches!(rank.as_str(), "3" | "4" | "5")
    {
        return Err("官方接口返回了无效抽卡记录，已停止同步。".into());
    }
    let mut record = Map::new();
    for name in ["item_id", "name", "item_type", "time"] {
        record.insert(name.into(), Value::String(field_string(row, name)));
    }
    record.insert("id".into(), id.into());
    record.insert("uid".into(), uid.clone().into());
    record.insert("rank_type".into(), rank.into());
    record.insert(
        "gacha_type".into(),
        match field_string(row, "gacha_type") {
            s if s.is_empty() => banner.into(),
            s => s.into(),
        },
    );
    record.insert(
        "count".into(),
        match field_string(row, "count") {
            s if s.is_empty() => "1".into(),
            s => s.into(),
        },
    );
    record.insert("lang".into(), "zh-cn".into());
    if let Some(zone) = data.get("region_time_zone") {
        record.insert("region_time_zone".into(), zone.clone());
    }
    let gacha_id = field_string(row, "gacha_id");
    if !gacha_id.is_empty() {
        record.insert("gacha_id".into(), gacha_id.into());
    } else if auth.params.get("init_type").is_some_and(|s| s == banner) {
        if let Some(id) = auth.params.get("gacha_id").filter(|s| !s.is_empty()) {
            record.insert("gacha_id".into(), id.clone().into());
        }
    }
    Ok((id.to_string(), uid, Value::Object(record)))
}

fn banner_name(banner: &str) -> &str {
    match banner {
        "301" | "11" => "角色活动",
        "400" => "角色活动 II",
        "302" => "武器活动",
        "500" => "集录",
        "200" | "1" => "常驻",
        "100" => "新手",
        "12" => "光锥活动",
        "21" => "角色联动",
        "22" => "光锥联动",
        "2" => "始发",
        _ => "卡池",
    }
}

type Checkpoints = HashMap<String, HashMap<String, String>>;

#[derive(Default)]
struct FetchOptions {
    checkpoints: Checkpoints,
    page_delay: Duration,
    retry_delay: Duration,
}

async fn fetch_records(
    game: &str,
    auth: Authorization,
    client: &Client,
    cancel: &CancellationToken,
    progress: &Progress,
    options: FetchOptions,
) -> Result<(Vec<Value>, Option<String>), String> {
    let banners = if game == "genshin" {
        &GENSHIN_BANNERS
    } else {
        &STARRAIL_BANNERS
    };
    let mut records = vec![];
    let mut ids: HashMap<String, usize> = HashMap::new();
    let mut account_uid: Option<String> = None;
    for &banner in banners {
        let mut end_id = "0".to_string();
        let mut cursors = HashSet::new();
        for page in 1..=10000 {
            pause(options.page_delay, cancel).await?;
            progress(format!(
                "{} · 正在读取第 {page} 页（已读取 {} 抽）",
                banner_name(banner),
                records.len()
            ));
            let method = if game == "starrail" && matches!(banner, "21" | "22") {
                "getLdGachaLog"
            } else {
                "getGachaLog"
            };
            let mut url = Url::parse(&format!("{}{method}", auth.endpoint))
                .map_err(|_| "记录链接格式不正确。".to_string())?;
            url.query_pairs_mut()
                .extend_pairs(&auth.params)
                .extend_pairs([
                    ("gacha_type", banner),
                    ("page", &page.to_string()),
                    ("size", "20"),
                    ("end_id", &end_id),
                ]);
            let data = request_page(client, url, cancel, options.retry_delay).await?;
            let list = data["list"]
                .as_array()
                .ok_or_else(|| "官方接口缺少抽卡列表。".to_string())?;
            if list.is_empty() {
                break;
            }
            let mut reached_checkpoint = false;
            for row in list {
                check_cancel(cancel)?;
                let (id, uid, record) = normalize_row(row, banner, &auth, &data)?;
                if account_uid.as_ref().is_some_and(|current| current != &uid) {
                    return Err("官方接口账号不一致，已停止同步。".into());
                }
                account_uid = Some(uid.clone());
                reached_checkpoint |= options
                    .checkpoints
                    .get(&uid)
                    .and_then(|pools| pools.get(banner))
                    == Some(&id);
                if reached_checkpoint {
                    continue;
                }
                let key = format!("{uid}:{id}");
                if let Some(index) = ids.get(&key) {
                    // 共享池重复记录沿用旧 Map.set 语义，保留最后一次官方字段。
                    records[*index] = record;
                } else {
                    ids.insert(key, records.len());
                    records.push(record);
                }
            }
            if reached_checkpoint {
                break;
            }
            let cursor = list
                .last()
                .and_then(|r| r.get("id"))
                .and_then(Value::as_str)
                .ok_or_else(|| "官方接口分页格式无效。".to_string())?;
            if cursor == end_id || !cursors.insert(cursor.to_string()) {
                return Err("官方接口分页没有前进，已停止同步，请稍后重试。".into());
            }
            end_id = cursor.to_string();
            if page == 10000 {
                return Err("同步页数超过安全上限，请通过通用格式导入历史数据。".into());
            }
        }
    }
    check_cancel(cancel)?;
    progress(format!(
        "同步完成 · 读取 {} 抽，包含全部星级。",
        records.len()
    ));
    Ok((records, account_uid))
}

async fn sync_game_work(
    game: &str,
    options: Value,
    home: &Path,
    cancel: CancellationToken,
    progress: Progress,
    address: Progress,
) -> Result<Value, String> {
    valid_game(game)?;
    check_cancel(&cancel)?;
    if !options.is_object() {
        return Err("同步参数不正确。".into());
    }
    for name in ["gamePath", "logPath", "url"] {
        if let Some(value) = options.get(name) {
            let maximum = if name == "url" { 24000 } else { 4096 };
            if !value
                .as_str()
                .is_some_and(|s| s.len() <= maximum && !s.contains('\0'))
            {
                return Err("同步参数不正确。".into());
            }
        }
    }
    let mode = options
        .get("mode")
        .map(|value| value.as_str().unwrap_or(""));
    let checkpoints = match mode {
        Some("full") => Checkpoints::new(),
        None | Some("incremental") => options
            .get("checkpoints")
            .map(Checkpoints::deserialize)
            .transpose()
            .map_err(|_| "同步参数不正确。".to_string())?
            .unwrap_or_default(),
        _ => return Err("同步参数不正确。".into()),
    };
    let (raw, source) = if let Some(raw) = options
        .get("url")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        (raw.trim().to_string(), "手动记录链接")
    } else {
        discover_url(game, &options, home, &cancel, &progress).await?
    };
    let auth = auth_url(&raw, game)?;
    check_cancel(&cancel)?;
    // The query URL is transient UI data; keep it separate from progress and logs.
    address(raw);
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|_| "无法初始化网络服务。".to_string())?;
    let (records, uid) = fetch_records(
        game,
        auth,
        &client,
        &cancel,
        &progress,
        FetchOptions {
            checkpoints,
            page_delay: Duration::from_millis(350),
            retry_delay: Duration::from_millis(1200),
        },
    )
    .await?;
    check_cancel(&cancel)?;
    let mut result = json!({ "game": game, "records": records, "source": source });
    if let Some(uid) = uid {
        result["uid"] = uid.into();
    }
    Ok(result)
}

pub async fn sync_game(
    game: &str,
    options: Value,
    home: &Path,
    cancel: CancellationToken,
    progress: Progress,
    address: Progress,
) -> Result<Value, String> {
    // 外层同时覆盖网络文件系统的 metadata/open；取消后不等待 UNC 路径超时。
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(CANCELLED.into()),
        result = sync_game_work(game,options,home,cancel.clone(),progress,address) => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;
    const GI: &str = "https://hk4e-api.mihoyo.com/event/gacha_info/api/getGachaLog?authkey=test%2Bkey%3D&game_biz=hk4e_cn";
    fn progress() -> Progress {
        Arc::new(|_| {})
    }
    #[tokio::test]
    async fn discovered_address_is_transient_and_separate_from_progress() {
        for game in ["genshin", "starrail"] {
            let temp = tempfile::tempdir().unwrap();
            let raw = if game == "genshin" {
                GI.to_string()
            } else {
                GI.replace("hk4e-api.mihoyo.com", "hkrpg-api.mihoyo.com")
                    .replace("hk4e_cn", "hkrpg_cn")
            };
            let log = temp.path().join("Player.log");
            fs::write(&log, format!("open {raw}\n")).await.unwrap();
            let cancel = CancellationToken::new();
            let captured = Arc::new(std::sync::Mutex::new(Vec::new()));
            let output = captured.clone();
            let stop = cancel.clone();
            let messages = Arc::new(std::sync::Mutex::new(Vec::new()));
            let progress_messages = messages.clone();
            let result = sync_game_work(
                game,
                json!({"logPath":log}),
                temp.path(),
                cancel,
                Arc::new(move |text| progress_messages.lock().unwrap().push(text)),
                Arc::new(move |url| {
                    output.lock().unwrap().push(url);
                    stop.cancel();
                }),
            )
            .await;
            assert_eq!(*captured.lock().unwrap(), vec![raw]);
            assert!(result.unwrap_err().contains("取消"));
            assert!(!messages.lock().unwrap().join(" ").contains("authkey"));
        }
    }
    // 仅本模块测试可注入本地 HTTP 地址；公开接口始终重建官方 HTTPS 地址。
    async fn server(respond: Arc<dyn Fn(Url) -> (u16, String) + Send + Sync>) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let respond = respond.clone();
                tokio::spawn(async move {
                    let mut bytes = vec![0; 65536];
                    let n = stream.read(&mut bytes).await.unwrap_or(0);
                    let request = String::from_utf8_lossy(&bytes[..n]);
                    let target = request.split_whitespace().nth(1).unwrap_or("/");
                    let url = Url::parse(&format!("http://localhost{target}")).unwrap();
                    let (status, body) = respond(url);
                    let reply = format!("HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                    let _ = stream.write_all(reply.as_bytes()).await;
                });
            }
        });
        format!("http://{address}/")
    }
    #[test]
    fn official_url_plus_host_and_game_validation() {
        let auth = auth_url(&format!("{GI}&lang=en-us"), "genshin").unwrap();
        assert_eq!(auth.params["authkey"], "test+key=");
        assert_eq!(auth.params["lang"], "zh-cn");
        let global = GI
            .replace("hk4e-api.mihoyo.com", "hk4e-api-os.hoyoverse.com")
            .replace("hk4e_cn", "hk4e_global");
        assert_eq!(
            auth_url(&global, "genshin").unwrap().endpoint,
            "https://public-operation-hk4e-sg.hoyoverse.com/gacha_info/api/"
        );
        let hsr = "https://api-os-takumi.mihoyo.com/common/gacha_record/api/getGachaLog?authkey=test&game_biz=hkrpg_global&lang=en";
        let auth = auth_url(hsr, "starrail").unwrap();
        assert_eq!(
            auth.endpoint,
            "https://public-operation-hkrpg-sg.hoyoverse.com/common/hkrpg_gacha_record/api/"
        );
        assert_eq!(auth.params["lang"], "zh-cn");
        for key in ["test+key=", "test%2Bkey%3D", "test%2B+key%3D"] {
            let expected = if key.contains("%2B+") {
                "test++key="
            } else {
                "test+key="
            };
            assert_eq!(
                auth_url(&GI.replace("test%2Bkey%3D", key), "genshin")
                    .unwrap()
                    .params["authkey"],
                expected
            );
        }
        for bad in [
            GI.replace("https:", "http:"),
            GI.replace("mihoyo.com", "mihoyo.com.evil.test"),
            GI.replace("https://", "https://attacker@"),
            GI.replace("mihoyo.com/", "mihoyo.com:8443/"),
            GI.replace("hk4e_cn", "hkrpg_cn"),
        ] {
            assert!(auth_url(&bad, "genshin").is_err());
        }
    }
    #[test]
    fn extraction_retains_latest_official_authorization() {
        assert_eq!(
            extract_urls(
                &format!("junk\0{GI}\0binary https://evil.test/?authkey=x"),
                "genshin"
            ),
            [GI]
        );
        assert_eq!(
            installation_paths("path: D:\\Games\\StarRail_Data\\foo", "starrail"),
            [PathBuf::from("D:\\Games\\StarRail_Data")]
        );
        let too_long = format!(
            "https://hk4e-api.mihoyo.com/?authkey={}&game_biz=hk4e_cn",
            "x".repeat(25000)
        );
        assert!(extract_urls(&too_long, "genshin").is_empty());
        assert_eq!(extract_urls(&format!("{too_long}\n{GI}"), "genshin"), [GI]);
    }
    #[tokio::test]
    async fn cache_discovery_and_cancel_never_expose_authorization() {
        let temp = std::env::temp_dir().join(format!("castorice-sync-{}", std::process::id()));
        let root = temp.join("StarRail_Data/webCaches/2.0/Cache/Cache_Data");
        fs::create_dir_all(&root).await.unwrap();
        let hsr = GI
            .replace("hk4e-api.mihoyo.com", "hkrpg-api.mihoyo.com")
            .replace("hk4e_cn", "hkrpg_cn");
        fs::write(root.join("data_2"), format!("binary\0{hsr}\0tail"))
            .await
            .unwrap();
        let cancel = CancellationToken::new();
        let result = discover_url(
            "starrail",
            &json!({"gamePath":temp,"logPath":""}),
            &temp,
            &cancel,
            &progress(),
        )
        .await
        .unwrap();
        assert_eq!(result.1, "游戏抽卡历史缓存");
        assert_eq!(result.0, hsr);
        cancel.cancel();
        assert!(
            discover_url("starrail", &json!({}), &temp, &cancel, &progress())
                .await
                .unwrap_err()
                .contains("取消")
        );
        fs::remove_dir_all(&temp).await.unwrap();
    }
    #[tokio::test]
    async fn all_banner_methods_dedup_and_server_time_are_preserved() {
        let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
        let captured = requests.clone();
        let endpoint = server(Arc::new(move |url| {
            captured.lock().unwrap().push(url.clone()); let query: BTreeMap<_,_> = url.query_pairs().into_owned().collect();
            let list = if query["page"] == "1" { (3..=5).map(|rank|json!({"id":format!("900719925474099312{rank}"),"uid":"100000001","rank_type":rank.to_string(),"time":"2025-01-01 10:00:00","name":format!("测试{}",query["gacha_type"]),"gacha_type":"11"})).collect::<Vec<_>>() } else { vec![] };
            (200, json!({"retcode":0,"data":{"list":list,"region_time_zone":8}}).to_string())
        })).await;
        let mut auth = auth_url(GI, "genshin").unwrap();
        auth.endpoint = endpoint;
        let (rows, uid) = fetch_records(
            "starrail",
            auth,
            &Client::new(),
            &CancellationToken::new(),
            &progress(),
            FetchOptions::default(),
        )
        .await
        .unwrap();
        assert_eq!(uid.as_deref(), Some("100000001"));
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0]["time"], "2025-01-01 10:00:00");
        assert_eq!(rows[0]["id"], "9007199254740993123");
        assert_eq!(
            rows.iter()
                .map(|r| r["rank_type"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["3", "4", "5"]
        );
        assert_eq!(rows[0]["name"], "测试2");
        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 12);
        assert_eq!(
            requests
                .iter()
                .filter(|u| u.path().contains("getLdGachaLog"))
                .count(),
            4
        );
        assert!(requests
            .iter()
            .all(|u| u.query_pairs().any(|(k, v)| k == "lang" && v == "zh-cn")));
    }
    #[tokio::test]
    async fn incremental_stops_at_the_exact_account_and_pool_checkpoint() {
        let endpoint = server(Arc::new(|url| {
            let query: BTreeMap<_, _> = url.query_pairs().into_owned().collect();
            let ids: &[&str] = match (query["gacha_type"].as_str(), query["end_id"].as_str()) {
                ("301", "0") => &["9007199254740993125"],
                ("301", "9007199254740993125") => &["9007199254740993124", "9007199254740993123"],
                ("301", "9007199254740993123") => &["9007199254740993122"],
                ("400", "0") => &["30"],
                ("302", "0") => &["20"],
                ("302", "20") => &["19"],
                _ => &[],
            };
            let list: Vec<_> = ids
                .iter()
                .map(|id| json!({"id":id,"uid":"100000001","rank_type":"3"}))
                .collect();
            (200, json!({"retcode":0,"data":{"list":list}}).to_string())
        }))
        .await;
        for (checkpoints, expected) in [
            (
                json!({"100000001":{"301":"9007199254740993124", "400":"30", "302":"99"}}),
                vec!["9007199254740993125", "20", "19"],
            ),
            (
                json!({"100000002":{"301":"9007199254740993125", "400":"30", "302":"20"}}),
                vec![
                    "9007199254740993125",
                    "9007199254740993124",
                    "9007199254740993123",
                    "9007199254740993122",
                    "30",
                    "20",
                    "19",
                ],
            ),
            (
                json!({"100000001":{"301":"9007199254740993125", "400":"30", "302":"20"}}),
                vec![],
            ),
        ] {
            let mut auth = auth_url(GI, "genshin").unwrap();
            auth.endpoint = endpoint.clone();
            let (rows, uid) = fetch_records(
                "genshin",
                auth,
                &Client::new(),
                &CancellationToken::new(),
                &progress(),
                FetchOptions {
                    checkpoints: serde_json::from_value(checkpoints).unwrap(),
                    ..FetchOptions::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(uid.as_deref(), Some("100000001"));
            assert_eq!(
                rows.iter()
                    .map(|row| row["id"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                expected
            );
        }
    }
    #[tokio::test]
    async fn mixed_uid_stalled_pages_and_expired_errors_fail_without_partial_rows() {
        for kind in ["mixed", "stall", "expired"] {
            let endpoint = server(Arc::new(move |_| {
                let body = if kind == "expired" {
                    json!({"retcode":-101,"message":format!("authkey expired {GI}")})
                } else {
                    let mut list = vec![json!({"id":"123","uid":"100000001","rank_type":"5"})];
                    if kind == "mixed" {
                        list.push(json!({"id":"124","uid":"100000002","rank_type":"4"}));
                    }
                    json!({"retcode":0,"data":{"list":list}})
                };
                (200, body.to_string())
            }))
            .await;
            let mut auth = auth_url(GI, "genshin").unwrap();
            auth.endpoint = endpoint;
            let error = fetch_records(
                "genshin",
                auth,
                &Client::new(),
                &CancellationToken::new(),
                &progress(),
                FetchOptions::default(),
            )
            .await
            .unwrap_err();
            assert!(error.contains(match kind {
                "mixed" => "账号不一致",
                "stall" => "分页没有前进",
                _ => "授权已失效",
            }));
            assert!(!error.contains("authkey") && !error.contains("test"));
        }
    }
    #[tokio::test]
    async fn transient_http_retries_and_wait_cancellation() {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let captured = calls.clone();
        let endpoint = server(Arc::new(move |_| {
            let n = captured.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if n < 2 {
                (429, "{}".into())
            } else {
                (200, json!({"retcode":0,"data":{"list":[]}}).to_string())
            }
        }))
        .await;
        let token = CancellationToken::new();
        assert!(request_page(
            &Client::new(),
            Url::parse(&endpoint).unwrap(),
            &token,
            Duration::ZERO
        )
        .await
        .is_ok());
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 3);
        let wait = pause(Duration::from_secs(60), &token);
        let cancel = token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            cancel.cancel();
        });
        assert!(wait.await.unwrap_err().contains("取消"));
    }

    #[tokio::test]
    async fn body_timeout_retries_three_times_and_pending_request_is_cancellable() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let capture = calls.clone();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                capture.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut request = vec![0; 4096];
                    let _ = stream.read(&mut request).await;
                    let _ = stream
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n")
                        .await;
                    tokio::time::sleep(Duration::from_secs(2)).await;
                });
            }
        });
        let client = Client::builder()
            .timeout(Duration::from_millis(40))
            .build()
            .unwrap();
        let error = request_page(
            &client,
            endpoint.clone(),
            &CancellationToken::new(),
            Duration::ZERO,
        )
        .await
        .unwrap_err();
        assert!(error.contains("连接官方抽卡接口失败"));
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 3);
        let cancel = CancellationToken::new();
        let trigger = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            trigger.cancel();
        });
        let start = std::time::Instant::now();
        assert!(
            request_page(&Client::new(), endpoint, &cancel, Duration::ZERO)
                .await
                .unwrap_err()
                .contains("取消")
        );
        assert!(start.elapsed() < Duration::from_secs(1));
    }
}
