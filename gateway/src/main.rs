mod acp;
mod config;
mod provider;

use axum::{
    extract::{DefaultBodyLimit, Path, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{sse::Event, IntoResponse, Response, Sse},
    routing::{get, post},
    Json, Router,
};
use config::Config;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value as V};
use std::{
    collections::HashMap,
    convert::Infallible,
    env,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, Semaphore};
use tokio_stream::wrappers::ReceiverStream;
use tokio_util::sync::CancellationToken;
type Res<T> = Result<T, &'static str>;
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Message {
    role: String,
    content: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    model: String,
    messages: Vec<Message>,
    #[serde(default)]
    stream: bool,
    max_tokens: Option<u32>,
    session_id: Option<String>,
    #[serde(default = "local")]
    data_policy: String,
}
fn local() -> String {
    "local".into()
}
fn rank(x: &str) -> u8 {
    match x {
        "local" => 0,
        "intranet" => 1,
        "external" => 2,
        _ => 3,
    }
}
#[derive(Default)]
struct Stats {
    failures: u32,
    blocked: Option<Instant>,
    latency: Option<u128>,
    calls: u64,
}
struct Pool {
    slots: Semaphore,
    stats: Mutex<Stats>,
}
struct Gateway {
    cfg: Config,
    token: String,
    client: reqwest::Client,
    admission: Arc<Semaphore>,
    slots: Semaphore,
    pools: HashMap<String, Pool>,
    runs: Mutex<HashMap<String, CancellationToken>>,
}
type Shared = Arc<Gateway>;
fn uid() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}
fn error(code: &str, status: u16) -> Response {
    (
        StatusCode::from_u16(status).unwrap(),
        Json(json!({"error":{"message":code,"code":code,"type":"gateway_error"}})),
    )
        .into_response()
}
async fn auth(State(g): State<Shared>, req: axum::extract::Request, next: Next) -> Response {
    if req.headers().contains_key("origin")
        || req
            .headers()
            .get("authorization")
            .and_then(|s| s.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "))
            != Some(g.token.as_str())
    {
        return error("unauthorized", 401);
    }
    next.run(req).await
}
async fn models(State(g): State<Shared>) -> Json<V> {
    let data: Vec<_> = g
        .cfg
        .routes
        .iter()
        .filter(|r| {
            r.targets.iter().any(|t| {
                let c = g.cfg.target(t).unwrap().0;
                c.enabled && rank(&c.trust) <= rank(&g.cfg.server.max_data_policy)
            })
        })
        .map(|r| json!({"id":r.alias,"object":"model","owned_by":"agentdesk","mode":r.mode}))
        .collect();
    Json(json!({"object":"list","data":data}))
}
async fn health(State(g): State<Shared>) -> Json<V> {
    let channels: Vec<_> = g
        .cfg
        .channels
        .iter()
        .map(|c| {
            let p = &g.pools[&c.id];
            let s = p.stats.lock().unwrap();
            json!({
                "channel":c.id,"provider":c.provider_id,"protocol":c.protocol,
                "enabled":c.enabled,"calls":s.calls,"last_success_ms":s.latency,
                "failures":s.failures,"open":s.blocked.is_some_and(|t|t>Instant::now()),
                "available_slots":p.slots.available_permits()
            })
        })
        .collect();
    Json(json!({"ok":true,"channels":channels,"active":g.runs.lock().unwrap().len()}))
}

async fn cancel(State(g): State<Shared>, Path(id): Path<String>) -> Json<V> {
    let runs = g.runs.lock().unwrap();
    if let Some(token) = runs.get(&id) {
        token.cancel()
    }
    Json(json!({"id":id,"active":runs.contains_key(&id)}))
}
fn compatible(c: &config::Channel, d: &config::Deployment, r: &Input) -> bool {
    if !c.enabled || rank(&c.trust) > rank(&r.data_policy) {
        return false;
    }
    let one = r.messages.len() == 1;
    if matches!(c.protocol.as_str(), "custom-http" | "acp-stdio")
        && (!one || r.max_tokens.is_some())
    {
        return false;
    }
    if c.protocol == "custom-http" && r.stream {
        return false;
    }
    [c.capabilities.as_ref(), d.capabilities.as_ref()]
        .into_iter()
        .flatten()
        .all(|v| (!r.stream || v.streaming != Some(false)) && (one || v.multi_turn != Some(false)))
}
async fn execute(
    g: &Gateway,
    r: &Input,
    id: &str,
    mut targets: Vec<String>,
    tx: &provider::Tx,
) -> Res<V> {
    let _permit = g.slots.acquire().await.unwrap();
    let mut last = "no_eligible_provider";
    for target in targets.drain(..) {
        let (c, d) = g.cfg.target(&target).unwrap();
        let pool = &g.pools[&c.id];
        if pool
            .stats
            .lock()
            .unwrap()
            .blocked
            .is_some_and(|t| t > Instant::now())
        {
            last = "circuit_open";
            continue;
        }
        let Ok(_slot) = pool.slots.try_acquire() else {
            last = "channel_busy";
            continue;
        };
        let now = Instant::now();
        eprintln!("run={id} channel={} event=start", c.id);
        let result = provider::run(&g.client, c, d, r, id, tx).await;
        let mut stats = pool.stats.lock().unwrap();
        stats.calls += 1;
        let retry = matches!(
            result,
            Err("connect_failed" | "rate_limited" | "unavailable")
        );
        if retry
            || matches!(
                result,
                Err("transport_error" | "header_timeout" | "stream_incomplete")
            )
        {
            stats.failures = stats.failures.saturating_add(1);
            if stats.failures >= 3 {
                stats.blocked = Some(Instant::now() + Duration::from_secs(30))
            }
        } else if result.is_ok() {
            stats.failures = 0;
            stats.blocked = None;
            stats.latency = Some(now.elapsed().as_millis())
        }
        if retry && c.protocol != "acp-stdio" && r.session_id.is_none() {
            last = result.unwrap_err();
            continue;
        }
        return result;
    }
    Err(last)
}
struct CancelOnDrop(CancellationToken);
impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel()
    }
}
fn plan(g: &Gateway, r: &Input) -> Result<Vec<String>, (&'static str, u16)> {
    if rank(&r.data_policy) > 2
        || r.max_tokens == Some(0)
        || r.messages.is_empty()
        || r.messages.len() > 256
        || r.messages.last().unwrap().role != "user"
        || r.messages.iter().enumerate().any(|(i, m)| {
            m.content.is_empty()
                || !(matches!(m.role.as_str(), "user" | "assistant")
                    || i == 0 && m.role == "system")
        })
    {
        return Err(("invalid_input", 400));
    }
    if rank(&r.data_policy) > rank(&g.cfg.server.max_data_policy) {
        return Err(("policy_denied", 403));
    }
    let Some(route) = g.cfg.routes.iter().find(|x| x.alias == r.model) else {
        return Err(("unknown_model", 404));
    };
    let mut targets: Vec<_> = route
        .targets
        .iter()
        .filter(|t| {
            let (c, d) = g.cfg.target(t).unwrap();
            compatible(c, d, r)
        })
        .cloned()
        .collect();
    if r.session_id.is_some() && route.targets.len() != 1 {
        return Err(("session_requires_single_target", 422));
    }
    if targets.is_empty() {
        return Err(("no_eligible_provider", 422));
    }
    if route.strategy == "latency" {
        targets.sort_by_key(|t| {
            g.pools[&g.cfg.target(t).unwrap().0.id]
                .stats
                .lock()
                .unwrap()
                .latency
                .unwrap_or(u128::MAX)
        })
    }
    Ok(targets)
}

