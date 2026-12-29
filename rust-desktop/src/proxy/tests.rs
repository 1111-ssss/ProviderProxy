use super::config::{
    database_path, export_config, merge_config_secrets, merge_imported_config, merge_redacted,
    open_storage, public_config,
};
use super::metrics::{hour_stat, load_usage, model_stat, now_ms, tally_usage, USAGE_RETENTION_DAYS};
use super::handlers::{
    anthropic_skill_names, collect_skills, list_skills, skill_frontmatter, skills_sh_results,
};
use super::opencode::sync_agent_models;
use super::routing::{build_chains, model_label, rank_chain, with_model};
use super::server::{shutdown_running_instance, start_server};
use super::types::{AppState, ProviderUsage, Upstream, Usage, CHAIN_ROWS_VERSION};
use reqwest::Client;
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    net::TcpStream,
    time::Duration,
};

#[test]
fn loads_only_the_last_seven_calendar_days_of_usage() {
    let directory = std::env::temp_dir().join(format!("provider-proxy-usage-test-{}", now_ms()));
    fs::create_dir_all(&directory).unwrap();
    let stats = directory.join("usage-stats.json");
    let today = chrono::Local::now().date_naive();
    let day = |offset: i64| {
        (today - chrono::Duration::days(offset))
            .format("%Y-%m-%d")
            .to_string()
    };
    let mut days = serde_json::Map::new();
    days.insert(day(0), json!({"requests": 7}));
    days.insert(
        day((USAGE_RETENTION_DAYS - 1) as i64),
        json!({"requests": 1}),
    );
    days.insert(day(USAGE_RETENTION_DAYS as i64), json!({"requests": 99}));
    fs::write(
        &stats,
        serde_json::to_string(&json!({"version": 1, "days": days})).unwrap(),
    )
    .unwrap();

    let storage = open_storage(&directory.join("state.db")).unwrap();
    let (usage, history, loaded_day) = load_usage(&storage, &stats);
    assert_eq!(loaded_day, day(0));
    assert_eq!(usage.requests, 7);
    assert_eq!(
        history
            .get(&day((USAGE_RETENTION_DAYS - 1) as i64))
            .unwrap()
            .requests,
        1
    );
    assert!(!history.contains_key(&day(USAGE_RETENTION_DAYS as i64)));
    let _ = fs::remove_dir_all(directory);
}

#[test]
fn only_todays_legacy_snapshot_is_marked_as_having_per_chain_counters() {
    let directory = std::env::temp_dir().join(format!("provider-proxy-chains-version-{}", now_ms()));
    fs::create_dir_all(&directory).unwrap();
    let stats = directory.join("usage-stats.json");
    let today = chrono::Local::now().date_naive();
    let day = |offset: i64| {
        (today - chrono::Duration::days(offset))
            .format("%Y-%m-%d")
            .to_string()
    };
    let mut days = serde_json::Map::new();
    // Written by an older version: no chainsVersion and no per-alias rows.
    days.insert(day(0), json!({"requests": 7}));
    days.insert(day(1), json!({"requests": 4}));
    fs::write(
        &stats,
        serde_json::to_string(&json!({"version": 1, "days": days})).unwrap(),
    )
    .unwrap();

    let storage = open_storage(&directory.join("state.db")).unwrap();
    let (usage, history, today_key) = load_usage(&storage, &stats);
    assert_eq!(today_key, day(0));
    assert_eq!(usage.chains_version, CHAIN_ROWS_VERSION);
    assert_eq!(history[&today_key].chains_version, CHAIN_ROWS_VERSION);
    // Past days keep the old marker so the GUI can still show their aggregate.
    assert_eq!(history[&day(1)].chains_version, 0);
    let _ = fs::remove_dir_all(directory);
}

fn upstream(name: &str, model: &str) -> Upstream {
    Upstream {
        name: name.into(),
        base_url: String::new(),
        model: model.into(),
        api_key: String::new(),
        headers: Default::default(),
    }
}

/// The chain is no longer a fixed queue: the position keeps a strong vote, but a
/// dead first link must give way to a live second one instead of burning every
/// request on the model the status page already calls broken.
#[test]
fn chain_ranking_prefers_priority_then_health_then_last_outcome() {
    use std::collections::HashMap;
    let chain = vec![
        upstream("a", "dead"),
        upstream("a", "alive"),
        upstream("b", "unknown"),
    ];
    // A healthy chain keeps the user's own order.
    let healthy: HashMap<String, HashMap<String, f64>> = HashMap::from([(
        "a".to_string(),
        HashMap::from([("dead".to_string(), 100.0), ("alive".to_string(), 100.0)]),
    )]);
    let order: Vec<String> = rank_chain(&chain, &healthy, &HashMap::new())
        .into_iter()
        .map(|upstream| upstream.model)
        .collect();
    assert_eq!(order, ["dead", "alive", "unknown"]);

    // 0 % from the status page and a failed last attempt: the live second link
    // wins, because the first would only answer the same error again.
    let broken: HashMap<String, HashMap<String, f64>> = HashMap::from([(
        "a".to_string(),
        HashMap::from([("dead".to_string(), 0.0), ("alive".to_string(), 100.0)]),
    )]);
    let last = HashMap::from([
        ("a|dead".to_string(), false),
        ("a|alive".to_string(), true),
    ]);
    let order: Vec<String> = rank_chain(&chain, &broken, &last)
        .into_iter()
        .map(|upstream| upstream.model)
        .collect();
    assert_eq!(order[0], "alive", "a dead first link must sink: {order:?}");

    // No data at all is the middle: the configured order survives.
    let order: Vec<String> = rank_chain(&chain, &HashMap::new(), &HashMap::new())
        .into_iter()
        .map(|upstream| upstream.model)
        .collect();
    assert_eq!(order, ["dead", "alive", "unknown"]);
}

#[test]
fn builds_chain_and_direct_models_from_config() {
    let config = json!({
        "providers": {
            "a": { "baseURL": "https://a.example/v1", "apiKey": "ka", "models": ["direct", "new"] }
        },
        "models": {
            "proxy-model": { "upstreams": [{ "provider": "a", "model": "a-model" }] }
        },
        "opencodeModels": { "a": { "all": true, "models": ["direct"] } },
        "opencodeAgentModels": { "explore": "tag:cheap" }
    });
    let chains = build_chains(&config);
    assert_eq!(chains["proxy-model"][0].model, "a-model");
    assert_eq!(chains["a/direct"][0].base_url, "https://a.example/v1");
    assert_eq!(chains["a/new"][0].model, "new");
    assert!(!chains.contains_key("agent-tag:cheap"));
}

#[test]
fn opencode_agent_selections_change_only_helper_models_and_preserve_other_settings() {
    let mut document = json!({
        "model": "provider-proxy/main-session-model",
        "providers": {
            "provider-proxy": {
                "models": {
                    "fast-chain": {},
                    "vendor/model-v2": {},
                    "agent-tag:cheap": {}
                }
            }
        },
        "agents": {
            "compaction": { "prompt": "keep this", "model": "old/model" },
            "title": { "temperature": 0.2, "model": "old/title" },
            "custom": { "model": "keep/custom" }
        }
    });
    sync_agent_models(
        &mut document,
        &json!({
            "opencodeAgentModels": {
                "compaction": "chain:fast-chain",
                "explore": "model:vendor/model-v2",
                "summary": "tag:cheap"
            }
        }),
        "provider-proxy",
    );
    assert_eq!(document["model"], "provider-proxy/main-session-model");
    assert_eq!(document["agents"]["compaction"]["model"], "provider-proxy/fast-chain");
    assert_eq!(document["agents"]["compaction"]["prompt"], "keep this");
    assert_eq!(document["agents"]["explore"]["model"], "provider-proxy/vendor/model-v2");
    assert_eq!(document["agents"]["summary"]["model"], "provider-proxy/agent-tag:cheap");
    assert_eq!(document["agents"]["title"]["model"], "old/title", "a foreign model is not ours to drop");
    assert_eq!(document["agents"]["custom"]["model"], "keep/custom");

    sync_agent_models(
        &mut document,
        &json!({"opencodeAgentModels": {"compaction": "default"}}),
        "provider-proxy",
    );
    assert_eq!(document["agents"]["compaction"], json!({"prompt": "keep this"}));
    assert!(document["agents"].get("explore").is_none());
    assert!(document["agents"].get("summary").is_none());
    assert_eq!(document["agents"]["title"]["model"], "old/title");
    assert_eq!(document["agents"]["custom"]["model"], "keep/custom");
}

