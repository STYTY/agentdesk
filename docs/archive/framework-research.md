# 现成框架调研

> **历史资料** · 本文按原版本保留。当前操作见[现场任务书](../site-adaptation.md)，后续计划见[演进路线](../roadmap.md)。

调研时间：2026-12。结论按"能不能直接用"排序，不按热度排。
⚠️ 项目 star 数与更新时间会变，本文只给量级判断，落地前请自己复核。

---

## 结论先行

| 问题 | 结论 |
|---|---|
| 有现成的「Tauri 2 + React 管理台」模板吗？ | **没有**。只有脚手架，没有管理台。 |
| 有现成的 Agent 可观测平台能当管理台吗？ | **没有**。最接近的 Langfuse 缺任务队列和策略审计。 |
| 有现成的 ACP 客户端/GUI 吗？ | **有，而且很成熟**。但没有"聊天触发→任务→审计"这种形态。 |
| UI 套件选哪个？ | `shadcn/ui` + TanStack Table/Virtual + `react-virtuoso`。 |
| 桌面能力有轮子吗？ | 官方插件全覆盖；托盘是内置能力不是插件。 |

**最重要的一条**：ACP 规范明确允许客户端按自身策略**自动允许/拒绝**权限请求——
所以「never-ask」是规范内行为，不是 hack。这条直接支撑了本项目的核心设计。

---

## 1. Tauri 2 + React 管理台模板：不存在

star 过千的 Tauri 项目要么是**成品应用**，要么是**通用壳模板**，没有"侧边栏 + 深色 + 表格 + 图表都齐备"的管理台。

