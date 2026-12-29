use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex, RwLock},
    time::Instant,
};

use super::config::Storage;

#[derive(Debug, Clone)]
pub(crate) struct Upstream {
    pub(crate) name: String,
    pub(crate) base_url: String,
    pub(crate) model: String,
    pub(crate) api_key: String,
    pub(crate) headers: HashMap<String, String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(default)]
pub(crate) struct ProviderUsage {
    pub(crate) requests: u64,
    pub(crate) ok: u64,
    pub(crate) limits: u64,
    pub(crate) errors: u64,
    #[serde(rename = "tokensIn")]
    pub(crate) tokens_in: u64,
    #[serde(rename = "tokensOut")]
    pub(crate) tokens_out: u64,
    /// Wall time this provider spent streaming answers. Token speed is derived
    /// from it, so the provider row shows the same "ток/с" as the day total.
    #[serde(rename = "streamMs")]
    pub(crate) stream_ms: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(default)]
pub(crate) struct ModelUsage {
    pub(crate) requests: u64,
    pub(crate) ok: u64,
    /// Upstream answers 429 (rate limit) for this exact model.
    pub(crate) limits: u64,
    /// Any other upstream failure for this exact model.
    pub(crate) errors: u64,
    pub(crate) failovers: u64,
    #[serde(rename = "tokensIn")]
    pub(crate) tokens_in: u64,
    #[serde(rename = "tokensOut")]
    pub(crate) tokens_out: u64,
    /// Same meaning as `ProviderUsage::stream_ms`, per upstream model.
    #[serde(rename = "streamMs")]
    pub(crate) stream_ms: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(default)]
pub(crate) struct ImageUsage {
    pub(crate) provider: String,
    pub(crate) model: String,
    pub(crate) requests: u64,
    pub(crate) ok: u64,
    pub(crate) errors: u64,
    #[serde(rename = "lastStatus")]
    pub(crate) last_status: u16,
    #[serde(rename = "lastUsedAt", skip_serializing_if = "Option::is_none")]
    pub(crate) last_used_at: Option<String>,
    #[serde(rename = "lastEditAt", skip_serializing_if = "Option::is_none")]
    pub(crate) last_edit_at: Option<String>,
    #[serde(rename = "lastMode", skip_serializing_if = "Option::is_none")]
    pub(crate) last_mode: Option<String>,
}

/// Per-hour slice of a day: key "HH" (00..23 local time). Lets the statistics
/// page draw tokens/requests by hour without persisting individual requests.
#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct HourUsage {
    pub(crate) requests: u64,
    pub(crate) ok: u64,
    pub(crate) failed: u64,
    #[serde(rename = "tokensIn")]
    pub(crate) tokens_in: u64,
    #[serde(rename = "tokensOut")]
    pub(crate) tokens_out: u64,
}

/// One harness session, keyed by the id the client sends in
/// `x-opencode-session-id`. Nothing is read from the harness's own files: only
/// the requests that pass through this proxy are counted, so a session that
/// predates the feature or bypasses the proxy does not appear.
#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct SessionUsage {
    pub(crate) requests: u64,
    pub(crate) ok: u64,
    pub(crate) limits: u64,
    pub(crate) errors: u64,
    #[serde(rename = "tokensIn")]
    pub(crate) tokens_in: u64,
    #[serde(rename = "tokensOut")]
    pub(crate) tokens_out: u64,
    /// Epoch millis of the first and last request, so the table can sort by
    /// recency without storing a log of individual calls.
    #[serde(rename = "firstSeen")]
    pub(crate) first_seen: u128,
    #[serde(rename = "lastSeen")]
    pub(crate) last_seen: u128,
    /// Sum of the gaps between requests, where a gap longer than the idle
    /// threshold (a paused/closed chat) is not counted. This is the "how long
    /// the chat was actually talking to the proxy" figure the UI shows; wall
    /// clock first-to-last would count whole nights of silence.
    #[serde(rename = "activeMs")]
    pub(crate) active_ms: u64,
}

/// The upstream model that delivered a chain's latest successful answer.
/// The GUI marks only this link as active; every other link is a reserve.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct ChainActive {
    pub(crate) provider: String,
    pub(crate) model: String,
    pub(crate) at: u128,
}

