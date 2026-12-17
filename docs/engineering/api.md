# 后端接口文档

引擎是一个本地 HTTP 服务：`http://127.0.0.1:8021`，端口固定在 `http.rs::PORT`。
本页记录早期基础接口，实际路由、响应与跨域来源限制见 [http.rs](../../src-tauri/src/engine/http.rs)。新增能力见[现场接口](../handoff.md)、[评测中心](../evaluation-spec.md)和[诊断进化](../evolution-handoff.md)。

---

## 约定

### 错误信封

所有失败响应形状固定：

```json
{ "error": "job not found", "code": "not_found" }
```

| HTTP | code | 触发场景 |
|---|---|---|
| 400 | `bad_request` | 参数缺失 / 不允许的操作 |
| 404 | `not_found` | 任务、规则、裁决不存在 |
| 500 | `internal` | 引擎内部错误 |
| 503 | `unavailable` | 依赖不可用 |

### 时间与命名

- 所有时间戳是 **Unix 毫秒**（`i64`）。
- JSON 字段 **camelCase**（`createdAt` / `toolCallId` / `decidedInMs`）。
- 枚举值 **snake_case**（`deny_redirect` / `idle_in_transaction`）。

### 任务状态枚举

```
received · matched · queued · running · done · failed · blocked · canceled · candidate
```

终态：`done` / `failed` / `blocked` / `canceled`。`candidate` 是 triage 判为「可能是问题、等人工确认」的停泊态，不占并发槽位。

---

## 端点总表

| # | 方法 | 路径 | 用途 |
|---|---|---|---|
| 1 | GET | `/api/health` | 健康检查 |
| 2 | GET | `/api/jobs` | 任务列表 |
| 3 | GET | `/api/jobs/{id}` | 任务详情（含事件与裁决） |
| 4 | GET | `/api/jobs/{id}/events` | **SSE** 单任务事件流 |
| 5 | POST | `/api/jobs/{id}/cancel` | 取消 |
| 6 | POST | `/api/jobs/{id}/retry` | 清空事件并重新排队 |
| 6.1 | GET | `/api/candidates` | 候选任务列表（triage 判为可能有问题） |
| 6.2 | POST | `/api/candidates/{id}/promote` | 确认候选 → 开工（写 `true_positive`） |
| 6.3 | POST | `/api/candidates/{id}/dismiss` | 否掉候选（写 `false_positive`） |
| 6.4 | GET | `/api/incidents` | 按 `incidentId` 分组的故障归并视图 |
| 6.5 | GET | `/api/history/stats` | 历史诊断库状态（条数 / 模式 / 文件） |
| 6.6 | POST | `/api/history/reload` | 重新加载历史库（改完 JSONL 不用重启） |
| 6.5 | GET | `/api/jobs/{id}/snapshot` | 任务快照（界面展示日志证据用；未落盘时 404） |
| 7 | GET | `/api/policy/rules` | 策略规则（有序） |
| 8 | POST | `/api/policy/rules/{id}/toggle` | 启停策略规则 |
| 9 | GET | `/api/policy/decisions` | 裁决审计日志 |
| 10 | POST | `/api/policy/decisions/{id}/flag` | 标记误判 |
| 11 | GET | `/api/rules` | 触发规则 |
| 12 | PATCH | `/api/rules/{id}` | 修改触发规则 |
| 13 | POST | `/api/rules/dryrun` | 规则试跑 |
| 14 | GET | `/api/metrics` | 指标聚合 |
| 15 | GET | `/api/system` | 系统状态 |
| 16 | GET | `/api/skills` | 已装载 skill |
| 17 | POST | `/api/skills/reload` | 热加载 skill |
| 18 | GET | `/api/config` | 配置 + 生效命令 + 环境变量 |
| 19 | POST | `/api/config` | 部分更新配置 |
| 20 | GET | `/api/audit/export` | 审计导出（NDJSON） |
| 21 | GET | `/api/agent` | Agent 后端状态 |
| 22 | POST | `/api/agent/mode` | 切换 skill / opencode |
| 23 | GET | `/api/chat/messages` | 入站消息 |
| 24 | POST | `/api/chat/send` | 模拟发一条消息 |
| 25 | POST | `/api/chat/demo` | 发送内置事故场景 |
| 26 | POST | `/api/chat/poll` | 立即拉取聊天源 |
| 27 | GET | `/api/chat/sources` | 聊天源与游标状态 |
| 28 | GET | `/api/stream` | **SSE** 全局事件流 |
| 29 | GET | `/api/conversations` | 正在聚合的对话 |
| 30 | GET | `/api/knowledge/search` | 检索代码/文档 |
| 31 | GET | `/api/knowledge/health` | 知识库配置是否可用 |
| 32 | POST | `/api/commands` | 带外执行操作员命令 |
| 33 | GET | `/api/update/check` | 对比更新清单 |
| 34 | GET | `/api/logs` | 结构化日志查询（level / q / limit） |
| 35 | GET | `/api/logs/tail` | 原始文件最后 N 行 |
| 36 | GET | `/api/logs/files` | 日志目录与轮转文件列表 |
| 37 | GET | `/api/logs/file/{name}` | 下载某个日志文件 |
| 38 | POST | `/api/logs/level` | 运行时切换日志级别 |
| 39 | GET | `/api/schema` | 数据版本、备份列表、上次迁移、配置修复记录 |
| 40 | POST | `/api/schema/validate` | 立刻校验库完整性 |
| 41 | POST | `/api/schema/backup` | 手动打一个备份 |