async fn explain(State(g): State<Shared>, Json(r): Json<Input>) -> Response {
    match plan(&g, &r) {
        Ok(targets) => Json(json!({"eligible": targets, "mode": "dry_run"})).into_response(),
        Err((code, status)) => error(code, status),
    }
}

async fn chat(State(g): State<Shared>, Json(r): Json<Input>) -> Response {
    let targets = match plan(&g, &r) {
        Ok(v) => v,
        Err((code, status)) => return error(code, status),
    };
    let Ok(admission) = g.admission.clone().try_acquire_owned() else {
        return error("queue_full", 429);
    };
    let id = uid();
    let token = CancellationToken::new();
    let guard = CancelOnDrop(token.clone());
    g.runs.lock().unwrap().insert(id.clone(), token.clone());
    let (tx, rx) = mpsc::channel::<V>(16);
    let run = id.clone();
    let model = r.model.clone();
    let streaming = r.stream;
    tokio::spawn(async move {
        let _admission = admission;
        let deadline = Duration::from_millis(g.cfg.limits.request_timeout_ms);
        let res = tokio::select! {
        biased;
        _=token.cancelled()=>Err("cancelled"),
        result=tokio::time::timeout(deadline,execute(&g,&r,&run,targets,&tx))=>result.unwrap_or(Err("deadline_exceeded"))
        };
        g.runs.lock().unwrap().remove(&run);
        eprintln!(
            "run={run} event={}",
            res.as_ref().err().unwrap_or(&"completed")
        );
        let terminal = match res {
            Ok(u) => json!({"usage":u}),
            Err(e) => json!({"error":{"code":e,"message":e}}),
        };
        let _ = tokio::time::timeout(Duration::from_secs(3), tx.send(terminal)).await;
    });
    let created = std::time::UNIX_EPOCH
        .elapsed()
        .unwrap_or_default()
        .as_secs();
    let mut response = if streaming {
        let sid = id.clone();
        let mut started = false;
        let stream = ReceiverStream::new(rx).flat_map(move |item| {
            // Dropping the HTTP body must also cancel the upstream request.
            let _keep_alive = &guard;
            let chunk = |delta: V, finish: V| {
                json!({
                    "id":sid,"model":model,"object":"chat.completion.chunk","created":created,
                    "choices":[{"index":0,"delta":delta,"finish_reason":finish}]
                })
            };
            let mut frames = Vec::new();
            if let Some(t) = item.as_str() {
                let mut delta = json!({"content":t});
                if !started {
                    delta["role"] = json!("assistant");
                    started = true;
                }
                frames.push(chunk(delta, V::Null).to_string())
            } else if item.get("error").is_some() {
                frames.push(item.to_string())
            } else if !started {
                frames.push(json!({"error":{"code":"empty_response"}}).to_string())
            } else {
                let mut end = chunk(json!({}), json!("stop"));
                end["usage"] = item["usage"].clone();
                frames.push(end.to_string());
                frames.push("[DONE]".into())
            }
            let events = frames
                .into_iter()
                .map(|data| Ok::<_, Infallible>(Event::default().data(data)));
            tokio_stream::iter(events)
        });
        Sse::new(stream)
            .keep_alive(axum::response::sse::KeepAlive::default())
            .into_response()
    } else {
        let _guard = guard;
        let mut rx = rx;
        let mut text = String::new();
        loop {
            match rx.recv().await {
                Some(V::String(s)) => {
                    if text.len() + s.len() > 2097152 {
                        break error("response_limit", 502);
                    }
                    text.push_str(&s)
                }
                Some(v) if v.get("error").is_some() => {
                    let code = v["error"]["code"].as_str().unwrap_or("upstream_error");
                    let status = match code {
                        "cancelled" => 409,
                        "deadline_exceeded" => 504,
                        "rate_limited" | "channel_busy" => 429,
                        _ => 502,
                    };
                    break error(code, status);
                }
                Some(v) if !text.is_empty() => {
                    let reply = json!({
                        "id":id,"object":"chat.completion","created":created,"model":model,
                        "choices":[{"index":0,"message":{"role":"assistant","content":text},"finish_reason":"stop"}],
                        "usage":v["usage"]
                    });
                    break Json(reply).into_response();
                }
                _ => break error("empty_response", 502),
            }
        }
    };
    response
        .headers_mut()
        .insert("x-run-id", id.parse().unwrap());
    response
}
fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap()
}
#[tokio::main]
async fn main() -> Res<()> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let mut args = env::args().skip(1);
    let command = args.next().unwrap_or_default();
    if command == "acp" {
        return acp::serve().await;
    }
    if !matches!(command.as_str(), "serve" | "doctor") {
        return Err("usage: agentdesk-gateway serve|doctor [config.toml] or acp");
    }
    let cfg: Config = toml::from_str(
        &std::fs::read_to_string(args.next().unwrap_or("gateway.toml".into()))
            .map_err(|_| "cannot_read_config")?,
    )
    .map_err(|e| {
        eprintln!("invalid TOML at byte {:?}", e.span());
        "invalid_config"
    })?;
    cfg.validate()?;
    let token = config::secret(&cfg.server.auth_ref)?;
    if token.len() < 16 {
        return Err("short_token");
    }
    for c in cfg.channels.iter().filter(|c| c.enabled) {
        if let Some(k) = c.auth.as_ref().and_then(|a| a.secret_ref.as_ref()) {
            if config::secret(k)? == token {
                return Err("credential_reuse");
            }
        }
        if c.process
            .as_ref()
            .is_some_and(|p| !std::path::Path::new(&p.command).is_file())
        {
            return Err("agent_missing");
        }
    }
    if command == "doctor" {
        println!(
            "configuration OK, {} channels, {} routes; no remote calls",
            cfg.channels.len(),
            cfg.routes.len()
        );
        return Ok(());
    }
    let addr = (cfg.server.host, cfg.server.port);
    let pools = cfg
        .channels
        .iter()
        .map(|c| {
            (
                c.id.clone(),
                Pool {
                    slots: Semaphore::new(c.concurrency()),
                    stats: Mutex::default(),
                },
            )
        })
        .collect();
    let g = Arc::new(Gateway {
        token,
        client: client(),
        slots: Semaphore::new(cfg.limits.max_concurrent),
        admission: Arc::new(Semaphore::new(
            cfg.limits.max_concurrent + cfg.limits.queue_capacity,
        )),
        pools,
        runs: Mutex::default(),
        cfg,
    });
    let app = Router::new()
        .route("/v1/models", get(models))
        .route("/v1/chat/completions", post(chat))
        .route("/admin/health", get(health))
        .route("/admin/routes/explain", post(explain))
        .route("/api/runs/{id}/cancel", post(cancel))
        .layer(DefaultBodyLimit::max(2 * 1024 * 1024))
        .layer(middleware::from_fn_with_state(g.clone(), auth))
        .with_state(g);
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|_| "bind_failed")?;
    eprintln!("Gateway listening on {}:{}", addr.0, addr.1);
    axum::serve(listener, app).await.map_err(|_| "serve_failed")
}
#[cfg(test)]
mod tests;
