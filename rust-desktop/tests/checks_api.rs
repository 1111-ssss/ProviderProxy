use axum::{routing::get, Json, Router};
use provider_proxy_desktop::proxy::start_server;
use reqwest::Client;
use serde_json::{json, Value};
use std::{fs, path::PathBuf, time::Duration};

struct LocalServer { directory: PathBuf, url: String, client: Client }
impl LocalServer {
    async fn start(config: Value) -> Self {
        let directory = std::env::temp_dir().join(format!("pp-checks-api-{}-{}", std::process::id(), rand::random::<u64>()));
        fs::create_dir(&directory).unwrap();
        let mut config = config;
        config["port"] = json!(0);
        config["opencodeConfig"] = json!(directory.join("opencode.json"));
        let path = directory.join("config.json");
        fs::write(&path, config.to_string()).unwrap();
        let server = start_server(path).unwrap();
        let instance = Self { directory, url: format!("http://127.0.0.1:{}", server.port), client: Client::new() };
        for _ in 0..100 {
            if instance.client.get(format!("{}/api/ping", instance.url)).send().await.is_ok() { return instance; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("proxy did not start")
    }
    async fn checks(&self) -> Value {
        self.client.get(format!("{}/api/checks", self.url)).bearer_auth("check-token").send().await.unwrap().json().await.unwrap()
    }
}
impl Drop for LocalServer { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.directory); } }