---

## 1. 健康检查

`GET /api/health`

```json
{
  "ok": true,
  "policy": "never_ask",
    "mode": "opencode",
    "opencode": "C:/Users/…/opencode.exe",
    "uptimeMs": 4049,
    "whitelistDenied": 0
  }
  ```

`whitelistDenied` 是启动以来被聊天白名单拦下的消息数（见 `chatWhitelist`）。

---

## 2-6. 任务

### `GET /api/jobs`

| query | 说明 |
|---|---|
| （无） | 取全部，按 `createdAt` 倒序 |

```json
{ "jobs": [ { /* Job */ } ], "total": 5 }
```

> 筛选与搜索在前端做（一次拉全量，量级小）。要支持大数据量再加 `?state=&q=`。

### `GET /api/jobs/{id}`

```json
{
  "job": { /* Job */ },
  "events": [ { "seq": 1, "at": 1765000011000, "type": "state", "state": "running" } ],
  "decisions": [ { /* PolicyDecision */ } ]
}
```

404 → `{ "error": "job not found", "code": "not_found" }`

### `GET /api/jobs/{id}/events` （SSE）

| query | 说明 |
|---|---|
| `from` | 只推 `seq > from` 的事件；缺省 0 表示全量重放 |

响应 `text/event-stream`，**先补历史，再接实时**：

```
data: {"seq":1,"at":1765000011000,"type":"state","state":"running"}

data: {"seq":2,"at":…,"type":"trigger","message":{…}}

: keep-alive
```

