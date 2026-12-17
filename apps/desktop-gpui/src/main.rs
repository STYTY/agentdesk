#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod client;
mod dialog;
use dialog::Mode;
mod editor;
mod home;
mod workspace;
use std::{cell::RefCell, rc::Rc};
use workspace::Reference;
mod markdown;
use client::{Request as Req, text};
use gpui::{prelude::*, *};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use serde_json::Value as V;
use std::{path::PathBuf, time::Duration};

const NAV: [&str; 11] = [
    "工作台",
    "Agent 对话",
    "聊天诊断",
    "主动诊断",
    "问题查询",
    "知识查询",
    "机制问询",
    "知识管理",
    "日志阅读",
    "运行概览",
    "任务详情",
];
const HELP: [&str; 11] = [
    "选择日常操作，或输入关键词查找任务",
    "咨询只检索知识 · 诊断确认后创建独立任务",
    "已受理任务与最近聊天消息",
    "填写现象，可附加最多 16 个日志文件。定时巡检仍由旧端负责",
    "按问题、设备或任务编号筛选",
    "检索真实知识索引，Markdown 文档库单独管理",
    "只读检索机制依据，不自动提交诊断或生成推断",
    "在工作台内用 Velotype 编辑副本，保存后手动导入为新文档",
    "选择本地日志，只读取当前窗口，不上传",
    "读取评测、进化与引擎信息",
    "查看真实结果、引用和执行事件",
];
#[derive(Clone)]
enum Act {
    Page(usize),
    Run,
    Mode(Mode),
    Thread(Option<String>),
    Prefill(usize, String),
    Fetch(Req),
    SelectFile,
    Import,
    Open(String),
    Draft,
    Customize,
    Pin(usize),
    Editor(bool),
    Detach,
    Log(i64),
    Remove(usize),
    CloseTab,
    Compact,
    Follow,
    Compare,
    ClearCompare,
    ClearFollow,
    Confirm,
    Abort,
}
struct Desk {
    page: usize,
    host: windows_sys::Win32::Foundation::HWND,
    editor: Rc<RefCell<Option<editor::Editor>>>,
    editing: bool,
    pins: Vec<usize>,
    customize: bool,
    watch_editor: Option<Task<()>>,
    stream: Option<Task<()>>,
    tabs: Vec<usize>,
    jobs: Vec<String>,
    compact: bool,
    compare: Option<Reference>,
    follow: Option<Reference>,
    saved_stamp: Option<std::time::SystemTime>,
    draft_status: String,
    inputs: Vec<Entity<InputState>>,
    data: Vec<V>,
    notice: String,
    busy: bool,
    request: Option<Req>,
    submitted: Option<(usize, String)>,
    attachments: [Vec<PathBuf>; 4],
    draft: Option<PathBuf>,
    current: String,
    offset: usize,
    log: Option<PathBuf>,
    log_pos: u64,
    mode: Mode,
    prefill: Option<(usize, String)>,
    answers: Vec<(String, V)>,
    sessions: Vec<(String, String)>,
}
fn label(t: impl Into<SharedString>) -> Div {
    div().text_color(rgb(0x59708a)).text_sm().child(t.into())
}
fn panel() -> Div {
    div()
        .flex()
        .flex_col()
        .gap_2()
        .p_4()
        .bg(rgb(0xffffff))
        .rounded_lg()
        .border_1()
        .border_color(rgb(0xdce5ef))
}
fn row() -> Div {
    div().flex().items_center().flex_wrap().gap_2()
}
fn clipped(s: &str) -> String {
    s.chars().take(800).collect()
}
fn array(v: &V) -> &[V] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
impl Desk {
    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let (tabs, jobs, compact) = workspace::read_layout();
        let mut ui = Self {
            page: 0,
            host: editor::host(window),
            editor: Default::default(),
            editing: false,
            pins: home::favorites(),
            customize: false,
            watch_editor: None,
            stream: None,
            tabs,
            jobs,
            compact,
            compare: None,
            follow: None,
            saved_stamp: None,
            draft_status: String::new(),
            inputs: (0..NAV.len())
                .map(|_| cx.new(|cx| InputState::new(window, cx)))
                .collect(),
            data: vec![V::Null; NAV.len()],
            notice: String::new(),
            busy: false,
            request: None,
            submitted: None,
            attachments: Default::default(),
            draft: None,
            current: String::new(),
            offset: 0,
            log: None,
            log_pos: 0,
            mode: Mode::Auto,
            prefill: None,
            answers: vec![],
            sessions: vec![],
        };
        for page in [0, 1] {
            cx.subscribe(
                &ui.inputs[page],
                move |s, _, ev: &InputEvent, cx| match ev {
                    InputEvent::PressEnter {
                        secondary: false,
                        shift: false,
                    } if s.page == page => {
                        let this = cx.weak_entity();
                        cx.defer(move |cx| {
                            let _ = this.update(cx, |s, cx| {
                                if s.page == page {
                                    s.act(Act::Run, cx)
                                }
                            });
                        });
                    }
                    InputEvent::Change => cx.notify(),
                    _ => {}
                },
            )
            .detach();
        }
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(3)).await;
                let Ok(refresh) = this.update(cx, |s, _| {
                    if s.page != 1 || s.busy || s.request.is_some() {
                        return None;
                    }
                    let v = &s.data[1];
                    let ids = client::active_ids(&v["agent"]);
                    let pending = ids.split(',').any(|id| {
                        v["live"][id]["state"]
                            .as_str()
                            .is_some_and(|state| !client::terminal(state))
                    }) || array(&v["cases"])
                        .iter()
                        .any(|c| text(c, "id").starts_with("native-") && c["status"] == "running");
                    pending.then(|| (text(&v["agent"], "activeId"), ids))
                }) else {
                    break;
                };
                if let Some((thread, ids)) = refresh {
                    let request = Req::Progress(ids.clone());
                    let response = cx
                        .background_executor()
                        .spawn(async move { client::execute(&request) })
                        .await;
                    let _ = this.update(cx, |s, cx| {
                        if s.page == 1
                            && !s.busy
                            && s.request.is_none()
                            && text(&s.data[1]["agent"], "activeId") == thread
                            && client::active_ids(&s.data[1]["agent"]) == ids
                        {
                            match response {
                                Ok(mut v) => {
                                    v["agent"] = s.data[1]["agent"].take();
                                    s.data[1] = v
                                }
                                Err(e) => s.notice = format!("记录刷新失败 · {e}"),
                            };
                            cx.notify()
                        }
                    });
                }
            }
        })
        .detach();
        let handle = ui.editor.clone();
        window.on_window_should_close(cx, move |_, _| {
            handle.borrow_mut().take();
            true
        });
        #[cfg(debug_assertions)]
        if std::env::args().any(|s| s == "--preview-home") {
            unsafe {
                windows_sys::Win32::UI::WindowsAndMessaging::ShowWindow(ui.host, 4);
            }
        }
        #[cfg(debug_assertions)]
        if std::env::args().any(|s| s == "--smoke-editor") {
            unsafe {
                windows_sys::Win32::UI::WindowsAndMessaging::ShowWindow(ui.host, 4);
            }
            ui.act(Act::Open("# AgentDesk 中文测试\n\n- Velotype".into()), cx);
            cx.spawn(async move |this, cx| {
                for _ in 0..60 {
                    cx.background_executor()
                        .timer(Duration::from_millis(250))
                        .await;
                    let ready = this
                        .update(cx, |s, _| {
                            s.editor.borrow().as_ref().is_some_and(|e| e.attached())
                        })
                        .unwrap();
                    if ready {
                        break;
                    }
                }
                for show in [true, false, true] {
                    this.update(cx, |s, cx| {
                        if !show {
                            let hwnd = s.host as usize;
                            std::thread::spawn(move || unsafe {
                                use windows_sys::Win32::UI::WindowsAndMessaging::*;
                                ShowWindowAsync(hwnd as _, SW_RESTORE);
                                SetWindowPos(
                                    hwnd as _,
                                    std::ptr::null_mut(),
                                    0,
                                    0,
                                    1800,
                                    1200,
                                    SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
                                );
                            });
                        }
                        s.act(Act::Editor(show), cx)
                    })
                    .unwrap();
                    cx.background_executor()
                        .timer(Duration::from_millis(1100))
                        .await;
                    this.update(cx, |s, _| {
                        s.editor.borrow().as_ref().expect(&s.notice).verify(show)
                    })
                    .unwrap();
                }
                if std::env::args().any(|a| a == "--verify-import") {
                    let mut step = 0;
                    for _ in 0..100 {
                        cx.background_executor().timer(Duration::from_millis(100)).await;
                        this.update(cx, |s,cx| {
                            if s.busy {return;}
                            match step {
                                0 => s.act(Act::Page(7),cx),
                                1 | 3 => {
                                    assert!(array(&s.data[7]["docs"]).iter().all(|d| !text(d,"content").starts_with("# AgentDesk 中文测试")));
                                    s.act(Act::Fetch(Req::Import(s.draft.clone().unwrap())),cx);
                                }
                                2 | 4 => {
                                    assert!(matches!(&s.request,Some(Req::CheckedImport(_,body)) if body.starts_with("# AgentDesk 中文测试")));
                                    s.act(if step==2 {Act::Abort} else {Act::Confirm},cx);
                                }
                                5 => assert!(s.request.is_none() && !s.editing && array(&s.data[7]["docs"]).iter().any(|d| text(d,"content").starts_with("# AgentDesk 中文测试")), "{}",s.notice),
                                _ => unreachable!()
                            }
                            step+=1;
                        }).unwrap();
                        if step == 6 { break; }
                    }
                    assert_eq!(step,6);
                    eprintln!("FLOW preview-abort-import passed");
                }
                this.update(cx, |s, _| {
                    s.editor.borrow_mut().take().unwrap().close_test()
                })
                .unwrap();
                cx.update(|cx| cx.quit());
            })
            .detach();
            return ui;
        }
        #[cfg(debug_assertions)]
        if std::env::args().any(|a| a == "--smoke-reopen") {
            assert!(
                std::env::var("AGENTDESK_WORKSPACE")
                    .unwrap()
                    .contains("ad-native-test-")
            );
            unsafe {
                windows_sys::Win32::UI::WindowsAndMessaging::ShowWindow(ui.host, 4);
            }
            ui.act(Act::Page(1), cx);
            cx.spawn(async move |this, cx| {
                let mut step = 0;
                let mut job = String::new();
                loop {
                    cx.background_executor()
                        .timer(Duration::from_millis(400))
                        .await;
                    this.update(cx, |s, cx| {
                        if s.busy {
                            return;
                        }
                        let v = &s.data[1];
                        let messages = client::active_messages(&v["agent"]);
                        match step {
                            0 => {
                                assert_eq!(messages.last().unwrap()["query"], "七类日志如何解析");
                                assert_eq!(messages[1]["kind"], "diagnosis");
                                s.prefill = Some((1, "SLOW_TEST 诊断启动超时".into()));
                            }
                            1 => {
                                s.act(Act::Run, cx);
                                assert!(matches!(s.request, Some(Req::Submit(..))));
                                s.act(Act::Confirm, cx);
                            }
                            2 => {
                                job = text(messages.last().unwrap(), "realJobId");
                                let live = &v["live"][&job];
                                assert!(
                                    !job.is_empty()
                                        && live["progress"].is_number()
                                        && !client::terminal(&text(live, "state")),
                                    "{} {live}",
                                    s.notice
                                );
                                s.act(Act::Fetch(Req::Cancel(job.clone())), cx);
                                assert!(matches!(s.request, Some(Req::Cancel(_))));
                            }
                            3 => s.act(Act::Confirm, cx),
                            4 => {
                                assert_eq!(s.page, 1);
                                assert_eq!(v["live"][&job]["state"], "canceled", "{}", s.notice);
                                eprintln!("FLOW reopen-progress-cancel passed");
                            }
                            _ => unreachable!(),
                        }
                        step += 1;
                        cx.notify();
                    })
                    .unwrap();
                    if step == 5 {
                        cx.update(|cx| cx.quit());
                        break;
                    }
                }
            })
            .detach();
            return ui;
        }
        ui.start(Req::Jobs(String::new(), 0), cx);
        #[cfg(debug_assertions)]
        if std::env::args().any(|s| s == "--smoke-ui") {
            assert!(
                std::env::var("AGENTDESK_WORKSPACE")
                    .unwrap()
                    .contains("ad-native-test-")
            );
            unsafe {
                windows_sys::Win32::UI::WindowsAndMessaging::ShowWindow(ui.host, 4);
            }
            cx.spawn(async move |this, cx| {
                let mut next = 0;
                loop {
                    cx.background_executor()
                        .timer(Duration::from_millis(400))
                        .await;
                    let done = this
                        .update(cx, |s, cx| {
                            if s.busy {
                                return false;
                            }
                            if next <= 10 {
                                eprintln!("SMOKE {} {}", NAV[s.page], s.notice);
                            }
                            assert!(
                                !s.notice.contains("请求未完成") && !s.notice.contains("未连接")
                            );
                            next += 1;
                            if next == 10 {
                                let id = text(&s.data[0]["jobs"][0], "id");
                                assert!(!id.is_empty());
                                s.open_job(id, cx)
                            } else if next < 10 {
                                s.act(Act::Page(next), cx)
                            }
                            match next {
                                11 => {
                                    s.act(Act::Compare, cx);
                                    let id = text(&s.data[0]["jobs"][1], "id");
                                    assert!(!id.is_empty() && id != s.current);
                                    s.open_job(id, cx);
                                }
                                12 => {
                                    assert_eq!(s.jobs.len(), 2);
                                    assert_ne!(s.compare.as_ref().unwrap().id, s.current);
                                    assert_eq!(text(&s.data[10]["job"], "id"), s.current);
                                    s.act(Act::Follow, cx);
                                }
                                13 => {
                                    assert_eq!(s.page, 1);
                                    assert!(s.prompt(1, "验证").contains(&s.current));
                                    s.act(Act::ClearFollow, cx);
                                    assert_eq!(s.prompt(1, "验证"), "验证");
                                    s.act(Act::Page(10), cx);
                                }
                                14 => s.close_tab(cx),
                                15 => {
                                    assert_eq!(s.jobs.len(), 1);
                                    assert_eq!(s.compare.as_ref().unwrap().id, s.current);
                                    eprintln!("FLOW compare-follow-close passed");
                                    s.act(Act::Page(0), cx);
                                    s.prefill = Some((0, "订单库连接池打满 502".into()));
                                }
                                16 => s.act(Act::Run, cx),
                                17 => {
                                    assert_eq!(s.page, 1);
                                    assert_eq!(
                                        s.inputs[1].read(cx).value().as_str(),
                                        "订单库连接池打满 502"
                                    );
                                    assert!(s.request.is_none() && s.sessions.is_empty());
                                    assert!(
                                        array(&s.data[1]["cases"])
                                            .iter()
                                            .any(|c| c["realState"] == "done"
                                                && !text(c, "hypothesis").is_empty())
                                    );
                                    s.act(Act::Run, cx);
                                    assert!(matches!(s.request, Some(Req::Submit(..))));
                                    s.act(Act::Abort, cx);
                                    s.prefill = Some((1, "七类日志如何解析".into()));
                                }
                                18 => s.act(Act::Run, cx),
                                19 => {
                                    let messages = client::active_messages(&s.data[1]["agent"]);
                                    assert_eq!(
                                        messages[messages.len() - 2]["text"],
                                        "七类日志如何解析"
                                    );
                                    assert_eq!(messages.last().unwrap()["kind"], "answer");
                                    assert!(s.request.is_none() && s.sessions.is_empty());
                                    s.act(Act::Page(0), cx);
                                }
                                20 => {
                                    assert_eq!(array(&s.data[0]["jobs"]).len(), 2);
                                    eprintln!("FLOW command-prefill-ask passed");
                                    s.act(Act::Page(1), cx);
                                }
                                21 => s.act(Act::Thread(None), cx),
                                22 => {
                                    assert!(
                                        client::active_messages(&s.data[1]["agent"]).is_empty()
                                    );
                                    let previous =
                                        text(&s.data[1]["agent"]["conversations"][1], "id");
                                    s.act(Act::Thread(Some(previous)), cx);
                                }
                                23 => {
                                    assert_eq!(
                                        client::active_messages(&s.data[1]["agent"])
                                            .last()
                                            .unwrap()["query"],
                                        "七类日志如何解析"
                                    );
                                    eprintln!("FLOW thread-restore passed");
                                }
                                _ => {}
                            }
                            next >= 23
                        })
                        .unwrap();
                    if done {
                        cx.update(|cx| cx.quit());
                        break;
                    }
                }
            })
            .detach();
        }
        ui
    }
    fn start(&mut self, req: Req, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.notice = "正在读取本机引擎…".into();
        let page = self.page;
        let active = text(&self.data[1]["agent"], "activeId");
        let work = cx.background_executor().spawn(async move {
            let result = client::execute(&req);
            let saved = match (&req, &result) {
                (Req::Ask(_) | Req::Submit(..), Ok(v)) if page == 1 => {
                    Some(client::record_turn(&active, &req, v))
                }
                _ => None,
            };
            (req, result, saved)
        });
        cx.spawn(async move |this, cx| {
            let (req, result,saved) = work.await;
            let _ = this.update(cx, |ui, cx| {
                ui.busy = false;
                ui.notice = "本机引擎 · 已更新".into();
                let recorded=match saved {
                    Some(Ok(view))=>{ui.data[1]=view;true}
                    Some(Err(e))=>{ui.notice=format!("会话同步未确认，请刷新记录 · {e}");false}
                    None=>false
                };
                match result {
                    Err(e) => {
                        ui.notice = if matches!(req, Req::Jobs(..)) {
                            format!("本机引擎未连接 · 请使用工作台启动脚本。{e}")
                        } else {
                            format!("请求未完成 · {e}。写入超时请先查询记录再决定是否重试")
                        }
                    }
                    Ok(v) => match req {
                        Req::Ask(q) if page == 1 => {
                            let draft = ui.inputs[1].read(cx).value().to_string();
                            if draft.trim() == q {
                                ui.submitted = Some((1, draft));
                            }
                            if !recorded {
                                ui.answers.insert(0, (q,v));
                                ui.answers.truncate(20);
                            }
                        }
                        Req::Submit(q, _) => {
                            let id = text(&v, "id");
                            if id.is_empty() {
                                ui.notice = "未收到任务编号，请核对任务列表".into()
                            } else {
                                let draft = ui.inputs[page].read(cx).value().to_string();
                                if ui.prompt(page, draft.trim()) == q {
                                    ui.submitted = Some((page, draft));
                                }
                                ui.sessions.insert(0, (q, id.clone()));
                                ui.attachments[page].clear();
                                if page == 1 {
                                    ui.follow = None;
                                }

                                if page!=1 {
                                    ui.open_job(id, cx)
                                } else if !recorded || v["caseLinked"]==false {
                                    ui.notice=format!("任务 {id} 已提交，关联记录不完整，请按编号核对，不要重复提交");
                                }
                            }
                        }
                        Req::Cancel(_) if page==1 => ui.start(Req::Threads,cx),
                        Req::Cancel(id) => ui.open_job(id, cx),
                        Req::Promote(id) => ui.open_job(id, cx),
                        Req::CheckedImport(_, _) => {
                            ui.editing = false;
                            ui.draft_status = "副本已入库 · 继续编辑可另存新版本".into();
                            ui.start(Req::Docs, cx)
                        }
                        Req::Job(id) => {
                            let pending = !client::terminal(&text(&v["job"], "state"));
                            let mut v = v;
                            if let Some(events) = v["events"].as_array_mut() {
                                events.drain(..events.len().saturating_sub(256));
                            }
                            ui.data[10] = v;
                            if pending && ui.stream.is_none() {
                                ui.watch(id, cx)
                            }
                            if !pending {
                                ui.stream = None
                            }
                        }
                        Req::Jobs(_, offset) => {
                            ui.offset = offset;
                            ui.data[page] = v
                        }
                        _ => ui.data[page] = v,
                    },
                }
                cx.notify()
            });
        })
        .detach();
        cx.notify()
    }
    fn watch(&mut self, id: String, cx: &mut Context<Self>) {
        let from = array(&self.data[10]["events"])
            .last()
            .and_then(|e| e["seq"].as_u64())
            .unwrap_or_default()
            + 1;
        let events = client::subscribe(id.clone(), from);
        self.stream = Some(cx.spawn(async move |this, cx| {
            let mut ticks = 0;
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(100))
                    .await;
                ticks += 1;
                let _ = this.update(cx, |s, cx| {
                    if s.page != 10 || s.current != id {
                        return;
                    }
                    let mut changed = false;
                    let mut disconnected = false;
                    for _ in 0..128 {
                        match events.try_recv() {
                            Ok(e) => {
                                client::append_event(&mut s.data[10], e);
                                changed = true
                            }
                            Err(std::sync::mpsc::TryRecvError::Empty) => break,
                            Err(_) => {
                                disconnected = true;
                                break;
                            }
                        }
                    }
                    if changed {
                        cx.notify()
                    }
                    if (ticks >= 100 || disconnected && ticks >= 20)
                        && !s.busy
                        && s.request.is_none()
                    {
                        ticks = 0;
                        s.start(Req::Job(id.clone()), cx);
                        if disconnected {
                            s.stream = None
                        }
                    }
                });
            }
        }));
    }
    fn visit(&mut self, n: usize) {
        self.page = n;
        if n != 10 && !self.tabs.contains(&n) {
            self.tabs.push(n)
        }
        workspace::save(self);
    }
    fn open_job(&mut self, id: String, cx: &mut Context<Self>) {
        if !self.jobs.contains(&id) {
            if self.jobs.len() >= 16 {
                self.notice = "最多打开 16 个任务，请先关闭一个标签".into();
                cx.notify();
                return;
            }
            self.jobs.push(id.clone())
        }
        self.visit(10);
        if self.current != id {
            self.stream = None;
            self.data[10] = V::Null
        }
        self.current = id.clone();
        self.start(Req::Job(id), cx)
    }
    fn prompt(&self, page: usize, q: &str) -> String {
        if page == 1
            && let Some(r) = &self.follow
        {
            return r.prompt(q);
        }
        q.to_owned()
    }
    fn act(&mut self, a: Act, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let p = self.page;
        let q = self.inputs[p].read(cx).value().trim().to_string();
        if self.request.is_some() && !matches!(a, Act::Confirm | Act::Abort) {
            return;
        }
        match a {
            Act::Thread(id) => {
                if !q.is_empty() || self.follow.is_some() || !self.attachments[1].is_empty() {
                    self.notice = "请先处理当前草稿、附件和引用，再切换会话".into();
                } else {
                    let op = if id.is_some() { "select" } else { "new" };
                    self.mode = Mode::Auto;
                    self.start(
                        Req::ChangeThread(
                            serde_json::json!({"op":op,"id":id.unwrap_or_else(client::unique_id)}),
                        ),
                        cx,
                    );
                }
            }
            Act::Mode(m) => self.mode = m,
            Act::Prefill(n, draft) => {
                if n == 1 && (!self.attachments[1].is_empty() || self.follow.is_some()) {
                    self.notice = "请先处理 Agent 页现有的附件或追问引用".into();
                } else if !self.inputs[n].read(cx).value().trim().is_empty()
                    && self.inputs[n].read(cx).value().trim() != draft
                {
                    self.notice = format!("{} 已有草稿，请先处理。当前输入已保留", NAV[n]);
                } else {
                    if n == 1 {
                        self.mode = Mode::Auto;
                    }
                    self.prefill = Some((n, draft));
                    if matches!(n, 4..=6) {
                        self.stream = None;
                        self.visit(n);
                        self.data[n] = V::Null;
                        self.offset = 0;
                        self.notice = "已预填 · 执行查询后查看结果".into();
                    } else {
                        self.act(Act::Page(n), cx);
                    }
                }
            }
            Act::CloseTab => self.close_tab(cx),
            Act::Compact => {
                self.compact = !self.compact;
                workspace::save(self)
            }
            Act::Compare => self.compare = Some(Reference::from(&self.data[10]["job"])),
            Act::ClearCompare => self.compare = None,
            Act::ClearFollow => self.follow = None,
            Act::Follow => {
                self.mode = Mode::Auto;
                self.follow = Some(Reference::from(&self.data[10]["job"]));
                self.act(Act::Page(1), cx);
            }
            Act::Abort => {
                self.request = None;
                self.notice = "操作已放弃".into()
            }
            Act::Confirm => {
                if let Some(req) = self.request.take() {
                    self.start(req, cx)
                }
            }
            Act::Page(n) => {
                if n != 10 {
                    self.stream = None;
                }
                self.visit(n);
                self.offset = 0;
                match n {
                    0 => self.start(Req::Jobs(String::new(), 0), cx),
                    2 | 4 => self.start(
                        Req::Jobs(self.inputs[n].read(cx).value().to_string(), 0),
                        cx,
                    ),
                    1 => self.start(Req::Threads, cx),
                    3 => self.start(Req::Plans, cx),
                    7 => self.start(Req::Docs, cx),
                    9 => self.start(Req::Status(4), cx),
                    10 => self.open_job(self.current.clone(), cx),
                    _ => {}
                }
            }
            Act::Run => match p {
                0 if !q.is_empty() && !NAV.contains(&q.as_str()) => {
                    self.act(Act::Prefill(dialog::target(&q), q), cx)
                }
                0 | 2 | 4 => {
                    if p == 0
                        && let Some(i) = NAV[1..10].iter().position(|s| *s == q)
                    {
                        self.act(Act::Page(i + 1), cx)
                    } else {
                        self.start(Req::Jobs(q, 0), cx)
                    }
                }
                1 if !q.is_empty() && !self.is_diagnosis(&q) => {
                    if !self.attachments[1].is_empty() || self.follow.is_some() {
                        self.notice = "只读问答不使用附件和追问引用，请移除或选择问题诊断".into()
                    } else {
                        self.start(Req::Ask(q), cx)
                    }
                }
                1 | 3 if !q.is_empty() => {
                    if p != 1 && self.jobs.len() >= 16 {
                        self.notice = "请先关闭一个任务标签，再提交新任务".into();
                        cx.notify();
                        return;
                    }
                    let prompt = self.prompt(p, &q);
                    self.request = Some(Req::Submit(prompt, self.attachments[p].clone()))
                }
                5 | 6 if !q.is_empty() => self.start(Req::Ask(q), cx),
                _ => self.notice = "请先输入内容".into(),
            },
            Act::Fetch(Req::Job(id)) => self.open_job(id, cx),
            Act::Fetch(Req::Import(f)) => self.prepare_import(f, cx),
            Act::Fetch(req @ (Req::Cancel(_) | Req::Promote(_))) => self.request = Some(req),
            Act::Fetch(req) => self.start(req, cx),
            Act::Remove(i) => {
                if i < self.attachments[p].len() {
                    self.attachments[p].remove(i);
                }
            }
            Act::SelectFile => {
                if p == 8 {
                    if let Some(file) = rfd::FileDialog::new().pick_file() {
                        self.log = Some(file);
                        self.act(Act::Log(0), cx)
                    }
                } else if let Some(files) = rfd::FileDialog::new().pick_files() {
                    let mut skipped = 0;
                    for f in files {
                        if self.attachments[p].contains(&f) || self.attachments[p].len() >= 16 {
                            skipped += 1
                        } else {
                            self.attachments[p].push(f)
                        }
                    }
                    self.notice = format!(
                        "已选 {} 个附件 · 跳过重复或超限 {skipped} 个",
                        self.attachments[p].len()
                    );
                }
            }
            Act::Import => {
                if let Some(file) = rfd::FileDialog::new()
                    .add_filter("Markdown", &["md", "markdown"])
                    .pick_file()
                {
                    self.prepare_import(file, cx)
                }
            }
            Act::Customize => self.customize = !self.customize,
            Act::Pin(i) => {
                if self.pins.contains(&i) {
                    self.pins.retain(|&n| n != i)
                } else {
                    self.pins.push(i)
                }
                let path = home::prefs();
                if let Err(e) = std::fs::create_dir_all(path.parent().unwrap())
                    .and_then(|_| std::fs::write(path, serde_json::json!(self.pins).to_string()))
                {
                    self.notice = format!("无法保存常用工具：{e}");
                }
            }
            Act::Draft => self.act(
                Act::Open("# 新建知识\n\n## 现象\n\n## 原因\n\n## 验证依据\n".into()),
                cx,
            ),
            Act::Editor(show) => self.editing = show,
            Act::Detach => {
                self.watch_editor = None;
                self.editor.borrow_mut().take();
                self.editing = false;
                self.notice = "已分离编辑窗口，保存后可导入".into();
            }
            Act::Open(_) if self.editor.borrow().is_some() => {
                self.visit(7);
                self.editing = true;
                self.notice = "请先保存并关闭或分离当前文档，再打开其他副本".into()
            }
            Act::Open(content) => match markdown::open(&content) {
                Ok((path, child)) => {
                    self.visit(7);
                    self.stream = None;
                    self.saved_stamp = path.metadata().and_then(|m| m.modified()).ok();
                    self.draft_status = "编辑副本 · Ctrl + S 保存后导入".into();
                    self.draft = Some(path);
                    self.editing = true;
                    self.notice = "正在加载 Velotype…".into();
                    *self.editor.borrow_mut() = Some(editor::Editor::new(child));
                    self.watch_editor = Some(cx.spawn(async move |this, cx| {
                        loop {
                            cx.background_executor()
                                .timer(Duration::from_millis(150))
                                .await;
                            if !this
                                .update(cx, |s, cx| {
                                    if let Some(stamp) = s
                                        .draft
                                        .as_ref()
                                        .and_then(|p| p.metadata().ok()?.modified().ok())
                                        && Some(stamp) != s.saved_stamp
                                    {
                                        s.saved_stamp = Some(stamp);
                                        s.draft_status = "检测到新保存 · 尚未导入".into();
                                        cx.notify()
                                    }
                                    let mut slot = s.editor.borrow_mut();
                                    let Some(ed) = slot.as_mut() else {
                                        return false;
                                    };
                                    match ed.tick(s.host) {
                                        Ok(true) => {
                                            s.notice =
                                                "Velotype 已内嵌 · Ctrl + S 保存副本后再导入"
                                                    .into();
                                            cx.notify();
                                            true
                                        }
                                        Ok(false) => true,
                                        Err(msg) => {
                                            slot.take();
                                            s.editing = false;
                                            s.notice = msg;
                                            cx.notify();
                                            false
                                        }
                                    }
                                })
                                .unwrap_or(false)
                            {
                                break;
                            }
                        }
                    }));
                }
                Err(e) => self.notice = e,
            },
            Act::Log(delta) => {
                if let Some(path) = self.log.clone() {
                    let pos = if delta == 0 {
                        0
                    } else {
                        self.log_pos.saturating_add_signed(delta)
                    };
                    self.busy = true;
                    let work = cx
                        .background_executor()
                        .spawn(async move { client::log_window(&path, pos) });
                    cx.spawn(async move |this, cx| {
                        let result = work.await;
                        let _ = this.update(cx, |s, cx| {
                            s.busy = false;
                            match result {
                                Ok((offset, lines)) => {
                                    s.log_pos = offset;
                                    s.data[8] = lines;
                                    s.notice = format!("文件偏移 {offset} B · UTF-8 预览")
                                }
                                Err(e) => s.notice = e.to_string(),
                            }
                            cx.notify()
                        });
                    })
                    .detach();
                }
            }
        }
        cx.notify()
    }
    fn button(
        &self,
        t: impl Into<SharedString>,
        a: Act,
        active: bool,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let t = t.into();
        div()
            .id(t.clone())
            .px_3()
            .py_2()
            .rounded_md()
            .text_sm()
            .cursor_pointer()
            .bg(rgb(if active { 0x265bcf } else { 0xecf2fa }))
            .text_color(rgb(if active { 0xffffff } else { 0x294870 }))
            .hover(|x| x.bg(rgb(if active { 0x184ac0 } else { 0xdfeafd })))
            .child(t)
            .on_click(cx.listener(move |s, _, _, cx| s.act(a.clone(), cx)))
    }
}
impl Render for Desk {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.page;
        if let Some((idx, draft)) = self.submitted.take()
            && self.inputs[idx].read(cx).value().as_str() == draft
        {
            self.inputs[idx].update(cx, |i, cx| i.set_value("", window, cx));
        }
        if let Some((idx, draft)) = self.prefill.take() {
            self.inputs[idx].update(cx, |i, cx| i.set_value(draft, window, cx));
        }
        let data = &self.data[p];
        let compact = self.compact || window.viewport_size().width < px(950.);
        let mut nav = div()
            .id("navigation")
            .overflow_y_scroll()
            .w(px(if compact { 138. } else { 190. }))
            .h_full()
            .flex_none()
            .p_4()
            .flex()
            .flex_col()
            .gap_2()
            .bg(rgb(0xffffff))
            .child(
                div()
                    .text_xl()
                    .font_weight(FontWeight::BOLD)
                    .text_color(rgb(0x2054b8))
                    .child(if compact { "AD" } else { "AgentDesk" }),
            )
            .child(self.button(
                if compact { "展开" } else { "收起导航" },
                Act::Compact,
                false,
                cx,
            ));
        for (i, n) in NAV.iter().enumerate() {
            if i == 10 && self.current.is_empty() {
                continue;
            }
            if i == 4 || i == 8 {
                nav = nav.child(div().h(px(1.)).bg(rgb(0xdce4ef)).my_1())
            }
            nav = nav.child(self.button(
                if compact {
                    n.to_string()
                } else {
                    format!("{i:02}    {n}")
                },
                Act::Page(i),
                i == p,
                cx,
            ))
        }
        let mut content = div().flex().flex_col().gap_3().p_5();
        if let Some(req) = &self.request {
            let msg = match req {
                Req::Submit(q, f) => format!(
                    "确认向本机诊断引擎提交？将按照引擎配置处理。\n{}\n附件：{}",
                    q,
                    if f.is_empty() {
                        "无".to_string()
                    } else {
                        f.iter()
                            .map(|p| p.display().to_string())
                            .collect::<Vec<_>>()
                            .join("\n")
                    }
                ),
                Req::CheckedImport(f, body) => format!(
                    "导入新文档 · {} · {} 字节\n正文预览（前 360 字）\n{}",
                    f.display(),
                    body.len(),
                    body.chars().take(360).collect::<String>()
                ),
                Req::Cancel(id) => format!("确认取消任务 {id}？"),
                Req::Promote(id) => format!("将候选消息 {id} 提交给当前引擎诊断？"),
                Req::Import(f) => format!("将 {} 导入文档库，保留原件。", f.display()),
                _ => String::new(),
            };
            content = content.child(
                panel().child(msg).child(
                    row()
                        .child(self.button("确认操作", Act::Confirm, true, cx))
                        .child(self.button("放弃", Act::Abort, false, cx)),
                ),
            );
        }
        if p > 0 && p <= 6 {
            let cmd = match p {
                0 => "运行 / 搜任务",
                1 if !self.is_diagnosis(self.inputs[1].read(cx).value().trim()) => "查询依据",
                1 | 3 => "提交诊断",
                6 => "查找机制依据",
                _ => "查询",
            };
            let mut controls = row()
                .child(div().flex_1().child(Input::new(&self.inputs[p])))
                .child(self.button(cmd, Act::Run, true, cx));
            if p == 1 || p == 3 {
                controls = controls.child(self.button("选择附件", Act::SelectFile, false, cx));
                for (idx, file) in self.attachments[p].iter().enumerate() {
                    controls = controls.child(self.button(
                        format!(
                            "移除 {idx} · {}",
                            file.file_name().unwrap_or_default().to_string_lossy()
                        ),
                        Act::Remove(idx),
                        false,
                        cx,
                    ))
                }
            }
            content = content.child(panel().child(controls))
        }
        if p == 1 {
            if let Some(r) = &self.follow {
                content = content.child(
                    panel()
                        .child(label(format!("追问依据 · {} · 仅带入问题和结论摘要", r.id)))
                        .child(r.question.clone())
                        .child(r.verdict.clone())
                        .child(self.button("取消引用", Act::ClearFollow, false, cx)),
                )
            }
            content = self.conversation(content, cx);
        }
        if p == 2 {
            content = content.child(
                row()
                    .child(self.button("聊天记录", Act::Fetch(Req::Messages), false, cx))
                    .child(self.button("待确认", Act::Fetch(Req::Candidates), false, cx))
                    .child(self.button("已受理任务", Act::Run, false, cx)),
            );
            for m in array(&data["candidates"]) {
                let id = text(m, "id");
                content = content.child(panel().child(clipped(&text(m, "question"))).child(
                    self.button(
                        format!("发起诊断 · {id}"),
                        Act::Fetch(Req::Promote(id)),
                        true,
                        cx,
                    ),
                ));
            }
            if data["candidates"].is_array() && array(&data["candidates"]).is_empty() {
                content = content.child(label("当前没有待确认的候选问题"))
            }
            for m in array(&data["messages"]) {
                content = content.child(
                    panel()
                        .child(label(format!(
                            "{}   {}",
                            text(m, "channel"),
                            text(&m["author"], "name")
                        )))
                        .child(clipped(&text(m, "text"))),
                )
            }
        }
        if p == 3 {
            content = content.child(label("已保存的巡检计划 · 只读"));
            for r in array(&data["state"]["routines"]) {
                content = content.child(panel().child(text(r, "name")).child(label(format!(
                    "{}   /   {}",
                    text(r, "scope"),
                    text(r, "detector")
                ))))
            }
        }
        if p != 0 && data["jobs"].is_array() {
            let total = data["total"].as_u64().unwrap_or_default() as usize;
            let mut pager = row().child(label(format!(
                "共 {total} 项 · 第 {} 页",
                self.offset / 50 + 1
            )));
            for (title, index, show) in [
                ("上一页", self.offset.saturating_sub(50), self.offset > 0),
                ("下一页", self.offset + 50, self.offset + 50 < total),
            ] {
                if show {
                    pager = pager.child(self.button(
                        title,
                        Act::Fetch(Req::Jobs(
                            self.inputs[p].read(cx).value().to_string(),
                            index,
                        )),
                        false,
                        cx,
                    ))
                }
            }
            content = content.child(pager);
            for job in array(&data["jobs"]) {
                let id = text(job, "id");
                content = content.child(
                    panel()
                        .child(
                            row()
                                .child(self.button(id.clone(), Act::Fetch(Req::Job(id)), false, cx))
                                .child(label(format!(
                                    "{}    /    {}",
                                    text(job, "channel"),
                                    text(job, "state")
                                ))),
                        )
                        .child(clipped(&text(job, "question"))),
                )
            }
        }
        if p == 4 {
            content =
                content.child(self.button("查看工作台问题单", Act::Fetch(Req::Cases), false, cx));
            for case in array(&data["cases"]) {
                let id = text(case, "realJobId");
                let mut card = panel()
                    .child(label(text(case, "id")))
                    .child(text(case, "title"));
                if !id.is_empty() {
                    card = card.child(self.button(
                        format!("查看实时状态 · {id}"),
                        Act::Fetch(Req::Job(id)),
                        false,
                        cx,
                    ))
                }
                content = content.child(card)
            }
        }
        if p == 5 || p == 6 {
            if data["knowledgeUnavailable"] != true
                && data["citations"].is_array()
                && array(&data["citations"]).is_empty()
            {
                content = content.child(panel().child("当前索引未返回可核实依据"))
            }
            content = self.history_sources(content, data, 0, cx);
            for item in array(&data["citations"]) {
                content = content.child(citation(item))
            }
        }
        if matches!(p, 4..=6) {
            let draft = self.inputs[p].read(cx).value().trim().to_owned();
            if !draft.is_empty() {
                content =
                    content.child(self.button("带入 Agent 对话", Act::Prefill(1, draft), false, cx))
            }
        }
        if p == 7 && self.editor.borrow().is_some() {
            content = content.child(self.button("继续编辑", Act::Editor(true), true, cx))
        }
        if p == 7 {
            let mut controls = row()
                .child(self.button("导入 Markdown", Act::Import, true, cx))
                .child(self.button("Velotype 新建", Act::Draft, false, cx));
            if let Some(f) = &self.draft {
                controls = controls.child(self.button(
                    "导入最近草稿",
                    Act::Fetch(Req::Import(f.clone())),
                    false,
                    cx,
                ))
            }
            content = content.child(controls);
            for doc in array(&data["docs"]) {
                content = content.child(
                    panel()
                        .child(text(doc, "title"))
                        .child(label(text(doc, "fileName")))
                        .child(self.button(
                            format!("Velotype 打开副本 · {}", text(doc, "id")),
                            Act::Open(text(doc, "content")),
                            false,
                            cx,
                        )),
                )
            }
        }
        if p == 8 {
            content = content.child(
                row()
                    .child(self.button("打开日志", Act::SelectFile, true, cx))
                    .child(self.button("向前 256 KiB", Act::Log(-client::WINDOW), false, cx))
                    .child(self.button("向后 256 KiB", Act::Log(client::WINDOW), false, cx))
                    .child(label("左列为字节偏移 · 跨块行分段显示")),
            )
        }
        if p == 9 {
            let mut tabs = row();
            for (i, n) in ["评测中心", "诊断进化", "SKILL", "Agent", "指标"]
                .iter()
                .enumerate()
            {
                tabs = tabs.child(self.button(*n, Act::Fetch(Req::Status(i)), false, cx))
            }
            content = content.child(tabs);
            if !data.is_null() {
                content = content.child(
                    panel().child(
                        serde_json::to_string_pretty(data)
                            .unwrap_or_default()
                            .chars()
                            .take(12000)
                            .collect::<String>(),
                    ),
                )
            }
        }
        if p == 10 && !data.is_null() {
            let job = &data["job"];
            let state = text(job, "state");
            let report = format!(
                "# {}\n\n{}\n\n{}",
                self.current,
                text(job, "question"),
                text(job, "verdict")
            );
            let mut controls = row()
                .child(self.button("继续追问", Act::Follow, true, cx))
                .child(self.button("固定作对照", Act::Compare, false, cx))
                .child(self.button("刷新", Act::Page(10), false, cx))
                .child(self.button("Velotype 打开报告", Act::Open(report), false, cx));
            if !client::terminal(&state) {
                controls = controls.child(self.button(
                    "取消任务",
                    Act::Fetch(Req::Cancel(self.current.clone())),
                    false,
                    cx,
                ))
            }
            content = content.child(
                panel()
                    .child(label(format!("{}   /   {state}", self.current)))
                    .child(text(job, "question"))
                    .child(text(job, "verdict"))
                    .child(controls),
            );
            if let Some(base) = &self.compare {
                content = content.child(
                    row()
                        .child(label(format!(
                            "固定对照 · {} · 打开另一个任务查看差异",
                            base.id
                        )))
                        .child(self.button("取消对照", Act::ClearCompare, false, cx)),
                );
                if base.id != self.current {
                    let narrow = window.viewport_size().width < px(970.);
                    content = content.child(
                        div()
                            .flex()
                            .gap_3()
                            .when(narrow, |d| d.flex_col())
                            .child(base.card().when(!narrow, |d| d.flex_1().min_w_0()))
                            .child(
                                Reference::from(job)
                                    .card()
                                    .when(!narrow, |d| d.flex_1().min_w_0()),
                            ),
                    )
                }
            }
            if let Some(brief) = data["brief"].as_str() {
                content = content.child(
                    panel()
                        .child(label("简报预览 · 未发送"))
                        .child(brief.to_owned()),
                )
            }
            for item in array(&job["citations"]) {
                content = content.child(citation(item))
            }
            content = content.child(label("最近执行事件"));
            for ev in array(&data["events"]).iter().rev().take(40) {
                let kind = text(ev, "type");
                if kind == "agent_thought" {
                    continue;
                }
                content = content.child(
                    panel()
                        .child(label(format!("{}    {}", ev["seq"], kind)))
                        .child(clipped(&text(ev, "text"))),
                )
            }
        }
        let mut tabs = row().px_5().pt_3();
        for &n in &self.tabs {
            tabs = tabs.child(self.button(format!("· {}", NAV[n]), Act::Page(n), p == n, cx))
        }
        for id in &self.jobs {
            tabs = tabs.child(self.button(
                format!("· {id}"),
                Act::Fetch(Req::Job(id.clone())),
                p == 10 && id == &self.current,
                cx,
            ));
        }
        if p != 0 {
            tabs = tabs.child(self.button("关闭当前 ×", Act::CloseTab, false, cx));
        }
        let mut body = div()
            .child(tabs)
            .flex_1()
            .min_w_0()
            .h_full()
            .flex()
            .flex_col()
            .child(
                div()
                    .px_5()
                    .pt_5()
                    .child(div().text_2xl().font_weight(FontWeight::BOLD).child(NAV[p]))
                    .child(label(HELP[p])),
            )
            .child(
                div()
                    .id(("view", p + if self.request.is_some() { 100 } else { 0 }))
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .child(content),
            );
        if p == 7 && self.editing && self.request.is_none() {
            let slot = self.editor.clone();
            let mut tools = row()
                .p_3()
                .child(self.button("文档列表", Act::Editor(false), false, cx))
                .child(self.button("分离窗口", Act::Detach, false, cx));
            if let Some(path) = &self.draft {
                tools = tools.child(self.button(
                    "导入已保存的副本",
                    Act::Fetch(Req::Import(path.clone())),
                    true,
                    cx,
                ))
            }
            tools = tools.child(label(self.draft_status.clone()));
            body = div()
                .flex_1()
                .min_w_0()
                .h_full()
                .flex()
                .flex_col()
                .child(tools)
                .child(
                    canvas(
                        |_, _, _| (),
                        move |bounds, _, window, _| {
                            if let Some(ed) = slot.borrow_mut().as_mut() {
                                ed.place(bounds, window.scale_factor())
                            }
                        },
                    )
                    .flex_1()
                    .w_full(),
                );
        } else if let Some(ed) = self.editor.borrow_mut().as_mut() {
            ed.hide()
        }
        if p == 8 && data.is_array() {
            let entity = cx.entity();
            body = body.child(
                uniform_list("lines", array(data).len(), move |range, _, cx| {
                    let d = &entity.read(cx).data[8];
                    range
                        .map(|i| {
                            div()
                                .h(px(24.))
                                .px_3()
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .child(clipped(d[i].as_str().unwrap_or_default()))
                        })
                        .collect::<Vec<_>>()
                })
                .h(relative(0.65))
                .bg(rgb(0xffffff)),
            )
        }
        body = body.child(div().px_5().py_2().bg(rgb(0xe4edf9)).child(label(format!(
            "{}    ·    Ctrl + 数字 切换    Ctrl + W 关闭标签",
            self.notice
        ))));
        div()
            .on_key_down(cx.listener(|s, event: &KeyDownEvent, _, cx| {
                if event.keystroke.modifiers.control {
                    match event.keystroke.key.as_str() {
                        "enter" => s.act(Act::Run, cx),
                        "w" if !s.busy && s.request.is_none() && s.page != 0 => s.close_tab(cx),
                        k => {
                            if let Ok(i @ 0..=9) = k.parse::<usize>() {
                                s.act(Act::Page(i), cx)
                            }
                        }
                    }
                }
            }))
            .size_full()
            .flex()
            .text_color(rgb(0x193250))
            .bg(rgb(0xf3f6fb))
            .text_sm()
            .when_else(
                p == 0,
                |d| d.child(self.home(f32::from(window.viewport_size().width), cx)),
                |d| d.child(nav).child(body),
            )
    }
}
fn citation(v: &V) -> Div {
    panel()
        .child(label(format!(
            "{}   /   {}  L{}",
            text(v, "source"),
            text(v, "path"),
            v["line"]
        )))
        .child(text(v, "snippet"))
}
fn main() {
    gpui_kit::application()
        .with_assets(gpui_kit::assets::AllAssets)
        .run(|cx| {
            gpui_kit::init(cx);
            cx.on_window_closed(|cx, _| {
                if cx.windows().is_empty() {
                    cx.quit()
                }
            })
            .detach();
            gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                window.set_window_title("AgentDesk · 原生工作台");
                cx.new(|cx| Desk::new(window, cx))
            })
            .detach_and_log_err(cx);
        });
}
