use super::*;
const TOOLS: [(usize, &str, &str, u32, u32); 6] = [
    (
        2,
        "message-circle",
        "选择会话与已受理任务",
        0x2862ce,
        0xeaf1ff,
    ),
    (
        3,
        "activity",
        "描述现象，添加日志包定位",
        0x087e85,
        0xe1f6f6,
    ),
    (4, "search", "按设备、编号或现象查记录", 0x7355bc, 0xf1ebff),
    (5, "book-open", "检索已索引的知识与案例", 0x2375a6, 0xe4f4ff),
    (
        7,
        "database",
        "管理文档，用 Velotype 编辑",
        0x4e61be,
        0xebefff,
    ),
    (6, "sparkles", "查找原理、条件与依据", 0x9051ac, 0xf9edff),
];
fn icon(name: &str, color: u32, size: f32) -> Svg {
    svg()
        .path(format!("icons/{name}.svg"))
        .size(px(size))
        .text_color(rgb(color))
}
pub(super) fn prefs() -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join("AgentDesk-GPUI")
        .join("favorites.json")
}
pub(super) fn favorites() -> Vec<usize> {
    std::fs::read(prefs())
        .ok()
        .and_then(|b| serde_json::from_slice::<Vec<usize>>(&b).ok())
        .filter(|v| {
            v.len() <= 6
                && v.iter()
                    .enumerate()
                    .all(|(idx, n)| (2..=7).contains(n) && !v[..idx].contains(n))
        })
        .unwrap_or(vec![3, 5])
}
impl Desk {
    pub(super) fn home(&self, width: f32, cx: &mut Context<Self>) -> Div {
        let title = div()
            .text_xl()
            .font_weight(FontWeight::BOLD)
            .text_color(rgb(0x194da4))
            .child("AgentDesk");
        let top = row()
            .px_5()
            .py_3()
            .bg(rgb(0xffffff))
            .child(icon("layers", 0x225ad2, 25.))
            .child(title)
            .child(self.button("我的工作台", Act::Page(0), true, cx))
            .child(self.button("最近问题", Act::Page(4), false, cx))
            .child(self.button("我的常用", Act::Customize, false, cx))
            .child(div().flex_1())
            .child(self.button("Agent 对话", Act::Page(1), false, cx))
            .child(self.button("日志阅读", Act::Page(8), false, cx))
            .child(self.button("运行概览", Act::Page(9), false, cx));
        let mut hero = div()
            .p_5()
            .rounded_xl()
            .flex()
            .flex_col()
            .gap_3()
            .bg(linear_gradient(
                112.,
                linear_color_stop(rgb(0xe2edff), 0.),
                linear_color_stop(rgb(0xe4f7fa), 1.),
            ))
            .child(label("PERSONAL   WORKSPACE"))
            .child(
                row()
                    .child(
                        div()
                            .text_2xl()
                            .font_weight(FontWeight::BOLD)
                            .child("我的工作台"),
                    )
                    .child(div().flex_1())
                    .child(
                        div()
                            .w(px((width * 0.32).min(375.)))
                            .child(Input::new(&self.inputs[0])),
                    )
                    .child(self.button("打开", Act::Run, true, cx)),
            )
            .child(label("今天从哪项任务开始？"));
        let q = self.inputs[0].read(cx).value().trim().to_string();
        if !q.is_empty() && !NAV.contains(&q.as_str()) {
            let mut choices = row().child(label("仅预填 · 不提交"));
            let first = dialog::target(&q);
            for n in std::iter::once(first).chain([1, 4, 5, 6].into_iter().filter(|i| *i != first))
            {
                choices = choices.child(self.button(
                    format!("转到 {}", NAV[n]),
                    Act::Prefill(n, q.clone()),
                    first == n,
                    cx,
                ));
            }
            hero = hero.child(choices)
        }
        let cols = if width >= 1000. {
            3
        } else if width >= 700. {
            2
        } else {
            1
        };
        for group in TOOLS.chunks(cols) {
            let mut cards = div().flex().gap_3();
            for &(i, g, desc, color, tint) in group {
                let card = div()
                    .id(("card", i))
                    .flex()
                    .flex_1()
                    .items_center()
                    .gap_3()
                    .p_4()
                    .h(px(106.))
                    .bg(rgb(0xffffff))
                    .border_1()
                    .border_color(rgb(0xdbe6f5))
                    .rounded_xl()
                    .cursor_pointer()
                    .hover(|x| x.border_color(rgb(color)).shadow_sm())
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_center()
                            .size(px(42.))
                            .bg(rgb(tint))
                            .rounded_lg()
                            .child(icon(g, color, 23.)),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(
                                div()
                                    .text_lg()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(NAV[i]),
                            )
                            .child(label(desc)),
                    )
                    .child(icon("chevron-right", 0x7890ad, 16.))
                    .on_click(cx.listener(move |s, _, _, cx| s.act(Act::Page(i), cx)));
                cards = cards.child(card)
            }
            hero = hero.child(cards);
        }
        let mut recent = panel().flex_1().min_w_0().child(
            row()
                .child(div().text_lg().child("最近的问题"))
                .child(div().flex_1())
                .child(self.button("全部记录", Act::Page(4), false, cx)),
        );
        let jobs = array(&self.data[0]["jobs"]);
        if jobs.is_empty() {
            recent = recent.child(label("暂无匹配的任务。可从主动诊断开始。"))
        }
        for (n, j) in jobs.iter().take(3).enumerate() {
            let id = text(j, "id");
            let state = match j["state"].as_str().unwrap_or_default() {
                "done" => "已完成",
                "failed" => "失败",
                "blocked" => "受阻",
                "canceled" => "已取消",
                "running" => "运行中",
                "candidate" => "待确认",
                _ => "处理中",
            };
            recent = recent.child(
                div()
                    .id(("recent", n))
                    .py_3()
                    .px_2()
                    .border_t_1()
                    .border_color(rgb(0xe8edf4))
                    .flex()
                    .items_center()
                    .gap_3()
                    .cursor_pointer()
                    .hover(|x| x.bg(rgb(0xf4f8fe)))
                    .child(icon("file-text", 0x3966c4, 19.))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(div().truncate().child(text(j, "question")))
                            .child(label(format!("{}   ·   {}", id, text(j, "channel")))),
                    )
                    .child(label(state))
                    .on_click(
                        cx.listener(move |s, _, _, cx| s.act(Act::Fetch(Req::Job(id.clone())), cx)),
                    ),
            )
        }
        let mut pins = panel().when(width >= 800., |x| x.w(relative(0.32))).child(
            row()
                .child(div().text_lg().child("我的常用"))
                .child(div().flex_1())
                .child(self.button(
                    if self.customize {
                        "完成"
                    } else {
                        "自定义"
                    },
                    Act::Customize,
                    false,
                    cx,
                )),
        );
        if self.customize {
            for (i, _, _, _, _) in TOOLS {
                let selected = self.pins.contains(&i);
                pins = pins.child(self.button(
                    format!("{}   {}", if selected { "已固定" } else { "＋" }, NAV[i]),
                    Act::Pin(i),
                    selected,
                    cx,
                ))
            }
        } else {
            if self.pins.is_empty() {
                pins = pins.child(label("点击自定义，固定常用工具"))
            }
            for &i in &self.pins {
                pins = pins.child(self.button(format!("{}    ›", NAV[i]), Act::Page(i), false, cx))
            }
        }
        let lower = div()
            .flex()
            .when(width < 800., |x| x.flex_col())
            .gap_4()
            .child(recent)
            .child(pins);
        div()
            .flex_1()
            .h_full()
            .flex()
            .flex_col()
            .child(top)
            .child(
                div()
                    .id("home-scroll")
                    .overflow_y_scroll()
                    .flex_1()
                    .min_h_0()
                    .child(
                        div()
                            .p_5()
                            .max_w(px(1300.))
                            .mx_auto()
                            .flex()
                            .flex_col()
                            .gap_4()
                            .child(hero)
                            .child(lower),
                    ),
            )
            .child(div().px_5().py_2().child(label(self.notice.clone())))
    }
}
