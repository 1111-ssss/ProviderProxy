use serde_json::{Map, Value};
use std::collections::HashMap;

use super::types::Upstream;

pub(crate) fn subst(value: &str) -> String {
    let mut out = value.to_string();
    let mut start = 0;
    while let Some(relative) = out[start..].find("{env:") {
        let begin = start + relative;
        let Some(end_relative) = out[begin..].find('}') else {
            break;
        };
        let end = begin + end_relative;
        let name = &out[begin + 5..end];
        let replacement = std::env::var(name).unwrap_or_default();
        out.replace_range(begin..=end, &replacement);
        start = begin + replacement.len();
    }
    out
}

fn safe_host(url: &str) -> String {
    url::Url::parse(url)
        .map(|u| u.host_str().unwrap_or(url).to_string())
        .unwrap_or_else(|_| url.to_string())
}

pub(crate) fn string_field(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
}

pub(crate) fn map_headers(value: Option<&Value>) -> HashMap<String, String> {
    value
        .and_then(Value::as_object)
        .map(|items| {
            items
                .iter()
                .filter_map(|(key, value)| value.as_str().map(|v| (key.clone(), subst(v))))
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn is_image_model(provider: &Value, id: &str) -> bool {
    is_media_model(provider, id, "image", "image", |endpoint| {
        endpoint.contains("images/generations")
            || endpoint.contains("images/tasks")
            || endpoint.contains("images/edits")
    })
}

pub(crate) fn is_video_model(provider: &Value, id: &str) -> bool {
    is_media_model(provider, id, "video", "video", |endpoint| {
        endpoint.contains("videos/generations")
            || endpoint.contains("videos/tasks")
            || endpoint.contains("videos/edits")
    })
}

fn is_media_model(
    provider: &Value,
    id: &str,
    flag: &str,
    kind: &str,
    is_endpoint: impl Fn(&str) -> bool,
) -> bool {
    let info = provider.get("modelInfo").and_then(|models| models.get(id));
    let endpoints = info.and_then(|model| model.get("endpoints")).and_then(Value::as_array);
    let media_endpoint = endpoints.is_some_and(|items| {
        items.iter().filter_map(Value::as_str).any(|endpoint| {
            is_endpoint(&endpoint.to_ascii_lowercase())
        })
    });
    let other_flag = if kind == "image" { "video" } else { "image" };
    let manual_kind = info
        .and_then(|model| model.get("kindManual"))
        .and_then(Value::as_str)
        .or_else(|| {
            let manual_chat = (info.and_then(|model| model.get("image")).and_then(Value::as_bool)
                == Some(false)
                && info.and_then(|model| model.get("video")).and_then(Value::as_bool)
                    != Some(true))
                || (info.and_then(|model| model.get("video")).and_then(Value::as_bool)
                    == Some(false)
                    && info.and_then(|model| model.get("image")).and_then(Value::as_bool)
                        != Some(true));
            manual_chat.then_some("chat")
        });
    if let Some(manual_kind) = manual_kind {
        return manual_kind.eq_ignore_ascii_case(kind);
    }
    if let Some(declared_kind) = info
        .and_then(|model| model.get("kind").or_else(|| model.get("type")))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        return declared_kind.eq_ignore_ascii_case(kind);
    }
    if endpoints.is_some_and(|endpoints| !endpoints.is_empty()) {
        return media_endpoint;
    }
    if info.and_then(|model| model.get(flag)).and_then(Value::as_bool) == Some(false)
        || info.and_then(|model| model.get(other_flag)).and_then(Value::as_bool) == Some(true)
    {
        return false;
    }
    info.and_then(|model| model.get(flag)).and_then(Value::as_bool) == Some(true)
        || id.to_ascii_lowercase().contains(kind)
}

pub(crate) fn direct_model_ids(provider: &Value, definition: &Value) -> Vec<String> {
    let all = definition.get("all").and_then(Value::as_bool) == Some(true);
    let models = if all {
        provider.get("models")
    } else {
        definition.get("models")
    };
    models
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|id| !all || (!is_image_model(provider, id) && !is_video_model(provider, id)))
        .map(ToOwned::to_owned)
        .collect()
}

pub(crate) fn build_chains(config: &Value) -> HashMap<String, Vec<Upstream>> {
    let mut result = HashMap::new();
    let providers = config.get("providers").and_then(Value::as_object);
    if let Some(models) = config.get("models").and_then(Value::as_object) {
        for (name, definition) in models {
            let mut chain = Vec::new();
            if let Some(upstreams) = definition.get("upstreams").and_then(Value::as_array) {
                for upstream in upstreams {
                    let provider_name = string_field(upstream, "provider");
                    let provider = provider_name
                        .as_ref()
                        .and_then(|provider| providers.and_then(|all| all.get(provider)))
                        .unwrap_or(upstream);
                    let Some(base_url) = string_field(provider, "baseURL") else {
                        continue;
                    };
                    let model = string_field(upstream, "model").unwrap_or_else(|| name.clone());
                    let provider_display = provider_name
                        .clone()
                        .or_else(|| string_field(provider, "name"))
                        .unwrap_or_else(|| safe_host(&base_url));
                    let headers = if upstream.get("headers").is_some() {
                        map_headers(upstream.get("headers"))
                    } else {
                        map_headers(provider.get("headers"))
                    };
                    chain.push(Upstream {
                        name: provider_display,
                        base_url: base_url.trim_end_matches('/').to_string(),
                        model,
                        api_key: subst(&string_field(provider, "apiKey").unwrap_or_default()),
                        headers,
                    });
                }
            }
            result.insert(name.clone(), chain);
        }
    }
    if let Some(direct) = config.get("opencodeModels").and_then(Value::as_object) {
        for (provider_name, definition) in direct {
            let Some(provider) = providers.and_then(|all| all.get(provider_name)) else {
                continue;
            };
            let Some(base_url) = string_field(provider, "baseURL") else {
                continue;
            };
            for model in direct_model_ids(provider, definition) {
                let exposed = format!("{provider_name}/{model}");
                result.entry(exposed).or_insert_with(|| {
                    vec![Upstream {
                        name: provider_name.clone(),
                        base_url: base_url.trim_end_matches('/').to_string(),
                        model,
                        api_key: subst(&string_field(provider, "apiKey").unwrap_or_default()),
                        headers: map_headers(provider.get("headers")),
                    }]
                });
            }
        }
    }
    if let Some(agent_models) = config.get("opencodeAgentModels").and_then(Value::as_object) {
        let tags: std::collections::BTreeSet<&str> = agent_models
            .values()
            .filter_map(Value::as_str)
            .filter_map(|value| value.strip_prefix("tag:"))
            .collect();
        for tag in tags {
            let mut members = Vec::new();
            if let Some(models) = config.get("models").and_then(Value::as_object) {
                for (name, definition) in models {
                    if definition.get("enabled").and_then(Value::as_bool) == Some(false)
                        || !definition
                            .get("tags")
                            .and_then(Value::as_array)
                            .is_some_and(|tags| tags.iter().any(|value| value.as_str() == Some(tag)))
                    {
                        continue;
                    }
                    members.extend(result.get(name).into_iter().flatten().cloned());
                }
            }
            if let Some(direct) = config.get("opencodeModels").and_then(Value::as_object) {
                for (provider, definition) in direct {
                    if definition.get("enabled").and_then(Value::as_bool) == Some(false)
                        || !definition
                            .get("tags")
                            .and_then(Value::as_array)
                            .is_some_and(|tags| tags.iter().any(|value| value.as_str() == Some(tag)))
                    {
                        continue;
                    }
                    for model in direct_model_ids(
                        providers.and_then(|all| all.get(provider)).unwrap_or(&Value::Null),
                        definition,
                    ) {
                        if let Some(upstream) = result.get(&format!("{provider}/{model}")) {
                            members.extend(upstream.iter().cloned());
                        }
                    }
                }
            }
            if !members.is_empty() {
                result.insert(format!("agent-tag:{tag}"), members);
            }
        }
    }
    result
}

/// The name a log shows for one attempt: the requested chain, with the real
/// `provider/model` in parentheses when they differ. A direct "provider/model"
/// entry already names its model, so it stays as is.
pub(crate) fn model_label(exposed: &str, provider: &str, model: &str) -> String {
    if exposed == model || exposed.ends_with(&format!("/{model}")) {
        exposed.to_string()
    } else {
        format!("{exposed} ({provider}/{model})")
    }
}

pub(crate) fn with_model(body: &Value, model: &str) -> Value {
    let mut body = body.clone();
    if let Value::Object(object) = &mut body {
        object.insert("model".into(), Value::String(model.into()));
        if let Some(Value::Array(messages)) = object.get_mut("messages") {
            for message in messages {
                let Value::Object(message) = message else {
                    continue;
                };
                if let Some(Value::Array(tool_calls)) = message.get_mut("tool_calls") {
                    for call in tool_calls {
                        let Value::Object(call) = call else {
                            continue;
                        };
                        let Some(Value::Object(function)) = call.get_mut("function") else {
                            continue;
                        };
                        if let Some(arguments) = function.get_mut("arguments") {
                            if !arguments.is_string() {
                                *arguments = Value::String(
                                    serde_json::to_string(arguments)
                                        .unwrap_or_else(|_| "{}".into()),
                                );
                            }
                        }
                    }
                }
                if let Some(Value::Object(function_call)) = message.get_mut("function_call") {
                    if let Some(arguments) = function_call.get_mut("arguments") {
                        if !arguments.is_string() {
                            *arguments = Value::String(
                                serde_json::to_string(arguments).unwrap_or_else(|_| "{}".into()),
                            );
                        }
                    }
                }
                if message.get("role").and_then(Value::as_str) == Some("tool") {
                    if let Some(content) = message.get_mut("content") {
                        if !content.is_string() {
                            *content = Value::String(
                                serde_json::to_string(content).unwrap_or_else(|_| "null".into()),
                            );
                        }
                    }
                }
            }
        }
    }
    body
}

pub(crate) fn failover_status(status: axum::http::StatusCode) -> bool {
    // Ordinary client errors are request/model errors and must not silently
    // switch to another model. Only known quota/access/timeout/server errors
    // are eligible for chain failover.
    matches!(
        status,
        axum::http::StatusCode::PAYMENT_REQUIRED
            | axum::http::StatusCode::FORBIDDEN
            | axum::http::StatusCode::REQUEST_TIMEOUT
            | axum::http::StatusCode::TOO_MANY_REQUESTS
    ) || status.is_server_error()
}

/// Upstreams in the order this request should try them.
///
/// Three things decide it, in the order the user asked for: the position in the
/// configured chain, what the provider's own status page says about the model
/// right now, and whether its last attempt answered. The first link keeps a
/// strong vote, so a healthy chain still starts where the user put it; a dead
/// first link (0 % external, failed last time) drops below a live second one.
pub(crate) fn rank_chain(
    chain: &[Upstream],
    uptime: &HashMap<String, HashMap<String, f64>>,
    last_outcome: &HashMap<String, bool>,
) -> Vec<Upstream> {
    let count = chain.len().max(1) as f64;
    let mut ranked: Vec<(f64, usize, Upstream)> = chain
        .iter()
        .enumerate()
        .map(|(index, upstream)| {
            let priority = 1.0 - index as f64 / count;
            let external = uptime
                .get(&upstream.name)
                .and_then(|models| models.get(&upstream.model))
                .map(|percent| (percent / 100.0).clamp(0.0, 1.0))
                .unwrap_or(0.5);
            let answered = match last_outcome.get(&format!("{}|{}", upstream.name, upstream.model)) {
                Some(true) => 1.0,
                Some(false) => 0.0,
                // Never tried: the middle, so it neither wins nor loses.
                None => 0.5,
            };
            (
                2.0 * priority + 1.5 * external + answered,
                index,
                upstream.clone(),
            )
        })
        .collect();
    // The index breaks ties, which keeps the user's own order stable.
    ranked.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.1.cmp(&b.1))
    });
    ranked.into_iter().map(|(_, _, upstream)| upstream).collect()
}

