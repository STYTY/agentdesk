# 扩展点与后续路线

按「已经预埋好」和「还没做」两部分。预埋的意思不是设计文档，是代码里已经有接缝、加东西不用动主流程。

---

## 一、已预埋的扩展点

### 1. Skill 即插件（目录 = 插件，不用重新编译）

```
skills/
  db-connection-pool/SKILL.md
  gateway-5xx/SKILL.md
```

`SKILL.md` 结构：

```markdown
---
name: 数据库连接池耗尽诊断
description: 依据 HikariCP / PostgreSQL 日志特征定位根因
matches: 连接池, 502, idle in transaction     # 命中这些词才启用该 skill
---

## steps
- pool-saturation | 连接池饱和度告警 | high | 饱和度达到 {1}% | hikari pool saturation (\d+)%
#  ^id            ^标题           ^级别  ^文案(捕获组按 {1}{2} 替换)  ^正则

## prompt
这里写给真 ACP agent 的补充指引（skill 模式不用）。
```

- **热加载**：`POST /api/skills/reload`，或改文件后重启（`resolve_skills_dir` 会找 `skills/`、`../skills`、`../../skills`、`$AGENTDESK_SKILLS_DIR`）
- **确定性**：skill 分析是纯正则，同样的日志永远得到同样的结论——这是 never-ask 下敢自动裁决的前提
- 加一个诊断领域 = 加一个目录，不动 Rust

### 2. Agent 后端可换（这是"Node ACP 桥"的落点）

三种换法，优先级从高到低：

| 方式 | 用法 | 场景 |
|---|---|---|
| 环境变量 | `AGENTDESK_ACP_CMD="node scripts/acp-bridge.mjs --agent \"opencode acp\""` | 临时换、CI 里换 |
| 配置项 | `POST /api/config {"agentCommand": "..."}` | 界面上换，持久化进 SQLite |
| 内置解析 | 自动找 `opencode`（PATH / npm global / Homebrew） | 默认 |

`scripts/acp-bridge.mjs` 是**真正的适配器**：它对上说 ACP，对下把帧转给任意 CLI agent。
目标本身就说 ACP 时它是纯中继（可以顺手开 `--log` 抓全部帧）；目标不说 ACP 时，改一处翻译逻辑即可。

### 3. MCP servers 透传

`config.mcpServers` 会被原样塞进 ACP 的 `session/new`：

```bash
curl -X POST localhost:8021/api/config -d '{
  "mcpServers": [{"name":"k8s","command":"npx","args":["-y","mcp-server-kubernetes"]}]
}'
```

给 Agent 加工具不需要改引擎，也不需要改客户端——ACP 协议本来就留了这个口子。

### 4. 规则热更新

- 触发规则：`PATCH /api/rules/:id`（关键词、权重、冷却、启停）
- 策略规则：`POST /api/policy/rules/:id/toggle`
- 落 SQLite，重启不丢

### 5. 审计可导出

`GET /api/audit/export` → JSONL，每行一条裁决（含命中规则、耗时、结果）。
这是 never-ask 下唯一能给事后复盘的东西，直接喂给 logstash / 表格都行。

### 6. 配置持久化

`GET/POST /api/config`，存 `kv` 表。当前键：

```json
{
  "agentMode": "opencode|skill",
  "agentCommand": null,
  "mcpServers": [],
  "webhookUrl": null,
  "notifyOnBlocked": true
}
```

`webhookUrl` / `notifyOnBlocked` 是**预留**的（还没接线），位置在 `Engine::update_config`。

### 7. 环境变量总表

| 变量 | 作用 |
|---|---|
| `AGENTDESK_WORKSPACE` | 工作目录（日志、SQLite、ACP cwd） |
| `AGENTDESK_SKILLS_DIR` | skill 目录 |
| `AGENTDESK_ACP_CMD` | 覆盖 ACP 启动命令（桥接入口） |
| `OPENCODE_BIN` | 指定 opencode 路径 |

### 8. 前端接缝

- `lib/api.ts` 是唯一网络出口，换协议只改这一个文件
- `lib/types.ts` 是唯一类型来源
- 新事件类型加进 `JobEvent` 联合类型 + `EventStream` 一个 case 即可
- `components/domain/StreamParts.tsx` 放所有"流水线特有"的卡片（文件、skill、判断）

---

## 二、还没做，但应该做（按优先级）

### P0 — 不做就不算能用

| 事项 | 为什么必须 |
|---|---|
| **真实聊天源** | 现在是模拟投递。真接 CLI/webhook 才有意义：`ChatSource` 抽象 + 游标 + 幂等键 `(channel, messageId)` |
| **结果回写** | 诊断完要发回频道并 @ 提问者。现在只存在库里 |
| **凭据管理** | opencode 的 free 模型能跑，但要接自建模型必须管 key；不能进 agent 上下文 |
| **Agent 沙箱** | 聊天消息是不可信输入，agent 有 shell = RCE 通道。容器/受限工作区是红线 |
| **出站脱敏** | 回写前过滤内部路径、key、他人数据 |

### P1 — 决定好不好用

| 事项 | 说明 |
|---|---|
| 托盘通知接线 | `notifyOnBlocked` / `webhookUrl` 已预留配置项，缺发送逻辑 |
| 任务重放与对比 | 同一问题重跑两次，diff 结论 |
| 成本核算 | `usage_update` 已拿到 token，缺单价表与聚合 |
| 规则 dry-run 接真实历史 | 现在是固定样本，应该跑真实 SQLite 里的事件 |
| 多租户/权限 | 谁可以改策略规则？现在谁都能改 |

### P2 — 锦上添花

- **Runbook RAG**：把历史 case 向量化，诊断时检索相似故障
- **多 Agent 并行**：同一个问题让 opencode 和另一个 agent 各跑一遍，比对结论
- **评测集**：一组已知根因的日志，回归验证 skill 改动
- **桌面端单文件打包**：Node SEA / `cargo` 静态链接，交付不依赖运行时

---

## 三、一个反直觉的建议

**别急着上 RAG 和多 agent。**

never-ask 策略能成立的前提是：Agent 在只读范围内能拿到确定结论。
真正决定这套系统有没有用的，是 **P0 里的「真实聊天源 + 结果回写」**——没有这两条，它只是个本地玩具；
有了这两条，哪怕 skill 只有 3 个，它也已经能每天替你省 20 分钟。

先把闭环接上，再谈智能。