/// Bump when the key shape of `Usage::models` changes.
pub(crate) const MODEL_ROWS_VERSION: u32 = 2;
/// 0 (absent) means the snapshot was written before counters were kept per
/// chain alias; its chain rows are only the old upstream-model aggregate.
pub(crate) const CHAIN_ROWS_VERSION: u32 = 1;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct Usage {
    /// When this day's counters started. For the current day it is reset on
    /// load, so the statistics page can show the uptime of the current run.
    pub(crate) since: u128,
    /// Epoch millis of the first and last counted request of the day. A past
    /// day has no live process, so its "worked for" span is the window between
    /// them, not the uptime of whichever run happened to write the snapshot.
    #[serde(rename = "firstActivity")]
    pub(crate) first_activity: u128,
    #[serde(rename = "lastActivity")]
    pub(crate) last_activity: u128,
    pub(crate) requests: u64,
    pub(crate) ok: u64,
    pub(crate) failed: u64,
    /// Client requests that never reached an upstream because every link in the
    /// chain was cooling down. They count as failures globally but belong to no
    /// provider, which made the global error rate look far worse than any single
    /// provider's rate.
    pub(crate) skipped: u64,
    pub(crate) failovers: u64,
    #[serde(rename = "tokensIn")]
    pub(crate) tokens_in: u64,
    #[serde(rename = "tokensOut")]
    pub(crate) tokens_out: u64,
    /// Wall time the proxy spent delivering answers. Token speed is derived from
    /// it: the handler returns at handoff, so only the stream knows how long the
    /// model was actually talking.
    #[serde(rename = "streamMs")]
    pub(crate) stream_ms: u64,
    #[serde(rename = "imagesGenerated")]
    pub(crate) images_generated: u64,
    pub(crate) providers: HashMap<String, ProviderUsage>,
    pub(crate) models: HashMap<String, ModelUsage>,
    /// Counters per exposed chain alias: attempts that actually went through
    /// this chain. `models` is keyed by the real upstream model, so an upstream
    /// shared by two chains would otherwise be counted in both.
    pub(crate) chains: HashMap<String, ModelUsage>,
    /// See `CHAIN_ROWS_VERSION`: marks snapshots whose `chains` rows are real
    /// per-alias counters rather than a sum of the upstream models.
    #[serde(rename = "chainsVersion", default)]
    pub(crate) chains_version: u32,
    /// Per chain alias: which upstream answered last. Absent in snapshots from
    /// before this was tracked, so the GUI can fall back to a best guess there.
    #[serde(rename = "chainActive", default)]
    pub(crate) chain_active: HashMap<String, ChainActive>,
    pub(crate) sessions: HashMap<String, SessionUsage>,
    /// 0 (absent) means the `models` map was written when rows were keyed by
    /// chain alias. Those rows cannot be told apart by name, so a snapshot below
    /// the current version drops them once and rebuilds from live traffic.
    #[serde(rename = "modelsVersion", default)]
    pub(crate) models_version: u32,
    pub(crate) hours: HashMap<String, HourUsage>,
    pub(crate) images: HashMap<String, ImageUsage>,
    #[serde(rename = "recentImages")]
    pub(crate) recent_images: Vec<Value>,
    #[serde(rename = "lastImageModel", skip_serializing_if = "Option::is_none")]
    pub(crate) last_image_model: Option<Value>,
    #[serde(rename = "lastEditImageModel", skip_serializing_if = "Option::is_none")]
    pub(crate) last_edit_image_model: Option<Value>,
}

