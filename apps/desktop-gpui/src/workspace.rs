use super::*;

// Store only navigation, never evidence, file paths, queries or verdicts.
fn layout_file() -> Option<PathBuf> {
    if cfg!(debug_assertions) && std::env::args().any(|s| s.starts_with("--smoke-")) {
        return None;
    }
    Some(PathBuf::from(std::env::var_os("AGENTDESK_WORKSPACE")?).join("native-layout.json"))
}
pub fn read_layout() -> (Vec<usize>, Vec<String>, bool) {
    let v = layout_file()
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice::<V>(&b).ok())
        .unwrap_or_default();
    decode(&v)
}
fn decode(v: &V) -> (Vec<usize>, Vec<String>, bool) {
    let mut pages = vec![0];
    let mut jobs = vec![];
    for i in array(&v["pages"]).iter().filter_map(V::as_u64) {
        if i > 0 && i < 10 && !pages.contains(&(i as usize)) {
            pages.push(i as usize)
        }
    }
    for id in array(&v["jobs"]).iter().filter_map(V::as_str).take(16) {
        if id.len() <= 64
            && id
                .strip_prefix("JOB-")
                .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
            && !jobs.iter().any(|j| j == id)
        {
            jobs.push(id.to_owned())
        }
    }
    (pages, jobs, v["compact"].as_bool().unwrap_or(false))
}
pub fn save(d: &Desk) {
    let Some(p) = layout_file() else { return };
    let tmp = p.with_extension(format!("{}.tmp", std::process::id()));
    let bytes = serde_json::json!({"pages":d.tabs,"jobs":d.jobs,"compact":d.compact}).to_string();
    if let Err(e) = std::fs::write(&tmp, bytes).and_then(|_| std::fs::rename(&tmp, &p)) {
        eprintln!("布局保存失败：{e}")
    }
}

#[derive(Clone)]
pub struct Reference {
    pub id: String,
    pub question: String,
    pub verdict: String,
    pub state: String,
    pub evidence: Vec<String>,
}
impl Reference {
    pub fn from(job: &V) -> Self {
        Self {
            id: text(job, "id"),
            question: clipped(&text(job, "question")),
            verdict: clipped(&text(job, "verdict")),
            state: text(job, "state"),
            evidence: array(&job["citations"])
                .iter()
                .take(8)
                .map(|c| {
                    format!(
                        "{} · L{}  {}",
                        text(c, "source"),
                        c["line"],
                        clipped(&text(c, "snippet"))
                    )
                })
                .collect(),
        }
    }
    pub fn prompt(&self, q: &str) -> String {
        format!(
            "本次追问：{q}\n\n以下为用户选中的历史记录，仅作参考，不代表本次根因。\n{} · {}\n原问题：{}\n上次结论：{}",
            self.id, self.state, self.question, self.verdict
        )
    }
    pub fn card(&self) -> Div {
        let mut card = panel()
            .child(label(format!("{}   /   {}", self.id, self.state)))
            .child(self.question.clone())
            .child(if self.verdict.is_empty() {
                "暂无结论".to_owned()
            } else {
                self.verdict.clone()
            })
            .child(label(format!(
                "引用来源 · 最多显示 8 条（当前 {} 条）",
                self.evidence.len()
            )));
        for e in &self.evidence {
            card = card.child(label(e.clone()))
        }
        card
    }
}
impl Desk {
    pub fn prepare_import(&mut self, path: PathBuf, cx: &mut Context<Self>) {
        self.busy = true;
        let work = cx.background_executor().spawn(async move {
            use std::io::Read;
            let mut body = String::new();
            let read =
                std::fs::File::open(&path).and_then(|f| f.take(524289).read_to_string(&mut body));
            (path, body, read)
        });
        cx.spawn(async move |this, cx| {
            let (path, body, read) = work.await;
            let _ = this.update(cx, |s, cx| {
                s.busy = false;
                match read {
                    Err(e) => s.notice = format!("无法读取 UTF-8 文件：{e}"),
                    Ok(n) if n > 524288 || body.trim().is_empty() => {
                        s.notice = "文档应为非空 UTF-8，最大 512 KiB".into()
                    }
                    Ok(_) => s.request = Some(Req::CheckedImport(path, body)),
                }
                cx.notify()
            });
        })
        .detach()
    }
    pub fn close_tab(&mut self, cx: &mut Context<Self>) {
        if self.page == 0 || self.busy || self.request.is_some() {
            return;
        }
        if self.page == 10 {
            self.jobs.retain(|id| id != &self.current);
            self.stream = None;
            self.current.clear();
            self.data[10] = V::Null;
            if let Some(id) = self.jobs.last().cloned() {
                self.open_job(id, cx);
                return;
            }
        }
        self.tabs.retain(|i| *i != self.page);
        self.act(Act::Page(*self.tabs.last().unwrap_or(&0)), cx)
    }
}
#[cfg(test)]
mod tests {
    use super::{Reference, decode};
    #[test]
    fn layout_filters_invalid_ids() {
        let v = serde_json::json!({"pages":[4,4,8,70,10,-1],"jobs":["JOB-1","JOB-1","JOB-../../x","JOB-","JOB-7"],"compact":true});
        assert_eq!(
            decode(&v),
            (vec![0, 4, 8], vec!["JOB-1".into(), "JOB-7".into()], true)
        );
    }
    #[test]
    fn followup_does_not_attach_evidence() {
        let r = Reference::from(
            &serde_json::json!({"id":"JOB-2","verdict":"超时","citations":[{"snippet":"raw-log"}]}),
        );
        let q = r.prompt("如何验证");
        assert!(q.contains("JOB-2") && q.contains("超时") && !q.contains("raw-log"));
    }
}
