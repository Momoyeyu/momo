use crate::Error;
use serde_json::{Value, json};

fn portrait(value: &Value) -> bool {
    matches!(value.as_str(), Some("momo-k1" | "momo-k2"))
}

pub fn normalize(mut doc: Value) -> Result<Value, Error> {
    let state = doc.as_object_mut().ok_or(Error::Contract)?;
    state.remove("avatars");
    if state.get("avatarId").is_some_and(|id| !portrait(id)) {
        state.insert("avatarId".into(), "momo-k1".into());
    }
    Ok(doc)
}

pub fn validate(state: &Value) -> Result<(), Error> {
    let doc = state.as_object().ok_or(Error::Contract)?;
    if doc.contains_key("avatars") || doc.get("avatarId").is_some_and(|id| !portrait(id)) {
        return Err(Error::Contract);
    }
    Ok(())
}

fn general(key: &str, value: &Value) -> bool {
    match key {
        "voiceVolume" | "musicVolume" | "sfxVolume" | "dialogOpacity" | "textSpeed"
        | "sentenceSpeed" => value
            .as_f64()
            .is_some_and(|n| (0.0..=100.0).contains(&n) && n.fract() == 0.0),
        "lang" | "chatLang" => {
            matches!(value.as_str(), Some("zh" | "ja" | "en"))
                || (key == "chatLang" && value == "auto")
        }
        "voiceMuted" | "musicMuted" | "sfxMuted" | "asrCorrection" => value.is_boolean(),
        _ => true,
    }
}

pub fn patch(state: &Value, changes: &Value) -> Result<Value, Error> {
    let mut next = state.clone();
    if next.is_null() {
        next = json!({});
    }
    if next["settings"].is_null() {
        next["settings"] = json!({});
    }
    if !next["settings"].is_object() {
        return Err(Error::Contract);
    }
    for (key, value) in changes.as_object().ok_or(Error::Contract)? {
        match key.as_str() {
            "general" => {
                let target = &mut next["settings"]["general"];
                if target.is_null() {
                    *target = json!({});
                }
                let options = target.as_object_mut().ok_or(Error::Contract)?;
                for (name, setting) in value.as_object().ok_or(Error::Contract)? {
                    if !general(name, setting) {
                        return Err(Error::Contract);
                    }
                    options.insert(name.clone(), setting.clone());
                }
            }
            "tts" | "llm" if value.is_object() => next["settings"][key] = value.clone(),
            "extensions" if value.is_array() => next["settings"][key] = value.clone(),
            "avatarId" if portrait(value) => next[key] = value.clone(),
            _ => return Err(Error::Contract),
        }
    }
    Ok(next)
}

fn fill(target: &mut Value, defaults: &Value) {
    if target.is_null() {
        *target = defaults.clone();
    } else if let (Some(fields), Some(fallback)) = (target.as_object_mut(), defaults.as_object()) {
        for (key, value) in fallback {
            fill(fields.entry(key).or_insert(Value::Null), value);
        }
    }
}

pub fn project(raw: &Value, defaults: &Value) -> Value {
    if raw.is_null() {
        return json!({});
    }
    let mut result = raw.clone();
    if !defaults.is_object() {
        return result;
    }
    fill(&mut result, defaults);
    let settings = &mut result["settings"];
    if !settings.is_object() {
        *settings = defaults["settings"].clone();
    }
    if let Some(fields) = settings.as_object_mut() {
        fields.remove("asr");
        fields.remove("embedding");
        let llm = fields.entry("llm").or_insert(Value::Null);
        if !llm.is_object() {
            *llm = defaults["settings"]["llm"].clone();
        }
        if llm.is_object() {
            llm["thinking"] = (llm["thinking"] == true).into();
        }
    }
    result
}
