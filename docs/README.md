# 文档索引

> 2026-12-15 框架交付版请从 [快速开始](../START-HERE.md) 和 [验收记录](../docs/acceptance.md) 进入。下文保留原版背景与设计目标，功能边界按交付指南核对。


**跨环境交付从[框架交付与现场接入指南](handoff.md)开始。** 先核对已实现能力和未交付项，再看[诊断优化方案](agentdesk-diagnosis-review.md)与[交互原型](agentdesk-prototype.html)。原型中的配置、审核与诊断数据仅供演示。

按「你想干什么」选路径。

---

## 我是第一次看这个项目

1. [README](../README.md) — 项目是什么、怎么跑、验证到什么程度
2. [architecture.md](architecture.md) — 三层结构、状态机、一次诊断的完整时序
3. [frontend.md](frontend.md) — 界面长什么样、每个元素从哪来

大约 20 分钟。

---

## 我要动手改代码

| 你想改 | 看这篇 |
|---|---|
| 加聊天源 / 回写通道 / skill / 页面 / 事件卡片 | [extending.md](extending.md) |
| 技能路由修复、诊断流程图、1 万条历史库接入 | [analysis-skill-routing-history.md](analysis-skill-routing-history.md) |
| 调策略规则、理解 never-ask | [architecture.md §7](architecture.md#7-never-ask-策略语义) |
| 改 UI 样式、加组件 | [frontend.md §4](frontend.md#4-界面元素是怎么来的) |
| 加 HTTP 接口 | [api.md](api.md) + [extending.md](extending.md#加一个-http-接口) |
| 启动 Rust Gateway 或接入 ACP、模型服务 | [运行与接入](../gateway/README.md) · [多模型网关设计与异地验收方案](gateway-design.md) |
| 体验浅色六宫格工作台 | [独立交互样例](design/agentdesk-studio.html) · [截图](design/screenshots/agentdesk-studio.png) |

---

## 我要对接 / 调试

| 需求 | 看这篇 |
|---|---|
| 用 curl 调接口、看请求响应形状 | [api.md](api.md) |
| SSE 事件有哪些字段 | [api.md#sse-事件契约](api.md#sse-事件契约) |
| 编译不出来、窗口起不来 | [build.md §7](build.md#7-故障排查) |
| crates 拉不下来 | [build.md §2](build.md#2-必做crates-镜像) |
| 想知道诊断链路还可能怎么错、怎么先发现 | [failure-modes.md](failure-modes.md) |

---

## 文档清单

| 文件 | 内容 | 读者 |
|---|---|---|
| [architecture.md](architecture.md) | 分层、依赖方向、状态机、时序图、不变量、存储模型、已知缺口 | 所有人 |
| [api.md](api.md) | 47 个端点的请求/响应、错误信封、SSE 契约、数据模型、curl 速查 | 对接方 |
| [failure-modes.md](failure-modes.md) | 逐阶段失效模式、五个高危场景、检测信号与修复优先级 | 维护者 / 值班 |
| [notification-plan.md](notification-plan.md) | 通知方案 E 的分期计划、架构、测试矩阵与状态 | 前端 / 维护者 |
| [test-report-notification-window.md](test-report-notification-window.md) | 通知窗口真实桌面定位实测：坐标、点击、主题与限制 | 前端 / 维护者 |
| [frontend.md](frontend.md) | 脚手架来源、目录职责、数据层、**每个界面元素的出处**、样式分层、可访问性 | 前端 |
| [build.md](build.md) | 环境要求、crates 镜像、构建步骤、依赖理由、产物、环境变量、故障排查 | 要跑起来的人 |
| [packaging.md](packaging.md) | NSIS 打包、安装后目录布局、**schema 迁移/校验/回滚** | 要发版的人 |
| [testing.md](testing.md) | 69 个用例、测试分区、这轮抓出的 5 个真 bug、CI 配置 | 改完代码要验证的人 |
| [logging.md](logging.md) | 日志三处落点、结构化字段、快速查看、轮转保留、排查路径 | 出问题要定位的人 |
| [daemon.md](daemon.md) | 守护进程、/restart 闭环、
| [updates.md](updates.md) | 更新检查（已实现）与安装（需签名密钥，未实现） | 要发新版的人 |
eplyCommand 回执通道、服务化部署 | 要长期稳定运行的人 |
| [versions.md](versions.md) | 版本锁定四层、固定版本表、
pm ci / --locked、有意升级流程 | 要保证装出同样东西的人 |
| [extending.md](extending.md) | 9 个扩展点的具体操作 + 3 条不变量 + 目录职责速查 | 二次开发 |
| [framework-research.md](framework-research.md) | 为什么不用现成模板 / 现成 ACP 客户端调研 | 做技术决策的人 |

## 规划与实测

| 文档 | 内容 | 读者 |
|---|---|---|
| **[handbook.md](handbook.md)** | **实施手册**：先探什么、能改/不能改、怎么验证、常见任务配方、交接清单 | **动手的人先读这份** |
| **[optimization.md](optimization.md)** | **完整实施入口**：目标、实测约束、度量标准、五块核心设计、P0–P8 路线 | 要动手的人 |
| [roadmap.md](roadmap.md) | 能力演进方向：三档触发、上下文包、Incident、知识图谱 | 定方向的人 |
| [research-latency.md](research-latency.md) | 业界怎么解决「想太多」与「没先验」，47 条引用 + 可信度分级 | 要外部依据的人 |
| [optimization-plan.md](optimization-plan.md) | P0–P8 执行级路线：改动点、验收、回退、风险 | 要动手的人 |
| [eval.md](eval.md) | 评测标准：L0–L3 分层、指标 ID、判定规则、阈值 | 要做验收的人 |
| [log-analysis.md](log-analysis.md) | 多日志（操作/告警/黑匣子/故障/debug）定位分析设计 | 做诊断链路的人 |
| [acp-findings.md](acp-findings.md) | **本地实测**：并行能力、子 agent 可见性、策略引擎边界 | 做架构决策的人 |

---

## 三条最容易踩的约定

1. **只有 `Engine::ingest` 是消息入口**。任何新渠道都必须经过它，否则幂等失效、重复消耗 agent 轮次。
2. **`policy::evaluate` 必须同步且必然返回**。它是 `session/request_permission` 的实现，任何阻塞都会把 agent 挂到超时。
3. **前端不许自己推断裁决**。`policy_decision` 事件是唯一数据源。