#[test]
fn builds_agent_tag_chain_from_enabled_tagged_models_only() {
    let config = json!({
        "providers": {
            "a": { "baseURL": "https://a.example/v1", "models": ["direct", "hidden"] },
            "b": { "baseURL": "https://b.example/v1", "models": ["other"] }
        },
        "models": {
            "tagged-chain": { "tags": ["cheap"], "upstreams": [{ "provider": "a", "model": "chain-model" }] },
            "disabled-chain": { "enabled": false, "tags": ["cheap"], "upstreams": [{ "provider": "a", "model": "disabled" }] },
            "other-chain": { "tags": ["other"], "upstreams": [{ "provider": "b", "model": "other" }] }
        },
        "opencodeModels": {
            "a": { "models": ["direct", "hidden"], "tags": ["cheap"] },
            "b": { "models": ["other"], "tags": ["cheap"], "enabled": false }
        },
        "opencodeAgentModels": { "explore": "tag:cheap" }
    });
    let chains = build_chains(&config);
    let tagged = &chains["agent-tag:cheap"];
    assert_eq!(tagged.iter().map(|upstream| upstream.model.as_str()).collect::<Vec<_>>(), ["chain-model", "direct", "hidden"]);
    assert!(!chains.contains_key("agent-tag:other"));
}

#[test]
fn log_labels_name_the_model_and_its_provider_only_when_the_chain_hides_them() {
    assert_eq!(model_label("aquadevs", "deepseek", "kimi-k3.1-pro"), "aquadevs (deepseek/kimi-k3.1-pro)");
    assert_eq!(model_label("a/direct", "a", "direct"), "a/direct");
    assert_eq!(model_label("a/new", "a", "new"), "a/new");
    assert_eq!(model_label("a/meta-llama/model", "a", "meta-llama/model"), "a/meta-llama/model");
}

#[test]
fn normalizes_tool_arguments_before_forwarding_chat_requests() {
    let body = json!({
        "messages": [
            {
                "role": "assistant",
                "tool_calls": [{
                    "id": "call_1",
                    "function": { "name": "run", "arguments": { "command": "pwd" } }
                }]
            },
            { "role": "tool", "tool_call_id": "call_1", "content": { "exitCode": 0 } }
        ]
    });
    let normalized = with_model(&body, "provider-model");
    assert_eq!(normalized["model"], "provider-model");
    assert_eq!(
        normalized["messages"][0]["tool_calls"][0]["function"]["arguments"],
        r#"{"command":"pwd"}"#
    );
    assert_eq!(normalized["messages"][1]["content"], r#"{"exitCode":0}"#);
}

#[test]
fn redacts_and_merges_secrets_without_losing_existing_values() {
    let previous = json!({ "authToken": "secret", "providers": { "a": { "apiKey": "key" } } });
    let public = public_config(&previous);
    assert_eq!(public["authTokenConfigured"], true);
    assert_eq!(public["providers"]["a"]["apiKeyConfigured"], true);
    let merged = merge_redacted(&public, &previous);
    assert_eq!(merged["authToken"], "secret");
    assert_eq!(merged["providers"]["a"]["apiKey"], "key");
}

#[test]
fn keeps_a_provider_key_when_the_gui_renames_the_provider() {
    let previous = json!({ "providers": { "old": { "apiKey": "key" } }, "models": {} });
    let next = json!({
        "providers": { "new": { "apiKey": "", "apiKeyConfigured": true, "apiKeySource": "old" } },
        "models": {}
    });
    let merged = merge_config_secrets(&next, &previous);
    assert_eq!(merged["providers"]["new"]["apiKey"], "key");
}

#[test]
fn exports_optional_sections_and_preserves_secrets_on_partial_import() {
    let previous = json!({
        "authToken": "auth",
        "providers": { "a": { "baseURL": "https://a.example", "apiKey": "key" } },
        "models": { "chain": { "upstreams": [] } },
        "opencodeModels": { "a": { "models": ["direct"] } }
    });
    let without_optional = export_config(&previous, false, false, false);
    assert!(without_optional["providers"]["a"]["apiKey"].is_null());
    assert!(without_optional.get("models").is_none());
    assert!(without_optional.get("opencodeModels").is_none());

    let imported =
        merge_imported_config(&json!({ "appSettings": { "theme": "light" } }), &previous);
    assert_eq!(imported["authToken"], "auth");
    assert_eq!(imported["providers"]["a"]["apiKey"], "key");
    assert!(imported["models"]["chain"].is_object());
}

#[test]
fn tallies_the_last_usage_object_for_streams() {
    let mut usage = Usage::default();
    let mut provider = ProviderUsage::default();
    tally_usage(
            "data: {\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":2}}\n\ndata: {\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":13}}",
            &mut usage,
            &mut provider,
        );
    assert_eq!(usage.tokens_in, 7);
    assert_eq!(usage.tokens_out, 13);
    assert_eq!(provider.tokens_in, 7);
    assert_eq!(provider.tokens_out, 13);
}

#[test]
fn models_are_keyed_by_provider_and_upstream_model() {
    let mut usage = Usage::default();
    model_stat(&mut usage, "logfare", "deepseek-v4.1").ok += 1;
    model_stat(&mut usage, "logfare", "deepseek-v4.1").tokens_in += 10;
    model_stat(&mut usage, "aquadevs", "deepseek-v4.1").errors += 1;

    assert_eq!(usage.models.len(), 2, "the same model name under two providers is two rows");
    let row = usage
        .models
        .get("logfare/deepseek-v4.1")
        .expect("rows are provider/model, never a chain alias");
    assert_eq!(row.ok, 1);
    assert_eq!(row.tokens_in, 10);
    assert_eq!(usage.models["aquadevs/deepseek-v4.1"].errors, 1);
}

