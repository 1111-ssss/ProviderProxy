use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashMap, path::{Path, PathBuf}, sync::{atomic::{AtomicU64, Ordering}, Arc, Mutex}, time::Duration};
use tokio::process::Command;

use super::{routing::{map_headers, string_field, subst}, types::{AppState, Upstream}};

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct CheckPair { pub provider: String, pub model: String }

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CheckItem {
    pub provider: String,
    pub model: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Successful samples of the 3 requested, filled in while Dubias runs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<u8>,
    /// Samples that got a 2xx reply, filled in while Dubias runs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub responses: Option<u8>,
    /// Short live status of the attempt in flight.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// Epoch millis when the current model's attempt deadline expires.
    #[serde(rename = "deadlineMs", skip_serializing_if = "Option::is_none")]
    pub deadline_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct CheckSnapshot {
    pub running: bool,
    pub total: usize,
    pub completed: usize,
    pub results: Vec<CheckItem>,
}

#[derive(Default)]
struct Inner {
    snapshot: CheckSnapshot,
    cancel: Option<tokio::sync::watch::Sender<bool>>,
    item_cancel: Vec<tokio::sync::watch::Sender<bool>>,
    // Bumped by start and clear so a finishing batch cannot write into a newer
    // or discarded snapshot.
    generation: u64,
}

impl Default for CheckSnapshot {
    fn default() -> Self { Self { running: false, total: 0, completed: 0, results: vec![] } }
}

#[derive(Default)]
pub(crate) struct CheckManager { inner: Mutex<Inner> }

impl CheckManager {
    pub(crate) fn snapshot(&self) -> CheckSnapshot { self.inner.lock().unwrap().snapshot.clone() }
    pub(crate) fn cancel(&self) -> bool {
        let inner = self.inner.lock().unwrap();
        if let Some(cancel) = &inner.cancel { let _ = cancel.send(true); true } else { false }
    }
    pub(crate) fn clear(&self) {
        let mut inner = self.inner.lock().unwrap();
        if let Some(cancel) = &inner.cancel { let _ = cancel.send(true); }
        inner.generation = inner.generation.wrapping_add(1);
        inner.snapshot = CheckSnapshot::default();
        inner.cancel = None;
        inner.item_cancel.clear();
    }
    pub(crate) fn cancel_item(&self, provider: &str, model: &str) -> bool {
        let inner = self.inner.lock().unwrap();
        let Some(index) = inner.snapshot.results.iter().position(|item| item.provider == provider && item.model == model) else { return false; };
        let Some(cancel) = inner.item_cancel.get(index) else { return false; };
        let _ = cancel.send(true);
        true
    }
    pub(crate) fn start(self: &Arc<Self>, state: AppState, config: Value, pairs: Vec<CheckPair>, concurrency: usize, provider_concurrency: usize, timeout_sec: u64) -> Result<CheckSnapshot, &'static str> {
        let mut inner = self.inner.lock().unwrap();
        if inner.snapshot.running { return Err("A check batch is already running"); }
        inner.snapshot = CheckSnapshot {
            running: true, total: pairs.len(), completed: 0,
            results: pairs.iter().map(|p| CheckItem { provider: p.provider.clone(), model: p.model.clone(), status: "queued".into(), result: None, error: None, progress: None, responses: None, detail: None, deadline_ms: None }).collect(),
        };
        let (tx, rx) = tokio::sync::watch::channel(false);
        let mut item_senders = Vec::with_capacity(pairs.len());
        let mut item_receivers = Vec::with_capacity(pairs.len());
        for _ in &pairs {
            let (item_tx, item_rx) = tokio::sync::watch::channel(false);
            item_senders.push(item_tx);
            item_receivers.push(item_rx);
        }
        inner.cancel = Some(tx);
        inner.item_cancel = item_senders;
        inner.generation = inner.generation.wrapping_add(1);
        let generation = inner.generation;
        let manager = self.clone();
        let snapshot = inner.snapshot.clone();
        tokio::spawn(async move { manager.run(state, config, pairs, concurrency, provider_concurrency, timeout_sec, generation, rx, item_receivers).await; });
        Ok(snapshot)
    }
    async fn run(self: Arc<Self>, state: AppState, config: Value, pairs: Vec<CheckPair>, concurrency: usize, provider_concurrency: usize, timeout_sec: u64, generation: u64, mut cancel: tokio::sync::watch::Receiver<bool>, item_receivers: Vec<tokio::sync::watch::Receiver<bool>>) {
        use futures_util::stream::{FuturesUnordered, StreamExt};
        use tokio::task::JoinHandle;
        let mut item_cancel: HashMap<usize, _> = item_receivers.into_iter().enumerate().collect();
        let names: Vec<(String, String)> = pairs.iter().map(|p| (p.provider.clone(), p.model.clone())).collect();
        let providers = config.get("providers").and_then(Value::as_object);
        let work: Vec<(usize, Upstream)> = pairs.iter().enumerate().filter_map(|(i,p)| {
            let provider = providers?.get(&p.provider)?;
            let Some(base_url) = string_field(provider, "baseURL") else { self.mark(generation, i, "error", None, Some("Provider has no base URL".into())); return None; };
            Some((i, Upstream { name: p.provider.clone(), base_url:base_url.trim_end_matches('/').to_owned(), model:p.model.clone(), api_key:subst(&string_field(provider,"apiKey").unwrap_or_default()), headers:map_headers(provider.get("headers")) }))
        }).collect();
        let mut groups: HashMap<String, Vec<(usize, Upstream)>> = HashMap::new();
        for (i, upstream) in work { groups.entry(upstream.name.clone()).or_default().push((i, upstream)); }
        let mut groups: Vec<_> = groups.into_values().collect();
        groups.sort_by_key(|g| g.first().map(|v| v.0).unwrap_or(usize::MAX));
        let mut groups = groups.into_iter();
        let mut running: FuturesUnordered<JoinHandle<()>> = FuturesUnordered::new();
        loop {
            while running.len() < concurrency && !*cancel.borrow() {
                let Some(group) = groups.next() else { break };
                let group: Vec<_> = group.into_iter().map(|(index, upstream)| {
                    let item_rx = item_cancel.remove(&index).unwrap_or_else(|| tokio::sync::watch::channel(false).1);
                    (index, upstream, item_rx)
                }).collect();
                let manager = self.clone(); let mut token = cancel.clone(); let state = state.clone(); let names = names.clone();
                running.push(tokio::spawn(async move {
                    use futures_util::stream::{FuturesUnordered as InnerUnordered, StreamExt as InnerExt};
                    let group_limit = provider_concurrency.max(1);
                    let mut group = group.into_iter();
                    let mut active: InnerUnordered<_> = InnerUnordered::new();
                    loop {
                        while active.len() < group_limit && !*token.borrow() {
                            let Some((index, upstream, mut item_token)) = group.next() else { break };
                            let manager = manager.clone();
                            let state = state.clone();
                            let mut group_token = token.clone();
                            active.push(async move {
                                if *group_token.borrow() { return (index, "cancelled", None, Some("Check cancelled".to_string())); }
                                manager.mark_running(generation, index, timeout_sec);
                                super::metrics::push_log(&state, format!("Dubias check started: {}/{}", upstream.name, upstream.model));
                                let outcome = {
                                    let progress_manager = manager.clone();
                                    let progress = move |done: u8, responses: u8, detail: String, restarted: bool| progress_manager.set_progress(generation, index, done, responses, detail, restarted, timeout_sec);
                                    run_one(&upstream, &mut group_token, &mut item_token, timeout_sec, progress).await
                                };
                                let (status, result, error) = match outcome {
                                    Ok(value) => ("done", Some(value), None),
                                    Err(error) if error == "Check cancelled" => ("cancelled", None, Some(error)),
                                    Err(error) => ("error", None, Some(error)),
                                };
                                (index, status, result, error)
                            });
                        }
                        if active.is_empty() { break; }
                        tokio::select! {
                            _ = token.changed() => break,
                            Some((index, status, result, error)) = active.next() => {
                                let upstream_name = names.get(index).cloned().unwrap_or_default();
                                manager.mark(generation, index, status, result, error.clone());
                                super::metrics::push_log(&state, format!("Dubias check {}: {}/{}{}", status, upstream_name.0, upstream_name.1, error.map(|e| format!(" ({e})")).unwrap_or_default()));
                                if status == "cancelled" && *token.borrow() { break; }
                            }
                        }
                    }
                }));
            }
            if running.is_empty() { break; }
            tokio::select! { _ = cancel.changed() => {}, _ = running.next() => {} }
        }
        let cancelled = *cancel.borrow();
        let mut inner = self.inner.lock().unwrap();
        if inner.generation != generation { return; }
        for item in &mut inner.snapshot.results {
            if item.status == "queued" || (cancelled && item.status == "running") {
                super::metrics::push_log(&state, format!("Dubias check cancelled: {}/{}", item.provider, item.model));
                item.status = "cancelled".into(); item.error = Some("Check cancelled".into()); item.result = None;
            }
        }
        inner.snapshot.completed = inner.snapshot.results.iter().filter(|i| matches!(i.status.as_str(), "done" | "error" | "cancelled")).count();
        inner.snapshot.running = false;
        inner.cancel = None;
        inner.item_cancel.clear();
        super::metrics::push_log(&state, format!("Dubias check batch finished: {}/{} models completed, {} errors{}", inner.snapshot.completed, inner.snapshot.total, inner.snapshot.results.iter().filter(|i| i.status == "error").count(), if cancelled { " (cancelled)" } else { "" }));
    }
    fn mark_running(&self, generation: u64, index: usize, timeout_sec: u64) {
        let mut inner = self.inner.lock().unwrap();
        if inner.generation != generation { return; }
        if let Some(item) = inner.snapshot.results.get_mut(index) {
            item.status = "running".into();
            item.result = None;
            item.error = None;
            item.progress = None;
            item.responses = None;
            item.detail = None;
            item.deadline_ms = Some((super::metrics::now_ms() as u64).saturating_add(timeout_sec.saturating_mul(1000)));
        }
    }
    fn mark(&self, generation: u64, index: usize, status: &str, result: Option<Value>, error: Option<String>) {
        let mut inner = self.inner.lock().unwrap();
        if inner.generation != generation { return; }
        if let Some(item) = inner.snapshot.results.get_mut(index) { item.status=status.into(); item.result=result; item.error=error; item.progress=None; item.responses=None; item.detail=None; item.deadline_ms=None; }
        inner.snapshot.completed = inner.snapshot.results.iter().filter(|i| matches!(i.status.as_str(), "done" | "error" | "cancelled")).count();
    }
    fn set_progress(&self, generation: u64, index: usize, done: u8, responses: u8, detail: String, restarted: bool, timeout_sec: u64) {
        let mut inner = self.inner.lock().unwrap();
        if inner.generation != generation { return; }
        if let Some(item) = inner.snapshot.results.get_mut(index) {
            if item.status == "running" {
                item.progress = Some(done);
                item.responses = Some(responses);
                item.detail = Some(detail);
                // A retry starts a fresh attempt with its own Dubias timeout.
                if restarted { item.deadline_ms = Some((super::metrics::now_ms() as u64).saturating_add(timeout_sec.saturating_mul(1000))); }
            }
        }
    }
}

