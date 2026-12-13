#!/usr/bin/env python3
"""生成 docs/diagrams 下的方案示意图（SVG → 由 Chrome 转 PNG）。

为什么不手写 SVG：坐标一多就容易重叠，用生成器改一个参数即可整体调。
运行：python docs/diagrams/build.py
转图：见 build.ps1（chrome --headless --screenshot）。
"""
from pathlib import Path

OUT = Path(__file__).parent

# ── 调色板（与界面浅色主题一致）────────────────────────────────
BG = "#ffffff"
CARD = "#f8fafc"
BORDER = "#cbd5e1"
TEXT = "#111827"
MUTED = "#64748b"
ACCENT = "#3b6fe0"
OK = "#0f9d63"
WARN = "#c77a12"
ERR = "#d8324e"
VIOLET = "#7c3aed"
ACCENT_SOFT = "#eef2ff"
OK_SOFT = "#ecfdf5"
WARN_SOFT = "#fffbeb"
ERR_SOFT = "#fef2f2"
VIOLET_SOFT = "#f5f3ff"

FONT = "Microsoft YaHei, Segoe UI, PingFang SC, sans-serif"
MONO = "Cascadia Code, Consolas, monospace"


def esc(s: str) -> str:
    return (
        s.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def text(x, y, s, size=13, color=TEXT, anchor="start", bold=False, mono=False):
    fam = MONO if mono else FONT
    weight = "600" if bold else "400"
    return (
        f'<text x="{x}" y="{y}" font-family="{fam}" font-size="{size}" '
        f'fill="{color}" text-anchor="{anchor}" font-weight="{weight}">{esc(s)}</text>'
    )


def lines(x, y, items, size=11.5, color=MUTED, anchor="start", gap=15):
    return "".join(
        text(x, y + i * gap, s, size, color, anchor) for i, s in enumerate(items)
    )


def box(x, y, w, h, title, sub=(), color=BORDER, fill=CARD, badge=None):
    out = [
        f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="10" '
        f'fill="{fill}" stroke="{color}" stroke-width="1.4"/>'
    ]
    if badge:
        bw = len(badge) * 7.4 + 18
        out.append(
            f'<rect x="{x + w - bw - 8}" y="{y - 9}" width="{bw}" height="18" rx="9" '
            f'fill="{color}" opacity="0.14"/>'
        )
        out.append(text(x + w - bw / 2 - 8, y + 4, badge, 10, color, "middle"))
    out.append(text(x + 12, y + 24, title, 13.5, TEXT, "start", True))
    for i, s in enumerate(sub):
        out.append(text(x + 12, y + 44 + i * 16, s, 11.5, MUTED))
    return "".join(out)


def markers():
    return "".join(
        f'<marker id="a{color[1:]}" viewBox="0 0 10 10" refX="9" refY="5" '
        f'markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
        f'<path d="M0,0 L10,5 L0,10 z" fill="{color}"/></marker>'
        for color in (MUTED, ACCENT, OK, WARN, ERR, VIOLET)
    )


def arrow(x1, y1, x2, y2, color=MUTED, dashed=False, width=1.4):
    dash = ' stroke-dasharray="5 4"' if dashed else ""
    return (
        f'<line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" stroke="{color}" '
        f'stroke-width="{width}"{dash} marker-end="url(#a{color[1:]})"/>'
    )


def elbow(points, color=MUTED, dashed=False):
    dash = ' stroke-dasharray="5 4"' if dashed else ""
    d = f"M{points[0][0]},{points[0][1]} " + " ".join(
        f"L{x},{y}" for x, y in points[1:]
    )
    return (
        f'<path d="{d}" fill="none" stroke="{color}" stroke-width="1.4"{dash} '
        f'marker-end="url(#a{color[1:]})"/>'
    )


def curve(x1, y1, x2, y2, cx, cy, color=MUTED, dashed=True):
    dash = ' stroke-dasharray="5 4"' if dashed else ""
    return (
        f'<path d="M{x1},{y1} Q{cx},{cy} {x2},{y2}" fill="none" stroke="{color}" '
        f'stroke-width="1.3"{dash} marker-end="url(#a{color[1:]})"/>'
    )


def svg(w, h, body, title):
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" '
        f'viewBox="0 0 {w} {h}">'
        f"<defs>{markers()}</defs>"
        f'<rect width="{w}" height="{h}" fill="{BG}"/>'
        f"{text(40, 46, title, 20, TEXT, 'start', True)}"
        f"{body}"
        "</svg>"
    )