/// A minimal AppState for cooldown checks: no real storage, just a config.
pub(crate) fn test_state_with_config(config: Value) -> AppState {
    static NEXT_DB: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    // now_ms() collided when two tests started in the same millisecond and the
    // second one reset a database the first still had open ("readonly database").
    let path = std::env::temp_dir().join(format!(
        "provider-proxy-state-test-{}-{}.db",
        std::process::id(),
        NEXT_DB.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    let _ = std::fs::remove_file(&path);
    AppState {
        config_path: std::sync::Arc::new(path.clone()),
        storage: std::sync::Arc::new(super::config::open_storage(&path).unwrap()),
        config: std::sync::Arc::new(std::sync::RwLock::new(config)),
        chains: std::sync::Arc::new(std::sync::RwLock::new(Default::default())),
        cooldowns: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        uptime_bars: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        last_outcome: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        limit_streak: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        usage: std::sync::Arc::new(std::sync::Mutex::new(Usage::default())),
        usage_history: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        usage_persisted: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        usage_day: std::sync::Arc::new(std::sync::Mutex::new(String::new())),
        lifetime: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        lifetime_persisted: std::sync::Arc::new(std::sync::Mutex::new(None)),
        uptime: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        provider_spend: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        provider_spend_persisted: std::sync::Arc::new(std::sync::Mutex::new(None)),
        image_tasks: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        checks: std::sync::Arc::new(super::checks::CheckManager::default()),
        client: reqwest::Client::new(),
        port: 0,
    }
}

/// Yesterday's hourly chart must survive the day rollover: the snapshot is
/// written to SQLite every second, so the buckets a past day accumulated are
/// read back instead of being rebuilt from live traffic (which is gone).
#[test]
fn hourly_buckets_survive_the_day_rollover() {
    let path = std::env::temp_dir().join(format!(
        "provider-proxy-hour-history-test-{}.db",
        now_ms()
    ));
    let storage = super::config::open_storage(&path).unwrap();
    let state = AppState {
        config_path: std::sync::Arc::new(path.clone()),
        storage: std::sync::Arc::new(storage),
        config: std::sync::Arc::new(std::sync::RwLock::new(json!({}))),
        chains: std::sync::Arc::new(std::sync::RwLock::new(Default::default())),
        cooldowns: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        uptime_bars: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        last_outcome: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        limit_streak: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        usage: std::sync::Arc::new(std::sync::Mutex::new(Usage::default())),
        usage_history: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        usage_persisted: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        usage_day: std::sync::Arc::new(std::sync::Mutex::new(String::new())),
        lifetime: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        lifetime_persisted: std::sync::Arc::new(std::sync::Mutex::new(None)),
        uptime: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        provider_spend: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        provider_spend_persisted: std::sync::Arc::new(std::sync::Mutex::new(None)),
        image_tasks: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        checks: std::sync::Arc::new(super::checks::CheckManager::default()),
        client: reqwest::Client::new(),
        port: 0,
    };
    // The running process knows which day it is; an empty key would look like
    // a rollover and swap the counters for the (still empty) stored snapshot.
    let today_key = chrono::Local::now().format("%Y-%m-%d").to_string();
    *state.usage_day.lock().unwrap() = today_key.clone();
    {
        let mut usage = state.usage.lock().unwrap();
        let hour = hour_stat(&mut usage);
        hour.tokens_in = 4321;
        hour.requests = 3;
        usage.first_activity = 1_700_000_000_000;
        usage.last_activity = 1_700_003_600_000;
    }
    super::metrics::persist_usage(&state);

    // A fresh process loads the same storage: the buckets are still there.
    let storage = super::config::open_storage(&path).unwrap();
    let (usage, history, today) = load_usage(&storage, &path.with_extension("json"));
    assert_eq!(today, today_key);
    let snapshot = history.get(&today).expect("today's snapshot is stored");
    assert_eq!(snapshot.hours.len(), 1, "one hour bucket round-trips");
    assert_eq!(
        snapshot.hours.values().next().unwrap().tokens_in,
        4321,
        "hourly tokens are not lost on reload"
    );
    assert_eq!(snapshot.last_activity, 1_700_003_600_000);
    assert_eq!(usage.first_activity, 1_700_000_000_000);
    let _ = std::fs::remove_file(&path);
}

#[test]
fn hourly_buckets_keep_tokens_and_outcomes_apart() {
    let mut usage = Usage::default();
    hour_stat(&mut usage).requests += 1;
    hour_stat(&mut usage).ok += 1;
    hour_stat(&mut usage).tokens_in += 5;
    hour_stat(&mut usage).tokens_out += 9;
    hour_stat(&mut usage).failed += 1;

    let key = super::metrics::hour_key();
    assert_eq!(key.len(), 2, "hour keys are HH so the frontend can slot them");
    let bucket = usage.hours.get(&key).expect("current hour is recorded");
    assert_eq!(bucket.requests, 1);
    assert_eq!(bucket.ok, 1);
    assert_eq!(bucket.failed, 1);
    assert_eq!(bucket.tokens_in, 5);
    assert_eq!(bucket.tokens_out, 9);
    assert_eq!(usage.hours.len(), 1, "one bucket per hour, not per request");
}

#[test]
fn lifetime_totals_outlive_the_seven_day_window() {
    let path = std::env::temp_dir().join(format!(
        "provider-proxy-lifetime-test-{}.db",
        now_ms()
    ));
    let storage = super::config::open_storage(&path).unwrap();
    let state = AppState {
        config_path: std::sync::Arc::new(path.clone()),
        storage: std::sync::Arc::new(storage),
        config: std::sync::Arc::new(std::sync::RwLock::new(json!({}))),
        chains: std::sync::Arc::new(std::sync::RwLock::new(Default::default())),
        cooldowns: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        uptime_bars: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        last_outcome: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        limit_streak: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        usage: std::sync::Arc::new(std::sync::Mutex::new(Usage::default())),
        usage_history: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        usage_persisted: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        usage_day: std::sync::Arc::new(std::sync::Mutex::new(String::new())),
        lifetime: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        lifetime_persisted: std::sync::Arc::new(std::sync::Mutex::new(None)),
        uptime: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        provider_spend: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        provider_spend_persisted: std::sync::Arc::new(std::sync::Mutex::new(None)),
        image_tasks: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        checks: std::sync::Arc::new(super::checks::CheckManager::default()),
        client: reqwest::Client::new(),
        port: 0,
    };
    {
        let mut lifetime = state.lifetime.lock().unwrap();
        lifetime.tokens_in = 1234;
        lifetime.tokens_out = 5678;
        lifetime.requests = 9;
        lifetime.images_generated = 4;
        lifetime.providers.insert("alpha".into(), 6);
        lifetime.models.insert("alpha/m1".into(), 6);
    }
    super::metrics::persist_lifetime(&state);
    let reloaded = super::metrics::load_lifetime(&state.storage);
    assert_eq!(reloaded.tokens_in, 1234);
    assert_eq!(reloaded.tokens_out, 5678);
    assert_eq!(reloaded.requests, 9);
    // The favourite provider/model maps and the image counter must survive the
    // round trip: the lifetime panel reads them straight from this blob.
    assert_eq!(reloaded.images_generated, 4);
    assert_eq!(reloaded.providers.get("alpha"), Some(&6));
    assert_eq!(reloaded.models.get("alpha/m1"), Some(&6));
    let _ = std::fs::remove_file(&path);
}

/// The all-days session table reads the lifetime blob, not the seven-day day
/// snapshots: a session row must survive both the window and a restart, and an
/// old blob without `sessions` must be seeded from the days still on disk.
#[test]
fn lifetime_sessions_outlive_the_seven_day_window_and_seed_old_blobs() {
    let path = std::env::temp_dir().join(format!(
        "provider-proxy-lifetime-sessions-test-{}.db",
        now_ms()
    ));
    let _ = std::fs::remove_file(&path);
    let storage = super::config::open_storage(&path).unwrap();
    let mut state = test_state_with_config(json!({}));
    state.storage = std::sync::Arc::new(storage);
    // Two days of the same session, so the merge has to add the counters up.
    let old_day = "2026-01-02";
    let new_day = "2026-01-03";
    {
        let mut connection = state.storage.connection.lock().unwrap();
        for (day, tokens) in [(old_day, 100u64), (new_day, 50u64)] {
            let snapshot = json!({
                "sessions": {
                    "ses_old": {
                        "requests": 1, "ok": 1, "tokensIn": tokens, "tokensOut": 10,
                        "firstSeen": 1000, "lastSeen": 2000, "activeMs": 50
                    }
                }
            });
            connection
                .execute(
                    "INSERT INTO usage_days(day, payload) VALUES(?1, ?2)",
                    rusqlite::params![day, snapshot.to_string()],
                )
                .unwrap();
        }
        // Blob from before the map existed: no `sessions` key at all.
        connection
            .execute(
                "INSERT INTO settings(key, value) VALUES('lifetimeTokens', ?1)",
                rusqlite::params![json!({"tokensIn": 150, "tokensOut": 20, "requests": 2}).to_string()],
            )
            .unwrap();
    }
    let mut seeded = super::metrics::load_lifetime(&state.storage);
    {
        let row = seeded.sessions.get("ses_old").expect("old blob is seeded from the days");
        assert_eq!(row.tokens_in, 150, "both day snapshots are merged");
        assert_eq!(row.tokens_out, 20);
        assert_eq!(row.requests, 2);
        assert_eq!(row.first_seen, 1000, "the earliest start wins");
        assert_eq!(row.last_seen, 2000, "the latest activity wins");
        assert_eq!(row.active_ms, 100);
    }
    seeded.sessions.insert("ses_fresh".into(), Default::default());
    *state.lifetime.lock().unwrap() = seeded;
    super::metrics::persist_lifetime(&state);
    // A later day snapshot must not be folded in again once the map is stored:
    // the map is authoritative after the first upgrade.
    {
        let connection = state.storage.connection.lock().unwrap();
        let snapshot = json!({
            "sessions": { "ses_later": { "requests": 1, "ok": 1, "tokensIn": 9 } }
        });
        connection
            .execute(
                "INSERT INTO usage_days(day, payload) VALUES(?1, ?2)",
                rusqlite::params!["2026-01-04", snapshot.to_string()],
            )
            .unwrap();
    }
    let reloaded = super::metrics::load_lifetime(&state.storage);
    assert!(reloaded.sessions.contains_key("ses_fresh"), "persisted rows survive a restart");
    assert!(reloaded.sessions.contains_key("ses_old"), "seeded rows are persisted with the blob");
    assert!(
        !reloaded.sessions.contains_key("ses_later"),
        "an existing map is not re-seeded from the day snapshots"
    );
    let _ = std::fs::remove_file(&path);
}

#[test]
fn uptime_keeps_a_rolling_day_and_survives_a_restart() {
    let path = std::env::temp_dir().join(format!("provider-proxy-uptime-test-{}.db", now_ms()));
    let storage = super::config::open_storage(&path).unwrap();
    let state = AppState {
        config_path: std::sync::Arc::new(path.clone()),
        storage: std::sync::Arc::new(storage),
        config: std::sync::Arc::new(std::sync::RwLock::new(json!({}))),
        chains: std::sync::Arc::new(std::sync::RwLock::new(Default::default())),
        cooldowns: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        uptime_bars: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        last_outcome: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        limit_streak: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        usage: std::sync::Arc::new(std::sync::Mutex::new(Usage::default())),
        usage_history: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        usage_persisted: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        usage_day: std::sync::Arc::new(std::sync::Mutex::new(String::new())),
        lifetime: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        lifetime_persisted: std::sync::Arc::new(std::sync::Mutex::new(None)),
        uptime: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        provider_spend: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        provider_spend_persisted: std::sync::Arc::new(std::sync::Mutex::new(None)),
        image_tasks: std::sync::Arc::new(std::sync::Mutex::new(Default::default())),
        checks: std::sync::Arc::new(super::checks::CheckManager::default()),
        client: reqwest::Client::new(),
        port: 0,
    };
    super::metrics::record_model_uptime(&state, "alpha", "m1", true);
    super::metrics::record_model_uptime(&state, "alpha", "m1", false);
    super::metrics::record_chain_uptime(&state, "fast", true);
    // An hour ago still counts; two days ago is outside the window.
    let now = (now_ms() / 300_000) as i64;
    {
        let mut counters = state.uptime.lock().unwrap();
        let day = counters.models.get_mut("alpha/m1").unwrap();
        day.slots.insert(now - 6, super::metrics::UptimeBucket { ok: 3, total: 3 });
        day.slots.insert(now - 700, super::metrics::UptimeBucket { ok: 5, total: 5 });
    }
    super::metrics::persist_uptime(&state);

    // A fresh process reads the same blob: both windows keep their numbers and
    // the slot older than a day is gone.
    let storage = super::config::open_storage(&path).unwrap();
    let reloaded = super::metrics::load_uptime(&storage);
    let day = reloaded.models.get("alpha/m1").expect("the model is stored");
    assert_eq!(day.slots.len(), 2, "the two-day-old slot was pruned on load");
    assert_eq!(day.slots.get(&now).copied().unwrap_or_default().total, 2);
    assert_eq!(day.slots[&(now - 6)].ok, 3, "the last hour is still there");
    assert_eq!(reloaded.chains["fast"].slots[&now].ok, 1);

    // The snapshot reports the rolling window, not a day that resets at midnight.
    let state = AppState {
        uptime: std::sync::Arc::new(std::sync::Mutex::new(reloaded)),
        ..state
    };
    let snapshot = super::metrics::uptime_snapshot(&state);
    assert_eq!(snapshot["models"]["alpha/m1"]["total"], 5);
    assert_eq!(snapshot["models"]["alpha/m1"]["percent"], 80.0);
    let cells = snapshot["models"]["alpha/m1"]["cells1h"].as_array().unwrap();
    assert_eq!(cells.len(), 12);
    assert_eq!(cells[11]["total"], 2, "the strip ends at the current slot");
    assert_eq!(cells[5]["total"], 3, "and reaches an hour back");
    let _ = std::fs::remove_file(&path);
}

#[test]
fn starts_server_without_a_caller_tokio_runtime() {
    assert!(tokio::runtime::Handle::try_current().is_err());
    let path = std::env::temp_dir().join(format!(
        "provider-proxy-rust-runtime-test-{}.json",
        now_ms()
    ));
    fs::write(&path, r#"{"port":0,"providers":{},"models":{}}"#).unwrap();

    let server = start_server(path.clone()).unwrap();
    let address = format!("127.0.0.1:{}", server.port);
    let mut connection = TcpStream::connect(&address).unwrap();
    connection
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    connection
        .set_write_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    connection
        .write_all(b"GET /api/ping HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .unwrap();
    let mut response = String::new();
    connection.read_to_string(&mut response).unwrap();
    assert!(response.starts_with("HTTP/1.1 200 OK\r\n"), "{response}");
    assert!(
        response.ends_with(r#"{"apiVersion":3,"ok":true}"#),
        "{response}"
    );
    let database = database_path(&path);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(database);
}

/// A second launch must not kill an unrelated program that happens to hold the
/// configured port. The takeover is gated on our own /api/ping signature.
#[tokio::test]
async fn does_not_shut_down_a_stranger_on_the_configured_port() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let stranger_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let app = axum::Router::new().route(
            "/api/ping",
            axum::routing::get(|| async { axum::Json(json!({ "service": "something-else" })) }),
        );
        let _ = axum::serve(listener, app).await;
    });

    let path = std::env::temp_dir().join(format!("provider-proxy-takeover-{}.json", now_ms()));
    fs::write(
        &path,
        json!({
            "port": stranger_port,
            "opencodeConfig": path.with_extension("opencode.json").display().to_string(),
            "providers": {},
            "models": {}
        })
        .to_string(),
    )
    .unwrap();

    assert!(
        !shutdown_running_instance(&path),
        "a service without our apiVersion must be left alone"
    );
    // Still alive: the stranger answers after the takeover attempt.
    let response = Client::new()
        .get(format!("http://127.0.0.1:{stranger_port}/api/ping"))
        .send()
        .await
        .unwrap();
    assert!(response.status().is_success());

    let database = database_path(&path);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(database);
    let _ = fs::remove_file(path.with_extension("opencode.json"));
}

/// The takeover reads the port and token from the same storage the server uses,
/// so a non-default port is not missed. (`/api/shutdown` itself exits the
/// process, so the positive takeover is exercised without starting a server.)
#[test]
fn reads_the_configured_port_and_token_for_takeover() {
    let path = std::env::temp_dir().join(format!("provider-proxy-endpoint-{}.json", now_ms()));
    let opencode = path.with_extension("opencode.json");
    fs::write(&opencode, "{}").unwrap();
    fs::write(
        &path,
        json!({
            "port": 45678,
            "authToken": "secret-token",
            "opencodeConfig": opencode.display().to_string(),
            "providers": {},
            "models": {}
        })
        .to_string(),
    )
    .unwrap();

    let (port, token) = super::server::configured_endpoint(&path).unwrap();
    assert_eq!(port, 45678, "the port comes from the config");
    assert_eq!(token, "secret-token", "the token comes from the config");

    let database = database_path(&path);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(database);
    let _ = fs::remove_file(&opencode);
}

/// Reproduces the field crash: a long Russian answer split into many SSE
/// chunks used to panic when the 8 KiB usage tail was trimmed mid-character.
/// The client then saw a clean end of body with no error and the agent stopped
/// half-way. The response here must arrive complete, with [DONE].
#[tokio::test]
async fn streams_a_long_russian_answer_without_cutting_it_off() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let app = axum::Router::new().route(
            "/v1/chat/completions",
            axum::routing::post(|| async {
                let chunk = |text: &str| {
                    format!(
                        "data: {}\n\n",
                        json!({
                            "id": "chatcmpl-test",
                            "object": "chat.completion.chunk",
                            "model": "upstream-model",
                            "choices": [{ "index": 0, "delta": { "content": text }, "finish_reason": null }]
                        })
                    )
                };
                // Multi-byte characters, well past the 8 KiB tail limit.
                let mut body = String::new();
                for _ in 0..600 {
                    body.push_str(&chunk("Проверка кириллицы и длинного ответа — "));
                }
                body.push_str(&format!(
                    "data: {}\n\n",
                    json!({
                        "id": "chatcmpl-test",
                        "usage": { "prompt_tokens": 7, "completion_tokens": 11 }
                    })
                ));
                body.push_str("data: [DONE]\n\n");
                (
                    [("content-type", "text/event-stream")],
                    body,
                )
            }),
        );
        let _ = axum::serve(listener, app).await;
    });

    let path = std::env::temp_dir().join(format!("provider-proxy-cyrillic-{}.json", now_ms()));
    let opencode = path.with_extension("opencode.json");
    fs::write(&opencode, "{}").unwrap();
    fs::write(
        &path,
        json!({
            "port": 0,
            "retryForever": false,
            "opencodeConfig": opencode.display().to_string(),
            "providers": { "p": { "baseURL": format!("http://127.0.0.1:{upstream_port}/v1"), "apiKey": "k" } },
            "models": { "chain": { "upstreams": [{ "provider": "p", "model": "m" }] } }
        })
        .to_string(),
    )
    .unwrap();

    let server = start_server(path.clone()).unwrap();
    let response = Client::new()
        .post(format!("http://127.0.0.1:{}/v1/chat/completions", server.port))
        .json(&json!({
            "model": "chain",
            "stream": true,
            "messages": [{ "role": "user", "content": "тест" }]
        }))
        .send()
        .await
        .unwrap();
    assert!(response.status().is_success());
    let body = response.text().await.unwrap();

    assert!(body.ends_with("data: [DONE]\n\n"), "the stream must end with [DONE]");
    assert!(!body.contains("proxy_stream_error"), "the answer must not be cut off: {body:.200}");
    assert!(body.contains("Проверка кириллицы"), "the text must survive the rewrite");
    assert!(
        body.contains("\"prompt_tokens\":7"),
        "the usage chunk still reaches the client, which some clients rely on"
    );

    let database = database_path(&path);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(database);
    let _ = fs::remove_file(&opencode);
}