async fn run_one<F: Fn(u8, u8, String, bool) + Send + 'static>(upstream: &Upstream, cancel: &mut tokio::sync::watch::Receiver<bool>, item_cancel: &mut tokio::sync::watch::Receiver<bool>, timeout_sec: u64, progress: F) -> Result<Value, String> {
    if *cancel.borrow() || *item_cancel.borrow() { return Err("Check cancelled".into()); }
    let runner = runner_path()?;
    let script = latest_dubias_script().await?;
    if *cancel.borrow() || *item_cancel.borrow() { return Err("Check cancelled".into()); }
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let output = std::env::temp_dir().join(format!("pp-dubias-{}-{}.json", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let _ = std::fs::remove_file(&output);
    let mut command = build_command(runner, script, upstream, &output, timeout_sec);
    // Dubias targets the upstream URL directly and never receives a proxy alias.
    let mut child = command.kill_on_drop(true).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).spawn().map_err(|error| format!("Dubias runtime failed to start: {error}"))?;
    let stdout = child.stdout.take().ok_or("Dubias stdout unavailable")?;
    let stderr = child.stderr.take().ok_or("Dubias stderr unavailable")?;
    let stdout_task = tokio::spawn(async move { let mut bytes = Vec::new(); use tokio::io::AsyncReadExt; let _ = stdout.take(64 * 1024).read_to_end(&mut bytes).await; bytes });
    // stderr carries Dubias progress lines and the fetch events injected by
    // headers.mjs. The report itself goes to a file. Counting only accepted
    // samples feeds the three-step bar; fetch events tell the user whether the
    // model is answering at all.
    let stderr_task = tokio::spawn(async move {
        use tokio::io::{AsyncBufReadExt, BufReader};
        let mut reader = BufReader::new(stderr);
        let mut bytes = Vec::new();
        let mut live = Live::default();
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line).await {
                Ok(0) => break,
                Ok(_) => {
                    if bytes.len() < 64 * 1024 { bytes.extend_from_slice(line.as_bytes()); }
                    if live.apply(&line) {
                        let restarted = live.take_restarted();
                        progress(live.accepted(), live.answered(), live.detail(), restarted);
                    }
                }
                Err(_) => break,
            }
        }
        bytes
    });
    let status = tokio::select! {
        biased;
        _ = cancel.changed() => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = std::fs::remove_file(&output);
            return Err("Check cancelled".into());
        }
        _ = item_cancel.changed() => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = std::fs::remove_file(&output);
            return Err("Check cancelled".into());
        }
        status = tokio::time::timeout(Duration::from_secs(timeout_sec.saturating_mul(4).saturating_add(30)), child.wait()) => status.map_err(|_| "Dubias check timed out".to_string())?.map_err(|_| "Dubias check process failed".to_string())?,
    };
    let stdout = stdout_task.await.map_err(|_| "Dubias output read failed".to_string())?;
    let stderr = stderr_task.await.map_err(|_| "Dubias error read failed".to_string())?;
    if *cancel.borrow() || *item_cancel.borrow() { let _ = std::fs::remove_file(&output); return Err("Check cancelled".into()); }
    let report_file = std::fs::read(&output).ok().filter(|bytes| !bytes.is_empty());
    let _ = std::fs::remove_file(&output);
    let report: &[u8] = report_file.as_deref().unwrap_or(&stdout);
    // Dubias exits with 1 when individual samples fail but still writes a
    // report -- sometimes without `analysis` when nothing could be scored.
    // Keeping it lets the UI show the round errors instead of a blank failure.
    if !report.is_empty() {
        if let Ok(value) = serde_json::from_slice::<Value>(report) {
            let batch = value.get("schema").and_then(Value::as_str) == Some("fpd-detection-batch-v1");
            let report = if batch { value.get("results").and_then(Value::as_array).and_then(|a| a.first()).cloned().unwrap_or(Value::Null) } else { value };
            if report.get("schema").and_then(Value::as_str) == Some("fpd-detection-v1") && report.get("rounds").is_some_and(Value::is_array) {
                let mut report = report;
                flag_empty_samples(&mut report);
                return Ok(report);
            }
            if !status.success() {
                return Err(safe_error(&String::from_utf8_lossy(&stderr), "", upstream, status.code()));
            }
        }
    }
    if !status.success() {
        return Err(safe_error(&String::from_utf8_lossy(&stderr), &String::from_utf8_lossy(&stdout), upstream, status.code()));
    }
    Err("Dubias returned invalid JSON".into())
}