impl Default for Usage {
    fn default() -> Self {
        Self {
            since: super::metrics::now_ms(),
            first_activity: 0,
            last_activity: 0,
            requests: 0,
            ok: 0,
            failed: 0,
            skipped: 0,
            failovers: 0,
            tokens_in: 0,
            tokens_out: 0,
            stream_ms: 0,
            images_generated: 0,
            providers: HashMap::new(),
            models: HashMap::new(),
            chains: HashMap::new(),
            chains_version: CHAIN_ROWS_VERSION,
            chain_active: HashMap::new(),
            sessions: HashMap::new(),
            models_version: MODEL_ROWS_VERSION,
            hours: HashMap::new(),
            images: HashMap::new(),
            recent_images: Vec::new(),
            last_image_model: None,
            last_edit_image_model: None,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct LifetimeTokens {
    pub(crate) tokens_in: u64,
    pub(crate) tokens_out: u64,
    pub(crate) requests: u64,
    /// Same meaning as `Usage::stream_ms`; `serde(default)` keeps totals saved
    /// before this field existed.
    pub(crate) stream_ms: u64,
    /// Answers delivered per provider and per "provider/model". Bounded by the
    /// configured catalog, so the blob stays small; it answers "favourite
    /// provider/model" without keeping every day of history.
    pub(crate) providers: HashMap<String, u64>,
    pub(crate) models: HashMap<String, u64>,
    #[serde(rename = "imagesGenerated")]
    pub(crate) images_generated: u64,
    /// Per-session totals that outlive the seven-day day-snapshot window, so
    /// "Сессии за все дни" really covers all days rather than the last seven.
    pub(crate) sessions: HashMap<String, SessionUsage>,
}

#[derive(Clone)]
pub(crate) struct AppState {
    pub(crate) config_path: Arc<PathBuf>,
    pub(crate) storage: Arc<Storage>,
    pub(crate) config: Arc<RwLock<Value>>,
    pub(crate) chains: Arc<RwLock<HashMap<String, Vec<Upstream>>>>,
    pub(crate) cooldowns: Arc<Mutex<HashMap<String, Instant>>>,
    pub(crate) usage: Arc<Mutex<Usage>>,
    pub(crate) usage_history: Arc<Mutex<HashMap<String, Usage>>>,
    /// Serialized snapshots of the last successful write, so the one-second
    /// writer can skip SQLite when no traffic changed the counters.
    pub(crate) usage_persisted: Arc<Mutex<HashMap<String, String>>>,
    pub(crate) usage_day: Arc<Mutex<String>>,
    /// Totals that never reset: the seven-day history is pruned, so summing it
    /// cannot answer "how much have I spent in total".
    pub(crate) lifetime: Arc<Mutex<LifetimeTokens>>,
    /// Last lifetime blob written, so an idle process does not commit the same
    /// row to SQLite every second.
    pub(crate) lifetime_persisted: Arc<Mutex<Option<String>>>,
    /// Answers the proxy delivered, per model and per chain. A rolling 24-hour
    /// window of five-minute slots, saved to SQLite so a restart keeps it.
    pub(crate) uptime: Arc<Mutex<super::metrics::UptimeCounters>>,
    /// Tokens (input + output) spent per provider since the user set its
    /// `tokenLimit`. The limit is a budget, not a rate, so the counter only
    /// moves when the user sets a new limit or resets it by hand. Keyed by the
    /// provider name from the config; a rename moves the entry.
    pub(crate) provider_spend: Arc<Mutex<HashMap<String, u64>>>,
    /// Last serialized `provider_spend` blob written, so the one-second writer
    /// skips SQLite when no traffic changed the counters.
    pub(crate) provider_spend_persisted: Arc<Mutex<Option<String>>>,
    /// External uptime the provider scripts reported, pushed by the GUI:
    /// `provider -> model -> percent`. The chain ranking reads it to prefer a
    /// model the provider's own status page calls healthy.
    pub(crate) uptime_bars: Arc<Mutex<HashMap<String, HashMap<String, f64>>>>,
    /// Outcome of the last attempt per `provider|model`. A model that answered
    /// last time starts ahead of one that did not.
    pub(crate) last_outcome: Arc<Mutex<HashMap<String, bool>>>,
    /// Consecutive rate limits per `provider|model`, with the moment of the
    /// last one. A model that keeps answering 429 is out of quota, not having a
    /// short burst, so its block grows; a success or an hour of quiet starts the
    /// count over.
    pub(crate) limit_streak: Arc<Mutex<HashMap<String, (u32, Instant)>>>,
    /// `provider/task_id` -> image key and creation time. Entries leave when a
    /// terminal poll arrives; the timestamp lets new tasks prune the ones whose
    /// tab was closed before that.
    pub(crate) image_tasks: Arc<Mutex<HashMap<String, (String, Instant)>>>,
    pub(crate) checks: Arc<super::checks::CheckManager>,
    pub(crate) client: reqwest::Client,
    pub(crate) port: u16,
}

pub struct ServerHandle {
    pub port: u16,
}

#[derive(Debug, Deserialize)]
pub(crate) struct ProviderModelsRequest {
    pub(crate) provider: Option<String>,
    #[serde(rename = "baseURL")]
    pub(crate) base_url: Option<String>,
    #[serde(rename = "apiKey")]
    pub(crate) api_key: Option<String>,
    pub(crate) headers: Option<HashMap<String, String>>,
}