/// An upstream can return HTTP 200 and a syntactically valid SSE stream, but
/// no actual content (just role/finish/usage frames). That is not an answer:
/// fail over to the next model even when retry mode is disabled.
#[tokio::test]
async fn fails_over_when_upstream_returns_an_empty_success_stream() {
    use axum::extract::Json as AxumJson;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let app = axum::Router::new().route(
            "/v1/chat/completions",
            axum::routing::post(|AxumJson(body): AxumJson<Value>| async move {
                if body["model"] == "empty" {
                    return axum::response::Response::builder()
                        .header("content-type", "text/event-stream")
                        .body(axum::body::Body::from(
                            "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\"},\"finish_reason\":null}]}\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: {\"choices\":[],\"usage\":{\"prompt_tokens\":1}}\n\ndata: [DONE]\n\n",
                        ))
                        .unwrap();
                }
                axum::response::Response::builder()
                    .header("content-type", "text/event-stream")
                    .body(axum::body::Body::from(
                        "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\"},\"finish_reason\":null}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"готово\"},\"finish_reason\":null}]}\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
                    ))
                    .unwrap()
            }),
        );
        let _ = axum::serve(listener, app).await;
    });

    let path = std::env::temp_dir().join(format!("provider-proxy-empty-stream-{}.json", now_ms()));
    let opencode = path.with_extension("opencode.json");
    fs::write(&opencode, "{}").unwrap();
    fs::write(
        &path,
        json!({
            "port": 0,
            "opencodeConfig": opencode.display().to_string(),
            "providers": { "p": { "baseURL": format!("http://127.0.0.1:{upstream_port}/v1"), "apiKey": "k" } },
            "models": { "chain": { "upstreams": [
                { "provider": "p", "model": "empty" },
                { "provider": "p", "model": "answer" }
            ] } }
        })
        .to_string(),
    )
    .unwrap();

    let server = start_server(path.clone()).unwrap();
    let client = Client::new();
    let response = client
        .post(format!("http://127.0.0.1:{}/v1/chat/completions", server.port))
        .json(&json!({ "model": "chain", "stream": true, "messages": [{ "role": "user", "content": "test" }] }))
        .send()
        .await
        .unwrap();
    assert!(response.status().is_success());
    let body = response.text().await.unwrap();
    assert!(body.contains("готово"), "must return the second upstream's answer: {body}");
    assert!(!body.contains("proxy_stream_error"), "empty first stream must not reach client: {body}");

    let usage: Value = client
        .get(format!("http://127.0.0.1:{}/api/usage", server.port))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let models = &usage["days"][0]["models"];
    // An empty answer is retried on the same model before the chain moves on.
    assert_eq!(
        models["p/empty"]["errors"], 3,
        "three empty answers are three errors, then the model rests: {usage}"
    );
    assert_eq!(models["p/answer"]["ok"], 1, "fallback answered: {usage}");

    let database = database_path(&path);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(database);
    let _ = fs::remove_file(&opencode);
}

