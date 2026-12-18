use super::*;
use crate::proxy::checks::CheckPair;

#[derive(Deserialize)]
pub(crate) struct ChecksRequest { models: Vec<CheckPair> }

pub(crate) async fn checks_get(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !authorized(&state, &headers) { return json_error(StatusCode::UNAUTHORIZED, "bad proxy token"); }
    Json(state.checks.snapshot()).into_response()
}

pub(crate) async fn checks_cancel(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !authorized(&state, &headers) { return json_error(StatusCode::UNAUTHORIZED, "bad proxy token"); }
    state.checks.cancel();
    Json(state.checks.snapshot()).into_response()
}

/// Discards the last run. The back button uses it so returning to the check tab
/// starts from a clean selection instead of the previous results.
pub(crate) async fn checks_clear(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !authorized(&state, &headers) { return json_error(StatusCode::UNAUTHORIZED, "bad proxy token"); }
    state.checks.clear();
    Json(state.checks.snapshot()).into_response()
}

#[derive(Deserialize)]
pub(crate) struct CheckCancelRequest { provider: String, model: String }

pub(crate) async fn checks_cancel_one(State(state): State<AppState>, headers: HeaderMap, Json(body): Json<CheckCancelRequest>) -> Response {
    if !authorized(&state, &headers) { return json_error(StatusCode::UNAUTHORIZED, "bad proxy token"); }
    if !state.checks.cancel_item(&body.provider, &body.model) {
        return json_error(StatusCode::NOT_FOUND, "model check is not running");
    }
    Json(state.checks.snapshot()).into_response()
}

pub(crate) async fn checks_start(State(state): State<AppState>, headers: HeaderMap, Json(body): Json<ChecksRequest>) -> Response {
    if !authorized(&state, &headers) { return json_error(StatusCode::UNAUTHORIZED, "bad proxy token"); }
    if body.models.is_empty() || body.models.len() > 500 { return json_error(StatusCode::BAD_REQUEST, "models must contain 1 to 500 provider/model pairs"); }
    let config = state.config.read().unwrap().clone();
    let providers = config.get("providers").and_then(Value::as_object);
    let mut seen = std::collections::HashSet::new();
    for pair in &body.models {
        if pair.provider.trim().is_empty() || pair.model.trim().is_empty() || pair.provider.len() > 256 || pair.model.len() > 512 || pair.provider.chars().any(char::is_control) || pair.model.chars().any(|c| c.is_control() || c == ',') {
            return json_error(StatusCode::BAD_REQUEST, "invalid provider/model pair");
        }
        if !seen.insert((pair.provider.clone(), pair.model.clone())) { return json_error(StatusCode::BAD_REQUEST, "duplicate provider/model pair"); }
        let Some(provider) = providers.and_then(|all| all.get(&pair.provider)) else { return json_error(StatusCode::BAD_REQUEST, format!("unknown provider: {}", pair.provider)); };
        let valid_url = provider.get("baseURL").and_then(Value::as_str).and_then(|raw| url::Url::parse(raw).ok()).is_some_and(|url| matches!(url.scheme(), "http" | "https") && url.host_str().is_some() && url.username().is_empty() && url.password().is_none() && url.query().is_none() && url.fragment().is_none());
        let key = provider.get("apiKey").and_then(Value::as_str).unwrap_or("");
        if key.len() > 8192 || key.chars().any(char::is_control) { return json_error(StatusCode::BAD_REQUEST, format!("provider has an invalid API key: {}", pair.provider)); }
        if let Some(headers) = provider.get("headers") {
            let Some(headers) = headers.as_object() else { return json_error(StatusCode::BAD_REQUEST, format!("provider has invalid headers: {}", pair.provider)); };
            if headers.iter().any(|(name, value)| name.is_empty() || name.len() > 256 || name.chars().any(|c| !c.is_ascii_alphanumeric() && !"!#$%&'*+-.^_`|~".contains(c)) || value.as_str().is_none_or(|v| v.len() > 8192 || v.chars().any(char::is_control))) {
                return json_error(StatusCode::BAD_REQUEST, format!("provider has invalid headers: {}", pair.provider));
            }
        }
        if !valid_url {
            return json_error(StatusCode::BAD_REQUEST, format!("provider has an invalid base URL: {}", pair.provider));
        }
    }
    let settings = config.get("appSettings");
    let concurrency = settings.and_then(|s| s.get("checkConcurrency")).and_then(Value::as_u64).filter(|n| (1..=12).contains(n)).unwrap_or(3) as usize;
    let provider_concurrency = settings.and_then(|s| s.get("checkProviderConcurrency")).and_then(Value::as_u64).filter(|n| (1..=12).contains(n)).unwrap_or(1) as usize;
    let timeout_sec = settings.and_then(|s| s.get("checkTimeoutSec")).and_then(Value::as_u64).filter(|n| (5..=600).contains(n)).unwrap_or(120);
    crate::proxy::metrics::push_log(&state, format!("Dubias check batch started: {} models, concurrency {} (per provider {}, timeout {}s)", body.models.len(), concurrency, provider_concurrency, timeout_sec));
    match state.checks.start(state.clone(), config, body.models, concurrency, provider_concurrency, timeout_sec) {
        Ok(snapshot) => Json(snapshot).into_response(),
        Err(error) => json_error(StatusCode::CONFLICT, error),
    }
}
