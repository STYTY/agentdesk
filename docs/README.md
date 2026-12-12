# 文档索引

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
| 调策略规则、理解 never-ask | [architecture.md §7](architecture.md#7-never-ask-策略语义) |
| 改 UI 样式、加组件 | [frontend.md §4](frontend.md#4-界面元素是怎么来的) |
| 加 HTTP 接口 | [api.md](api.md) + [extending.md](extending.md#加一个-http-接口) |

---

## 我要对接 / 调试

| 需求 | 看这篇 |
|---|---|
| 用 curl 调接口、看请求响应形状 | [api.md](api.md) |
| SSE 事件有哪些字段 | [api.md#sse-事件契约](api.md#sse-事件契约) |
| 编译不出来、窗口起不来 | [build.md §7](build.md#7-故障排查) |
| crates 拉不下来 | [build.md §2](build.md#2-必做crates-镜像) |

---

## 文档清单

| 文件 | 内容 | 读者 |
|---|---|---|
| [architecture.md](architecture.md) | 分层、依赖方向、状态机、时序图、不变量、存储模型、已知缺口 | 所有人 |
| [api.md](api.md) | 40 个端点的请求/响应、错误信封、SSE 契约、数据模型、curl 速查 | 对接方 |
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

---

## 三条最容易踩的约定

1. **只有 `Engine::ingest` 是消息入口**。任何新渠道都必须经过它，否则幂等失效、重复消耗 agent 轮次。
2. **`policy::evaluate` 必须同步且必然返回**。它是 `session/request_permission` 的实现，任何阻塞都会把 agent 挂到超时。
3. **前端不许自己推断裁决**。`policy_decision` 事件是唯一数据源。