/// Dubias counts a sample as answered whenever it returns a complete state,
/// even if the provider sent an empty body. An empty reply is no answer, and a
/// score that may include one cannot be trusted: mark the samples and drop the
/// round analysis so the card shows the real reason instead of a percent.
fn flag_empty_samples(report: &mut Value) {
    let mut any_empty = false;
    if let Some(rounds) = report.get_mut("rounds").and_then(Value::as_array_mut) {
        for round in rounds.iter_mut() {
            let Some(samples) = round.get_mut("samples").and_then(Value::as_array_mut) else { continue };
            let is_empty = |sample: &Value| ["rawText", "text"].iter().all(|key| sample.get(*key).and_then(Value::as_str).is_none_or(|text| text.trim().is_empty()));
            let mut empty = false;
            for sample in samples.iter_mut().filter(|sample| is_empty(sample)) {
                empty = true;
                if let Some(object) = sample.as_object_mut() {
                    object.insert("state".into(), Value::String("failed".into()));
                    object.insert("error".into(), Value::String("Модель ответила пусто".into()));
                }
            }
            if empty {
                any_empty = true;
                if let Some(object) = round.as_object_mut() {
                    object.remove("analysis");
                    object.insert("error".into(), Value::String("Модель ответила пусто".into()));
                }
            }
        }
    }
    // A single round also mirrors its analysis at the top level.
    if any_empty {
        if let Some(object) = report.as_object_mut() { object.remove("analysis"); }
    }
}

/// State of the attempts currently in flight, built from Dubias stderr lines
/// and fetch events emitted by headers.mjs.
#[derive(Default)]
struct Live {
    // Sample index -> (accepted, got a reply)
    attempts: HashMap<usize, (bool, bool)>,
    // Request id from headers.mjs -> sample index
    pending: HashMap<u64, usize>,
    // Request body key -> sample index, so a retry maps to the same sample
    keys: HashMap<String, usize>,
    // Consecutive failed attempts per sample, for the "[xN]" status.
    failures: HashMap<usize, u32>,
    // Set when a retry of a known sample starts, so the deadline resets.
    restarted: bool,
    order: Vec<(u64, usize)>,
    tail: Option<String>,
}

/// Dubias retries a failed sample twice (`--retries 2`), so the third
/// consecutive failure is the final one and gets an `[x3]` marker instead of
/// "пробую ещё раз".
const LIVE_RETRIES: u32 = 2;