# ════════════════════════════════════════════════════════════════
# 图 1：诊断全链路（3 列 × 4 行 + 右侧数据源）
# ════════════════════════════════════════════════════════════════
def diagram_flow():
    W, H = 1680, 1010
    b = [text(40, 74, "实线 = 现有链路　虚线 = 本次方案新增/修改　★ = 本次重点", 12.5, MUTED)]

    cols = [40, 440, 840]
    bw, bh = 360, 132
    rows = [120, 320, 520, 720]

    r1 = [
        ("① 入口 / 触发", ["chat/send · CLI 轮询", "@提及 / 正则 / 频道规则"], MUTED, CARD),
        ("② 合并去抖", ["同会话合并 · 附件提前开工", "刷屏有总上限"], MUTED, CARD),
        ("③ triage 分流", ["ignore / candidate / fire", "模糊问题停在候选等人工"], MUTED, CARD),
    ]
    r2 = [
        ("④ 策略 + 队列", ["never-ask · 读写判定", "并发闸门 maxConcurrentJobs"], MUTED, CARD),
        ("⑤ 证据收集", ["附件：编码 / 8MB / 路径校验", "感知：日志类型 · 误关联风险"], MUTED, CARD),
        ("⑥ 技能路由 ★", ["归一化 → 四路打分 → 候选", "歧义时 top-2 进 prompt"], ACCENT, ACCENT_SOFT),
    ]
    r3 = [
        ("⑦ 解析与装配", ["logpack：时间线 / 关联键 / diff", "知识引用 · 证据包 v2/v3"], MUTED, CARD),
        ("⑧ 推理", ["确定性规则 / ACP agent", "快路径先出 TTFI，agent 覆盖"], MUTED, CARD),
        ("⑨ 结论 / 回写 / 快照", ["verdict · 回写频道", "快照 = 评测与证据卡输入"], MUTED, CARD),
    ]
    r4 = [
        ("⑩ 学习闭环", ["标注 → triage 阈值", "高频模式 → 新技能 / 历史库"], MUTED, CARD),
    ]

    for row, y in zip((r1, r2, r3, r4), rows):
        for i, (title, sub, color, fill) in enumerate(row):
            b.append(box(cols[i], y, bw, bh, title, sub, color, fill))
            if "★" in title:
                b.append(text(cols[i] + 12, y + bh - 12, "✦ 本次修改", 10.5, ACCENT, "start", True))
            if i > 0:
                b.append(arrow(cols[i] - 18, y + bh / 2, cols[i] - 2, y + bh / 2))

    # 行间连接：行末底 → 下一行行首顶
    for y, ny in ((rows[0], rows[1]), (rows[1], rows[2]), (rows[2], rows[3])):
        x_end = cols[2] + bw / 2
        x_start = cols[0] + bw / 2
        b.append(
            elbow(
                [
                    (x_end, y + bh),
                    (x_end, y + bh + 26),
                    (x_start, y + bh + 26),
                    (x_start, ny - 2),
                ]
            )
        )

    # 右侧数据源
    rail_x, rail_w = 1240, 400
    b.append(box(rail_x, 140, rail_w, 112, "历史库（10,000 条）", ["现象 + 结论 · 无日志证据", "类别先验 / 相似案例"], VIOLET, VIOLET_SOFT))
    b.append(box(rail_x, 420, rail_w, 112, "诊断流程图（本次新增）", ["详情页阶段条：走到哪 / 每步耗时", "歧义、回退、停泊都可见"], ACCENT, ACCENT_SOFT))
    b.append(box(rail_x, 720, rail_w, 112, "代码库 / 文档", ["path:line 引用", "代码类根因的验证锚点"], OK, OK_SOFT))

    b.append(curve(rail_x, 180, 1120, 320, 1206, 250, VIOLET))
    b.append(curve(rail_x, 240, 1120, 520, 1208, 420, VIOLET))
    b.append(lines(rail_x + 12, 300, ["↓ 类别先验 → ⑥ 技能路由（只加权）", "↓ top-3 案例 → ⑦ 装配（须验证）"], 11.5, VIOLET))
    b.append(curve(1202, 592, rail_x, 476, 1224, 540, ACCENT, dashed=False))
    b.append(text(rail_x - 10, 590, "读取事件 / 快照", 11.5, ACCENT, "end"))
    b.append(curve(rail_x, 776, 1202, 700, 1226, 720, OK))
    b.append(text(rail_x - 10, 700, "引用 / 锚点", 11.5, OK, "end"))

    # 图例
    ly = 880
    b.append(f'<rect x="40" y="{ly - 24}" width="1600" height="104" rx="10" fill="{CARD}" stroke="{BORDER}"/>')
    b.append(text(56, ly, "读法", 12.5, TEXT, "start", True))
    b.append(lines(56, ly + 22, [
        "· ⑤→⑥→⑦ 是本次改造核心：先把日志归一成结构化证据，再让技能路由拿到「候选 + 理由」，最后才装配 prompt。",
        "· 历史库只向 ⑥ 提供先验分、向 ⑦ 提供 3 条参考案例；它没有裁决权，结论必须由本次证据支撑。",
        "· 诊断流程图挂在 ⑨ 的产物上，数据来自已有事件流与快照，不新增链路。",
    ]))
    return svg(W, H, "".join(b), "图 1　AgentDesk 诊断全链路：现状与本次插入点")