事件形状见 [SSE 事件契约](#sse-事件契约)。

### `POST /api/jobs/{id}/cancel`

```json
{ "ok": true }
```

置状态 `canceled`，并给正在跑的 turn 置取消标记。

### `POST /api/jobs/{id}/retry`

清空该任务的事件流与策略计数，状态回到 `queued`。**不会**自动重新执行——调用方需要重新投递消息或由调度器接着跑。

> `/api/chat/send` 的 `attach` 只接受 `<workspace>/logs/` 下的**纯文件名**；包含 `..` 或绝对路径会返回 400。

### `GET /api/candidates`

triage 判为「可能是问题」而被停泊的任务（`state=candidate`）。这些任务**不占并发槽位**，等人工确认后才开工。

```json
{ "ok": true, "candidates": [ { "id": "JOB-2401", "state": "candidate",
  "triage": { "score": 0.5, "band": "candidate", "reasons": ["症状词: 慢（+0.10）"], "entities": ["order-db"] } } ],
  "total": 1 }
```

### `POST /api/candidates/{id}/promote`

确认候选 → 状态回到 `queued` 并真正开工，同时把 `feedback` 写成 `true_positive`（这是 L3 的标注来源之一）。找不到或不是候选态时返回 404 `candidate not found`。

### `POST /api/candidates/{id}/dismiss`

否掉候选 → 状态置 `canceled`，`feedback=false_positive`，结论记为「人工判定为误报」。用于调 triage 阈值。

### `GET /api/incidents`

按任务的 `incidentId` 分组（没有 `incidentId` 的任务各自算 `solo:JOB-x`）。归并判断发生在投递时（同实体 + 时间窗），这个接口只负责展示。

```json
{ "ok": true, "incidents": [ { "id": "INC-1797131154889", "merged": true, "jobs": 2,
  "jobIds": ["JOB-2510", "JOB-2511"], "entities": ["order-db", "订单库"],
  "firstAt": 1797131154000, "lastAt": 1797131165000, "severity": "critical" } ], "total": 1 }
```

### `GET /api/history/stats`

历史诊断库状态。`count` 为 0 表示 `historyMode=off`、文件不存在或为空。

```json
{ "ok": true, "count": 10000, "mode": "on", "file": "history.jsonl" }
```

### `POST /api/history/reload`

重新读取 `historyFile` 指向的 JSONL（改完语料不用重启引擎）。坏行跳过，不阻塞加载；文件缺失或全坏返回 400。

```json
{ "ok": true, "count": 10000 }
```

---

## 7-10. 策略

### `GET /api/policy/rules`

```json
{
  "mode": "never_ask",
  "rules": [
    {
      "id": "pr-read-fs",
      "label": "文件只读访问",
      "enabled": true,
      "order": 10,
      "kind": "tool_name",
      "values": ["read", "fs/read_text_file", "glob", "grep", "list"],
      "verdict": "allow",
      "risk": "low",
      "note": "只读工具，无副作用",
      "hits": 3
    }
  ]
}
```

- `order` 升序，**首个命中生效**。
- `kind` ∈ `tool_name` | `cmd_allowlist` | `cmd_regex` | `always`。
- `verdict` ∈ `allow` | `deny` | `deny_redirect`。

### `POST /api/policy/rules/{id}/toggle`

```json
{ "ok": true, "label": "写操作 / 重启 / 变更", "enabled": false }
```

`pr-default` 兜底规则不可关闭 → 400 `{ "error": "兜底规则不可关闭" }`。

### `GET /api/policy/decisions`

| query | 说明 |
|---|---|
| `verdict` | `all`（默认）\| `allow` \| `deny` \| `deny_redirect` |
| `jobId` | 只看某个任务 |

```json
{
  "mode": "never_ask",
  "decisions": [ { /* PolicyDecision */ } ],
  "total": 12,
  "stats": {
    "mode": "never_ask",
    "allow": 7, "deny": 1, "redirect": 4, "total": 12,
    "medianDecidedMs": 0.31,
    "recoveryRate": 42.9
  }
}
```

### `POST /api/policy/decisions/{id}/flag`

把一条裁决标记为误判（`flagged: true`），用于回头调整规则。

```json
{ "ok": true, "flagged": true }
```

---

## 11-13. 触发规则

### `GET /api/rules`

```json
{
  "rules": [
    {
      "id": "tr-error",
      "label": "报错类关键词",
      "kind": "keyword",
      "enabled": true,
      "hits7d": 41,
      "detail": "关键词累计权重 ≥ 2 且含问句特征才触发…",
      "keywords": ["报错", "异常", "失败", "502", "超时", "OOM"],
      "negative": ["已解决", "不是报错"],
      "channels": [],
      "weight": 2,
      "cooldownSec": 120
    }
  ]
}
```

### `PATCH /api/rules/{id}`

只需传要改的字段：

```json
{ "enabled": false, "weight": 3, "cooldownSec": 300 }
```

`{ "ok": true }`

### `POST /api/rules/dryrun`

```json
{ "ruleIds": ["tr-mention", "tr-error"] }
```

```json
{
  "ruleIds": ["tr-mention", "tr-error"],
  "windowDays": 14,
  "wouldTrigger": 45,
  "suspectedFalsePositives": 3,
  "precision": 93.3,
  "series": [ { "day": 1, "count": 6, "bad": 0 } ],
  "samples": [
    { "text": "订单库连接池打满，接口 502", "channel": "#ops-db", "hit": true, "rule": "tr-error" },
    { "text": "这个报错昨天已解决了", "channel": "#ops-db", "hit": false, "rule": "" }
  ],
  "evaluatedAt": 1765000000000
}
```

---

## 14. 指标

`GET /api/metrics?range=14d`

```json
{
  "range": "14d",
  "totals": {
    "triggers": 1374,
    "successRate": 95.3,
    "blockRate": 9.1,
    "recoveryRate": 42.9,
    "costUsd": 128.4,
    "costPerRun": 0.093,
    "avgDurationMs": 97000,
    "p50": 98000,
    "p95": 300000
  },
  "series": [ { "date": "12/11", "total": 128, "failed": 7 } ],
  "states": [ { "key": "done", "label": "完成", "count": 8 } ],
  "durationBuckets": [ { "label": "0–1m", "count": 2 } ],
  "costByChannel": [ { "channel": "#ops-db", "jobs": 5, "tokens": 92000, "cost": 0.43 } ],
  "policy": { /* 同 /api/policy/decisions 的 stats */ },
  "decisionsTotal": 12
}
```

> `totals.triggers` 来自合成序列（含归档），`states` 来自在库任务——两者口径不同，UI 分别标注「近 14d」与「在库任务」。

---

## 15. 系统状态

`GET /api/system`

```json
{
  "pool": [
    { "slot": 0, "state": "busy", "pid": 18422,
      "jobId": "JOB-2401", "sessionId": "ses_7f3a…", "uptimeMs": 41200 }
  ],
  "queue": { "depth": 0, "running": 1, "capacity": 4,
             "high": 0, "normal": 0, "low": 0, "rejectedToday": 0 },
  "cli": { "status": "connected", "version": "builtin-sim", "mode": "pull",
           "intervalMs": 2000, "lastPollMsAgo": 1200, "latencyMs": 31,
           "cursor": 88005, "fetchedToday": 5, "duplicates": 0, "lastError": null },
  "policy": { "mode": "never_ask", "rulesActive": 8, "rulesTotal": 8,
              "decisionsTotal": 12, "decisionsPerMin": 0.4,
              "p99DecidedMs": 0.9, "humanInterventions": 0 },
  "agent": { "mode": "opencode", "opencodePath": "C:/…/opencode.exe", "skills": 2 },
  "events": [ { "at": 1765000011000, "level": "info", "msg": "acp session/new → …" } ],
  "uptimeMs": 61000,
  "dbPath": "…/workspace/agentdesk.db"
}
```

---

## 16-17. Skills

### `GET /api/skills`

```json
{
  "skills": [
    {
      "id": "db-connection-pool",
      "name": "数据库连接池耗尽诊断",
      "description": "依据 HikariCP / PostgreSQL 日志特征定位根因",
      "matches": ["连接池", "502", "idle in transaction"],
      "steps": [
        { "id": "pool-saturation", "title": "连接池饱和度告警",
          "pattern": "hikari pool saturation (\\d+)%",
          "severity": "high", "message": "连接池饱和度达到 {1}%" }
      ],
      "prompt": "先确认连接池耗尽是因为并发超限…"
    }
  ]
}
```

### `POST /api/skills/reload`

重扫 skills 目录，不重启引擎。

```json
{ "ok": true, "count": 2, "skills": [ /* … */ ] }
```

---

## 18-19. 配置

### `GET /api/config`

```json
{
  "config": {
    "agentMode": "opencode",
    "agentCommand": null,
    "mcpServers": [],
    "chatSource": "folder",
    "chatInbox": "chat/inbox",
    "chatOutbox": "chat/outbox",
    "chatPollMs": 3000,
    "webhookUrl": null,
    "sandboxAgent": true,
    "notifyOnBlocked": true
  },
  "acpCommand": "C:/…/node.exe C:/…/scripts/acp-bridge.mjs",
  "env": {
    "AGENTDESK_WORKSPACE": null,
    "AGENTDESK_SKILLS_DIR": null,
    "AGENTDESK_ACP_CMD": null,
    "OPENCODE_BIN": null
  },
  "skillsDir": "C:/…/desk/skills",
  "workspace": "C:/…/desk/workspace"
}
```

### `POST /api/config`

部分更新，未知字段忽略：

```json
{ "webhookUrl": "https://example.com/hook", "sandboxAgent": true, "chatPollMs": 5000 }
```

`{ "ok": true, "config": { /* 合并后 */ } }`

支持字段：`agentMode` `agentCommand` `mcpServers` `chatSource` `chatInbox` `chatOutbox`
`chatPollMs` `webhookUrl` `sandboxAgent` `notifyOnBlocked` `updateEndpoint`
`maxConcurrentJobs` `triageMode` `triageFireThreshold` `triageCandidateThreshold`
  `debounceAdaptive` `debounceAttachmentMs` `debounceMaxWaitMs` `fastPath` `kbIndex`
  `logpackEnabled` `incidentMerge` `incidentWindowMs` `entityAliases` `promptVersion`
  `snapshotEnabled` `docsDir` `repos` `knowledgeMaxFiles` `chatWhitelist`。

`chatWhitelist: { users: string[], channels: string[] }`：为空 = 不限制；两者都填时需同时命中；
用户 ID 优先、兼容显示名。代码库与白名单的界面与语义见
[handbook §2.20](../archive/handbook.md#220-接入管理设置页代码库--聊天白名单)。

完整分组与默认值见 [handbook §5.1](../archive/handbook.md#51-现有分组get-apiconfig--config)。
越界值会被修正并在响应外的 `/api/schema` `configNotes` 里说明（例如 `maxConcurrentJobs`
夹到 1~16、非法 `triageMode` 回退 `off`）。

`mcpServers` 的写法与生效时机见 [handbook §2.18](../archive/handbook.md#218-mcp-接入与使用)：每项是
ACP 的 `{name, command, args, env}`，改动对**下一个任务**生效；仅在 `agentMode=opencode` 时使用。

---

## 20. 审计导出

`GET /api/audit/export` → `application/x-ndjson`，每行一条 `PolicyDecision`：

```
{"id":"pd_1765000011","jobId":"JOB-2401","at":1765000011000,"toolName":"terminal",…}
{"id":"pd_1765000012",…}
```

---

## 21-22. Agent 后端

### `GET /api/agent`

```json
{
  "mode": "opencode",
  "modes": ["skill", "opencode"],
  "opencodePath": "C:/…/opencode.exe",
  "available": true,
  "lastError": null,
  "skills": 2
}
```

### `POST /api/agent/mode`

```json
{ "mode": "skill" }
```

```json
{ "ok": true, "mode": "skill" }
```

`opencode` 模式在找不到可执行文件时返回 400。

---

## 23-27. 聊天

### `GET /api/chat/messages`

最近 50 条入站消息。

```json
{
  "messages": [
    {
      "id": "msg_88231",
      "channel": "#ops-db",
      "author": { "id": "U102", "name": "李维" },
      "text": "@AgentDesk 订单库连接池打满…",
      "mentions": true,
      "attachments": [ { "name": "order-api.log", "path": "logs/order-api.log",
                         "sizeBytes": 1579, "mime": "text/plain" } ],
      "at": 1765000000000
    }
  ]
}
```

### `POST /api/chat/send`

```json
{
  "text": "网关 5xx 突增，上游连接超时",
  "channel": "#ops-infra",
  "author": "赵敏",
  "withLog": false,
  "attach": "order-api.log"
}
```

- `withLog: true` 会生成内置事故日志并附上。
- `attach` 引用 `workspace/logs/` 下已存在的文件。

`{ "ok": true }` — 是否真的建了任务取决于触发规则是否命中。

### `POST /api/chat/demo`

投递内置事故场景（消息 + `order-api.log`）。

```json
{ "ok": true, "attached": true }
```

### `POST /api/chat/poll`

立即拉一次所有启用的聊天源（不等轮询间隔）。

```json
{ "ok": true, "accepted": 1 }
```

### `GET /api/chat/sources`

```json
{
  "configured": "folder",
  "inbox": "chat/inbox",
  "outbox": "chat/outbox",
  "pollMs": 3000,
  "cursor": { "source": "folder", "lastKey": "#ops-db:msg_88231", "at": 1765000019, "seen": 1 },
  "processedKeys": 1,
  "sinks": ["outbox"]
}
```

> `processedKeys` 是幂等键表行数。重复投递同一个 `(channel, messageId)` 不会让它增长，也不会新建任务。

---

## 28. 全局事件流

`GET /api/stream` （SSE）

除单任务事件外，还会推：

| type | 何时 | 关键字段 |
|---|---|---|
| `job_updated` | 任务快照变化 | `job` |
| `chat_message` | 新消息入站 | `message` |
| `system_event` | 引擎日志 | `level` `msg` `at` |

前端用它做列表失效（`invalidateQueries(['jobs'])`）。

---

## 29. 对话聚合

`GET /api/conversations`

```json
{
  "open": 1,
  "pending": 3,
  "debounceMs": 4000,
  "paused": false,
  "items": [ { "key": "#ops-db:U102", "messages": 3, "idleMs": 1200 } ]
}
```

同一个 `(channel, author)` 的消息会先进入缓冲，静默 `debounceMs` 后合并成一个任务。
`/pause` 期间消息仍入缓冲，但不建任务。

---

## 30-31. 知识检索

### `GET /api/knowledge/search?q=&limit=`

```json
{
  "query": "never-ask 写操作",
  "terms": ["ask", "never", "写操", "操作"],
  "count": 3,
  "citations": [
    { "source": "docs", "path": "architecture.md", "line": 190,
      "snippet": "| `decisions` | `id` | 策略裁决审计（never-ask 的唯一凭据） |",
      "score": 3 }
  ]
}
```

分词规则：拉丁词整词保留，CJK 切成二元组（中文没有空格，单字命中太泛）。

### `GET /api/knowledge/health`

```json
{
  "roots": [
    { "kind": "docs", "resolved": "C:/…/desk/docs" },
    { "kind": "code", "name": "engine-src",
      "url": null, "configured": "C:/…/src-tauri/src",
      "resolved": "C:/…/src-tauri/src" }
  ]
}
```

`resolved: null` 表示配了但目录不存在——这是最容易犯的错（`repos[].path` 写错）。

---

## 32. 操作员命令

`POST /api/commands`

```json
{ "text": "/status", "channel": "#ops-db", "author": "李维", "authorId": "U102" }
```

```json
{ "ok": true, "command": "status", "reply": "**AgentDesk** · ▶ 运行中 …" }
```

同样的命令也可以直接发到聊天里（`/status` 或 `@AgentDesk /status`），
回复会以 `private` 可见性写入 outbox，不会发到频道。

| 命令 | 作用 |
|---|---|
| `/help` | 命令列表 |
| `/status` | 运行/排队/待人工/对话聚合/裁决耗时 |
| `/jobs [n]` | 最近 n 个任务 |
| `/blocked` | 被策略拦截、需人工的任务 |
| `/policy [n]` | 最近 n 条裁决 |
| `/skills` | 已装载 skill |
| `/conversations` | 正在聚合的对话 |
| `/pause` `/resume` | 暂停/恢复自动触发 |
| `/flush` | 立刻结算所有对话 |
| `/restart [原因]` | 等运行中任务结束后重启（需守护模式），回执由新进程发 |
| `/shutdown` | 停机且不再拉起（exit 0），需守护模式 |

---

## 33-38. 日志

### `GET /api/logs?level=&q=&limit=`

结构化记录（走 SQLite，可筛选、可持久化）：

```json
{
  "items": [
    { "at": 1797000887861, "level": "info", "target": "job",
      "msg": "job finished · done", "jobId": "JOB-2401", "sessionId": "-",
      "fields": { "state": "done", "severity": "critical", "durationMs": 20059 } }
  ],
  "count": 1,
  "level": "info",
  "file": "…\\logs\\agentdesk.jsonl"
}
```

`level` 取 `debug|info|warn|error`（`all` 或不传＝不过滤）；`q` 对消息与结构化字段做子串匹配。
`limit` 默认 200，上限 2000。

### `GET /api/logs/tail?lines=400`

```json
{ "lines": ["{…}", "{…}"], "count": 2, "file": "…\\agentdesk.jsonl" }
```

原始文件最后 N 行——最快的「刚刚发生了什么」。

### `GET /api/logs/files`

```json
{ "dir": "…\\logs", "level": "info",
  "files": [ { "name": "agentdesk.jsonl", "bytes": 874, "modifiedAt": 1797000887886, "current": true } ] }
```

### `GET /api/logs/file/{name}`

返回该文件的原始 NDJSON。文件名做校验（只允许 `agentdesk*.jsonl`，拒绝路径分隔符与 `..`）。

### `POST /api/logs/level`

```json
{ "level": "debug" }
```

立即生效，无需重启；切换本身会写一条日志。

---

## 39-41. 数据版本

### `GET /api/schema`

```json
{
  "version": 3, "target": 3, "healthy": true,
  "migration": { "from": 2, "to": 3, "applied": ["v3 · system_events.data — store the structured log record"],
                 "backup": "…\\backups\\v2-1797002016838", "warnings": [], "errors": [], "restored": false },
  "backups": [ { "name": "v3-1797002016838", "path": "…", "bytes": 151552 } ],
  "configNotes": [],
  "dbPath": "…\\agentdesk.db"
}
```

`migration` 是**本次启动**做了什么，不是历史。`configNotes` 是启动时被自动修正的配置项。

### `POST /api/schema/validate`

```json
{ "ok": true, "errors": [], "warnings": [] }
```

`errors` 非空说明数据损坏（会导致回滚）；`warnings` 只是提示（如缺少 `pr-default` 兜底规则）。

### `POST /api/schema/backup`

```json
{ "ok": true, "path": "…\\backups\\v3-1797002016838" }
```

危险修改前手动打点。回滚用命令行：`AgentDesk.exe --rollback` 或 `--rollback-to <名字>`。

---

## 配置字段

`GET /api/config` 返回 `config` 对象，`POST /api/config` 接受同一组字段的部分更新。
括号内是默认值。

| 字段 | 说明 |
|---|---|
| `agentMode` | `skill` / `opencode` |
| `chatInbox` `chatOutbox` `chatPollMs` | 聊天源目录与轮询间隔 |
| `debounceMs`（4000） | 多消息合并的静默窗口 |
| `docsDir`（docs）`repos[]` `knowledgeMaxFiles`（400） | 知识检索范围 |
| `resultVisibility`（channel）`restrictedChannels[]` `redactOutput`（true） | 结论可见性与脱敏 |
| `adminUsers[]` `commandPrefix`（`/`） | 操作员命令的权限与前缀 |
| `logLevel`（info）`logMaxMb`（8）`logKeep`（5） | 日志级别与轮转 |
| `replyCommand` | 回写聊天工具的 argv 模板，如 `mcli send --to {channel} --text "{text}"` |
| `updateEndpoint` | 更新清单地址（https 或本地路径） |
| `shutdownDrainMs`（15000） | `/restart` `/shutdown` 等待运行中任务的预算，上限 300000 |
| `webhookUrl` `mcpServers` `notifyOnBlocked` `paused` | 回写通道、MCP、通知、暂停开关 |

---
## SSE 事件契约

每个事件都是 JSON，至少含 `seq` 和 `at`。

| type | 说明 | 字段 |
|---|---|---|
| `state` | 状态迁移 | `state` |
| `conversation` | **多条消息合并** | `count,windowMs,messages[]` |
| `knowledge` | **代码/文档检索** | `reason,count,citations[]` |
| `command_reply` | 操作员命令回复 | `channel,text` |
| `trigger` | 触发消息原文 | `message.{author,channel,text,mentions,attachments}` |
| `context` | 上下文装配 | `items[].{kind,label,count}` |
| `file` | 附件解析结果 | `file.{name,path,sizeBytes,lines,errorLines,warnLines,firstTs,lastTs,topSignatures}` |
| `agent_thought` | **agent 判定要诊断的理由** | `text` |
| `skill` | SKILL 命中 | `skillId,name,description,reason,steps,findings[]` |
| `tool_call` | 工具调用 | `callId,name,toolClass,arg` |
| `tool_result` | 调用结果 | `callId,exitCode,durationMs,output` |
| `policy_decision` | **策略裁决** | `decisionId,verdict,ruleId,ruleLabel,risk,reason,decidedInMs,redirectHint,toolName,arg` |
| `notice` | 过程说明 | `level,text` |
| `result` | 诊断结论 | `severity,title,rootCause,actions[],attachments[],policyNote` |

`findings[]` 结构：

```json
{
  "stepId": "slot-exhausted",
  "title": "连接槽位耗尽",
  "severity": "critical",
  "message": "PostgreSQL 报 remaining connection slots are reserved…",
  "hits": 3,
  "samples": ["2026-12-11T13:58:12.004Z ERROR jdbc: PostgreSQL: FATAL: …"]
}
```

---

## 数据模型

### Job

```json
{
  "id": "JOB-2401",
  "channel": "#ops-db",
  "requester": { "id": "U102", "name": "李维" },
  "trigger": { "kind": "mention", "label": "@提及即触发", "ruleId": "tr-mention" },
  "question": "@AgentDesk 订单库连接池打满…",
  "state": "done",
  "createdAt": 1765000000000,
  "startedAt": 1765000001200,
  "finishedAt": 1765000021200,
  "durationMs": 20000,
  "agent": "opencode",
  "acpSessionId": "ses_7f3a9c2e4b1d",
  "slot": 0,
  "tokens": { "in": 610, "out": 155 },
  "costUsd": 0.0,
  "policy": { "allow": 0, "deny": 0, "redirect": 0 },
  "verdict": "PostgreSQL 报 remaining connection slots are reserved…",
  "severity": "critical",
  "progress": 1.0,
  "skillId": "db-connection-pool",
  "kind": "log",
  "visibility": "channel",
  "messageCount": 3,
  "redacted": false,
  "citations": []
}
```

- `kind` ∈ `log`（有附件）| `knowledge`（无附件，走代码/文档检索）
- `visibility` ∈ `channel` | `private` | `restricted`
- `messageCount` > 1 表示这是多条消息合并出来的任务

### PolicyDecision

```json
{
  "id": "pd_1765000011",
  "jobId": "JOB-2401",
  "at": 1765000011000,
  "toolName": "terminal",
  "arg": "kubectl rollout restart deploy/order-api -n prod",
  "verdict": "deny_redirect",
  "ruleId": "pr-write-cmd",
  "ruleLabel": "写操作 / 重启 / 变更",
  "risk": "high",
  "reason": "命中「写操作 / 重启 / 变更」…",
  "decidedUs": 310,
  "outcome": "recovered",
  "flagged": false
}
```

- `verdict` ∈ `allow` | `deny` | `deny_redirect`
- `risk` ∈ `low` | `medium` | `high` | `critical`
- `outcome` ∈ `recovered` | `blocked` | `pending`

---

## curl 速查

```bash
# 最近 20 条错误日志
curl -s 'localhost:8021/api/logs?level=error&limit=20' | jq '.items[] | {at,target,msg,jobId}'

# 原始日志尾巴
curl -s "localhost:8021/api/logs/tail?lines=50" | jq -r ".lines[]"

# 数据版本与备份
curl -s localhost:8021/api/schema | jq '{version,target,healthy,backups:(.backups|length)}'

# 改日志级别（立即生效）
curl -X POST localhost:8021/api/logs/level -H 'Content-Type: application/json' -d '{"level":"debug"}'

# 触发内置事故场景，跑完整条链路
curl -X POST localhost:8021/api/chat/demo

# 看最近任务
curl localhost:8021/api/jobs | jq '.jobs[] | {id,state,skillId}'

# 实时跟一个任务的事件
curl -N localhost:8021/api/jobs/JOB-2401/events

# 只读一份裁决审计
curl localhost:8021/api/policy/decisions | jq '.decisions[] | {verdict,ruleLabel,arg}'

# 切到确定性 skill 模式（不依赖 LLM）
curl -X POST localhost:8021/api/agent/mode -d '{"mode":"skill"}'

# 接 webhook
curl -X POST localhost:8021/api/config -d '{"webhookUrl":"https://example.com/hook"}'

# 导出审计
curl localhost:8021/api/audit/export > decisions.ndjson

# 模拟聊天 CLI 投递一条（不经过 HTTP）
cat > workspace/chat/inbox/msg-1.json <<'EOF'
{"id":"msg_1","channel":"#ops-db","author":{"id":"U102","name":"李维"},
 "text":"@AgentDesk 连接池打满了","mentions":true,
 "attachments":[{"name":"order-api.log","path":"logs/order-api.log","sizeBytes":0,"mime":""}],"at":0}
EOF
curl -X POST localhost:8021/api/chat/poll
```