impl Live {
    fn apply(&mut self, raw: &str) -> bool {
        if let Some(event) = fetch_event(raw) {
            match event {
                FetchEvent::Start { id, key } => {
                    // Dubias runs samples one at a time (-p 1), so each new
                    // request body is the next sample; retries repeat the key.
                    let next = self.keys.len() + 1;
                    let known = self.keys.contains_key(&key);
                    let index = *self.keys.entry(key).or_insert(next);
                    if known { self.restarted = true; }
                    self.pending.insert(id, index);
                    self.order.push((id, index));
                    // Keep the retry note from the previous attempt visible
                    // until the next reply arrives.
                    return true;
                }
                FetchEvent::Headers { id, status, empty } => {
                    if let Some(&index) = self.pending.get(&id) {
                        if (200..300).contains(&status) {
                            self.attempts.entry(index).or_insert((false, false)).1 = true;
                            self.failures.remove(&index);
                            self.tail = Some("ответ получен, читаю тело…".into());
                        } else {
                            let reason = if empty { "модель вернула пустой ответ".to_string() } else { format!("ошибка {status}") };
                            let count = self.failures.entry(index).or_insert(0);
                            *count += 1;
                            let count = *count;
                            self.tail = Some(if count > LIVE_RETRIES {
                                format!("{reason} [x{count}]")
                            } else if count > 1 {
                                format!("{reason} [x{count}], пробую ещё раз")
                            } else {
                                format!("{reason}, пробую ещё раз")
                            });
                        }
                    }
                    return true;
                }
                FetchEvent::First { id } => {
                    if self.pending.contains_key(&id) {
                        self.tail = Some("ответ пошёл, читаю…".into());
                    }
                    return true;
                }
                FetchEvent::Error { id } => {
                    if let Some(&index) = self.pending.get(&id) {
                        let count = self.failures.entry(index).or_insert(0);
                        *count += 1;
                        let count = *count;
                        self.tail = Some(if count > LIVE_RETRIES {
                            format!("ошибка сети [x{count}]")
                        } else if count > 1 {
                            format!("ошибка сети [x{count}], пробую ещё раз")
                        } else {
                            "ошибка сети, пробую ещё раз".into()
                        });
                    }
                    return true;
                }
                FetchEvent::End { id } => {
                    self.pending.remove(&id);
                    self.order.retain(|(request, _)| *request != id);
                    // A successful body is done; an error note stays so the
                    // user sees why the retry is starting.
                    if self.tail.as_deref() == Some("ответ получен, читаю тело…") { self.tail = None; }
                    return true;
                }
            }
        }
        if let Some((index, ok)) = sample_progress(raw) {
            if ok {
                self.attempts.entry(index).and_modify(|entry| entry.0 = true).or_insert((true, true));
                self.failures.remove(&index);
                self.tail = None;
            } else {
                self.attempts.entry(index).and_modify(|entry| entry.0 = false).or_insert((false, false));
            }
            return true;
        }
        false
    }
    fn take_restarted(&mut self) -> bool { std::mem::take(&mut self.restarted) }
    fn accepted(&self) -> u8 { self.attempts.values().filter(|(ok, _)| *ok).count() as u8 }
    fn answered(&self) -> u8 { self.attempts.values().filter(|(_, got)| *got).count() as u8 }
    fn detail(&self) -> String {
        if let Some(tail) = &self.tail { return tail.clone(); }
        if self.answered() == 0 { return "модель ещё не ответила".into(); }
        if !self.order.is_empty() { return "жду ответ".into(); }
        String::new()
    }
}

enum FetchEvent {
    Start { id: u64, key: String },
    Headers { id: u64, status: u16, empty: bool },
    First { id: u64 },
    Error { id: u64 },
    End { id: u64 },
}

fn fetch_event(raw: &str) -> Option<FetchEvent> {
    let text = raw.trim();
    let payload = text.strip_prefix("\u{1f}PP ")?;
    let value: Value = serde_json::from_str(payload).ok()?;
    let id = value.get("id")?.as_u64()?;
    match value.get("event")?.as_str()? {
        "start" => Some(FetchEvent::Start { id, key: value.get("key").and_then(Value::as_str).map(str::to_owned)? }),
        "headers" => Some(FetchEvent::Headers { id, status: value.get("status").and_then(Value::as_u64)? as u16, empty: value.get("empty").and_then(Value::as_bool).unwrap_or(false) }),
        "first" => Some(FetchEvent::First { id }),
        "error" => Some(FetchEvent::Error { id }),
        "end" => Some(FetchEvent::End { id }),
        _ => None,
    }
}

fn sample_progress(raw: &str) -> Option<(usize, bool)> {
    let mut line = String::new();
    let mut escape = false;
    for ch in raw.rsplit('\r').next().unwrap_or("").chars() {
        if escape { if ch.is_ascii_alphabetic() { escape = false; } continue; }
        if ch == '\u{1b}' { escape = true; continue; }
        if !ch.is_control() { line.push(ch); }
    }
    let marker = "Sample ";
    let start = line.find(marker)? + marker.len();
    let rest = &line[start..];
    let index_len = rest.bytes().take_while(u8::is_ascii_digit).count();
    let index: usize = rest[..index_len].parse().ok()?;
    let tail = &rest[index_len..];
    let ok = tail.contains(": Complete (") || tail.contains(": Capped (");
    let failed = tail.contains(": Failed (") || tail.contains(": Cancelled (");
    (ok || failed).then_some((index, ok))
}

fn build_command(runner: PathBuf, script: PathBuf, upstream: &Upstream, output: &Path, timeout_sec: u64) -> Command {
    let mut command = Command::new(runner);
    use base64::Engine;
    let preload = base64::engine::general_purpose::STANDARD.encode(include_str!("../../vendor/dubias/headers.mjs"));
    if !cfg!(debug_assertions) { command.arg("--import").arg(format!("data:text/javascript;base64,{preload}")); }
    #[cfg(debug_assertions)] command.arg("--import").arg(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("vendor/dubias/headers.mjs"));
    command.env("PP_DUBIAS_HEADERS", serde_json::to_string(&upstream.headers).unwrap());
    command.env("PP_DUBIAS_BASE_URL", &upstream.base_url);
    command.env("API_KEY", &upstream.api_key);
    command.arg(script).arg("-b").arg(&upstream.base_url).arg("-a").arg("cc").arg("-m").arg(&upstream.model).arg("--count").arg("3").arg("-p").arg("1").arg("-n").arg("1").arg("--retries").arg("2").arg("--no-stream").arg("--output").arg(output).arg("--no-update-check").arg("--timeout").arg(timeout_sec.to_string());
    command.env("FPD_NO_UPDATE_CHECK", "1");
    #[cfg(debug_assertions)] command.current_dir(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("vendor/dubias"));
    for (key, value) in &upstream.headers {
        command.env(format!("PP_DUBIAS_HEADER_{}", key.to_ascii_uppercase().replace('-', "_")), value);
    }
    command
}