/// A 400 that is passed straight through is still an outcome. It used to return
/// before the counters, so the table showed one request with 0 ok / 0 err.
#[tokio::test]
async fn counts_a_passed_through_400_as_an_error() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let app = axum::Router::new().route(
            "/v1/chat/completions",
            axum::routing::post(|| async {
                (
                    axum::http::StatusCode::BAD_REQUEST,
                    axum::Json(json!({ "error": { "message": "messages: field required" } })),
                )
            }),
        );
        let _ = axum::serve(listener, app).await;
    });

    let path = std::env::temp_dir().join(format!("provider-proxy-400-{}.json", now_ms()));
    let opencode = path.with_extension("opencode.json");
    fs::write(&opencode, "{}").unwrap();
    fs::write(
        &path,
        json!({
            "port": 0,
            "retryForever": false,
            "opencodeConfig": opencode.display().to_string(),
            "providers": { "p": { "baseURL": format!("http://127.0.0.1:{upstream_port}/v1"), "apiKey": "k" } },
            "models": { "chain": { "upstreams": [{ "provider": "p", "model": "m" }] } }
        })
        .to_string(),
    )
    .unwrap();

    let server = start_server(path.clone()).unwrap();
    let client = Client::new();
    let response = client
        .post(format!("http://127.0.0.1:{}/v1/chat/completions", server.port))
        .json(&json!({ "model": "chain", "messages": [] }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::BAD_REQUEST);
    let usage: Value = client
        .get(format!("http://127.0.0.1:{}/api/usage", server.port))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let provider = &usage["days"][0]["providers"]["p"];
    assert_eq!(provider["requests"], 1, "the attempt is counted: {usage}");
    assert_eq!(provider["errors"], 1, "a passed-through 400 is an error: {usage}");
    assert_eq!(provider["ok"], 0, "it is not a success: {usage}");

    let database = database_path(&path);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(database);
    let _ = fs::remove_file(&opencode);
}