# ════════════════════════════════════════════════════════════════
# 图 2：技能路由 —— 旧 vs 新
# ════════════════════════════════════════════════════════════════
def diagram_routing():
    W, H = 1560, 850
    b = []

    # 左：现状
    b.append(box(40, 100, 460, 96, "现状：pick_skill()", ["haystack = 会话文本 + 日志全文", "统计 matches 子串命中数"], MUTED, CARD))
    b.append(arrow(270, 196, 270, 226))
    b.append(box(40, 226, 460, 104, "取最高分；并列按 id 裁决", ["没有归一化：order_db ≠ order-db", "没有候选：歧义被掩盖"], ERR, ERR_SOFT))
    b.append(arrow(270, 330, 270, 360))
    b.append(box(40, 360, 460, 104, "命中 → 单技能　未命中 → Blocked", ["通用词（超时）命中的技能", "与数据特征命中的技能同分"], WARN, WARN_SOFT))
    b.append(text(40, 510, "三个缺陷：① 无归一化　② 词等权　③ 无候选", 12.5, ERR, "start", True))

    # 右：改后
    x0, xw = 600, 920
    b.append(box(x0, 100, xw, 84, "输入：haystack（会话 + 日志）", ["先 entity::normalize：折叠大小写 / -_ / 空格；抽实体"], ACCENT, ACCENT_SOFT))
    b.append(arrow(x0 + xw / 2, 184, x0 + xw / 2, 220))
    b.append(box(x0, 220, xw, 132, "四路打分（对每个 skill）", [
        "match 分：IDF 加权（词出现在越多 skill 里越不值钱）",
        "step 分：steps 正则在实际日志上命中条数 ×3　　entity 分：实体交集 ×2",
        "prior 分：历史「类别 → 技能」先验 ×1.5（仅 historyMode=on）",
    ], ACCENT, ACCENT_SOFT))
    b.append(arrow(x0 + xw / 2, 352, x0 + xw / 2, 388))
    b.append(box(x0, 388, xw, 92, "排序 → 候选列表 [{skillId, score, reasons[]}]", ["分数 + 理由都落盘，可解释、可回放"], ACCENT, ACCENT_SOFT))

    # 裁决总线
    b.append(text(x0, 516, "裁决（三选一）", 12, TEXT, "start", True))
    b.append(arrow(x0 + xw / 2, 480, x0 + xw / 2, 502))
    b.append(f'<line x1="{x0 + 150}" y1="512" x2="{x0 + 795}" y2="512" stroke="{MUTED}" stroke-width="1.4"/>')

    branches = [
        (x0 + 20, "单技能（confident）", ["top ≥ 阈值 且", "top-second ≥ 0.25"], OK, OK_SOFT),
        (x0 + 330, "歧义 → 注入 top-2", ["agent 在 prompt 里判；", "skill 模式降级候选"], WARN, WARN_SOFT),
        (x0 + 640, "未命中 → Blocked", ["列出候选与建议类别，", "不再只说「没匹配」"], ERR, ERR_SOFT),
    ]
    for bx, title, sub, color, fill in branches:
        b.append(box(bx, 546, 270, 96, title, sub, color, fill))
        b.append(arrow(bx + 135, 512, bx + 135, 544))

    # 汇总到落盘
    b.append(f'<line x1="{x0 + 160}" y1="676" x2="{x0 + xw - 160}" y2="676" stroke="{MUTED}" stroke-width="1.4"/>')
    for bx, *_ in branches:
        b.append(f'<line x1="{bx + 135}" y1="642" x2="{bx + 135}" y2="676" stroke="{MUTED}" stroke-width="1.4"/>')
    b.append(arrow(x0 + xw / 2, 676, x0 + xw / 2, 704))
    b.append(box(x0, 704, xw, 88, "落盘：derived.skillRouting", ["chosen / candidates / ambiguous / stepsHit / margin → 快照 + 流程图"], MUTED, CARD))

    # 历史库（左下，避开右侧盒子）
    b.append(box(40, 700, 460, 104, "历史库（虚线）只进 prior 分", ["可以把 B 的分数抬高", "但 B 不能越过 step 正则命中的 A"], VIOLET, VIOLET_SOFT))
    b.append(curve(500, 740, x0, 260, 556, 470, VIOLET))
    b.append(text(492, 500, "只影响打分", 11.5, VIOLET, "end"))

    return svg(W, H, "".join(b), "图 2　技能路由：从「猜一个」到「打分 + 候选 + 有证据才裁决」")


