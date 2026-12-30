//! Text-only ACP v1. No tools, credential forwarding, or process sharing.
use super::*;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};

async fn write(w: &mut (impl AsyncWrite + Unpin), v: V) -> Res<()> {
    w.write_all(format!("{v}\n").as_bytes())
        .await
        .map_err(|_| "acp_io")?;
    w.flush().await.map_err(|_| "acp_io")
}
async fn read(r: &mut (impl AsyncBufRead + Unpin)) -> Res<V> {
    let mut bytes = vec![];
    loop {
        let part = r.fill_buf().await.map_err(|_| "acp_io")?;
        if part.is_empty() {
            return Err("acp_closed");
        }
        let len = part
            .iter()
            .position(|b| *b == 10)
            .map(|n| n + 1)
            .unwrap_or(part.len());
        if bytes.len() + len > 2097152 {
            return Err("frame_limit");
        }
        bytes.extend_from_slice(&part[..len]);
        r.consume(len);
        if bytes.last() == Some(&10) {
            break;
        }
    }
    serde_json::from_slice(&bytes).map_err(|_| "acp_invalid_json")
}
fn request(id: u8, method: &str, params: V) -> V {
    json!({"jsonrpc":"2.0","method":method,"id":id,"params":params})
}
fn reply(id: &V, result: V) -> V {
    json!({"jsonrpc":"2.0","id":id,"result":result})
}
fn fail(id: &V, reason: &str) -> V {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":reason}})
}

pub async fn invoke(c: &config::Channel, r: &Input, tx: &provider::Tx) -> Res<V> {
    let p = c.process.as_ref().unwrap();
    let sandbox = tempfile::tempdir().map_err(|_| "missing_cwd")?;
    let cwd = sandbox.path();
    let mut cmd = tokio::process::Command::new(&p.command);
    use std::process::Stdio;
    cmd.current_dir(cwd)
        .args(&p.args)
        .env_clear()
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for k in ["SystemRoot", "WINDIR", "TEMP", "TMP", "PATH", "LANG"] {
        if let Some(v) = env::var_os(k) {
            cmd.env(k, v);
        }
    }
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let mut child = cmd.spawn().map_err(|_| "spawn_failed")?;
    let mut w = child.stdin.take().unwrap();
    let mut reader = BufReader::new(child.stdout.take().unwrap());
    let mut session = V::Null;
    for stage in 1..=3 {
        let rpc = match stage {
            1 => request(
                1,
                "initialize",
                json!({"protocolVersion":1,"clientCapabilities":{}}),
            ),
            2 => request(2, "session/new", json!({"cwd":cwd,"mcpServers":[]})),
            _ => request(
                3,
                "session/prompt",
                json!({"sessionId":session,"prompt":[{"type":"text","text":r.messages[0].content}]}),
            ),
        };
        write(&mut w, rpc).await?;
        loop {
            let msg = read(&mut reader).await?;
            if let Some(method) = msg["method"].as_str() {
                if !msg["id"].is_null() {
                    let response = if method == "session/request_permission" {
                        reply(&msg["id"], json!({"outcome":{"outcome":"cancelled"}}))
                    } else {
                        fail(&msg["id"], "unsupported_client_method")
                    };
                    write(&mut w, response).await?;
                } else if method == "session/update"
                    && stage == 3
                    && msg["params"]["sessionId"] == session
                {
                    let u = &msg["params"]["update"];
                    if u["sessionUpdate"] == "agent_message_chunk" && u["content"]["type"] == "text"
                    {
                        provider::emit(tx, u["content"]["text"].as_str().ok_or("invalid_chunk")?)
                            .await?
                    }
                }
                continue;
            }
            if msg["id"] != stage || msg["result"].is_null() {
                return Err("acp_request_failed");
            }
            let result = &msg["result"];
            match stage {
                1 if result["protocolVersion"] != 1 => return Err("acp_version"),
                2 => {
                    session = result["sessionId"].clone();
                    if !session.is_string() {
                        return Err("acp_session");
                    }
                }
                3 => {
                    if result["stopReason"] != "end_turn" {
                        return Err("acp_not_completed");
                    }
                    let _ = child.kill().await;
                    let u = &result["usage"];
                    return Ok(
                        match (u["inputTokens"].as_u64(), u["outputTokens"].as_u64()) {
                            (Some(i), Some(o)) => {
                                json!({"prompt_tokens":i,"completion_tokens":o,"total_tokens":i.saturating_add(o)})
                            }
                            _ => V::Null,
                        },
                    );
                }
                _ => {}
            }
            break;
        }
    }
    Err("acp_closed")
}