fn safe_error(stderr: &str, stdout: &str, upstream: &Upstream, code: Option<i32>) -> String {
    fn json_message(text: &str) -> Option<String> {
        let value: Value = serde_json::from_str(text.trim()).ok()?;
        let text = value.get("error")
            .and_then(|error| error.as_str().map(str::to_owned).or_else(|| error.get("message").and_then(Value::as_str).map(str::to_owned)))
            .or_else(|| value.get("message").and_then(Value::as_str).map(str::to_owned))?;
        let text = text.trim();
        (!text.is_empty() && !text.starts_with('{')).then(|| text.to_string())
    }
    fn clean(line: &str) -> Option<String> {
        let line = line.trim();
        if line.len() <= 2 || line.starts_with('\u{1f}') || line.starts_with("at ") || line.starts_with("node:") || line.starts_with("file://")
            || line.starts_with("Use --help") || line.starts_with('^') || (line.starts_with('"') && line.contains("\":")) {
            return None;
        }
        if let Some(start) = line.find('{') {
            if let Some(message) = json_message(&line[start..]) { return Some(message); }
        }
        let line = line.strip_prefix("Error:").unwrap_or(line).trim();
        (!line.is_empty() && !line.chars().all(|c| "{}[](),;:\"".contains(c))).then(|| line.to_string())
    }
    let mut lines: Vec<String> = Vec::new();
    for line in stderr.lines().chain(stdout.lines()) {
        let Some(line) = clean(line) else { continue };
        if lines.last() != Some(&line) { lines.push(line); }
    }
    while lines.len() > 2 { lines.remove(0); }
    let mut text = if lines.is_empty() {
        code.map(|code| format!("Dubias завершился с кодом {code} без текста ошибки")).unwrap_or_else(|| "Dubias завершился без текста ошибки".into())
    } else {
        lines.join(" · ")
    };
    for secret in std::iter::once(&upstream.api_key).chain(upstream.headers.values()) {
        if !secret.is_empty() { text = text.replace(secret, "[redacted]"); }
    }
    text.chars().take(500).collect()
}

fn runner_path() -> Result<PathBuf,String> {
    if let Ok(path) = std::env::var("PP_DUBIAS_RUNNER") { return Ok(path.into()); }
    let exe = std::env::current_exe().map_err(|_| "Cannot locate application".to_string())?;
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    let bundled = exe.parent().unwrap_or(std::path::Path::new(".")).join("dubias-runtime").join(name);
    if bundled.exists() { return Ok(bundled); }
    // Local release builds run from target/release without the packaged sidecars.
    Ok(PathBuf::from(if cfg!(windows) { "node.exe" } else { "node" }))
}
async fn latest_dubias_script() -> Result<PathBuf, String> {
    if let Ok(path) = std::env::var("PP_DUBIAS_SCRIPT") { return Ok(path.into()); }
    static UPDATE: tokio::sync::Mutex<Option<(std::time::Instant, PathBuf)>> = tokio::sync::Mutex::const_new(None);
    let mut update = UPDATE.lock().await;
    if let Some((checked, path)) = update.as_ref() {
        if checked.elapsed() < Duration::from_secs(6 * 3600) { return Ok(path.clone()); }
    }
    let path = update_dubias().await;
    *update = Some((std::time::Instant::now(), path.clone()));
    Ok(path)
}

async fn update_dubias() -> PathBuf {
    if let Ok(path) = std::env::var("PP_DUBIAS_SCRIPT") { return path.into(); }
    let mut fallback = bundled_dubias_script().ok();
    if let Some(data_dir) = dirs::data_local_dir() {
        let root = data_dir.join("provider-proxy").join("dubias");
        if let Ok(version) = std::fs::read_to_string(root.join("version")) {
            let version = version.trim();
            let cached_package = root.join(version).join("node_modules/lmfpd");
            if valid_dubias_package(&cached_package) { fallback = Some(cached_package.join("bin/fpd.js")); }
            let package = cached_package;
            if valid_dubias_package(&package) && std::fs::metadata(root.join("checked")).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age < Duration::from_secs(6 * 3600)) { return package.join("bin/fpd.js"); }
        }
    }
    if std::env::var_os("PP_DISABLE_UPDATES").is_some() { return fallback.unwrap_or_default(); }
    let updated = async {
        let client = reqwest::Client::builder().timeout(Duration::from_secs(8)).build().ok()?;
        let metadata: Value = client.get("https://registry.npmjs.org/lmfpd/latest").send().await.ok()?.error_for_status().ok()?.json().await.ok()?;
        let version = metadata.get("version")?.as_str()?;
        if version.is_empty() || version.len() > 64 || matches!(version, "." | "..") || !version.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+' )) { return None; }
        let dist = metadata.get("dist")?;
        let tarball = dist.get("tarball")?.as_str()?;
        if !tarball.starts_with("https://registry.npmjs.org/") { return None; }
        let integrity = dist.get("integrity")?.as_str()?.strip_prefix("sha512-")?;
        let cache_root = dirs::data_local_dir()?.join("provider-proxy").join("dubias");
        let root = cache_root.join(version);
        let package_root = root.join("node_modules/lmfpd");
        let script = package_root.join("bin/fpd.js");
        if valid_dubias_package(&package_root) && std::fs::read_to_string(cache_root.join("version")).ok().as_deref() == Some(version) { return Some(script); }
        let response = client.get(tarball).send().await.ok()?.error_for_status().ok()?;
        const MAX_DOWNLOAD: usize = 32 * 1024 * 1024;
        if response.content_length().is_some_and(|length| length > MAX_DOWNLOAD as u64) { return None; }
        let mut stream = response.bytes_stream();
        let mut bytes = Vec::new();
        use futures_util::StreamExt;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.ok()?;
            if bytes.len().saturating_add(chunk.len()) > MAX_DOWNLOAD { return None; }
            bytes.extend_from_slice(&chunk);
        }
        use base64::Engine;
        let expected = base64::engine::general_purpose::STANDARD.decode(integrity).ok()?;
        use sha2::Digest;
        if sha2::Sha512::digest(&bytes).as_slice() != expected.as_slice() { return None; }
        let staging = cache_root.join(format!("{version}.staging-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&staging);
        let stage_package = staging.join("node_modules/lmfpd");
        std::fs::create_dir_all(&stage_package).ok()?;
        let bundled_deps = bundled_dubias_root().ok()?.join("node_modules");
        copy_tree(&bundled_deps, &staging.join("node_modules")).ok()?;
        let decoder = flate2::read::GzDecoder::new(bytes.as_slice());
        let mut archive = tar::Archive::new(decoder);
        let entries = archive.entries().ok()?;
        let mut extracted = 0u64;
        for entry in entries {
            let mut entry = entry.ok()?;
            let path = entry.path().ok()?.into_owned();
            if path.is_absolute() || path.components().any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::RootDir | std::path::Component::Prefix(_))) { return None; }
            let text = path.to_string_lossy();
            let Some(relative) = text.strip_prefix("package/") else { continue };
            let relative = Path::new(relative);
            if !(relative.starts_with("bin/") || relative.starts_with("data/") || matches!(relative.to_str()?, "package.json" | "LICENSE" | "README.md")) { continue; }
            if !entry.header().entry_type().is_file() && !entry.header().entry_type().is_dir() { return None; }
            if entry.header().entry_type().is_file() {
                extracted = extracted.checked_add(entry.header().size().ok()?)?;
                if extracted > 64 * 1024 * 1024 { return None; }
            }
            let target = stage_package.join(relative);
            if entry.header().entry_type().is_dir() { std::fs::create_dir_all(&target).ok()?; } else {
                if let Some(parent) = target.parent() { std::fs::create_dir_all(parent).ok()?; }
                let mut output = std::fs::File::create(&target).ok()?;
                std::io::copy(&mut entry, &mut output).ok()?;
            }
        }
        if !valid_dubias_package(&stage_package) { let _ = std::fs::remove_dir_all(&staging); return None; }
        std::fs::create_dir_all(&cache_root).ok()?;
        let _ = std::fs::remove_dir_all(&root);
        std::fs::rename(&staging, &root).ok()?;
        std::fs::write(cache_root.join("version"), version).ok()?;
        std::fs::write(cache_root.join("checked"), "ok").ok()?;
        Some(root.join("node_modules/lmfpd/bin/fpd.js"))
    }.await;
    updated.unwrap_or_else(|| fallback.unwrap_or_default())
}