pub(crate) fn add_model_metadata(
    item: &Value,
    models: &mut Vec<String>,
    details: &mut Map<String, Value>,
) {
    let id = item
        .get("id")
        .or_else(|| item.get("name"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .or_else(|| item.as_str().map(ToOwned::to_owned));
    let Some(id) = id else {
        return;
    };
    models.push(id.clone());
    let context = [
        "context_length",
        "contextLength",
        "context_window",
        "max_context_length",
        "maxContextLength",
    ]
    .iter()
    .find_map(|key| item.get(*key).and_then(Value::as_u64));
    let model_type = item.get("kind").or_else(|| item.get("type")).and_then(Value::as_str).unwrap_or_default();
    let name = item.get("name").and_then(Value::as_str).unwrap_or_default();
    let mut endpoints = Vec::new();
    collect_strings(
        item.get("endpoints")
            .or_else(|| item.get("endpoint"))
            .or_else(|| item.get("supported_endpoints")),
        &mut endpoints,
    );
    let endpoint_kind = if endpoints.iter().any(|endpoint| {
        let endpoint = endpoint.to_ascii_lowercase();
        endpoint.contains("images/generations")
            || endpoint.contains("images/tasks")
            || endpoint.contains("images/edits")
    }) {
        "image"
    } else if endpoints.iter().any(|endpoint| {
        let endpoint = endpoint.to_ascii_lowercase();
        endpoint.contains("videos/generations")
            || endpoint.contains("videos/tasks")
            || endpoint.contains("videos/edits")
    }) {
        "video"
    } else {
        ""
    };
    let declared_kind = !model_type.is_empty();
    let name = format!("{id} {name}").to_ascii_lowercase();
    let image = if declared_kind {
        model_type.eq_ignore_ascii_case("image")
    } else if !endpoints.is_empty() {
        endpoint_kind == "image"
    } else {
        name.contains("image")
    };
    let video = if declared_kind {
        model_type.eq_ignore_ascii_case("video")
    } else if !endpoints.is_empty() {
        endpoint_kind == "video"
    } else {
        name.contains("video")
    };
    if context.is_some() || !model_type.is_empty() || !endpoints.is_empty() || image || video {
        let mut metadata = serde_json::Map::new();
        if let Some(context) = context {
            metadata.insert("contextLength".into(), serde_json::json!(context));
        }
        if !model_type.is_empty() {
            metadata.insert("type".into(), Value::String(model_type.to_string()));
        }
        if !endpoints.is_empty() {
            metadata.insert(
                "endpoints".into(),
                Value::Array(endpoints.iter().cloned().map(Value::String).collect()),
            );
        }
        if image {
            metadata.insert("image".into(), Value::Bool(true));
        }
        if video {
            metadata.insert("video".into(), Value::Bool(true));
        }
        details.insert(id, Value::Object(metadata));
    }
}

fn collect_strings(value: Option<&Value>, out: &mut Vec<String>) {
    match value {
        Some(Value::String(value)) => out.push(value.clone()),
        Some(Value::Array(values)) => values
            .iter()
            .for_each(|value| collect_strings(Some(value), out)),
        Some(Value::Object(values)) => values
            .values()
            .for_each(|value| collect_strings(Some(value), out)),
        _ => {}
    }
}

#[cfg(test)]
mod media_tests {
    use super::{add_model_metadata, direct_model_ids, is_image_model, is_video_model};
    use serde_json::{json, Map, Value};

    #[test]
    fn video_kind_and_catalog_metadata_are_detected_and_excluded() {
        let mut models = Vec::new();
        let mut details = Map::new();
        add_model_metadata(
            &json!({"id": "silv-video", "kind": "video", "endpoints": ["/v1/videos/generations"]}),
            &mut models,
            &mut details,
        );
        assert_eq!(details["silv-video"]["video"], true);
        assert_eq!(details["silv-video"]["type"], "video");
        let provider = json!({"models": models, "modelInfo": details});
        assert!(is_video_model(&provider, "silv-video"));
        assert_eq!(direct_model_ids(&provider, &json!({"all": true})), Vec::<String>::new());
    }

    #[test]
    fn manual_video_override_and_chat_models_are_respected() {
        let provider: Value = json!({"models": ["video", "chat"], "modelInfo": {
            "video": {"video": false, "kind": "video"},
            "chat": {"video": true, "endpoints": ["/v1/chat/completions"]}
        }});
        assert!(!is_video_model(&provider, "video"));
        assert!(!is_video_model(&provider, "chat"));
        assert_eq!(direct_model_ids(&provider, &json!({"all": true})), ["video", "chat"]);
    }

    #[test]
    fn declared_kind_overrides_names_and_catalog_metadata() {
        let mut models = Vec::new();
        let mut details = Map::new();
        add_model_metadata(
            &json!({"id": "image-video", "name": "image", "kind": "video"}),
            &mut models,
            &mut details,
        );
        assert_eq!(details["image-video"]["type"], "video");
        assert_eq!(details["image-video"]["video"], true);
        assert!(details["image-video"].get("image").is_none());
        let provider = json!({"models": models, "modelInfo": details});
        assert!(is_video_model(&provider, "image-video"));
        assert!(!is_image_model(&provider, "image-video"));
    }

    #[test]
    fn manual_kind_overrides_declared_kind_and_name() {
        let provider = json!({"modelInfo": {
            "video-image": {"kindManual": "image", "kind": "video"},
            "chat-video": {"kindManual": "chat", "kind": "video"}
        }});
        assert!(is_image_model(&provider, "video-image"));
        assert!(!is_video_model(&provider, "video-image"));
        assert!(!is_video_model(&provider, "chat-video"));
    }

    #[test]
    fn chat_endpoint_rejects_stale_legacy_image_flag() {
        let provider = json!({"modelInfo": {
            "image-chat": {"image": true, "endpoints": ["/v1/chat/completions"]}
        }});
        assert!(!is_image_model(&provider, "image-chat"));
    }
}
