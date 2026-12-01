//! Lossless public/v1 metadata in version-one archives. UI uses the compiled AJV
//! validator; the native boundary checks the same field shapes before persistence.
use chrono::DateTime;
use serde_json::Value;
use std::{collections::HashSet, sync::OnceLock};

type Check = Result<(), String>;
fn schema() -> &'static Value {
    static SCHEMA: OnceLock<Value> = OnceLock::new();
    SCHEMA.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../src/core/schemas/banner-data.schema.json"
        ))
        .expect("embedded banner schema")
    })
}
fn fail() -> String {
    "完整卡池情报不符合 public/v1 字段规则。".into()
}
fn object<'a>(
    v: &'a Value,
    definition: &str,
) -> Result<&'a serde_json::Map<String, Value>, String> {
    let obj = v.as_object().ok_or_else(fail)?;
    let def = &schema()["$defs"][definition];
    if obj.keys().any(|key| def["properties"].get(key).is_none())
        || def["required"]
            .as_array()
            .unwrap()
            .iter()
            .any(|key| !obj.contains_key(key.as_str().unwrap()))
    {
        return Err(fail());
    }
    Ok(obj)
}
fn text(v: &Value) -> Result<&str, String> {
    v.as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 20000)
        .ok_or_else(fail)
}
fn enumeration(v: &Value, definition: &str, field: &str) -> Check {
    if !schema()["$defs"][definition]["properties"][field]["enum"]
        .as_array()
        .unwrap()
        .contains(v)
    {
        return Err(fail());
    }
    Ok(())
}
fn names(v: &Value, urls: bool) -> Check {
    let obj = v.as_object().ok_or_else(fail)?;
    let language = regex::Regex::new(r"^[a-z]{2,3}(?:-[A-Z]{2})?$").unwrap();
    if !urls && obj.is_empty() {
        return Err(fail());
    }
    for (key, value) in obj {
        if !language.is_match(key) {
            return Err(fail());
        }
        if urls {
            https(value)?;
        } else {
            text(value)?;
        }
    }
    Ok(())
}
fn https(v: &Value) -> Check {
    let raw = text(v)?;
    let url = url::Url::parse(raw).map_err(|_| fail())?;
    if !raw.starts_with("https://")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || raw.to_lowercase().contains("authkey")
    {
        return Err(fail());
    }
    Ok(())
}
fn time(v: &Value) -> Result<DateTime<chrono::FixedOffset>, String> {
    let raw = text(v)?;
    let date = DateTime::parse_from_rfc3339(raw).map_err(|_| fail())?;
    if raw.len() != 25
        || !raw.ends_with("+08:00")
        || date.format("%Y-%m-%dT%H:%M:%S%:z").to_string() != raw
    {
        return Err(fail());
    }
    Ok(date)
}
fn strings(v: &Value, numeric: bool) -> Check {
    let list = v.as_array().ok_or_else(fail)?;
    let mut seen = HashSet::new();
    if list.is_empty() {
        return Err(fail());
    }
    for value in list {
        let raw = text(value)?;
        if numeric && !raw.bytes().all(|b| b.is_ascii_digit()) || !seen.insert(raw) {
            return Err(fail());
        }
    }
    Ok(())
}
pub fn validate(v: &Value, game: &str) -> Check {
    if v.to_string().len() > 256 * 1024 {
        return Err(fail());
    }
    let obj = object(v, "banner")?;
    let id = text(&v["id"])?;
    let pattern = if game == "genshin" {
        r"^gi-[0-9]{6,}$"
    } else {
        r"^hsr-[0-9]{6,}$"
    };
    if !regex::Regex::new(pattern).unwrap().is_match(id) {
        return Err(fail());
    }
    if !v["gameVersion"].is_null() {
        text(&v["gameVersion"])?;
    }
    for field in ["phase", "category", "poolType"] {
        enumeration(&v[field], "banner", field)?;
    }
    names(&v["names"], false)?;
    let pool = text(&v["poolType"])?;
    let mapping = match (game, pool) {
        ("genshin", "beginner") => ("100", "100", "beginner"),
        ("genshin", "standard") => ("200", "200", "standard"),
        ("genshin", "character_event") => ("301", "301", "character"),
        ("genshin", "character_event_2") => ("400", "301", "character"),
        ("genshin", "weapon_event") => ("302", "302", "weapon"),
        ("genshin", "chronicled") => ("500", "500", "chronicled"),
        ("starrail", "beginner") => ("2", "2", "beginner"),
        ("starrail", "standard") => ("1", "1", "standard"),
        ("starrail", "character_event") => ("11", "11", "character"),
        ("starrail", "light_cone_event") => ("12", "12", "light_cone"),
        ("starrail", "collab_character") => ("21", "21", "character"),
        ("starrail", "collab_light_cone") => ("22", "22", "light_cone"),
        _ => return Err(fail()),
    };
    let permanent = ["standard", "beginner"].contains(&pool);
    let open_ended = permanent
        || game == "starrail" && ["collab_character", "collab_light_cone"].contains(&pool);
    if v["category"] != mapping.2 || permanent && !v["phase"].is_null() {
        return Err(fail());
    }
    let gacha = v["gachaTypes"].as_object().ok_or_else(fail)?;
    if gacha.len() != 2
        || v["gachaTypes"]["uigf"] != serde_json::json!([mapping.1])
        || !gacha.contains_key("raw")
        || !v["gachaTypes"]["raw"].is_null()
            && v["gachaTypes"]["raw"] != serde_json::json!([mapping.0])
    {
        return Err(fail());
    }
    if obj.contains_key("variant") != (game == "genshin" && pool == "chronicled") {
        return Err(fail());
    }
    if let Some(value) = obj.get("variant") {
        enumeration(value, "banner", "variant")?;
    }
    if let Some(value) = obj.get("fatePointLimit") {
        if game != "genshin" || !["weapon_event", "chronicled"].contains(&pool) {
            return Err(fail());
        }
        enumeration(value, "banner", "fatePointLimit")?;
    }
    if let Some(value) = obj.get("gachaIds") {
        if game != "starrail" {
            return Err(fail());
        }
        strings(value, true)?;
    }
    let featured = v["featured"].as_object().ok_or_else(fail)?;
    if featured.len() != 2
        || !featured.contains_key("fiveStar")
        || !featured.contains_key("fourStar")
    {
        return Err(fail());
    }
    for list in featured.values() {
        if list.is_null() {
            continue;
        }
        let mut seen = HashSet::new();
        for item in list.as_array().ok_or_else(fail)? {
            object(item, "item")?;
            enumeration(&item["type"], "item", "type")?;
            names(&item["names"], false)?;
            if item["type"]
                == if game == "genshin" {
                    "light_cone"
                } else {
                    "weapon"
                }
            {
                return Err(fail());
            }
            if !item["itemId"].is_null() {
                let id = text(&item["itemId"])?;
                if !id.bytes().all(|b| b.is_ascii_digit()) || !seen.insert(id) {
                    return Err(fail());
                }
            }
        }
    }
    let regions = v["regions"].as_array().ok_or_else(fail)?;
    let mut seen = HashSet::new();
    if regions.is_empty() || regions.len() > 6 {
        return Err(fail());
    }
    for region in regions {
        object(region, "region")?;
        enumeration(&region["server"], "region", "server")?;
        if !seen.insert(text(&region["server"])?) {
            return Err(fail());
        }
        let start = time(&region["startAt"])?;
        if region["endAt"].is_null() {
            if !open_ended {
                return Err(fail());
            }
        } else if time(&region["endAt"])? <= start {
            return Err(fail());
        }
    }
    if let Some(images) = obj.get("images") {
        names(images, true)?;
    }
    let sources = v["sources"].as_array().ok_or_else(fail)?;
    if sources.is_empty() {
        return Err(fail());
    }
    for source in sources {
        let obj = object(source, "source")?;
        text(&source["provider"])?;
        if let Some(value) = obj.get("externalId") {
            text(value)?;
        }
        if let Some(value) = obj.get("url") {
            https(value)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn fixture() -> Value {
        serde_json::from_str::<Value>(include_str!("../../tests/fixtures/banner-data-v1.json"))
            .unwrap()["banners"][0]
            .clone()
    }
    #[test]
    fn latest_schema_accepts_only_allowed_open_ended_pools_and_valid_end_times() {
        for (pool, raw, category) in [
            ("collab_character", "21", "character"),
            ("collab_light_cone", "22", "light_cone"),
            ("character_event", "11", "character"),
            ("light_cone_event", "12", "light_cone"),
        ] {
            let mut banner = fixture();
            banner["id"] = json!("hsr-100003");
            banner["poolType"] = json!(pool);
            banner["category"] = json!(category);
            banner["gachaTypes"] = json!({"raw":[raw],"uigf":[raw]});
            banner["featured"] = json!({"fiveStar":null,"fourStar":null});
            banner["regions"] = json!([{"server":"cn_official","startAt":"2026-10-01T10:00:00+08:00","endAt":null}]);
            assert_eq!(
                validate(&banner, "starrail").is_ok(),
                pool.starts_with("collab_")
            );
            banner["regions"][0]["endAt"] = banner["regions"][0]["startAt"].clone();
            assert!(validate(&banner, "starrail").is_err());
            banner["regions"][0]["endAt"] = json!("2026-10-02T10:00:00+08:00");
            validate(&banner, "starrail").unwrap();
        }
    }
    #[test]
    fn full_metadata_checks_all_nested_fields_and_game_constraints() {
        let banner = fixture();
        validate(&banner, "genshin").unwrap();
        assert!(validate(&banner, "starrail").is_err());
        for (field, invalid) in [
            ("phase", json!(10)),
            ("category", json!("weapon")),
            ("names", json!({"zh-cn":"错误语言"})),
            ("sources", json!([])),
            (
                "images",
                json!({"zh-CN":"https://user:password@example.com/image"}),
            ),
            ("gachaIds", json!(["123"])),
            ("variant", json!("chronicled")),
            ("extra", json!(true)),
        ] {
            let mut invalid_banner = banner.clone();
            invalid_banner[field] = invalid;
            assert!(validate(&invalid_banner, "genshin").is_err(), "{field}");
        }
        for field in ["id", "phase", "names", "featured", "regions", "sources"] {
            let mut invalid = banner.clone();
            invalid.as_object_mut().unwrap().remove(field);
            assert!(validate(&invalid, "genshin").is_err());
        }
        let mut invalid = banner.clone();
        invalid["regions"][1] = invalid["regions"][0].clone();
        assert!(validate(&invalid, "genshin").is_err());
        invalid = banner.clone();
        invalid["regions"][0]["endAt"] = Value::Null;
        assert!(validate(&invalid, "genshin").is_err());
        invalid = banner.clone();
        invalid["featured"]["fiveStar"][0]["itemId"] = json!("fake");
        assert!(validate(&invalid, "genshin").is_err());
    }
}
