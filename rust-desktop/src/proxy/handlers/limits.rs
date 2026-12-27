use super::*;

#[derive(Deserialize)]
pub(crate) struct ProviderLimitRequest {
    provider: String,
}

#[derive(Deserialize)]
pub(crate) struct RenameProviderLimitRequest {
    from: String,
    to: String,
}

fn spend_response(state: &AppState) -> Response {
    let spend = state.provider_spend.lock().unwrap().clone();
    Json(json!({ "spend": spend })).into_response()
}

/// Tokens spent per provider since its `tokenLimit` was set. The GUI shows the
/// remaining budget from this snapshot and polls it while the tab is open.
pub(crate) async fn get_provider_limits(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    if !authorized(&state, &headers) {
        return json_error(StatusCode::UNAUTHORIZED, "bad proxy token");
    }
    spend_response(&state)
}

/// Starts a fresh budget window for one provider without touching the limit.
pub(crate) async fn reset_provider_limit(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ProviderLimitRequest>,
) -> Response {
    if !authorized(&state, &headers) {
        return json_error(StatusCode::UNAUTHORIZED, "bad proxy token");
    }
    let provider = body.provider.trim();
    if provider.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "provider is required");
    }
    state.provider_spend.lock().unwrap().remove(provider);
    persist_provider_spend(&state);
    push_log(&state, format!("лимит токенов: расход «{provider}» сброшен"));
    spend_response(&state)
}

/// Moves a budget counter when the user renames a provider, so renaming does
/// not hand the provider a fresh budget by accident.
pub(crate) async fn rename_provider_limit(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<RenameProviderLimitRequest>,
) -> Response {
    if !authorized(&state, &headers) {
        return json_error(StatusCode::UNAUTHORIZED, "bad proxy token");
    }
    let from = body.from.trim();
    let to = body.to.trim();
    if from.is_empty() || to.is_empty() || from == to {
        return spend_response(&state);
    }
    {
        let mut spend = state.provider_spend.lock().unwrap();
        if let Some(tokens) = spend.remove(from) {
            *spend.entry(to.to_string()).or_default() += tokens;
        }
    }
    persist_provider_spend(&state);
    spend_response(&state)
}
