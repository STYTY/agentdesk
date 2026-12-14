//! Private transport contract. Only the site bridge may write to private/inbox.
//! Ordinary chat payloads and HTTP authorId are never used to establish identity.
use super::{access, commands, model::Job, Engine};
use serde::Deserialize;
use serde_json::json;
use std::{collections::HashMap, fs};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Grant {
    direct_channel: String,
    channels: Vec<String>,
    #[serde(default)]
    restricted: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request {
    user_id: String,
    direct_channel: String,
    text: String,
}

fn detail(job: &Job) -> String {
    let mut lines = vec![
        format!("{} · 内部诊断 · {}", job.id, job.state.as_str()),
        job.verdict.clone().unwrap_or_else(|| "暂无结论".into()),
    ];
    if let Some(report) = &job.report {
        if let Some(rows) = report["evidence"].as_array() {
            lines.push(format!("证据 {} 条，以下列出前 6 条来源", rows.len()));
            for (i, e) in rows.iter().take(6).enumerate() {
                lines.push(format!(
                    "E{} {} {}:{}",
                    i + 1,
                    e["source"].as_str().unwrap_or("-"),
                    e["file"].as_str().unwrap_or("-"),
                    e["line"]
                ));
            }
        }
        if let Some(actions) = report["actions"].as_array() {
            for action in actions.iter().take(3) {
                lines.push(format!(
                    "建议核查 · {}",
                    action["text"].as_str().unwrap_or("按证据复核")
                ));
            }
        }
        if let Some(missing) = report["unreadable"].as_array() {
            if !missing.is_empty() {
                lines.push(format!("缺少 {} 项资料，需复核", missing.len()))
            }
        }
    }
    let text = access::redact_secrets(&access::redact(&lines.join("\n")).0).0;
    text.chars().take(2400).collect()
}

pub fn poll(engine: &Engine) {
    let root = engine.workspace.join("private");
    let Ok(raw) = fs::read_to_string(root.join("access.json")) else {
        return;
    };
    let Ok(grants) =
        serde_json::from_str::<HashMap<String, Grant>>(raw.trim_start_matches('\u{feff}'))
    else {
        return;
    };
    let Ok(files) = fs::read_dir(root.join("inbox")) else {
        return;
    };
    let out = root.join("replies");
    if fs::create_dir_all(&out).is_err() {
        return;
    }
    let cfg = engine.config();
    for file in files
        .flatten()
        .filter(|f| f.path().extension().is_some_and(|e| e == "json"))
        .take(32)
    {
        let src = file.path();
        if !file.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        let claim = src.with_extension("processing");
        if fs::rename(&src, &claim).is_err() {
            continue;
        }
        let reply = (|| {
            if fs::metadata(&claim).ok()?.len() > 8192 {
                return None;
            }
            let raw = fs::read_to_string(&claim).ok()?;
            let req: Request = serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()?;
            let cmd = commands::parse(&cfg.command_prefix, &req.text)?;
            if cmd.name != "detail" || cmd.args.len() != 1 || req.user_id.trim().is_empty() {
                return None;
            }
            let grant = grants.get(&req.user_id)?;
            if grant.direct_channel.is_empty() || req.direct_channel != grant.direct_channel {
                return None;
            }
            let job = engine.db.job(&cmd.args[0])?;
            if !grant.channels.contains(&job.channel) {
                return None;
            }
            if (access::is_private(&job.visibility)
                || cfg
                    .restricted_channels
                    .iter()
                    .any(|s| s.eq_ignore_ascii_case(&job.channel)))
                && !grant.restricted
            {
                return None;
            }
            Some(
                json!({"visibility":"private","recipientId":req.user_id,"directChannel":grant.direct_channel,"text":detail(&job)}),
            )
        })();
        let allowed = reply.is_some();
        let payload = reply.unwrap_or_else(|| json!({"error":"未授权或任务不可用"}));
        let dest = out.join(file.file_name());
        let tmp = dest.with_extension("tmp");
        if dest.exists()
            || fs::write(&tmp, payload.to_string())
                .and_then(|_| fs::rename(&tmp, &dest))
                .is_err()
        {
            engine.log("warn", "内部私信写入失败，请核对请求编号及目录权限");
            continue;
        }
        let _ = fs::remove_file(&claim);
        engine.log(
            "info",
            if allowed {
                "内部详情查询已授权"
            } else {
                "内部详情查询已拒绝"
            },
        );
    }
}
