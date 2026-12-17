use super::*;

#[derive(Clone, Copy, Default, PartialEq)]
pub enum Mode {
    #[default]
    Auto,
    Ask,
    Diagnose,
}

pub fn diagnosis(q: &str, attached: bool) -> bool {
    if attached {
        return true;
    }
    let has = |words: &[&str]| words.iter().any(|w| q.contains(w));
    let question = has(&[
        "为什么",
        "是什么",
        "有哪些",
        "原理",
        "机制",
        "区别",
        "什么时候",
        "何时",
    ]) || (has(&["如何", "怎么"]) && has(&["解析", "工作", "实现", "处理"]));
    !question
        && has(&[
            "诊断",
            "故障",
            "报错",
            "日志",
            "连接池",
            "502",
            "启动",
            "超时",
            "EACCES",
            "排查",
            "帮我看",
            "看下",
        ])
}

pub fn target(q: &str) -> usize {
    if let Some(n) = NAV[1..10].iter().position(|s| *s == q) {
        return n + 1;
    }
    if q.starts_with("JOB-") || q.starts_with("AD-") || q.contains("历史问题") {
        4
    } else if q.contains("查知识") || q.contains("知识检索") {
        5
    } else if q.contains("机制") || q.contains("原理") {
        6
    } else {
        1
    }
}

impl Desk {
    pub fn is_diagnosis(&self, q: &str) -> bool {
        match self.mode {
            Mode::Diagnose => true,
            Mode::Ask => false,
            Mode::Auto => self.follow.is_some() || diagnosis(q, !self.attachments[1].is_empty()),
        }
    }

    pub fn history_sources(
        &self,
        mut card: Div,
        answer: &V,
        index: usize,
        cx: &mut Context<Self>,
    ) -> Div {
        if answer["knowledgeUnavailable"] == true {
            card = card.child(label("知识索引暂不可用"))
        }
        if answer["historyUnavailable"] == true {
            card = card.child(label("历史任务暂不可用"))
        }
        let history = array(&answer["history"]);
        if !history.is_empty() {
            card = card.child(label("相关历史任务 · 结论仅适用于原问题"));
        }
        for job in history {
            let id = text(job, "id");
            let mut item = panel().child(text(job, "question"));
            let verdict = text(job, "verdict");
            if !verdict.is_empty() {
                item = item.child(clipped(&verdict));
            }
            item = item.child(self.button(
                format!("来源 {} · {id} · {}", index + 1, text(job, "state")),
                Act::Fetch(Req::Job(id)),
                false,
                cx,
            ));
            card = card.child(item);
        }
        card
    }