fn valid_dubias_package(package: &Path) -> bool {
    ["bin/fpd.js", "package.json", "LICENSE", "README.md"]
        .iter()
        .all(|path| package.join(path).is_file())
}

fn copy_tree(source: &Path, target: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(target)?;
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let from = entry.path();
        let to = target.join(entry.file_name());
        if from.is_dir() { copy_tree(&from, &to)?; } else { std::fs::copy(from, to)?; }
    }
    Ok(())
}

fn bundled_dubias_root() -> Result<PathBuf, String> {
    let sidecar = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf)).unwrap_or_default().join("dubias");
    if valid_dubias_package(&sidecar.join("node_modules/lmfpd")) { return Ok(sidecar); }
    let local = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("vendor/dubias");
    if valid_dubias_package(&local.join("node_modules/lmfpd")) { return Ok(local); }
    embedded_dubias_root()
}

fn bundled_dubias_script() -> Result<PathBuf, String> {
    Ok(bundled_dubias_root()?.join("node_modules/lmfpd/bin/fpd.js"))
}

const EMBEDDED_DUBIAS: &[u8] = include_bytes!("../../vendor/dubias/vendor.tgz");

fn embedded_dubias_root() -> Result<PathBuf, String> {
    let root = dirs::data_local_dir().ok_or("Cannot locate app data directory")?.join("provider-proxy").join("dubias").join("embedded");
    if valid_dubias_package(&root.join("node_modules/lmfpd")) { return Ok(root); }
    let staging = root.with_file_name(format!("embedded.staging-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&staging);
    extract_dubias_archive(EMBEDDED_DUBIAS, &staging)?;
    if !valid_dubias_package(&staging.join("node_modules/lmfpd")) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err("Embedded Dubias package is incomplete".into());
    }
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(root.parent().unwrap_or(Path::new("."))).map_err(|error| error.to_string())?;
    std::fs::rename(&staging, &root).map_err(|error| error.to_string())?;
    Ok(root)
}

fn extract_dubias_archive(bytes: &[u8], target: &Path) -> Result<(), String> {
    let decoder = flate2::read::GzDecoder::new(bytes);
    let mut archive = tar::Archive::new(decoder);
    let entries = archive.entries().map_err(|error| error.to_string())?;
    let mut extracted = 0u64;
    for entry in entries {
        let mut entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path().map_err(|error| error.to_string())?.into_owned();
        if path.is_absolute() || path.components().any(|part| !matches!(part, std::path::Component::Normal(_))) { return Err("Unsafe path in embedded Dubias archive".into()); }
        if entry.header().entry_type().is_file() {
            extracted = extracted.checked_add(entry.header().size().map_err(|error| error.to_string())?).ok_or("Embedded Dubias archive is too large")?;
            if extracted > 128 * 1024 * 1024 { return Err("Embedded Dubias archive is too large".into()); }
        }
        let destination = target.join(&path);
        if entry.header().entry_type().is_dir() {
            std::fs::create_dir_all(&destination).map_err(|error| error.to_string())?;
        } else if entry.header().entry_type().is_file() {
            if let Some(parent) = destination.parent() { std::fs::create_dir_all(parent).map_err(|error| error.to_string())?; }
            let mut output = std::fs::File::create(&destination).map_err(|error| error.to_string())?;
            std::io::copy(&mut entry, &mut output).map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    static ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    #[cfg(unix)]
    #[tokio::test]
    async fn injected_script_returns_full_detection_report_without_network() {
        let _env = ENV_LOCK.lock().await;
        use std::os::unix::fs::PermissionsExt;
        let directory = std::env::temp_dir().join(format!("pp-dubias-test-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        let runner = directory.join("fake-node");
        std::fs::write(&runner, "#!/bin/sh\nprintf '%s' '{\"schema\":\"fpd-detection-v1\",\"rounds\":[{}],\"analysis\":{\"results\":[]}}'\n").unwrap();
        std::fs::set_permissions(&runner, std::fs::Permissions::from_mode(0o755)).unwrap();
        let script = directory.join("fake-fpd.js");
        std::fs::write(&script, "").unwrap();
        std::env::set_var("PP_DUBIAS_RUNNER", &runner);
        std::env::set_var("PP_DUBIAS_SCRIPT", &script);
        let upstream = Upstream { name: "p".into(), base_url: "http://127.0.0.1:1/v1".into(), model: "m".into(), api_key: "fake".into(), headers: HashMap::new() };
        let (_tx, mut rx) = tokio::sync::watch::channel(false);
        let (_item_tx, mut item_rx) = tokio::sync::watch::channel(false);
        let result = run_one(&upstream, &mut rx, &mut item_rx, 120, |_, _, _, _| {}).await.unwrap();
        assert_eq!(result["schema"], "fpd-detection-v1");
        assert!(result["rounds"].is_array());
        std::env::remove_var("PP_DUBIAS_RUNNER");
        std::env::remove_var("PP_DUBIAS_SCRIPT");
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_report_with_round_errors_survives_exit_code_one() {
        let _env = ENV_LOCK.lock().await;
        use std::os::unix::fs::PermissionsExt;
        let directory = std::env::temp_dir().join(format!("pp-dubias-partial-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        let runner = directory.join("fake-node");
        std::fs::write(&runner, "#!/bin/sh\nprintf '%s' '{\"schema\":\"fpd-detection-v1\",\"rounds\":[{\"error\":\"sample timeout\"}]}'\nexit 1\n").unwrap();
        std::fs::set_permissions(&runner, std::fs::Permissions::from_mode(0o755)).unwrap();
        let script = directory.join("fake-fpd.js");
        std::fs::write(&script, "").unwrap();
        std::env::set_var("PP_DUBIAS_RUNNER", &runner);
        std::env::set_var("PP_DUBIAS_SCRIPT", &script);
        let upstream = Upstream { name: "p".into(), base_url: "http://127.0.0.1:1/v1".into(), model: "m".into(), api_key: "fake".into(), headers: HashMap::new() };
        let (_tx, mut rx) = tokio::sync::watch::channel(false);
        let (_item_tx, mut item_rx) = tokio::sync::watch::channel(false);
        let result = run_one(&upstream, &mut rx, &mut item_rx, 120, |_, _, _, _| {}).await.unwrap();
        assert_eq!(result["rounds"][0]["error"], "sample timeout");
        std::env::remove_var("PP_DUBIAS_RUNNER");
        std::env::remove_var("PP_DUBIAS_SCRIPT");
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn output_file_report_and_live_progress_survive_exit_code_one() {
        let _env = ENV_LOCK.lock().await;
        use std::os::unix::fs::PermissionsExt;
        let directory = std::env::temp_dir().join(format!("pp-dubias-output-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        let runner = directory.join("fake-node");
        std::fs::write(&runner, "#!/bin/sh\nout=\nprev=\nfor arg in \"$@\"; do\n  if [ \"$prev\" = \"--output\" ]; then out=\"$arg\"; fi\n  prev=\"$arg\"\ndone\nprintf '[1/1] Sample 1: Complete (6/6)\\n[1/1] Not scored: HTTP 503\\n' >&2\nprintf '%s' '{\"schema\":\"fpd-detection-v1\",\"rounds\":[{\"error\":\"HTTP 503\"}]}' > \"$out\"\nexit 1\n").unwrap();
        std::fs::set_permissions(&runner, std::fs::Permissions::from_mode(0o755)).unwrap();
        let script = directory.join("fake-fpd.js");
        std::fs::write(&script, "").unwrap();
        std::env::set_var("PP_DUBIAS_RUNNER", &runner);
        std::env::set_var("PP_DUBIAS_SCRIPT", &script);
        let upstream = Upstream { name: "p".into(), base_url: "http://127.0.0.1:1/v1".into(), model: "m".into(), api_key: "fake".into(), headers: HashMap::new() };
        let (_tx, mut rx) = tokio::sync::watch::channel(false);
        let (_item_tx, mut item_rx) = tokio::sync::watch::channel(false);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = seen.clone();
        let result = run_one(&upstream, &mut rx, &mut item_rx, 120, move |done, responses, _detail, _| sink.lock().unwrap().push((done, responses))).await.unwrap();
        assert_eq!(result["rounds"][0]["error"], "HTTP 503");
        assert_eq!(*seen.lock().unwrap(), vec![(1, 1)]);
        std::env::remove_var("PP_DUBIAS_RUNNER");
        std::env::remove_var("PP_DUBIAS_SCRIPT");
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn embedded_dubias_archive_extracts_a_complete_package() {
        let directory = std::env::temp_dir().join(format!("pp-dubias-embedded-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        extract_dubias_archive(EMBEDDED_DUBIAS, &directory).unwrap();
        assert!(valid_dubias_package(&directory.join("node_modules/lmfpd")));
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn errors_redact_provider_credentials_and_headers() {
        let upstream = Upstream { name: "p".into(), base_url: "https://example.com/v1".into(), model: "m".into(), api_key: "secret-key".into(), headers: HashMap::from([("x-token".into(), "header-secret".into())]) };
        let error = safe_error("}\nError: request failed secret-key header-secret\n}", "", &upstream, Some(1));
        assert!(!error.contains("secret-key"));
        assert!(!error.contains("header-secret"));
        assert!(error.contains("request failed"));
        assert!(!error.starts_with('}'));
        let error = safe_error("Error: {\"error\":{\"message\":\"Invalid API key secret-key\"}}", "", &upstream, Some(1));
        assert_eq!(error, "Invalid API key [redacted]");
    }

    #[test]
    fn command_uses_direct_provider_url_model_and_scored_sample_count() {
        let upstream = Upstream { name: "p".into(), base_url: "https://provider.example/v1".into(), model: "provider-model-id".into(), api_key: "provider-secret".into(), headers: HashMap::new() };
        let command = build_command(PathBuf::from("fake-node"), PathBuf::from("fake-fpd.js"), &upstream, Path::new("/tmp/pp-report.json"), 120);
        let args: Vec<_> = command.as_std().get_args().map(|v| v.to_string_lossy().into_owned()).collect();
        assert!(args.windows(2).any(|pair| pair == ["-b", "https://provider.example/v1"]));
        assert!(!args.iter().any(|arg| arg.contains("provider-secret")));
        assert_eq!(command.as_std().get_envs().find(|(key, _)| *key == "API_KEY").unwrap().1.unwrap(), "provider-secret");
        assert!(args.windows(2).any(|pair| pair == ["-m", "provider-model-id"]));
        assert!(args.windows(2).any(|pair| pair == ["--count", "3"]));
        assert!(args.windows(2).any(|pair| pair == ["-p", "1"]));
        assert!(args.windows(2).any(|pair| pair == ["-n", "1"]));
        assert!(args.windows(2).any(|pair| pair == ["--retries", "2"]));
        assert!(args.windows(2).any(|pair| pair == ["--timeout", "120"]));
        assert!(args.iter().any(|arg| arg == "--no-stream"));
        assert!(args.windows(2).any(|pair| pair == ["--output", "/tmp/pp-report.json"]));
        assert!(!args.iter().any(|arg| arg == "--json"));
        assert!(!args.iter().any(|arg| arg.contains("127.0.0.1:8787")));
    }

    #[test]
    fn empty_replies_are_not_counted_as_answers() {
        let mut report = serde_json::json!({
            "schema": "fpd-detection-v1",
            "analysis": { "decision": "partial", "results": [] },
            "rounds": [
                {
                    "analysis": { "decision": "scored", "results": [] },
                    "samples": [
                        { "state": "complete", "text": "", "rawText": "" },
                        { "state": "complete", "text": "1, 2, 3", "rawText": "1, 2, 3" }
                    ]
                },
                {
                    "analysis": { "decision": "scored", "results": [] },
                    "samples": [
                        { "state": "complete", "text": "  \n ", "rawText": "" },
                        { "state": "complete", "text": "", "rawText": "   " }
                    ]
                }
            ]
        });
        flag_empty_samples(&mut report);
        assert_eq!(report["rounds"][0]["samples"][0]["error"], "Модель ответила пусто");
        assert_eq!(report["rounds"][0]["samples"][0]["state"], "failed");
        assert!(report["rounds"][0]["samples"][1].get("error").is_none());
        assert!(report.get("analysis").is_none());
        assert_eq!(report["rounds"][0]["error"], "Модель ответила пусто");
        assert!(report["rounds"][0].get("analysis").is_none());
        assert_eq!(report["rounds"][1]["error"], "Модель ответила пусто");
        assert_eq!(report["rounds"][1]["samples"][0]["error"], "Модель ответила пусто");
        assert!(report["rounds"][1].get("analysis").is_none());
    }

    #[test]
    fn live_status_tracks_answers_and_hang() {
        let mut live = Live::default();
        live.apply("\u{1f}PP {\"event\":\"start\",\"id\":1,\"key\":\"a\"}\n");
        assert_eq!((live.accepted(), live.answered()), (0, 0));
        assert_eq!(live.detail(), "модель ещё не ответила");
        live.apply("\u{1f}PP {\"event\":\"headers\",\"id\":1,\"status\":200}\n");
        assert_eq!(live.answered(), 1);
        assert_eq!(live.detail(), "ответ получен, читаю тело…");
        live.apply("\u{1f}PP {\"event\":\"end\",\"id\":1}\n");
        assert_eq!(live.detail(), "");
        live.apply("[1/1] Sample 1: Failed (0/320) · fetch failed\n");
        assert_eq!((live.accepted(), live.answered()), (0, 1));
        // Retry of the same sample reuses the sample slot and names the error.
        live.apply("\u{1f}PP {\"event\":\"start\",\"id\":2,\"key\":\"a\"}\n");
        live.apply("\u{1f}PP {\"event\":\"headers\",\"id\":2,\"status\":503}\n");
        assert_eq!(live.detail(), "ошибка 503, пробую ещё раз");
        assert_eq!(live.answered(), 1);
        live.apply("\u{1f}PP {\"event\":\"end\",\"id\":2}\n");
        live.apply("[1/1] Sample 1 (retry 1/2): Failed (0/320) · Too few valid numbers\n");
        assert_eq!(live.answered(), 1);
        live.apply("\u{1f}PP {\"event\":\"start\",\"id\":3,\"key\":\"a\"}\n");
        live.apply("\u{1f}PP {\"event\":\"headers\",\"id\":3,\"status\":502,\"empty\":true}\n");
        assert_eq!(live.detail(), "модель вернула пустой ответ [x2], пробую ещё раз");
        live.apply("\u{1f}PP {\"event\":\"start\",\"id\":4,\"key\":\"a\"}\n");
        live.apply("\u{1f}PP {\"event\":\"headers\",\"id\":4,\"status\":502,\"empty\":true}\n");
        assert_eq!(live.detail(), "модель вернула пустой ответ [x3]");
        live.apply("\u{1f}PP {\"event\":\"start\",\"id\":5,\"key\":\"a\"}\n");
        live.apply("[1/1] Sample 1 (retry 2/2): Capped (320/320)\n");
        assert_eq!(live.accepted(), 1);
        assert_eq!(live.detail(), "жду ответ");
        live.apply("\u{1f}PP {\"event\":\"start\",\"id\":6,\"key\":\"b\"}\n");
        assert_eq!(live.detail(), "жду ответ");
    }

    #[test]
    fn sample_progress_counts_only_accepted_answers() {
        assert_eq!(sample_progress("[1/1] Sample 1: Complete (293/293)\n"), Some((1, true)));
        assert_eq!(sample_progress("[1/1] Sample 2 (retry 1/2): Capped (321/321)"), Some((2, true)));
        assert_eq!(sample_progress("\u{1b}[2K[1/1] Sample 3: Failed (0/320) · Too few valid numbers: 0; need at least 176."), Some((3, false)));
        assert_eq!(sample_progress("[1/1] Sample 2: Failed (0/311) · fetch failed"), Some((2, false)));
        assert_eq!(sample_progress("[1/1] Sample 2: Failed (0/311) · Timed out after 180s waiting for the JSON response."), Some((2, false)));
        assert_eq!(sample_progress("[1/1] Sample 1: Cancelled (0/320)"), Some((1, false)));
        assert_eq!(sample_progress("[1/1] Not scored: No valid samples."), None);
        assert_eq!(sample_progress("Some unrelated dashboard line"), None);
    }
}