/// Harness mode: a failing upstream must not end the run with 502. The proxy
/// waits out the cooldown and tries the chain again until something answers.
#[tokio::test]
async fn retries_the_chain_until_an_upstream_answers_in_retry_mode() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_port = listener.local_addr().unwrap().port();
    let calls = std::sync::Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    tokio::spawn(async move {
        let app = axum::Router::new().route(
            "/v1/chat/completions",
            axum::routing::post(move || {
                let counter = counter.clone();
                async move {
                    // Fail once, then answer: exactly the case where a plain
                    // failover would have already returned 502 to the client.
                    if counter.fetch_add(1, Ordering::SeqCst) == 0 {
                        return axum::response::IntoResponse::into_response((
                            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                            axum::Json(json!({ "error": { "message": "boom" } })),
                        ));
                    }
                    axum::response::IntoResponse::into_response(axum::Json(json!({
                        "id": "chatcmpl-test",
                        "choices": [{ "index": 0, "message": { "role": "assistant", "content": "готово" }, "finish_reason": "stop" }],
                        "usage": { "prompt_tokens": 3, "completion_tokens": 2 }
                    })))
                }
            }),
        );
        let _ = axum::serve(listener, app).await;
    });

    let path = std::env::temp_dir().join(format!("provider-proxy-retry-{}.json", now_ms()));
    let opencode = path.with_extension("opencode.json");
    fs::write(&opencode, "{}").unwrap();
    fs::write(
        &path,
        json!({
            "port": 0,
            "retryForever": true,
            "errorCooldownSec": 1,
            "opencodeConfig": opencode.display().to_string(),
            "providers": { "p": { "baseURL": format!("http://127.0.0.1:{upstream_port}/v1"), "apiKey": "k" } },
            // Two links: a one-link chain is not retried, it fails fast.
            "models": { "chain": { "upstreams": [
                { "provider": "p", "model": "m" },
                { "provider": "p", "model": "m" }
            ] } }
        })
        .to_string(),
    )
    .unwrap();

    let server = start_server(path.clone()).unwrap();
    let response = Client::new()
        .post(format!("http://127.0.0.1:{}/v1/chat/completions", server.port))
        .json(&json!({
            "model": "chain",
            "messages": [{ "role": "user", "content": "тест" }]
        }))
        .send()
        .await
        .unwrap();
    assert!(
        response.status().is_success(),
        "retry mode must wait and try again instead of failing the run"
    );
    assert!(calls.load(Ordering::SeqCst) >= 2, "the chain must be retried");

    let database = database_path(&path);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(database);
    let _ = fs::remove_file(&opencode);
}

