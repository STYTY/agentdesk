# 日志与排查

目标：出问题时能在 30 秒内回答「刚刚发生了什么、是哪个任务、卡在哪一步」。

---

## 1. 三处落点，各有用途

| 位置 | 内容 | 用途 |
|---|---|---|
| `workspace/logs/agentdesk.jsonl` | **全集**，JSONL，按大小轮转 | `grep` / `jq` / 交给别人看；进程崩了也能看到最后一行 |
| SQLite `system_events` | 结构化子集（Engine 写入的部分） | 界面可筛选、可搜索、可关联任务 |
| 界面「运行日志」页 | 上面两者的两种视图 | 日常排查 |

为什么要有文件：**数据库坏掉的时候，数据库里那条"数据库坏了"的日志你也读不到。**

---

## 2. 记录长什么样

每行一个 JSON，`jq` 直接可读：

```json
{
  "at": 1797000887861,
  "level": "info",
  "target": "job",
  "msg": "job finished · done",
  "jobId": "JOB-2401",
  "sessionId": "-",
  "fields": {
    "state": "done", "severity": "critical", "durationMs": 20059,
    "kind": "log", "visibility": "channel", "skill": "db-connection-pool",
    "policy": { "allow": 0, "deny": 0, "redirect": 0 }
  }
}
```

| 字段 | 说明 |
|---|---|
| `at` | Unix 毫秒 |
| `level` | `debug` / `info` / `warn` / `error` |
| `target` | 子系统：`engine` `job` `acp` `acp.stderr` `policy` `chat` `migrate` |
| `jobId` | 有就带上，这是把一次事故串起来的主键 |
| `sessionId` | ACP 会话 ID |
| `fields` | 任意结构化细节（耗时、计数、判定结果） |

### 已有的骨架记录

| 时机 | target | 关键字段 |
|---|---|---|
| 启动 | `engine` | workspace / opencode 路径 / schemaVersion / 配置修正数 |
| 触发建任务 | `engine` | rule / score / 合并消息数 / 附件数 |
| 策略裁决 | `policy` | verdict / rule / risk / tool / arg / decidedUs |
| ACP 建会话 | `acp` | program / args / cwd / agent 版本 |
| Agent stderr | `acp.stderr` | 原样，带 jobId |
| 任务终态 | `job` | state / severity / durationMs / skill / policy 计数 |
| 回写 | `engine` | outbox / webhook |
| 迁移 | `migrate` | from / to / 步骤 / 备份路径 |

---

## 3. 快速查看

### 界面

侧栏「观测 → 运行日志」：

- **级别切换**（debug/info/warn/error）：改完立即生效，不用重启
- **结构化视图**：按级别筛选 + 全文搜索（消息 / target / jobId），2 秒自动刷新
- **原始文件视图**：实时 `tail`，或选历史轮转文件；可下载

### 命令行

```bash
# 实时跟
tail -f workspace/logs/agentdesk.jsonl | jq -c '{at,level,target,msg,jobId}'

# 只看某个任务
jq -c 'select(.jobId=="JOB-2401")' workspace/logs/agentdesk.jsonl

# 最近的所有错误
jq -c 'select(.level=="error")' workspace/logs/agentdesk.jsonl | tail -20

# 策略裁决审计
jq -c 'select(.target=="policy") | {at,verdict:.fields.verdict,rule:.fields.rule,arg:.fields.arg}' workspace/logs/agentdesk.jsonl

# 某个时间窗
jq -c 'select(.at > 1797000800000)' workspace/logs/agentdesk.jsonl
```

### API

| 端点 | 用途 |
|---|---|
| `GET /api/logs?level=&q=&limit=` | 结构化查询（走 SQLite） |
| `GET /api/logs/tail?lines=400` | 当前文件最后 N 行（最快） |
| `GET /api/logs/files` | 目录 + 文件列表与大小 |
| `GET /api/logs/file/{name}` | 下载某个轮转文件 |
| `POST /api/logs/level {"level":"debug"}` | 运行时改级别 |

```bash
curl 'localhost:8021/api/logs?level=error&limit=20' | jq '.items[] | {at,msg,jobId}'
curl 'localhost:8021/api/logs?q=JOB-2401' | jq '.items[] | .msg'
```

---

## 4. 轮转与保留

```toml
# 配置（POST /api/config）
{ "logLevel": "info", "logMaxMb": 8, "logKeep": 5 }
```

```
agentdesk.jsonl        当前（写满 8MB 触发轮转）
agentdesk.1.jsonl      上一份
agentdesk.2.jsonl      …
```

保留 `logKeep` 份后，更旧的自动删除。总量上限 ≈ `logMaxMb × (logKeep+1)` = 默认 48MB。

SQLite 侧另有上限：超过 8000 行时裁剪到最近 5000 行。**完整历史始终在文件里**。

---

## 5. 脱敏：路径保留，凭据抹掉

日志用 `redact_secrets`，**不是**回写用的 `redact`：

| 内容 | 日志里 | 回写到聊天 |
|---|---|---|
| 绝对路径 `C:\Users\…` | **保留**（这正是定位信息） | 遮蔽 |
| `ghp_…` / `sk-…` 令牌 | 遮蔽 | 遮蔽 |
| 邮箱 | 遮蔽 | 遮蔽 |
| `password=…` | 遮蔽 | 遮蔽 |

一开始图省事用了完整脱敏，结果 ACP 报错变成
`Unknown: FileSystem.open («已脱敏»` —— 把唯一有用的信息抹掉了。日志是本地文件、只有运维能看，
保留路径没有风险。

另外 ANSI 颜色码会在写入前剥掉，否则文件里全是 `\u001b[91m`，`grep` 和肉眼都难受。

---

## 6. 排查路径（照着走）

**「任务没反应」**

```bash
curl -s 'localhost:8021/api/conversations' | jq '{open,pending,paused}'
# open=1 pending=2 → 还在攒消息，等去抖（默认 4s）
# paused=true → 被 /pause 停了
```

**「任务失败/被拦截」**

```bash
jq -c 'select(.jobId=="JOB-XXXX")' workspace/logs/agentdesk.jsonl
# 按时间顺序看：trigger → acp.stderr → policy → job finished
```

**「ACP 起不来」**

```bash
jq -c 'select(.target=="acp.stderr")' workspace/logs/agentdesk.jsonl | tail -20
# 常见：opencode 的 logger 初始化失败（见 docs/engineering/build.md 已知问题）
```

**「界面显示引擎未连接」**

```bash
curl -s localhost:8021/api/health | jq
jq -c 'select(.target=="engine" and .level=="error")' workspace/logs/agentdesk.jsonl | tail
```

**「升级后起不来」**

```bash
curl -s localhost:8021/api/schema | jq '{version,target,healthy,migration}'
AgentDesk.exe --rollback
```

---

## 7. 还没做的

| 缺口 | 影响 | 方向 |
|---|---|---|
| 日志不出 SSE 实时流 | 页面靠 2 秒轮询，够用但不是真流 | 复用 `/api/stream` 推 `system_event` |
| ~~没有按 jobId 的界面筛选按钮~~ | 已实现：日志行上的 jobId 可点，直接跳任务详情 | — |
| 没有日志级别分文件 | 所有级别混在一个文件 | 一般不需要，`jq` 够 |
| 没有接入系统日志汇聚 | 多实例部署时分散 | 运维侧采集 JSONL 即可 |