# ════════════════════════════════════════════════════════════════
# 图 3：历史库 + 代码库流水线
# ════════════════════════════════════════════════════════════════
def diagram_history():
    W, H = 1680, 1040
    b = []

    # P0
    b.append(text(40, 88, "P0　数据工程（离线，不碰诊断链路）", 13, TEXT, "start", True))
    xs = [40, 420, 800, 1180]
    b.append(box(xs[0], 108, 340, 116, "1 万条历史记录", ["现象 + 结论（无日志）", "弱监督，不能当正确标签"], VIOLET, VIOLET_SOFT))
    b.append(box(xs[1], 108, 340, 116, "清洗 / 脱敏 / 去重", ["精确 + SimHash 近似去重", "IP / token / 用户名脱敏"], MUTED, CARD))
    b.append(box(xs[2], 108, 340, 116, "根因分类法（30–50 类）", ["LLM 辅助 + 人工抽检", "一致率 ≥ 85% 才继续"], VIOLET, VIOLET_SOFT))
    b.append(box(xs[3], 108, 340, 116, "时间切分", ["train / dev / test（最近 10%）", "剔除近似重复，防开卷"], MUTED, CARD))
    for i in range(3):
        b.append(arrow(xs[i] + 344, 166, xs[i + 1] - 4, 166))

    # P1
    b.append(text(40, 296, "P1　检索层（离线评估，不需要模型）", 13, TEXT, "start", True))
    b.append(box(40, 316, 520, 120, "检索索引", ["FTS5/BM25 + 实体加权", "现象 + 结论 + 实体 + 类别", "查询 < 10ms"], ACCENT, ACCENT_SOFT))
    b.append(box(600, 316, 520, 120, "eval/history.mjs", ["Recall@1/3/5 · MRR", "类别分布、对抗集", "门槛：Recall@3 ≥ 70%"], ACCENT, ACCENT_SOFT))
    b.append(box(1160, 316, 360, 120, "top-k 案例", ["每条：类别 + 结论摘要", "最多 3 条进 prompt"], ACCENT, ACCENT_SOFT))
    b.append(arrow(564, 376, 596, 376))
    b.append(arrow(1124, 376, 1156, 376))

    # P2
    b.append(text(40, 512, "P2　在线注入（走 shadow，先不生效）", 13, TEXT, "start", True))
    b.append(box(40, 532, 460, 128, "⑥ 技能路由 prior", ["类别 → 技能 的加权分", "只抬高排序，不越权裁决"], VIOLET, VIOLET_SOFT))
    b.append(box(540, 532, 460, 128, "⑦ prompt v3", ["「历史相似案例」段", "必须用本次日志验证"], VIOLET, VIOLET_SOFT))
    b.append(box(1040, 532, 480, 128, "⑧ 快路径候选结论", ["高置信命中 → TTFI 百毫秒", "agent 后到覆盖；shadow 只记录"], WARN, WARN_SOFT))
    b.append(arrow(504, 596, 536, 596))
    b.append(arrow(1004, 596, 1036, 596))
    b.append(curve(1340, 436, 1280, 528, 1330, 486, VIOLET))

    # P3/P4
    b.append(text(40, 728, "P3 / P4　验证（防自欺）", 13, TEXT, "start", True))
    b.append(box(40, 748, 400, 132, "金标 300 条", ["人工核验类别", "代码类根因用代码库旁证"], OK, OK_SOFT))
    b.append(box(480, 748, 400, 132, "A/B：v2 vs v3", ["同一批 300 条各跑一遍", "准确率 / TTFI / TTD / tokens"], OK, OK_SOFT))
    b.append(box(920, 748, 400, 132, "消融", ["只检索 / 只快路径 / 两者", "收益归因，防止把功劳算错"], OK, OK_SOFT))
    b.append(box(1360, 748, 280, 132, "代码库", ["锚点校验", "变更时间吻合"], OK, OK_SOFT))
    b.append(arrow(444, 814, 476, 814))
    b.append(arrow(884, 814, 916, 814))
    b.append(arrow(1324, 814, 1356, 814))

    # 底部：关键约束 + 飞轮回流说明
    ly = 906
    b.append(f'<rect x="40" y="{ly}" width="1600" height="112" rx="10" fill="{CARD}" stroke="{BORDER}"/>')
    b.append(text(56, ly + 24, "关键约束", 12.5, TEXT, "start", True))
    b.append(lines(56, ly + 46, [
        "· 历史库回答「像什么」，不回答「是什么」；结论必须由本次日志/代码引用支撑，否则不采纳。",
        "· 测试集从检索结果里剔除（含近似重复），时间切分严格；没有这两条，准确率数字不可信。",
        "· 只有人工核验过的结论能进金标；模型自己产出的结论永远不回流。",
    ]))
    b.append(
        f'<rect x="{1410}" y="{ly + 20}" width="214" height="72" rx="8" fill="{OK_SOFT}" stroke="{OK}"/>'
    )
    b.append(text(1426, ly + 44, "学习闭环", 12, OK, "start", True))
    b.append(lines(1426, ly + 62, ["标注 / 新技能 →", "重建索引 → 下一轮"], 11, MUTED))

    return svg(W, H, "".join(b), "图 3　10k 历史库 + 代码库：数据 → 检索 → 注入 → 验证")


if __name__ == "__main__":
    (OUT / "flow.svg").write_text(diagram_flow(), encoding="utf-8")
    (OUT / "routing.svg").write_text(diagram_routing(), encoding="utf-8")
    (OUT / "history.svg").write_text(diagram_history(), encoding="utf-8")
    print("svg written:", sorted(p.name for p in OUT.glob("*.svg")))