async fn fake_provider() -> String {
    let app = Router::new().route("/", get(|| async { Json(json!({"ok": true})) }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    format!("http://{addr}/v1")
}

#[tokio::test]
async fn checks_http_auth_validation_provider_order_concurrency_cancel_and_logs() {
    use std::os::unix::fs::PermissionsExt;
    let dir = std::env::temp_dir().join(format!("pp-checks-fake-{}-{}", std::process::id(), rand::random::<u64>()));
    fs::create_dir(&dir).unwrap();
    let runner = dir.join("fake-node");
    fs::write(&runner, r##"#!/bin/sh
model=
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-m" ]; then model="$2"; shift 2; else shift; fi
done
printf 'start %s\n' "$model" >> "$FAKE_LOG"
if [ "$model" = slow ]; then sleep 30; else sleep 0.25; fi
printf 'end %s\n' "$model" >> "$FAKE_LOG"
printf '%s' '{"schema":"fpd-detection-v1","rounds":[{}],"analysis":{"results":[]}}'
"##).unwrap();
    fs::set_permissions(&runner, fs::Permissions::from_mode(0o755)).unwrap();
    let script = dir.join("fake-fpd.js");
    fs::write(&script, "").unwrap();
    let log = dir.join("runs.log");
    // This is an isolated integration-test process, so process environment setup cannot race other tests.
    unsafe { std::env::set_var("PP_DUBIAS_RUNNER", &runner); std::env::set_var("PP_DUBIAS_SCRIPT", &script); std::env::set_var("FAKE_LOG", &log); }
    let (first, second) = (fake_provider().await, fake_provider().await);
    let proxy = LocalServer::start(json!({
        "authToken": "check-token", "appSettings": {"checkConcurrency": 2},
        "providers": {"one": {"baseURL": first, "apiKey": "fixture-key"}, "two": {"baseURL": second}}, "models": {}
    })).await;
    let unauthorized = proxy.client.get(format!("{}/api/checks", proxy.url)).send().await.unwrap();
    assert_eq!(unauthorized.status(), reqwest::StatusCode::UNAUTHORIZED);
    let invalid = proxy.client.post(format!("{}/api/checks", proxy.url)).bearer_auth("check-token").json(&json!({"models":[{"provider":"one","model":"a,b"}]})).send().await.unwrap();
    assert_eq!(invalid.status(), reqwest::StatusCode::BAD_REQUEST);

    let started = proxy.client.post(format!("{}/api/checks", proxy.url)).bearer_auth("check-token").json(&json!({"models":[{"provider":"one","model":"a"},{"provider":"one","model":"b"},{"provider":"two","model":"c"}]})).send().await.unwrap();
    assert_eq!(started.status(), reqwest::StatusCode::OK);
    for _ in 0..100 { if !proxy.checks().await["running"].as_bool().unwrap() { break; } tokio::time::sleep(Duration::from_millis(50)).await; }
    let lines = fs::read_to_string(&log).unwrap();
    let rows: Vec<_> = lines.lines().collect();
    assert!(rows.iter().position(|s| *s == "end a").unwrap() < rows.iter().position(|s| *s == "start b").unwrap(), "same-provider jobs are ordered: {rows:?}");
    assert!(rows.iter().position(|s| *s == "start c").unwrap() < rows.iter().position(|s| *s == "end a").unwrap(), "different providers overlap: {rows:?}");
    let logs: Value = proxy.client.get(format!("{}/api/logs", proxy.url)).bearer_auth("check-token").send().await.unwrap().json().await.unwrap();
    assert!(logs["lines"].as_array().unwrap().iter().any(|line| line["line"].as_str().unwrap_or_default().contains("Dubias check batch finished")));

    let response = proxy.client.post(format!("{}/api/checks", proxy.url)).bearer_auth("check-token").json(&json!({"models":[{"provider":"one","model":"slow"}]})).send().await.unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    for _ in 0..100 { if proxy.checks().await["results"][0]["status"] == "running" { break; } tokio::time::sleep(Duration::from_millis(20)).await; }
    let cancelled = proxy.client.delete(format!("{}/api/checks", proxy.url)).bearer_auth("check-token").send().await.unwrap();
    assert_eq!(cancelled.status(), reqwest::StatusCode::OK);
    for _ in 0..100 { if !proxy.checks().await["running"].as_bool().unwrap() { break; } tokio::time::sleep(Duration::from_millis(20)).await; }
    assert_eq!(proxy.checks().await["results"][0]["status"], "cancelled");
    let logs: Value = proxy.client.get(format!("{}/api/logs", proxy.url)).bearer_auth("check-token").send().await.unwrap().json().await.unwrap();
    assert!(logs["lines"].as_array().unwrap().iter().any(|line| line["line"].as_str().unwrap_or_default().contains("Dubias check cancelled: one/slow")));

    let response = proxy.client.post(format!("{}/api/checks", proxy.url)).bearer_auth("check-token").json(&json!({"models":[{"provider":"one","model":"slow"},{"provider":"one","model":"fast"}]})).send().await.unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    for _ in 0..100 { if proxy.checks().await["results"][0]["status"] == "running" { break; } tokio::time::sleep(Duration::from_millis(20)).await; }
    let cancelled = proxy.client.post(format!("{}/api/checks/cancel", proxy.url)).bearer_auth("check-token").json(&json!({"provider":"one","model":"slow"})).send().await.unwrap();
    assert_eq!(cancelled.status(), reqwest::StatusCode::OK);
    for _ in 0..100 { if !proxy.checks().await["running"].as_bool().unwrap() { break; } tokio::time::sleep(Duration::from_millis(20)).await; }
    let snapshot = proxy.checks().await;
    assert_eq!(snapshot["results"][0]["status"], "cancelled");
    assert_eq!(snapshot["results"][1]["status"], "done");
    let missing = proxy.client.post(format!("{}/api/checks/cancel", proxy.url)).bearer_auth("check-token").json(&json!({"provider":"one","model":"missing"})).send().await.unwrap();
    assert_eq!(missing.status(), reqwest::StatusCode::NOT_FOUND);

    // Back on the results screen discards the snapshot, including a batch that
    // is still running: its late writes must not bring the old cards back.
    let response = proxy.client.post(format!("{}/api/checks", proxy.url)).bearer_auth("check-token").json(&json!({"models":[{"provider":"one","model":"slow"}]})).send().await.unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    for _ in 0..100 { if proxy.checks().await["results"][0]["status"] == "running" { break; } tokio::time::sleep(Duration::from_millis(20)).await; }
    let cleared = proxy.client.post(format!("{}/api/checks/clear", proxy.url)).bearer_auth("check-token").send().await.unwrap();
    assert_eq!(cleared.status(), reqwest::StatusCode::OK);
    tokio::time::sleep(Duration::from_millis(150)).await;
    let snapshot = proxy.checks().await;
    assert_eq!(snapshot["running"], false);
    assert_eq!(snapshot["total"], 0);
    assert_eq!(snapshot["results"].as_array().unwrap().len(), 0);
    fs::remove_dir_all(dir).unwrap();
}
