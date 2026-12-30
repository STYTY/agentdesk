use serde::Deserialize;
use std::{
    collections::{HashMap, HashSet},
    env,
    net::IpAddr,
};

type Map = HashMap<String, String>;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub schema_version: u8,
    pub server: Server,
    pub limits: Limits,
    pub channels: Vec<Channel>,
    pub routes: Vec<Route>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Server {
    pub host: IpAddr,
    pub port: u16,
    pub auth_required: bool,
    pub auth_ref: String,
    #[serde(default = "super::local")]
    pub max_data_policy: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Limits {
    pub max_concurrent: usize,
    pub queue_capacity: usize,
    pub request_timeout_ms: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Channel {
    pub id: String,
    pub provider_id: String,
    pub protocol: String,
    pub enabled: bool,
    pub trust: String,
    pub connection: Option<Connection>,
    pub auth: Option<Auth>,
    pub deployments: Vec<Deployment>,
    pub process: Option<Process>,
    pub session: Option<Session>,
    pub request: Option<Mapping>,
    pub response: Option<MappingResponse>,
    #[serde(default)]
    pub headers: Map,
    pub limits: Option<ChannelLimit>,
    pub capabilities: Option<Caps>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChannelLimit {
    pub max_concurrent: usize,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Connection {
    pub base_url: String,
    pub path: Option<String>,
    pub method: Option<String>,
    pub connect_timeout_ms: Option<u64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Auth {
    pub r#type: String,
    pub secret_ref: Option<String>,
    pub header_name: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Deployment {
    pub id: String,
    pub upstream_model: Option<String>,
    pub agent_default: Option<bool>,
    pub capabilities: Option<Caps>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Caps {
    pub streaming: Option<bool>,
    pub multi_turn: Option<bool>,
    pub tools: Option<bool>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Process {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub environment_mode: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Session {
    pub reuse: bool,
    pub max_sessions: usize,
    pub idle_timeout_seconds: Option<u64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Mapping {
    pub fields: Map,
    #[serde(default)]
    pub constants: Map,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MappingResponse {
    pub format: String,
    pub success_path: String,
    pub success_value: serde_json::Value,
    pub text_path: String,
    pub input_tokens_path: Option<String>,
    pub output_tokens_path: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Route {
    pub alias: String,
    pub mode: String,
    pub strategy: String,
    pub targets: Vec<String>,
}

pub fn secret(reference: &str) -> Result<String, &'static str> {
    reference
        .strip_prefix("env:")
        .and_then(|name| env::var(name).ok())
        .filter(|s| !s.trim().is_empty() && !s.contains(['\r', '\n']))
        .ok_or("missing_credential")
}
fn valid(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 120
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}
impl Channel {
    pub fn concurrency(&self) -> usize {
        self.session
            .as_ref()
            .map(|s| s.max_sessions)
            .or_else(|| self.limits.as_ref().map(|l| l.max_concurrent))
            .unwrap_or(4)
    }
    pub fn endpoint(&self) -> Result<String, &'static str> {
        let c = self.connection.as_ref().ok_or("missing_connection")?;
        let base = reqwest::Url::parse(&c.base_url).map_err(|_| "invalid_url")?;
        let local = base.host_str().is_some_and(|h| {
            h == "localhost"
                || h.trim_matches(['[', ']'])
                    .parse::<IpAddr>()
                    .is_ok_and(|a| a.is_loopback())
        });
        if (self.trust == "local" && !local)
            || !(base.scheme() == "https" || local && base.scheme() == "http")
            || base.host_str().is_none()
            || !base.username().is_empty()
            || base.password().is_some()
            || base.query().is_some()
            || base.fragment().is_some()
            || c.method.as_deref().unwrap_or("POST") != "POST"
        {
            return Err("unsafe_endpoint");
        }
        let path = match self.protocol.as_str() {
            "openai-chat" => "/chat/completions",
            "openai-responses" => "/responses",
            "anthropic-messages" => "/v1/messages",
            "ollama-native" => "/api/chat",
            "custom-http" => c.path.as_deref().ok_or("missing_path")?,
            _ => return Err("unknown_protocol"),
        };
        let path = c.path.as_deref().unwrap_or(path);
        if !path.starts_with('/') || path.contains("..") || path.contains(['?', '#', '\\', '%']) {
            return Err("invalid_path");
        }
        Ok(format!("{}{}", c.base_url.trim_end_matches('/'), path))
    }
}
impl Config {
    pub fn target(&self, key: &str) -> Option<(&Channel, &Deployment)> {
        let (cid, did) = key.split_once('/')?;
        let c = self.channels.iter().find(|c| c.id == cid)?;
        Some((c, c.deployments.iter().find(|d| d.id == did)?))
    }
    pub fn validate(&self) -> Result<(), &'static str> {
        if super::rank(&self.server.max_data_policy) > 2
            || self.schema_version != 1
            || !self.server.host.is_loopback()
            || self.server.port == 0
            || !self.server.auth_required
            || !self.server.auth_ref.starts_with("env:")
            || !(1..=4096).contains(&self.limits.max_concurrent)
            || self.limits.queue_capacity > 10000
            || !(100..=3600000).contains(&self.limits.request_timeout_ms)
        {
            return Err("invalid_server_or_limits");
        }
        let mut ids = HashSet::new();
        for c in &self.channels {
            if !valid(&c.id)
                || !ids.insert(&c.id)
                || c.provider_id.is_empty()
                || !(1..=4096).contains(&c.concurrency())
                || c.deployments.is_empty()
            {
                return Err("invalid_channel");
            }
            let mut ds = HashSet::new();
            for d in &c.deployments {
                if !valid(&d.id)
                    || !ds.insert(&d.id)
                    || if c.protocol == "acp-stdio" {
                        d.agent_default != Some(true)
                    } else {
                        d.upstream_model.as_ref().is_none_or(|m| m.is_empty())
                    }
                {
                    return Err("invalid_deployment");
                }
                if [d.capabilities.as_ref(), c.capabilities.as_ref()]
                    .into_iter()
                    .flatten()
                    .any(|x| x.tools == Some(true))
                {
                    return Err("tools_not_supported");
                }
            }
            if c.protocol == "mock"
                && self.routes.iter().any(|r| {
                    r.targets.len() > 1
                        && r.targets
                            .iter()
                            .any(|t| t.split_once('/').is_some_and(|(k, _)| k == c.id))
                })
            {
                return Err("mock_cannot_be_fallback");
            }
            if !c.enabled {
                continue;
            }
            if !matches!(c.trust.as_str(), "local" | "intranet" | "external") {
                return Err("unverified_trust");
            }
            match c.protocol.as_str() {
                "mock" => {
                    if c.trust != "local" {
                        return Err("invalid_mock");
                    }
                }
                "acp-stdio" => {
                    let p = c.process.as_ref().ok_or("missing_process")?;
                    if !std::path::Path::new(&p.command).is_absolute()
                        || p.environment_mode != "allowlist"
                        || c.session
                            .as_ref()
                            .is_some_and(|s| s.reuse || s.idle_timeout_seconds == Some(0))
                    {
                        return Err("unsafe_process");
                    }
                }
                _ => {
                    c.endpoint()?;
                    let a = c.auth.as_ref().ok_or("missing_auth")?;
                    match a.r#type.as_str() {
                        "none" if c.trust == "local" && a.secret_ref.is_none() => {}
                        "bearer" | "header" => {
                            if a.secret_ref
                                .as_deref()
                                .is_none_or(|s| !s.starts_with("env:"))
                            {
                                return Err("credential_reference_required");
                            }
                            if a.r#type == "header"
                                && !a
                                    .header_name
                                    .as_deref()
                                    .is_some_and(|s| s.to_lowercase().starts_with("x-") && valid(s))
                            {
                                return Err("invalid_auth_header");
                            }
                        }
                        _ => return Err("invalid_auth"),
                    }
                    if c.headers.keys().any(|h| {
                        !valid(h)
                            || !h.to_lowercase().starts_with("x-")
                            || h.to_lowercase().contains("key")
                            || h.to_lowercase().contains("token")
                            || a.header_name
                                .as_ref()
                                .is_some_and(|k| k.eq_ignore_ascii_case(h))
                    }) {
                        return Err("invalid_header");
                    }
                    if c.protocol == "custom-http" {
                        let r = c.request.as_ref().ok_or("missing_mapping")?;
                        let m = c.response.as_ref().ok_or("missing_mapping")?;
                        if m.format != "json"
                            || !r.fields.values().any(|v| v == "$.input.last_user_text")
                            || r.fields.iter().any(|(k, v)| {
                                r.constants.contains_key(k)
                                    || !matches!(
                                        v.as_str(),
                                        "$.input.last_user_text"
                                            | "$.session_id"
                                            | "$.model"
                                            | "$.request_id"
                                    )
                            })
                        {
                            return Err("invalid_mapping");
                        }
                    }
                }
            }
        }
        let mut aliases = HashSet::new();
        for r in &self.routes {
            if !valid(&r.alias)
                || !aliases.insert(&r.alias)
                || r.targets.is_empty()
                || !matches!(r.strategy.as_str(), "priority" | "latency")
                || !matches!(r.mode.as_str(), "inference" | "external-agent")
            {
                return Err("invalid_route");
            }
            for t in &r.targets {
                let (c, _) = self.target(t).ok_or("unknown_deployment")?;
                if (c.protocol == "acp-stdio") != (r.mode == "external-agent") {
                    return Err("execution_mode_mismatch");
                }
            }
        }
        if aliases.is_empty() {
            return Err("no_routes");
        }
        Ok(())
    }
}
