use super::*;

fn provider_target(state: &AppState, provider_name: &str) -> (String, String, HashMap<String, String>) {
    let config = state.config.read().unwrap();
    let provider = config.get("providers").and_then(|v| v.get(provider_name));
    (
        provider.and_then(|v| string_field(v, "baseURL")).unwrap_or_default(),
        provider.and_then(|v| string_field(v, "apiKey")).unwrap_or_default(),
        provider.map(|v| map_headers(v.get("headers"))).unwrap_or_default(),
    )
}

fn upstream_message(data: &Value) -> String {
    data.get("error")
        .and_then(|error| error.get("message").or(Some(error)))
        .and_then(Value::as_str)
        .or_else(|| data.get("detail").and_then(Value::as_str))
        .unwrap_or("video provider request failed")
        .to_string()
}

pub(crate) async fn video_task_create(
    State(state): State<AppState>,
    request: Request,
) -> Response {
    let headers = request.headers().clone();
    if !image_authorized(&state, &headers) {
        return json_error(StatusCode::UNAUTHORIZED, "bad proxy or image-gen token");
    }
    let bytes = match to_bytes(request.into_body(), 2 * 1024 * 1024).await {
        Ok(bytes) => bytes,
        Err(_) => return json_error(StatusCode::PAYLOAD_TOO_LARGE, "video request body is too large"),
    };
    let body: Value = match serde_json::from_slice(&bytes) {
        Ok(body) => body,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid JSON body"),
    };
    let provider_name = body.get("provider").and_then(Value::as_str).unwrap_or_default();
    let model = body.get("model").and_then(Value::as_str).unwrap_or_default();
    let prompt = body.get("prompt").and_then(Value::as_str).unwrap_or_default();
    if provider_name.is_empty() || model.is_empty() || prompt.trim().is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "provider, model and prompt are required");
    }
    let (base_url, api_key, provider_headers) = provider_target(&state, provider_name);
    if base_url.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "provider has no base URL");
    }
    let mut payload = Map::new();
    payload.insert("model".into(), Value::String(model.to_string()));
    payload.insert("prompt".into(), Value::String(prompt.trim().to_string()));
    for key in ["size", "quality", "ratio"] {
        if let Some(value) = body.get(key).and_then(Value::as_str) {
            if !value.trim().is_empty() {
                payload.insert(key.into(), Value::String(value.trim().to_string()));
            }
        }
    }
    if let Some(seconds) = body.get("seconds").and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))) {
        payload.insert("seconds".into(), Value::String(seconds.clamp(1, 15).to_string()));
    }
    if let Some(audio) = body.get("audio").and_then(Value::as_bool) {
        payload.insert("audio".into(), Value::Bool(audio));
    }
    let mut request = state
        .client
        .post(format!("{}/videos", base_url.trim_end_matches('/')))
        .bearer_auth(subst(&api_key))
        .json(&Value::Object(payload));
    for (key, value) in &provider_headers {
        request = request.header(key, value);
    }
    let response = match request.send().await {
        Ok(response) => response,
        Err(err) => return json_error(StatusCode::BAD_GATEWAY, err.to_string()),
    };
    let status = response.status();
    let data: Value = response.json().await.unwrap_or_else(|_| json!({}));
    push_log(&state, format!("video videos {provider_name}/{model} → HTTP {status}"));
    if status.is_success() {
        Json(data).into_response()
    } else {
        let message = upstream_message(&data);
        (StatusCode::BAD_GATEWAY, Json(json!({
            "error": { "message": format!("HTTP {status}: {message}") },
            "status": status.as_u16(),
            "provider": provider_name,
            "model": model
        }))).into_response()
    }
}

pub(crate) async fn video_task_get(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((provider_name, task_id)): Path<(String, String)>,
) -> Response {
    if !image_authorized(&state, &headers) {
        return json_error(StatusCode::UNAUTHORIZED, "bad proxy or image-gen token");
    }
    if task_id.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "taskId is required");
    }
    let (base_url, api_key, provider_headers) = provider_target(&state, &provider_name);
    if base_url.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "provider has no base URL");
    }
    let mut request = state
        .client
        .get(format!("{}/videos/{}", base_url.trim_end_matches('/'), task_id))
        .bearer_auth(subst(&api_key));
    for (key, value) in provider_headers {
        request = request.header(key, value);
    }
    let response = match request.send().await {
        Ok(response) => response,
        Err(err) => return json_error(StatusCode::BAD_GATEWAY, err.to_string()),
    };
    let status = response.status();
    let data: Value = response.json().await.unwrap_or_else(|_| json!({}));
    let task_status = data.get("status").and_then(Value::as_str).unwrap_or_default();
    push_log(&state, format!("video videos/{task_id} {provider_name} → HTTP {status} ({task_status})"));
    if status.is_success() {
        Json(data).into_response()
    } else {
        let message = upstream_message(&data);
        (StatusCode::BAD_GATEWAY, Json(json!({ "error": { "message": format!("HTTP {status}: {message}") }, "status": status.as_u16() }))).into_response()
    }
}

pub(crate) async fn video_task_content(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((provider_name, task_id)): Path<(String, String)>,
) -> Response {
    if !image_authorized(&state, &headers) {
        return json_error(StatusCode::UNAUTHORIZED, "bad proxy or image-gen token");
    }
    if task_id.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "taskId is required");
    }
    let (base_url, api_key, provider_headers) = provider_target(&state, &provider_name);
    if base_url.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "provider has no base URL");
    }
    let mut request = state
        .client
        .get(format!("{}/videos/{}/content", base_url.trim_end_matches('/'), task_id))
        .bearer_auth(subst(&api_key));
    for (key, value) in provider_headers {
        request = request.header(key, value);
    }
    let response = match request.send().await {
        Ok(response) => response,
        Err(err) => return json_error(StatusCode::BAD_GATEWAY, err.to_string()),
    };
    let status = response.status();
    if !status.is_success() {
        return json_error(StatusCode::BAD_GATEWAY, format!("HTTP {status}"));
    }
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("video/mp4")
        .to_string();
    let stream = response.bytes_stream();
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, "no-store")
        .body(axum::body::Body::from_stream(stream))
        .unwrap_or_else(|_| json_error(StatusCode::BAD_GATEWAY, "failed to stream video"))
}