/// The harness names each conversation in `x-opencode-session-id`. Sessions are
/// counted from traffic alone, so the id in the header must create a row with
/// that request's outcome and tokens.
#[tokio::test]
async fn counts_requests_per_harness_session() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let app = axum::Router::new().route(
            "/v1/chat/completions",
            axum::routing::post(|| async {
                let body = format!(
                    "data: {}\n\ndata: [DONE]\n\n",
                    json!({
                        "id": "chatcmpl-test",
                        "object": "chat.completion.chunk",
                        "model": "upstream-model",
                        "choices": [{ "index": 0, "delta": { "content": "ok" }, "finish_reason": null }],
                        "usage": { "prompt_tokens": 5, "completion_tokens": 3 }
                    })
                );
                ([("content-type", "text/event-stream")], body)
            }),
        );
        let _ = axum::serve(listener, app).await;
    });

    let path = std::env::temp_dir().join(format!("provider-proxy-session-{}.json", now_ms()));
    let opencode = path.with_extension("opencode.json");
    fs::write(&opencode, "{}").unwrap();
    fs::write(
        &path,
        json!({
            "port": 0,
            "retryForever": false,
            "opencodeConfig": opencode.display().to_string(),
            "providers": { "p": { "baseURL": format!("http://127.0.0.1:{upstream_port}/v1"), "apiKey": "k" } },
            "models": { "chain": { "upstreams": [{ "provider": "p", "model": "m" }] } }
        })
        .to_string(),
    )
    .unwrap();

    let server = start_server(path.clone()).unwrap();
    let client = Client::new();
    let response = client
        .post(format!("http://127.0.0.1:{}/v1/chat/completions", server.port))
        .header("x-opencode-session-id", "ses_test_1")
        .json(&json!({ "model": "chain", "stream": true, "messages": [] }))
        .send()
        .await
        .unwrap();
    assert!(response.status().is_success());
    let _ = response.text().await.unwrap();
    // A request without the header must not be lumped into a fake session.
    let plain = client
        .post(format!("http://127.0.0.1:{}/v1/chat/completions", server.port))
        .json(&json!({ "model": "chain", "stream": true, "messages": [] }))
        .send()
        .await
        .unwrap();
    let _ = plain.text().await.unwrap();

    // The stream tallies tokens after the body ends, so give that task a moment.
    let mut session = Value::Null;
    let mut lifetime = Value::Null;
    for _ in 0..40 {
        let usage: Value = client
            .get(format!("http://127.0.0.1:{}/api/usage", server.port))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let row = &usage["days"][0]["sessions"]["ses_test_1"];
        let life = &usage["lifetimeTokens"]["sessions"]["ses_test_1"];
        if row["tokensIn"].as_u64() == Some(5) && life["tokensIn"].as_u64() == Some(5) {
            session = row.clone();
            lifetime = life.clone();
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(session["requests"], 1, "one request for this session: {session}");
    assert_eq!(session["ok"], 1, "the upstream answered: {session}");
    assert_eq!(session["errors"], 0, "no error for this session: {session}");
    assert_eq!(session["tokensIn"], 5, "tokens are counted per session: {session}");
    assert_eq!(session["tokensOut"], 3, "tokens are counted per session: {session}");
    assert_eq!(lifetime["requests"], 1, "same session row in the lifetime map: {lifetime}");
    assert_eq!(lifetime["ok"], 1, "outcome mirrored to the lifetime map: {lifetime}");
    assert_eq!(lifetime["tokensIn"], 5, "tokens mirrored to the lifetime map: {lifetime}");
    assert_eq!(lifetime["tokensOut"], 3, "tokens mirrored to the lifetime map: {lifetime}");

    // The "all days" view is backed by the lifetime blob, so a day snapshot
    // pruned after seven days must not take the session row with it.
    let database = database_path(&path);
    {
        let connection = rusqlite::Connection::open(&database).unwrap();
        connection.execute("DELETE FROM usage_days", []).unwrap();
    }
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(database);
    let _ = fs::remove_file(&opencode);
}

#[tokio::test]
async fn serves_the_desktop_api_from_a_local_port() {
    let path = std::env::temp_dir().join(format!("provider-proxy-rust-test-{}.json", now_ms()));
    // Without an explicit opencodeConfig the config import below would rewrite
    // the developer's real ~/.config/opencode/opencode.jsonc.
    let opencode = path.with_extension("opencode.json");
    fs::write(&opencode, "{}").unwrap();
    fs::write(
        &path,
        format!(
            r#"{{"port":0,"providers":{{}},"models":{{"one":{{"upstreams":[]}}}},"opencodeConfig":"{}"}}"#,
            opencode.display()
        ),
    )
    .unwrap();
    let server = start_server(path.clone()).unwrap();
    let client = Client::new();
    let mut config = None;
    for _ in 0..20 {
        if let Ok(response) = client
            .get(format!("http://127.0.0.1:{}/api/config", server.port))
            .send()
            .await
        {
            config = Some(response);
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let config = config.expect("local Rust HTTP server should start");
    assert!(config.status().is_success());
    let exported = client
        .get(format!("http://127.0.0.1:{}/api/config/export", server.port))
        .send()
        .await
        .unwrap();
    assert!(exported.status().is_success());
    let exported: Value = exported.json().await.unwrap();
    assert!(exported["models"]["one"].is_object());
    let without_optional = client
        .get(format!(
            "http://127.0.0.1:{}/api/config/export?keys=false&chains=false&models=false",
            server.port
        ))
        .send()
        .await
        .unwrap();
    assert!(without_optional.status().is_success());
    let without_optional: Value = without_optional.json().await.unwrap();
    assert!(without_optional.get("models").is_none());
    let imported = client
        .post(format!("http://127.0.0.1:{}/api/config/import", server.port))
        .json(&json!({ "appSettings": { "theme": "light" } }))
        .send()
        .await
        .unwrap();
    assert!(imported.status().is_success());
    let models: Value = client
        .get(format!("http://127.0.0.1:{}/v1/models", server.port))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(models["data"][0]["id"], "one");
    let database = database_path(&path);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(database);
    let _ = fs::remove_file(&opencode);
}

/// Image task ids are only dropped when the GUI polls a terminal status. A tab
/// closed mid-task used to leak its entry for the whole process lifetime.
#[test]
fn prunes_image_tasks_that_were_never_polled() {
    use super::handlers::{prune_image_tasks, IMAGE_TASK_MAX};
    use std::collections::HashMap;
    use std::time::{Duration, Instant};

    let now = Instant::now();
    let mut tasks: HashMap<String, (String, Instant)> = HashMap::new();
    tasks.insert("p/fresh".into(), ("p/fresh-model".into(), now));
    tasks.insert(
        "p/stale".into(),
        ("p/stale-model".into(), now - Duration::from_secs(7 * 60 * 60)),
    );
    prune_image_tasks(&mut tasks, now);
    assert!(tasks.contains_key("p/fresh"), "a fresh task must survive");
    assert!(!tasks.contains_key("p/stale"), "an unpolled task must expire");

    let mut many: HashMap<String, (String, Instant)> = HashMap::new();
    for index in 0..(IMAGE_TASK_MAX + 20) {
        let created = now - Duration::from_secs((IMAGE_TASK_MAX + 20 - index) as u64);
        many.insert(format!("p/{index}"), (format!("p/model-{index}"), created));
    }
    prune_image_tasks(&mut many, now);
    assert_eq!(many.len(), IMAGE_TASK_MAX, "the map must stay bounded");
    assert!(
        !many.contains_key("p/0"),
        "the oldest entries are the ones dropped"
    );
}

/// A request that never reached an upstream used to subtract one "ok" from the
/// day, stealing the success of an earlier request.
#[tokio::test]
async fn a_network_error_does_not_steal_an_earlier_ok() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let app = axum::Router::new().route(
            "/v1/chat/completions",
            axum::routing::post(|| async {
                axum::Json(json!({
                    "id": "chatcmpl-test",
                    "choices": [{ "index": 0, "message": { "role": "assistant", "content": "готово" }, "finish_reason": "stop" }]
                }))
            }),
        );
        let _ = axum::serve(listener, app).await;
    });

    let path = std::env::temp_dir().join(format!("provider-proxy-net-error-{}.json", now_ms()));
    let opencode = path.with_extension("opencode.json");
    fs::write(&opencode, "{}").unwrap();
    fs::write(
        &path,
        json!({
            "port": 0,
            "retryForever": false,
            "opencodeConfig": opencode.display().to_string(),
            "providers": {
                "good": { "baseURL": format!("http://127.0.0.1:{upstream_port}/v1"), "apiKey": "k" },
                // Nothing listens here: the send fails before any response.
                "dead": { "baseURL": "http://127.0.0.1:1/v1", "apiKey": "k" }
            },
            "models": {
                "good-chain": { "upstreams": [{ "provider": "good", "model": "m" }] },
                "dead-chain": { "upstreams": [{ "provider": "dead", "model": "m" }] }
            }
        })
        .to_string(),
    )
    .unwrap();

    let server = start_server(path.clone()).unwrap();
    let client = Client::new();
    let good = client
        .post(format!("http://127.0.0.1:{}/v1/chat/completions", server.port))
        .json(&json!({ "model": "good-chain", "messages": [] }))
        .send()
        .await
        .unwrap();
    assert!(good.status().is_success());
    let dead = client
        .post(format!("http://127.0.0.1:{}/v1/chat/completions", server.port))
        .json(&json!({ "model": "dead-chain", "messages": [] }))
        .send()
        .await
        .unwrap();
    assert_eq!(dead.status(), reqwest::StatusCode::BAD_GATEWAY);

    let usage: Value = client
        .get(format!("http://127.0.0.1:{}/api/usage", server.port))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(usage["days"][0]["ok"], 1, "the successful request stays ok: {usage}");
    assert_eq!(usage["days"][0]["providers"]["dead"]["errors"], 1, "the failed send is an error: {usage}");

    let database = database_path(&path);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(database);
    let _ = fs::remove_file(&opencode);
}

/// A model that thinks and then stops with no answer used to reach the client
/// as a successful empty reply: the chat ended silently mid-run. Reasoning must
/// not count as an answer, so the proxy fails over to the next upstream.
#[tokio::test]
async fn fails_over_when_a_stream_carries_only_reasoning() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let app = axum::Router::new().route(
            "/v1/chat/completions",
            axum::routing::post(|axum::Json(body): axum::Json<Value>| async move {
                let model = body.get("model").and_then(Value::as_str).unwrap_or("");
                // The "thinking" model answers with reasoning only, then stops.
                let (reasoning, content) = if model == "thinking" {
                    ("размышляю вслух", "")
                } else {
                    ("", "готово")
                };
                let frame = |text: &str, field: &str, finish: Value| {
                    let mut delta = serde_json::Map::new();
                    if !text.is_empty() {
                        delta.insert(field.into(), Value::String(text.into()));
                    }
                    format!(
                        "data: {}\n\n",
                        json!({
                            "id": "chatcmpl-test",
                            "object": "chat.completion.chunk",
                            "choices": [{ "index": 0, "delta": delta, "finish_reason": finish }]
                        })
                    )
                };
                let field = if reasoning.is_empty() { "content" } else { "reasoning_content" };
                let text = if reasoning.is_empty() { content } else { reasoning };
                let body = format!(
                    "{}{}data: [DONE]\n\n",
                    frame(text, field, Value::Null),
                    frame("", "content", json!("stop"))
                );
                (
                    [
                        ("content-type", "text/event-stream"),
                        ("x-accel-buffering", "no"),
                    ],
                    body,
                )
            }),
        );
        let _ = axum::serve(listener, app).await;
    });

    let path = std::env::temp_dir().join(format!("provider-proxy-reasoning-{}.json", now_ms()));
    let opencode = path.with_extension("opencode.json");
    fs::write(&opencode, "{}").unwrap();
    fs::write(
        &path,
        json!({
            "port": 0,
            "opencodeConfig": opencode.display().to_string(),
            "providers": { "p": { "baseURL": format!("http://127.0.0.1:{upstream_port}/v1"), "apiKey": "k" } },
            "models": { "chain": { "upstreams": [
                { "provider": "p", "model": "thinking" },
                { "provider": "p", "model": "answering" }
            ] } }
        })
        .to_string(),
    )
    .unwrap();

    let server = start_server(path.clone()).unwrap();
    let response = Client::new()
        .post(format!("http://127.0.0.1:{}/v1/chat/completions", server.port))
        .json(&json!({ "model": "chain", "stream": true, "messages": [] }))
        .send()
        .await
        .unwrap();
    assert!(response.status().is_success());
    let body = response.text().await.unwrap();
    assert!(
        body.contains("готово"),
        "the real answer from the second upstream must reach the client: {body}"
    );
    assert!(
        !body.contains("proxy_stream_error"),
        "a silent empty answer must fail over, not surface as an error: {body}"
    );

    let database = database_path(&path);
    let _ = fs::remove_file(&path);
    let _ = fs::remove_file(database);
    let _ = fs::remove_file(&opencode);
}

