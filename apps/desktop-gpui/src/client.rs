use serde_json::{Value as V, json};
use std::{io::Read, path::PathBuf, time::Duration};
pub type Result<T> = std::result::Result<T, String>;
#[derive(Clone, Debug)]
pub enum Request {
    Jobs(String, usize),
    Job(String),
    Cancel(String),
    Ask(String),
    Docs,
    Import(PathBuf),
    CheckedImport(PathBuf, String),
    Submit(String, Vec<PathBuf>),
    Status(usize),
    Plans,
    Cases,
    Threads,
    ChangeThread(V),
    Progress(String),
    Candidates,
    Promote(String),
    Messages,
}
fn encode(s: &str) -> String {
    s.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}
pub fn text(v: &V, k: &str) -> String {
    v[k].as_str().unwrap_or_default().to_string()
}
fn endpoint(path: &str) -> String {
    format!("http://127.0.0.1:8021/api/{path}")
}
// The UI drains a bounded queue. Periodic REST reconciliation also closes
// the race between the server's history replay and its live bus subscription.
pub fn subscribe(id: String, from: u64) -> std::sync::mpsc::Receiver<V> {
    use std::io::{BufRead, BufReader};
    let (tx, rx) = std::sync::mpsc::sync_channel(128);
    std::thread::spawn(move || {
        let url = endpoint(&format!("jobs/{}/events?from={from}", encode(&id)));
        let Ok(mut response) = agent().get(&url).call() else {
            return;
        };
        let reader = BufReader::new(response.body_mut().as_reader().take(16 * 1024 * 1024));
        for line in reader.lines().map_while(std::result::Result::ok) {
            if let Some(payload) = line.strip_prefix("data:")
                && let Ok(event) = serde_json::from_str::<V>(payload)
                && event["seq"].is_u64()
                && tx.send(event).is_err()
            {
                break;
            }
        }
    });
    rx
}
pub fn append_event(snapshot: &mut V, event: V) {
    let Some(seq) = event["seq"].as_u64() else {
        return;
    };
    let Some(events) = snapshot["events"].as_array_mut() else {
        return;
    };
    if events
        .last()
        .and_then(|e| e["seq"].as_u64())
        .is_some_and(|s| s >= seq)
    {
        return;
    }
    events.push(event);
    if events.len() > 256 {
        events.drain(..128);
    }
}
fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(30)))
        .build()
        .into()
}
fn read(mut res: ureq::http::Response<ureq::Body>) -> Result<V> {
    if !res.status().is_success() {
        return Err(format!("HTTP {}", res.status()));
    }
    res.body_mut()
        .with_config()
        .limit(64 * 1024 * 1024)
        .read_json()
        .map_err(|e| e.to_string())
}
pub fn execute(req: &Request) -> Result<V> {
    use Request::*;
    let http = agent();
    let get = |p: &str| read(http.get(endpoint(p)).call().map_err(|e| e.to_string())?);
    let post = |p: &str, b: V| {
        read(
            http.post(endpoint(p))
                .send_json(&b)
                .map_err(|e| e.to_string())?,
        )
    };
    match req {
        Jobs(q, offset) => get(&format!("jobs?limit=50&offset={offset}&q={}", encode(q))),
        Job(id) => get(&format!("jobs/{}", encode(id))),
        Cancel(id) => post(&format!("jobs/{}/cancel", encode(id)), json!({})),
        Ask(q) => {
            let query = encode(q);
            let knowledge = get(&format!("knowledge/search?limit=30&q={query}"));
            let history = get(&format!("jobs?limit=5&offset=0&q={query}"));
            if let (Err(a), Err(b)) = (&knowledge, &history) {
                return Err(format!("知识检索失败 {a} · 历史查询失败 {b}"));
            }
            let mut answer =
                knowledge.unwrap_or_else(|_| json!({"citations":[],"knowledgeUnavailable":true}));
            match history {
                Ok(mut list) => answer["history"] = list["jobs"].take(),
                Err(_) => answer["historyUnavailable"] = json!(true),
            }
            Ok(answer)
        }
        Docs => get("workbench/knowledge"),
        Plans => get("workbench/state"),
        Cases => get("workbench/cases"),
        Progress(ids) => get(&format!("workbench/cases?live={}", encode(ids))),
        Threads | ChangeThread(_) => {
            let agent = match req {
                ChangeThread(body) => post("workbench/conversation", body.clone())?["agent"].take(),
                _ => get("workbench/state")?["state"]["agent"].clone(),
            };
            let mut view = execute(&Progress(active_ids(&agent)))?;
            view["agent"] = agent;
            Ok(view)
        }
        Candidates => get("candidates"),
        Promote(id) => post(&format!("candidates/{}/promote", encode(id)), json!({})),
        Messages => get("chat/messages"),
        Status(0) => post("evaluation", json!({"op":"catalog"})),
        Status(1) => post("evolution", json!({"op":"list"})),
        Status(2) => get("skills"),
        Status(3) => get("agent"),
        Status(_) => get("metrics"),
        Import(path) | CheckedImport(path, _) => {
            let name = filename(path)?;
            if ![".md", ".markdown"]
                .iter()
                .any(|ext| name.to_lowercase().ends_with(ext))
            {
                return Err("仅导入 Markdown".into());
            }
            let mut body = String::new();
            std::fs::File::open(path)
                .and_then(|f| f.take(524289).read_to_string(&mut body))
                .map_err(|e| e.to_string())?;
            if body.len() > 524288 {
                return Err("Markdown 超过 512 KiB".into());
            }
            if let CheckedImport(_, expected) = req {
                if &body != expected {
                    return Err("文档在预览后发生变化，请重新确认".into());
                }
                let existing = get("workbench/knowledge")?;
                if existing["docs"].as_array().is_some_and(|items| {
                    items
                        .iter()
                        .any(|d| d["content"].as_str() == Some(body.as_str()))
                }) {
                    return Err("已有内容完全相同的文档，未重复导入".into());
                }
            }
            post(
                "workbench/knowledge",
                json!({"fileName":name,"content":body,"source":"GPUI"}),
            )
        }
        Submit(q, file) => {
            if q.trim().is_empty() {
                return Err("请输入问题".into());
            }
            let mut files = vec![];
            validate_files(file)?;
            for path in file {
                let f = std::fs::File::open(path).map_err(|e| e.to_string())?;
                let r = read(
                    http.post(endpoint(&format!(
                        "manual/file?name={}",
                        encode(filename(path)?)
                    )))
                    .header("Content-Type", "application/octet-stream")
                    .send(f)
                    .map_err(|e| e.to_string())?,
                )?;
                let name = text(&r, "name");
                if name.is_empty() {
                    return Err("附件上传未确认，未建单".into());
                }
                files.push(name);
            }
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            post(
                "manual",
                json!({"text":q,"files":files,"clientCaseId":format!("native-{}-{stamp}",std::process::id())}),
            )
        }
    }
}
pub fn unique_id() -> String {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("native-{}-{stamp}", std::process::id())
}
pub fn active_messages(agent: &V) -> &[V] {
    let Some(threads) = agent["conversations"].as_array() else {
        return &[];
    };
    threads
        .iter()
        .find(|t| t["id"] == agent["activeId"])
        .and_then(|t| t["messages"].as_array())
        .map(Vec::as_slice)
        .unwrap_or_default()
}
pub fn active_ids(agent: &V) -> String {
    active_messages(agent)
        .iter()
        .rev()
        .filter_map(|m| m["realJobId"].as_str())
        .take(20)
        .collect::<Vec<_>>()
        .join(",")
}
pub fn record_turn(id: &str, req: &Request, response: &V) -> Result<V> {
    let id = if id.is_empty() {
        unique_id()
    } else {
        id.to_owned()
    };
    let mut body = json!({"op":"append","id":id,"turn":unique_id()});
    match req {
        Request::Ask(q) => {
            body["question"] = json!(q);
            body["summary"] = json!(
                if response["knowledgeUnavailable"] == true {
                    "知识索引暂不可用"
                } else {
                    response["citations"][0]["snippet"]
                        .as_str()
                        .unwrap_or("知识索引暂无可核实的依据")
                }
                .chars()
                .take(800)
                .collect::<String>()
            );
            body["citations"]=json!(response["citations"].as_array().into_iter().flatten().take(4)
                .map(|c|json!({"source":c["source"],"path":c["path"],"snippet":text(c,"snippet").chars().take(800).collect::<String>()})).collect::<Vec<_>>());
            body["history"]=json!(response["history"].as_array().into_iter().flatten().take(5)
                .map(|j|json!({"id":j["id"],"question":text(j,"question").chars().take(120).collect::<String>(),"state":j["state"]})).collect::<Vec<_>>());
        }
        Request::Submit(q, _) => {
            body["question"] = json!(q);
            body["job"] = response["id"].clone();
        }
        _ => return Err("不支持的消息类型".into()),
    }
    execute(&Request::ChangeThread(body))
}
pub fn validate_files(paths: &[PathBuf]) -> Result<()> {
    if paths.len() > 16 {
        return Err("每次诊断最多 16 个附件".into());
    }
    for (i, path) in paths.iter().enumerate() {
        let name = filename(path)?;
        if name.starts_with('.') || name.len() > 180 || paths[..i].contains(path) {
            return Err(format!("无效或重复的附件：{name}"));
        }
        let meta = path.metadata().map_err(|e| format!("{name} · {e}"))?;
        if !meta.is_file() || meta.len() == 0 || meta.len() > 1024 * 1024 * 1024 {
            return Err(format!("{name} 必须是非空文件，且不超过 1 GiB"));
        }
    }
    Ok(())
}
fn filename(p: &std::path::Path) -> Result<&str> {
    p.file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "文件名无效".to_string())
}
pub fn terminal(state: &str) -> bool {
    matches!(state, "done" | "failed" | "blocked" | "canceled")
}