    pub fn conversation(&self, mut content: Div, cx: &mut Context<Self>) -> Div {
        let mut modes = row();
        for (name, m) in [
            ("自动识别", Mode::Auto),
            ("只读问答", Mode::Ask),
            ("问题诊断", Mode::Diagnose),
        ] {
            modes = modes.child(self.button(name, Act::Mode(m), self.mode == m, cx))
        }
        let view = &self.data[1];
        let agent = &view["agent"];
        let mut tabs = row().child(self.button("＋ 新会话", Act::Thread(None), false, cx));
        for (n, thread) in array(&agent["conversations"]).iter().enumerate() {
            let id = text(thread, "id");
            let title = text(thread, "title").chars().take(14).collect::<String>();
            tabs = tabs.child(self.button(
                format!("{} · {title} ({})", n + 1, array(&thread["messages"]).len()),
                Act::Thread(Some(id.clone())),
                id == text(agent, "activeId"),
                cx,
            ))
        }
        content = content.child(modes).child(tabs);
        let messages = client::active_messages(agent);
        for (index, m) in messages.iter().enumerate().rev() {
            if m["role"] == "user" {
                if messages
                    .get(index + 1)
                    .is_none_or(|next| next["role"] != "agent")
                {
                    content = content.child(panel().child(text(m, "text")));
                }
                continue;
            }
            let mut card = panel();
            if index > 0 && messages[index - 1]["role"] == "user" {
                let user = &messages[index - 1];
                card = card.child(label("我的问题")).child(text(user, "text"));
                for f in array(&user["files"]) {
                    card = card.child(label(text(f, "name")));
                }
            }
            let id = text(m, "realJobId");
            let live = &view["live"][&id];
            let linked = array(&view["cases"])
                .iter()
                .find(|c| !id.is_empty() && c["realJobId"] == id);
            card = card.child(label(text(m, "title")));
            if !id.is_empty() {
                let case = linked
                    .map(|c| text(c, "id"))
                    .unwrap_or_else(|| text(m, "caseId"));
                let state = live["state"]
                    .as_str()
                    .or_else(|| linked.and_then(|c| c["realState"].as_str()))
                    .or_else(|| m["realState"].as_str())
                    .unwrap_or("未知");
                let mut tools = row().child(self.button(
                    format!("任务 {id} · 消息 {}", index + 1),
                    Act::Fetch(Req::Job(id.clone())),
                    false,
                    cx,
                ));
                if live["state"].is_string() && !client::terminal(state) {
                    let pct =
                        (100. * live["progress"].as_f64().unwrap_or_default()).clamp(0., 100.);
                    tools = tools
                        .child(label(format!("进度 {pct:.0}%")))
                        .child(self.button(
                            format!("取消 {id} · {}", index + 1),
                            Act::Fetch(Req::Cancel(id.clone())),
                            false,
                            cx,
                        ));
                }
                card = card.child(label(format!("{case}   {state}"))).child(tools);
            }
            let verdict = live["verdict"]
                .as_str()
                .filter(|v| !v.is_empty())
                .or_else(|| linked.and_then(|c| c["hypothesis"].as_str()))
                .or_else(|| m["realVerdict"].as_str().filter(|s| !s.is_empty()));
            if let Some(v) = verdict {
                card = card.child(label("引擎结论")).child(v.to_string());
            } else {
                card = card.child(text(m, "summary"));
                for key in ["body", "findings", "steps"] {
                    for line in array(&m[key]).iter().filter_map(V::as_str) {
                        card = card.child(line.to_owned());
                    }
                }
            }
            for c in array(&m["citations"]).iter().take(4) {
                card = card.child(label(format!("{}  {}", text(c, "title"), text(c, "path"))));
                if text(c, "snippet") != text(m, "summary") {
                    card = card.child(clipped(&text(c, "snippet")));
                }
            }
            content = content.child(self.history_sources(card, m, index, cx));
        }
        if !self.answers.is_empty() {
            content = content.child(label("本窗口同步未确认的问答 · 请先刷新核对"))
        }
        for (index, (question, answer)) in self.answers.iter().enumerate() {
            let sources = array(&answer["citations"]);
            let mut card = panel()
                .child(label("只读问答 · 未建单"))
                .child(question.clone());
            if let Some(first) = sources.first() {
                card = card
                    .child("最相关的原文")
                    .child(clipped(&text(first, "snippet")))
                    .child(label(format!("来源 · {}", text(first, "source"))));
                for item in sources.iter().skip(1).take(3) {
                    card = card.child(citation(item));
                }
            } else if answer["knowledgeUnavailable"] != true {
                card = card.child("当前知识索引没有可核实的依据。可补充关键词后重查。");
            }
            content = content.child(self.history_sources(card, answer, index + messages.len(), cx));
        }
        content = content.child(
            row()
                .child(label("工作区最近诊断 · 跨会话"))
                .child(self.button("刷新记录", Act::Fetch(Req::Threads), false, cx)),
        );
        for (q, id) in &self.sessions {
            if !array(&self.data[1]["cases"])
                .iter()
                .any(|v| text(v, "realJobId") == *id)
            {
                content = content.child(
                    panel()
                        .child(clipped(q))
                        .child(label("尚未查到关联问题单，请通过任务编号核对"))
                        .child(self.button(
                            id.clone(),
                            Act::Fetch(Req::Job(id.clone())),
                            false,
                            cx,
                        )),
                );
            }
        }
        let mut cases = array(&self.data[1]["cases"])
            .iter()
            .filter(|v| {
                text(v, "id").starts_with("native-")
                    && !messages.iter().any(|m| m["realJobId"] == v["realJobId"])
            })
            .collect::<Vec<_>>();
        cases.sort_by_key(|c| std::cmp::Reverse(c["updatedAt"].as_i64().unwrap_or_default()));
        for c in cases.into_iter().take(30) {
            let id = text(c, "realJobId");
            if id.is_empty() {
                continue;
            }
            let state = c["realState"]
                .as_str()
                .or_else(|| c["status"].as_str())
                .unwrap_or("未知");
            let mut card = panel()
                .child(label(format!(
                    "{}  ↔  {}    ·    {}",
                    text(c, "id"),
                    id,
                    state
                )))
                .child(text(c, "title"));
            if let Some(v) = c["hypothesis"].as_str().filter(|s| !s.is_empty()) {
                card = card.child(label("引擎结论摘要")).child(clipped(v));
            }
            content = content.child(card.child(self.button(
                format!("查看 {id}"),
                Act::Fetch(Req::Job(id)),
                false,
                cx,
            )));
        }
        content
    }
}

#[cfg(test)]
mod tests {
    use super::{diagnosis, target};
    #[test]
    fn command_destinations() {
        assert_eq!(target("订单库连接池打满 502"), 1);
        assert_eq!(target("JOB-2401"), 4);
        assert_eq!(target("查知识 超时"), 5);
        assert_eq!(target("故障归并机制"), 6);
    }
    #[test]
    fn matches_workbench_intent() {
        for q in [
            "七类日志如何解析",
            "为什么启动超时",
            "故障有哪些",
            "日志处理机制",
            "你好",
        ] {
            assert!(!diagnosis(q, false));
            assert!(diagnosis(q, true));
        }
        for q in [
            "订单库连接池打满 502",
            "启动超时",
            "帮我看日志",
            "排查 EACCES",
        ] {
            assert!(diagnosis(q, false));
        }
    }
}