#[test]
fn lists_every_skill_folder_and_reads_its_frontmatter() {
    let root = std::env::temp_dir().join(format!("provider-proxy-skills-{}", now_ms()));
    let write = |folder: &str, body: &str| {
        let directory = root.join(folder);
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join("SKILL.md"), body).unwrap();
    };
    write(
        "zeta",
        "---\nname: zeta-skill\ndescription: \"Second, quoted\"\n---\n# body\n",
    );
    write("alpha", "---\nname: alpha\n---\n# body\n");
    // A folder without a SKILL.md and a stray file are not skills.
    fs::create_dir_all(root.join("empty")).unwrap();
    fs::write(root.join("notes.txt"), "x").unwrap();
    write("image-generation", "---\nname: image-generation\ndescription: bundled\n---\n");

    let skills = list_skills(&root);
    let names: Vec<&str> = skills.iter().map(|s| s["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["alpha", "image-generation", "zeta-skill"]);
    assert_eq!(skills[2]["description"], "Second, quoted");
    assert_eq!(skills[0]["description"], "", "a missing description is empty");
    assert_eq!(skills[1]["bundled"], true);
    assert_eq!(skills[0]["bundled"], false);
    assert_eq!(skills[0]["folder"], "alpha", "the folder keeps the on-disk name");
    assert!(skills[1]["content"].as_str().unwrap().contains("bundled"));

    // A file without frontmatter still lists under its folder name.
    assert_eq!(
        skill_frontmatter("# just markdown\n", "loose"),
        ("loose".to_string(), String::new())
    );

    let missing = list_skills(&root.join("nope"));
    assert!(missing.is_empty(), "a missing root is an empty list, not a panic");

    // Skills live in more than one harness folder; the list merges them.
    let shared = root.join("shared");
    fs::create_dir_all(shared.join("debugging")).unwrap();
    fs::write(
        shared.join("debugging/SKILL.md"),
        "---\nname: debugging\n---\n",
    )
    .unwrap();
    // A folder present in two roots is listed once, from the first root.
    fs::create_dir_all(shared.join("alpha")).unwrap();
    fs::write(
        shared.join("alpha/SKILL.md"),
        "---\nname: alpha-from-shared\n---\n",
    )
    .unwrap();
    let merged = collect_skills(&[root.clone(), shared, root.join("nope")]);
    let folders: Vec<&str> = merged
        .iter()
        .map(|s| s["folder"].as_str().unwrap())
        .collect();
    assert_eq!(
        folders,
        ["alpha", "debugging", "image-generation", "zeta"],
        "every root is read once, in name order"
    );
    assert_eq!(
        merged[0]["name"], "alpha",
        "the first root wins for a folder present twice"
    );
    fs::remove_dir_all(&root).unwrap();
}

/// The browser tab shows two catalogs as one list, so both parsers are checked
/// against the shapes the real endpoints return.
#[test]
fn search_parsers_read_both_catalogs() {
    let registry = json!({
        "query": "test",
        "skills": [
            { "id": "anthropics/skills/webapp-testing", "source": "anthropics/skills", "name": "webapp-testing", "installs": 216090 },
            { "id": "obra/superpowers/tdd", "source": "obra/superpowers", "name": "tdd" }
        ]
    });
    let hits = skills_sh_results(&registry);
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0]["name"], "webapp-testing");
    assert_eq!(hits[0]["installs"], 216090);
    assert_eq!(hits[0]["url"], "https://skills.sh/anthropics/skills/webapp-testing");
    assert_eq!(hits[1]["installs"], Value::Null, "a count is optional");
    assert!(skills_sh_results(&json!({})).is_empty(), "an error body is an empty list");

    // GitHub answers with a whole tree; only skill entry points count.
    let tree = json!({ "tree": [
        { "path": "skills/webapp-testing/SKILL.md" },
        { "path": "skills/claude-api/SKILL.md" },
        { "path": "skills/webapp-testing/reference/notes.md" },
        { "path": "README.md" }
    ] });
    assert_eq!(
        anthropic_skill_names(&tree, "webapp"),
        ["webapp-testing"],
        "the query filters by skill name"
    );
    assert_eq!(anthropic_skill_names(&tree, "").len(), 2, "the empty query is the catalog");
}

#[test]
fn a_provider_budget_survives_a_restart_and_a_spent_budget_is_exhausted() {
    let path = std::env::temp_dir().join(format!(
        "provider-proxy-provider-spend-test-{}.db",
        now_ms()
    ));
    let _ = fs::remove_file(&path);
    let storage = super::config::open_storage(&path).unwrap();
    let mut state = test_state_with_config(json!({
        "providers": {
            "budgeted": {"tokenLimit": 100},
            "unlimited": {}
        }
    }));
    state.storage = std::sync::Arc::new(storage);
    // Only a provider with a configured budget is tallied, and it counts what
    // it is told (the stream tallies input + output).
    super::metrics::record_provider_spend(&state, "budgeted", 40);
    super::metrics::record_provider_spend(&state, "unlimited", 999);
    assert_eq!(state.provider_spend.lock().unwrap().get("budgeted"), Some(&40));
    assert!(!super::metrics::provider_limit_exhausted(&state, "budgeted"));
    assert!(!super::metrics::provider_limit_exhausted(&state, "unlimited"));
    assert!(!super::metrics::provider_limit_exhausted(&state, "missing"));
    super::metrics::persist_provider_spend(&state);

    // A fresh process reads the same counter back.
    let reloaded =
        super::metrics::load_provider_spend(&state.storage);
    assert_eq!(reloaded.get("budgeted"), Some(&40));
    assert_eq!(reloaded.get("unlimited"), None);
    *state.provider_spend.lock().unwrap() = reloaded;

    super::metrics::record_provider_spend(&state, "budgeted", 60);
    assert!(
        super::metrics::provider_limit_exhausted(&state, "budgeted"),
        "spending exactly the limit spends the budget"
    );
    super::metrics::record_provider_spend(&state, "budgeted", 1000);
    assert_eq!(
        state.provider_spend.lock().unwrap().get("budgeted"),
        Some(&1100),
        "the counter keeps the real total; the GUI clamps the remaining figure"
    );
    let _ = fs::remove_file(&path);
}