pub const WINDOW: i64 = 256 * 1024;
pub fn log_window(path: &std::path::Path, pos: u64) -> std::io::Result<(u64, V)> {
    use std::io::{Seek, SeekFrom};
    let mut file = std::fs::File::open(path)?;
    let len = file.metadata()?.len();
    let pos = pos.min(len.saturating_sub(1) / (WINDOW as u64) * WINDOW as u64);
    file.seek(SeekFrom::Start(pos))?;
    let mut bytes = vec![];
    file.take(WINDOW as u64).read_to_end(&mut bytes)?;
    let mut offset = pos;
    let rows: Vec<_> = bytes
        .split_inclusive(|b| *b == b'\n')
        .map(|line| {
            let at = offset;
            offset += line.len() as u64;
            format!("{at:010}    {}", String::from_utf8_lossy(line).trim_end())
        })
        .collect();
    Ok((pos, json!(rows)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_replay() {
        let mut snapshot = json!({"events":[]});
        for seq in 0..100_000 {
            append_event(&mut snapshot, json!({"seq":seq}))
        }
        append_event(&mut snapshot, json!({"seq":99999}));
        let events = snapshot["events"].as_array().unwrap();
        assert!(events.len() <= 256);
        assert_eq!(events.last().unwrap()["seq"], 99999);
        assert_eq!(events[events.len() - 2]["seq"], 99998);
    }
    #[test]
    fn file_offsets() {
        let file = std::env::temp_dir().join(format!("gpui-window-{}", std::process::id()));
        let mut sample = vec![b'x'; WINDOW as usize];
        sample.extend_from_slice(b"last\n");
        std::fs::write(&file, sample).unwrap();
        let (offset, lines) = log_window(&file, u64::MAX).unwrap();
        assert_eq!(offset, WINDOW as u64);
        assert!(lines[0].as_str().unwrap().contains("last"));
        std::fs::remove_file(file).unwrap();
    }
    #[test]
    fn safe_query() {
        assert_eq!(encode("a&b 中"), "a%26b%20%E4%B8%AD")
    }
    #[test]
    fn invalid_inputs() {
        assert!(execute(&Request::Submit(" ".into(), vec![])).is_err());
        assert!(execute(&Request::Import("a.exe".into())).is_err())
    }
    #[test]
    fn attachment_preflight() {
        let f = std::env::current_exe().unwrap();
        assert!(validate_files(std::slice::from_ref(&f)).is_ok());
        assert!(validate_files(&[f.clone(), f.clone()]).is_err());
        assert!(validate_files(&vec![f; 17]).is_err());
    }
    #[test]
    fn stops() {
        assert!(terminal("blocked"));
        assert!(!terminal("running"))
    }
    #[test]
    #[ignore = "Only with isolated local engine"]
    fn engine_roundtrip() {
        let workspace = std::env::var("AGENTDESK_WORKSPACE").unwrap();
        assert!(workspace.contains("ad-native-test-"));
        let cfg = read(agent().get(endpoint("config")).call().unwrap()).unwrap();
        assert_eq!(cfg["workspace"], workspace);
        assert!(execute(&Request::Plans).unwrap()["state"].is_null());
        let r = execute(&Request::Submit("合成样本 启动超时".into(), vec![])).unwrap();
        let id = text(&r, "id");
        assert!(!id.is_empty(), "{r}");
        let job = execute(&Request::Job(id.clone())).unwrap();
        assert_eq!(job["job"]["id"], id);
        assert_eq!(r["caseLinked"], true);
        let stream = subscribe(id.clone(), 0);
        let event = stream.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(event["seq"].is_number());
        for n in 0..5 {
            execute(&Request::Status(n)).unwrap();
        }
        assert!(execute(&Request::Jobs("启动".into(), 0)).unwrap()["jobs"].is_array());
        let answer = execute(&Request::Ask("启动".into())).unwrap();
        assert!(answer["citations"].is_array());
        assert!(
            answer["history"]
                .as_array()
                .unwrap()
                .iter()
                .any(|job| job["id"] == id)
        );
        assert!(execute(&Request::Docs).unwrap()["docs"].is_array());
        let path = std::env::temp_dir().join(format!("ad-gpui-test-{}.md", std::process::id()));
        std::fs::write(&path, "# 测试\n\n合成知识").unwrap();
        assert!(execute(&Request::Import(path.clone())).unwrap()["ok"] == true);
        assert!(
            execute(&Request::CheckedImport(
                path.clone(),
                "# 测试\n\n合成知识".into()
            ))
            .unwrap_err()
            .contains("未重复")
        );
        assert!(
            execute(&Request::CheckedImport(path.clone(), "prior".into()))
                .unwrap_err()
                .contains("发生变化")
        );
        let log = path.with_extension("log");
        std::fs::write(&log, "device=A17 ERROR sample test").unwrap();
        let submitted = execute(&Request::Submit(
            "多附件测试".into(),
            vec![path.clone(), log.clone()],
        ))
        .unwrap();
        let detail = execute(&Request::Job(text(&submitted, "id"))).unwrap();
        assert_eq!(detail["job"]["kind"], "log");
        std::fs::remove_file(log).unwrap();
        std::fs::remove_file(path).unwrap();
        let tests=(0..12).map(|i|std::thread::spawn(move||{
            let body=json!({"id":format!("parallel-{i}"),"status":"waiting","title":"并发保存","timeline":[],"knowledge":[]});
            agent().post(endpoint("workbench/cases")).send_json(&body).unwrap();
        })).collect::<Vec<_>>();
        for handle in tests {
            handle.join().unwrap();
        }
        let mut synced = false;
        for _ in 0..80 {
            let registry = execute(&Request::Cases).unwrap();
            let rows = registry["cases"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|c| c["realJobId"] == id)
                .collect::<Vec<_>>();
            assert_eq!(rows.len(), 1);
            let c = rows[0];
            if c["realState"] == "done" {
                let snapshot = execute(&Request::Job(id.clone())).unwrap();
                assert_eq!(c["status"], "done");
                assert!(!text(c, "hypothesis").is_empty());
                assert_eq!(
                    text(c, "hypothesis"),
                    text(&snapshot["job"], "verdict")
                        .chars()
                        .take(800)
                        .collect::<String>()
                );
                synced = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        assert!(synced, "manual task did not backfill its case");
        let legacy = json!({"agent":{"activeId":"c1","caps":{"knowledge":true},
            "conversations":[{"id":"c1","title":"旧会话","updatedAt":1,"messages":[]}]},
            "cases":[],"routines":[{"name":"保留巡检"}],"candidates":[{"id":"keep"}],"knowledgeDocs":[]});
        agent()
            .post(endpoint("workbench/state"))
            .send_json(&legacy)
            .unwrap();
        let body = json!({"op":"append","id":"c1","turn":"first-turn","question":"合成样本 启动超时","job":id});
        for _ in 0..2 {
            execute(&Request::ChangeThread(body.clone())).unwrap();
        }
        let restored = execute(&Request::Plans).unwrap();
        for k in ["routines", "candidates", "cases", "knowledgeDocs"] {
            assert_eq!(restored["state"][k], legacy[k]);
        }
        assert_eq!(restored["state"]["agent"]["caps"], legacy["agent"]["caps"]);
        let view = execute(&Request::Threads).unwrap();
        assert_eq!(active_messages(&view["agent"]).len(), 2);
        assert_eq!(view["live"][&id]["state"], "done");
        assert!(view["live"][&id]["progress"].is_number());
        assert!(active_messages(&view["agent"])[1]["caseId"].is_string());
        let rows = execute(&Request::Cases).unwrap();
        assert_eq!(
            rows["cases"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|c| text(c, "id").starts_with("parallel-"))
                .count(),
            12
        );
    }
}
