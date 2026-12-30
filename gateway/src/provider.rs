use super::*;
use config::{Channel, Deployment};
use serde_json::{json, Value as V};

const MAX: usize = 2 * 1024 * 1024;
pub type Tx = tokio::sync::mpsc::Sender<V>;
pub async fn emit(tx: &Tx, s: &str) -> Res<()> {
    if !s.is_empty() {
        tx.send(json!(s)).await.map_err(|_| "cancelled")?;
    }
    Ok(())
}
fn at<'a>(v: &'a V, path: &str) -> Res<&'a V> {
    path.strip_prefix("$.")
        .ok_or("invalid_path")?
        .split('.')
        .try_fold(v, |v, k| v.get(k).ok_or("bad_upstream_field"))
}
fn insert(v: &mut V, k: &str, value: &str) -> Res<()> {
    let mut node = v;
    let mut parts = k.split('.').peekable();
    while let Some(key) = parts.next() {
        if key.is_empty() || !node.is_object() {
            return Err("mapping_conflict");
        }
        if parts.peek().is_none() {
            if node.get(key).is_some() {
                return Err("mapping_conflict");
            }
            node[key] = json!(value);
        } else {
            if node.get(key).is_none() {
                node[key] = json!({})
            }
            node = &mut node[key];
        }
    }
    Ok(())
}
fn body(c: &Channel, d: &Deployment, r: &Input, id: &str, stream: bool) -> Res<V> {
    let model = d.upstream_model.as_ref().ok_or("missing_model")?;
    let msgs = &r.messages;
    let limit = r.max_tokens.unwrap_or(4096);
    Ok(match c.protocol.as_str() {
        "openai-chat" => {
            let mut v = json!({"model":model,"messages":msgs,"stream":stream});
            if let Some(n) = r.max_tokens {
                v["max_tokens"] = json!(n)
            }
            v
        }
        "openai-responses" => {
            json!({"model":model,"input":msgs,"stream":stream,"max_output_tokens":limit})
        }
        "anthropic-messages" => {
            let offset = usize::from(msgs[0].role == "system");
            let mut v = json!({"model":model,"messages":&msgs[offset..],"max_tokens":limit,"stream":stream});
            if offset == 1 {
                v["system"] = json!(msgs[0].content)
            }
            v
        }
        "ollama-native" => {
            json!({"model":model,"messages":msgs,"stream":stream,"options":{"num_predict":limit}})
        }
        "custom-http" => {
            let m = c.request.as_ref().unwrap();
            let mut v = json!({});
            for (k, val) in &m.constants {
                insert(&mut v, k, val)?
            }
            for (k, val) in &m.fields {
                insert(
                    &mut v,
                    k,
                    match val.as_str() {
                        "$.model" => model,
                        "$.input.last_user_text" => &msgs[0].content,
                        "$.session_id" => r.session_id.as_deref().unwrap_or(id),
                        "$.request_id" => id,
                        _ => return Err("mapping_error"),
                    },
                )?
            }
            v
        }
        _ => return Err("unsupported_protocol"),
    })
}
fn usage(v: &V) -> Option<V> {
    let i = v
        .get("prompt_tokens")
        .or(v.get("input_tokens"))
        .or(v.get("prompt_eval_count"))?
        .as_u64()?;
    let o = v
        .get("completion_tokens")
        .or(v.get("output_tokens"))
        .or(v.get("eval_count"))?
        .as_u64()?;
    Some(json!({"prompt_tokens":i,"completion_tokens":o,"total_tokens":i.saturating_add(o)}))
}
fn verify_end(v: &V) -> Res<()> {
    if matches!(
        v.as_str(),
        Some(
            "length"
                | "max_tokens"
                | "content_filter"
                | "tool_calls"
                | "tool_use"
                | "refusal"
                | "function_call"
        )
    ) {
        return Err("incomplete_or_unsupported_output");
    }
    Ok(())
}
async fn decode(protocol: &str, line: &str, tx: &Tx, u: &mut V) -> Res<bool> {
    if line == "[DONE]" && protocol == "openai-chat" {
        return Ok(true);
    }
    let v: V = serde_json::from_str(line).map_err(|_| "invalid_frame")?;
    if !v["error"].is_null()
        || matches!(
            v["type"].as_str(),
            Some("error" | "response.failed" | "response.incomplete")
        )
    {
        return Err("upstream_error");
    }
    if let Some(m) = usage(&v["usage"])
        .or_else(|| usage(&v["response"]["usage"]))
        .or_else(|| usage(&v))
    {
        *u = m
    }
    let (text, done) = match protocol {
        "openai-chat" => {
            let first = &v["choices"][0];
            verify_end(&first["finish_reason"])?;
            if !first["delta"]["tool_calls"].is_null() {
                return Err("unsupported_tool");
            }
            (first["delta"]["content"].as_str(), false)
        }
        "openai-responses" => (
            (v["type"] == "response.output_text.delta")
                .then(|| v["delta"].as_str())
                .flatten(),
            v["type"] == "response.completed",
        ),
        "anthropic-messages" => {
            verify_end(&v["delta"]["stop_reason"])?;
            if v["content_block"]["type"] == "tool_use" {
                return Err("unsupported_tool");
            }
            if v["type"] == "message_start" {
                *u = v["message"]["usage"].clone()
            }
            if v["type"] == "message_delta" && u.is_object() {
                u["output_tokens"] = v["usage"]["output_tokens"].clone();
            }
            if v["type"] == "message_stop" {
                *u = usage(u).unwrap_or(V::Null)
            }
            (v["delta"]["text"].as_str(), v["type"] == "message_stop")
        }
        "ollama-native" => {
            verify_end(&v["done_reason"])?;
            (v["message"]["content"].as_str(), v["done"] == true)
        }
        _ => return Err("unsupported_protocol"),
    };
    if let Some(s) = text {
        emit(tx, s).await?
    }
    Ok(done)
}
pub async fn stream(mut resp: reqwest::Response, protocol: &str, tx: &Tx) -> Res<V> {
    let mut buf = Vec::new();
    let mut event = String::new();
    let mut u = V::Null;
    let nd = protocol == "ollama-native";
    while let Some(chunk) = resp.chunk().await.map_err(|_| "stream_interrupted")? {
        for part in chunk.split_inclusive(|b| *b == b'\n') {
            if buf.len() + part.len() + event.len() > MAX {
                return Err("frame_limit");
            }
            buf.extend_from_slice(part);
            if !part.ends_with(b"\n") {
                continue;
            }
            let line = std::str::from_utf8(&buf)
                .map_err(|_| "invalid_utf8")?
                .trim_end_matches(['\r', '\n']);
            if nd {
                if !line.is_empty() && decode(protocol, line, tx, &mut u).await? {
                    return Ok(u);
                }
            } else if line.is_empty() {
                if !event.is_empty() && decode(protocol, event.trim_end(), tx, &mut u).await? {
                    return Ok(u);
                }
                event.clear()
            } else if let Some(data) = line.strip_prefix("data:") {
                event.push_str(data.trim_start());
                event.push('\n')
            }
            buf.clear();
        }
    }
    if nd
        && !buf.is_empty()
        && decode(
            protocol,
            std::str::from_utf8(&buf).map_err(|_| "invalid_utf8")?,
            tx,
            &mut u,
        )
        .await?
    {
        return Ok(u);
    }
    Err("stream_incomplete")
}
async fn complete(mut res: reqwest::Response, c: &Channel, tx: &Tx) -> Res<V> {
    let mut bytes = Vec::new();
    while let Some(b) = res.chunk().await.map_err(|_| "stream_interrupted")? {
        if bytes.len() + b.len() > MAX {
            return Err("response_limit");
        }
        bytes.extend_from_slice(&b)
    }
    let v: V = serde_json::from_slice(&bytes).map_err(|_| "invalid_response")?;
    let mut u = usage(&v["usage"]).or_else(|| usage(&v)).unwrap_or(V::Null);
    let text = match c.protocol.as_str() {
        "custom-http" => {
            let m = c.response.as_ref().unwrap();
            if at(&v, &m.success_path)? != &m.success_value {
                return Err("custom_error");
            }
            if let (Some(i), Some(o)) = (&m.input_tokens_path, &m.output_tokens_path) {
                u = usage(&json!({"input_tokens":at(&v,i)?,"output_tokens":at(&v,o)?}))
                    .ok_or("invalid_usage")?
            }
            at(&v, &m.text_path)?
                .as_str()
                .ok_or("missing_text")?
                .to_owned()
        }
        "openai-chat" => {
            verify_end(&v["choices"][0]["finish_reason"])?;
            v["choices"][0]["message"]["content"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        }
        "ollama-native" => {
            verify_end(&v["done_reason"])?;
            v["message"]["content"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        }
        "anthropic-messages" => {
            verify_end(&v["stop_reason"])?;
            v["content"]
                .as_array()
                .ok_or("missing_text")?
                .iter()
                .filter_map(|p| p["text"].as_str())
                .collect()
        }
        "openai-responses" => {
            if v["status"] != "completed" {
                return Err("stream_incomplete");
            }
            v["output"]
                .as_array()
                .ok_or("missing_text")?
                .iter()
                .flat_map(|item| item["content"].as_array().into_iter().flatten())
                .filter_map(|p| p["text"].as_str())
                .collect()
        }
        _ => return Err("unsupported_protocol"),
    };
    if text.is_empty() {
        return Err("empty_response");
    }
    emit(tx, &text).await?;
    Ok(u)
}
pub async fn run(
    client: &reqwest::Client,
    c: &Channel,
    d: &Deployment,
    r: &Input,
    id: &str,
    tx: &Tx,
) -> Res<V> {
    if c.protocol == "mock" {
        for x in [
            "[Gateway Mock] ",
            "模拟诊断：",
            "请核对故障区间的 DEBUG 日志。",
        ] {
            tokio::time::sleep(Duration::from_millis(65)).await;
            emit(tx, x).await?
        }
        return Ok(V::Null);
    }
    if c.protocol == "acp-stdio" {
        return acp::invoke(c, r, tx).await;
    }
    let streaming = r.stream;
    let payload = body(c, d, r, id, streaming)?;
    let mut req = client.post(c.endpoint()?).json(&payload);
    for (k, v) in &c.headers {
        req = req.header(k, v)
    }
    if c.protocol == "anthropic-messages" {
        req = req.header("anthropic-version", "2023-06-01")
    }
    let a = c.auth.as_ref().unwrap();
    if let Some(name) = &a.secret_ref {
        let key = config::secret(name)?;
        req = if a.r#type == "header" {
            req.header(a.header_name.as_ref().unwrap(), key)
        } else {
            req.bearer_auth(key)
        }
    }
    let ms = c
        .connection
        .as_ref()
        .unwrap()
        .connect_timeout_ms
        .unwrap_or(30000);
    let res = tokio::time::timeout(Duration::from_millis(ms.min(3600000)), req.send())
        .await
        .map_err(|_| "header_timeout")?
        .map_err(|e| {
            if e.is_connect() {
                "connect_failed"
            } else {
                "transport_error"
            }
        })?;
    if !res.status().is_success() {
        return Err(match res.status().as_u16() {
            401 | 403 => "upstream_auth",
            429 => "rate_limited",
            503 => "unavailable",
            _ => "upstream_error",
        });
    }
    if streaming {
        stream(res, &c.protocol, tx).await
    } else {
        complete(res, c, tx).await
    }
}