async fn exchange(text: String, tx: provider::Tx) -> Res<V> {
    let port = env::var("AGENTDESK_GATEWAY_PORT")
        .unwrap_or("8317".into())
        .parse::<u16>()
        .map_err(|_| "invalid_port")?;
    let model = env::var("AGENTDESK_GATEWAY_MODEL").unwrap_or("diagnosis-fast".into());
    let policy = env::var("AGENTDESK_GATEWAY_POLICY").unwrap_or("local".into());
    let stream = env::var("AGENTDESK_GATEWAY_STREAM").as_deref() != Ok("0");
    let body = json!({
        "model":model, "messages":[{"role":"user","content":text}],
        "data_policy":policy, "stream":stream
    });
    let mut resp = client()
        .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
        .bearer_auth(config::secret("env:GATEWAY_CLIENT_TOKEN")?)
        .json(&body)
        .send()
        .await
        .map_err(|_| "gateway_connection")?;
    if !resp.status().is_success() {
        return Err("gateway_rejected");
    }
    if stream {
        return provider::stream(resp, "openai-chat", &tx).await;
    }
    let mut data = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|_| "gateway_read")? {
        if data.len() + chunk.len() > 4 * 1024 * 1024 {
            return Err("response_limit");
        }
        data.extend_from_slice(&chunk);
    }
    let v: V = serde_json::from_slice(&data).map_err(|_| "gateway_json")?;
    let output = v
        .pointer("/choices/0/message/content")
        .and_then(V::as_str)
        .ok_or("missing_text")?;
    provider::emit(&tx, output).await?;
    Ok(v["usage"].clone())
}

pub async fn serve() -> Res<()> {
    let mut out = tokio::io::stdout();
    let (send, mut input) = mpsc::channel(8);
    tokio::spawn(async move {
        let mut reader = BufReader::new(tokio::io::stdin());
        while let Ok(frame) = read(&mut reader).await {
            if send.send(frame).await.is_err() {
                break;
            }
        }
    });
    let mut session = String::new();
    let mut ready = false;
    while let Some(msg) = input.recv().await {
        let id = &msg["id"];
        let p = &msg["params"];
        let result = match msg["method"].as_str() {
            Some("initialize") if p["protocolVersion"] == 1 => {
                ready = true;
                reply(
                    id,
                    json!({"protocolVersion":1,"agentCapabilities":{},"authMethods":[],"agentInfo":{"name":"AgentDesk Gateway","version":env!("CARGO_PKG_VERSION")}}),
                )
            }
            Some("session/new") if ready => {
                if p["mcpServers"].as_array().is_some_and(|a| !a.is_empty()) {
                    fail(id, "mcp_not_supported")
                } else {
                    session = uid();
                    reply(id, json!({"sessionId":session}))
                }
            }
            Some("session/prompt") if !session.is_empty() && p["sessionId"] == session => {
                let blocks = p["prompt"].as_array().ok_or("prompt_missing")?;
                if blocks.len() != 1
                    || blocks[0]["type"] != "text"
                    || !blocks[0]["text"].is_string()
                {
                    write(&mut out, fail(id, "single_text_only")).await?;
                    continue;
                }
                let (tx, mut rx) = mpsc::channel(8);
                let call = exchange(blocks[0]["text"].as_str().unwrap().to_owned(), tx);
                tokio::pin!(call);
                let mut done = None;
                let final_result = loop {
                    tokio::select! {
                        msg=input.recv()=>{
                            let Some(m)=msg else{return Ok(())};
                            if m["method"]=="session/cancel" && m["params"]["sessionId"]==session {
                                break reply(id,json!({"stopReason":"cancelled"}))
                            }
                            if !m["id"].is_null(){write(&mut out,fail(&m["id"],"busy")).await?}
                        },
                        r=&mut call,if done.is_none()=>{done=Some(r);},
                        text=rx.recv(),if done.is_some()||!rx.is_closed()=>{
                            if let Some(text)=text{
                                let update=json!({
                                    "sessionUpdate":"agent_message_chunk",
                                    "content":{"type":"text","text":text}
                                });
                                let frame=json!({"jsonrpc":"2.0","method":"session/update",
                                    "params":{"sessionId":session,"update":update}});
                                write(&mut out,frame).await?
                            }else if let Some(result)=done.take(){
                                let usage=match result{Ok(u)=>u,Err(e)=>break fail(id,e)};
                                let mut res=json!({"stopReason":"end_turn"});
                                if !usage.is_null(){
                                    res["usage"]=json!({"inputTokens":usage["prompt_tokens"],
                                        "outputTokens":usage["completion_tokens"],
                                        "totalTokens":usage["total_tokens"]});
                                }
                                break reply(id,res)
                            }
                        }
                    }
                };
                session.clear();
                final_result
            }
            _ if id.is_null() => continue,
            _ => fail(id, "unsupported_method_or_session"),
        };
        write(&mut out, result).await?;
    }
    Ok(())
}