| 项目 | 量级 | 实际是什么 |
|---|---|---|
| [agmmnn/tauri-ui](https://github.com/agmmnn/tauri-ui) | 数千 | **最接近的脚手架**：`create-tauri-ui`，shadcn/ui + Tauri 壳，可选 Vite/Next/Astro/TanStack Start，内置桌面默认值（防白屏、外链走系统浏览器、窗口尺寸），可选挂 shadcn 的 `dashboard-01` block |
| [pure-admin/tauri-pure-admin](https://github.com/pure-admin/tauri-pure-admin) | 数百 | Vue3 + Element Plus 的成熟后台移植进 Tauri。布局齐全，**但 Vue** |
| [elibroftw/modern-desktop-app-template](https://github.com/elibroftw/modern-desktop-app-template) | 数百 | React + MUI + Vite 壳，**不是后台布局** |
| [ryantsai/KKTerm](https://github.com/ryantsai/KKTerm) | 数百 | **成品**（终端/SSH/仪表盘），React+TS，适合抄"深色开发者工具外壳"的观感 |

**关键缺口：没有任何一个内置无边框自绘标题栏**。`decorations: false` + `data-tauri-drag-region` + 窗口控制按钮，只能自己写（本项目已实现，约 100 行）。

**对本项目的意义**：手搭是正确选择。这也是为什么本项目直接给出了设计系统 + 外壳 + 6 个页面，
而不是让你从模板改——改模板的时间不比写多，而且改完还带着模板的债。

---

## 2. Agent 可观测平台：能抄不能住

| 平台 | 栈 | 许可 | 判断 |
|---|---|---|---|
| [Langfuse](https://github.com/langfuse/langfuse) | TS / Next.js + Postgres + ClickHouse | 核心 MIT | **最接近**，但仍是"追踪分析台"，不是任务管理台 |
| [Phoenix (Arize)](https://github.com/Arize-ai/phoenix) | Python + React，OTel | **Elastic License 2.0**（非 OSI） | 单容器最易塞进桌面端，但模型偏 LLM 评测 |
| [Helicone](https://github.com/Helicone/helicone) | Rust 代理 + TS 前端 | Apache-2.0 | LLM 网关日志，不是 agent 会话语义 |
| [OpenLLMetry](https://github.com/traceloop/openllmetry) | Python 埋点 SDK | Apache-2.0 | 只有埋点，无 UI |
| LangSmith 自托管 | — | 闭源，企业版 | 直接排除 |

### 数据模型对不上的地方（以 Langfuse 为例）

| 你的概念 | Langfuse | 差距 |
|---|---|---|
| job / 诊断任务 | `trace` / `session` | ❌ **没有排队、重试、取消、去重、租约**这些生命周期状态机 |
| turn | `trace` / `generation` | ✅ 基本对得上 |
| tool_call + 结果 | `span`（type=tool） | ✅ 对得上 |
| **策略裁决（auto-allow/deny）** | 无对应物 | ❌ 只能硬塞成 score，**做不了审计页** |
| 成本 | ✅ 原生聚合 | ✅ 比自己做省事 |

**结论**：不要把它们当前端管理台。想要现成图表/成本聚合，把 trace **异步推一份**给自托管 Langfuse 当第二平面遥测；
首页、审计页、dry-run 预览必须自己做——这三块没有开源项目替你解决。

---

## 3. ACP 生态：客户端很成熟，但没你要的形态

### 3.1 规范本身就是"允许自动裁决"

这是本次调研最有价值的一条。ACP 的 `session/request_permission` 有四种 `kind`：

```
allow_once / allow_always / reject_once / reject_always
```

官方文档（[Tool Calls](https://agentclientprotocol.com/protocol/v1/tool-calls)）原话：

> Clients **MAY automatically allow or reject** permission requests according to the user settings.

也就是说：
- 客户端**可以**不弹窗，直接按策略回复 —— 我们的 never-ask 完全在规范内；
- 但响应只能表达"允许/拒绝"，**表达不了"为何拒绝"**。所以改道指令必须作为下一条
  user message 注入会话，否则 Agent 不知道要换路子（`docs/engineering/architecture.md` §4.2 有实现）。

### 3.2 可直接借鉴的客户端实现

| 项目 | 栈 | 价值 |
|---|---|---|
| [formulahendry/acp-ui](https://github.com/formulahendry/acp-ui) | **Vue3 + Vite + Tauri 2，MIT** | 最完整的开源 ACP 桌面客户端：会话管理、工具调用可视化、**权限审批**、traffic monitor。任务详情页的最佳参考（但 Vue） |
| [iOfficeAI/AionUi](https://github.com/iOfficeAI/AionUi) | Electron + React | 多 CLI agent 桌面工作台，多 agent 协作 UI 可抄 |
| [zvzuola/acp-components](https://github.com/zvzuola/acp-components) | TypeScript | ACP 的 UI 组件库（工具调用卡片等），**可直接拼进 React** |
| [joeyshi12/casper](https://github.com/joeyshi12/casper) | TS Web | 浏览器里跑 ACP 的最小参考：流式 + 逐工具卡片渲染 |
| [openclaw/acpx](https://github.com/openclaw/acpx) | TypeScript | "Headless CLI client for stateful ACP sessions" —— **可以当 sidecar 用，不用自己写协议** |
| [openclaw/openclaw](https://github.com/openclaw/openclaw) | TS，自托管 | 聊天多渠道入口 + agent 运行时 + ACP 调度（`/acp spawn`），带 Solid 写的 Control UI。**是网关不是库**，但架构高度重合 |

**OpenClaw 值得单独说**：它的形态（多渠道聊天入口 → agent 运行时 → 会话管理 → `/gateway/audit` 审计）
和本项目高度重合，而且它的 policy-as-code / audit 思路几乎就是 never-ask 的另一种表达。
但：
- 它的审计对象是**它自己的工具策略**，不是"每条 ACP 权限请求的裁决"；
- Control UI 是 Solid，React 组件复用不了；
- 它是 Node 网关，不是可嵌入库。

所以**可以当后端参考/替代，不能当管理台**。

---

## 4. UI 套件：shadcn/ui + TanStack

| 方案 | 高密度表格 | 虚拟滚动 | 流式日志/聊天 | 深色 devtool 观感 | 判断 |
|---|---|---|---|---|---|
| **shadcn/ui** | TanStack Table | `@tanstack/react-virtual` / `react-virtuoso` | Virtuoso 的 `followOutput` 就是为聊天流设计的 | ✅ | **首选** |
| Ant Design | 内置虚拟表格，筛选器最全 | ✅ | 一般 | ⚠️ 偏企业后台 | 要开箱组件才选 |
| Mantine | `mantine-datatable` 活跃 | ✅ | 一般 | ✅ | 次选，生态小些 |
| Tremor | — | — | — | ✅ | 已转向 copy-paste，只抄 KPI 组件 |
| Park UI | 无成熟 DataTable | — | — | ✅ | 不推荐，表/虚拟滚动要自己造 |

配套：

- 会话流 → `react-virtuoso`（`followOutput` 自动跟随到底部）
- 表格 → `@tanstack/react-table` + `@tanstack/react-virtual`
- 图表 → `recharts` 或 `echarts`（本项目手写 SVG，只有两种图，不值得引库）
- 终端/日志 → `<pre>` + `ansi-to-react`，或 `@xterm/xterm`；**不要用富文本渲染器**

**本项目为什么没引这些**：6 个页面、8 个原语、2 种图表。手写 CSS 令牌 + 手写 SVG 的总代码量，
比配好 Tailwind + shadcn + recharts 还少，且没有版本漂移。
如果页面涨到 20 个，就该切到 shadcn/ui——迁移是机械替换。

---

## 5. 桌面能力：官方插件全覆盖

| 能力 | 首选 | 说明 |
|---|---|---|
| **系统托盘** | **Tauri 内置** `tauri::tray`（feature `tray-icon`），**不是插件** | [system-tray 文档](https://v2.tauri.app/learn/system-tray/) |
| Windows 通知 | `tauri-plugin-notification` | 需在 capabilities 授权；开发模式下 toast 可能不显示 |
| 开机自启 | `tauri-plugin-autostart` | Windows 写注册表 Run 键 |
| 自动更新 | `tauri-plugin-updater` + `tauri-plugin-process` | 必须配签名私钥 + `createUpdaterArtifacts` + 静态 JSON endpoint |
| 本地 SQLite | `tauri-plugin-sql`（sqlite feature） | 带 migration；审计/事件表用 Rust 侧 `rusqlite` + WAL 更可控 |
| 必备配套 | `tauri-plugin-single-instance` · `window-state` · `log` | 托盘应用不开 single-instance 会多开 |

**「托盘 + 自启 + 更新」一体化 React starter：未查到。**
最接近的是 `agmmnn/tauri-ui`（带 GitHub Actions 发布流水线）和几个以托盘为主的成品应用
（如 TokenMonitor 一类"本地 AI 用量统计"应用，形态与本项目很像，适合抄组合方式）。

本项目的 `src-tauri` 目前**故意只做窗口**：`Cargo.toml` 只有 `tauri` + `serde`，
依赖最小化换来"一次编译就能跑"。要加托盘/通知/自启，按上表逐个加插件即可，
`lib.rs` 里已经留了 `CloseRequested` 钩子。

---

## 6. 对本项目的落地建议

1. **别换脚手架**。`create-tauri-ui` 是好起点，但本项目已经跳过了"配 Tailwind + shadcn"那半天，
   直接给到了可跑的设计系统。要切 shadcn 的话，`styles/tokens.css` 的语义变量可以 1:1 映射成 Tailwind theme。
2. **ACP 层别自己写协议**。用 `acpx` 当 sidecar，它已经处理了会话生命周期、状态、流式输出。
   你要写的只有：把 `session/request_permission` 接到 `policy.mjs` 的 `evaluate()`，
   并把 `session/update` 翻译成本项目的 §3 事件契约。
3. **数据模型自己定**。四张表够用：`jobs`（状态机/重试/取消）、`turns`、`tool_calls`、
   `policy_decisions`（request_id / decision / matched_rule / latency）。审计页就是这张表的只读视图。
   **不要套 Langfuse 的 trace/span 模型**，它没有 job 生命周期。
4. **可观测平台可选**。想要现成图表就异步推一份 trace 到 Langfuse；管理台本身必须自建。
5. **抄 UI 看 `acp-ui`**。它是 Tauri 2 + MIT 的完整 ACP 客户端，任务详情页的交互（工具调用可视化、
   权限审批、traffic monitor）可以直接对照实现——虽然它是 Vue3，但结构可以平移。
