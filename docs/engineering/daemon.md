# 守护进程与自重启

「重启」有三个部分，缺一个就不完整：**谁来拉起新进程**、**重启请求怎么传过去**、**谁告诉提问的人成功了**。

---

## 1. 进程模型

```text
AgentDesk.exe --watchdog          ← 父进程，只做监控
   │  spawn（带 AGENTDESK_SUPERVISED=1）
   ▼
AgentDesk.exe [--headless]        ← 子进程，真正的引擎/窗口
```

同一个二进制，多一个参数，不多一个发布物。

```text
watchdog ──spawn──▶ child
   ▲                  │
   ├──── exit 42 ─────┤  /restart 请求 → 立刻重启，不等待
   ├──── 其它退出码 ───┤  崩溃 → 指数退避后重启
   └──── 连续 5 次 ────┘  停止重试（避免 100% CPU 空转）
```

| 退出码 | 含义 | 守护行为 |
|---|---|---|
| `42` | 主动请求重启 | 900ms 后立刻拉起，重置计数 |
| 其它 | 崩溃 | 退避 `500ms × 2^n`，连续 5 次后放弃 |
| 无 | 被信号杀死 | 500ms 后重启 |

子进程稳定运行 30 秒以上，崩溃计数归零。

---

## 2. 自重启闭环

```text
管理员在聊天里发：  /restart 升级后重启
        │
        ├─ ① 写 workspace/restart.json（含请求人/频道/原因/时间）
        ├─ ② 立刻回复「正在重启…」
        └─ ③ exit(42)
                 │
          watchdog 读到 42
                 │
                 ├─ 等 900ms（让端口和 SQLite 句柄释放）
                 └─ 拉起新进程
                          │
                  新进程启动
                          ├─ 读 restart.json
                          ├─ 等端口真正 bind 成功（最多重试 40×250ms）
                          ├─ 回复「重启完成 · 1.7s · v0.2.0 · 原因：…」
                          └─ 删掉 restart.json
```

实测日志：

```text
watchdog.log
  ... watchdog start · child=...\agentdesk.exe args=["--headless"]
  ... child pid=32164
  ... restart requested (exit 42) after 9.8s
  ... child pid=16616

outbox
  → @李维 正在重启…（rst_1797001179767）
  → @李维 重启完成 · 1.7s · v0.2.0 · 原因：演示自重启
```

**关键点：回执必须由新进程发。** 旧进程说「重启成功」是没有意义的——它马上就死了。
所以请求只负责写标记，标记跨进程存活，新进程读到它才算数。

### 为什么用文件传状态

重启中间可能夹着一次崩溃。变量、内存队列、socket 都活不过去；文件是唯一可靠的载体。

`restart.json` 里有个 `reported` 字段：新进程发完回执先标记再删除。这样即使发完就崩，
重启循环也不会把同一条「重启成功」反复刷到频道里。

---

## 3. 什么时候会拒绝重启

**没有守护进程时直接拒绝，而不是退出。**

```text
@李维 无法重启：当前进程不是由守护模式启动的。
请用 `AgentDesk.exe --watchdog` 启动，或手动重启。
```

判断依据是环境变量 `AGENTDESK_SUPERVISED=1`（由守护进程设置）。否则 `npm run desktop`
或手动双击启动的情况下，`/restart` 就变成了一次停服事故。

---

## 4. 回执发到哪里：`replyCommand`

引擎不知道你用哪个聊天 CLI，所以这是一个**模板**：

```json
POST /api/config
{ "replyCommand": "mcli send --to {channel} --text \"{text}\"" }
```

支持的占位符：`{channel}` `{text}` `{requester}` `{jobId}` `{state}` `{severity}` `{visibility}`。

### 安全性：不经过 shell

模板按引号规则切成 **argv 数组**，然后**逐个参数**替换占位符，最后直接 `Command::spawn`，
不经过 `sh` / `cmd`：

```rust
let mut cmd = Command::new(&self.argv[0]);
for arg in &self.argv[1..] { cmd.arg(fill(arg, d)); }
```

所以消息里带 `; rm -rf /` 也只是**一个参数的内容**，不会变成第二条命令。
这条有测试守着（`cli_template_is_split_without_a_shell`）。

> 反面教材：如果你的模板写成 `sh -c "..."`，注入防线就没了。模板本身必须是
> 「程序 + 参数」的形式，不要把整条命令塞进一个 shell 字符串里。

### 不配也能用

不配 `replyCommand` 时，回执仍然写进 `workspace/chat/outbox/*.json`，
有 `webhookUrl` 就再 POST 一份。CLI 通道是「让消息真正出现在聊天工具里」的那一环。

---

## 5. 优雅停机

重启时正在跑的诊断不能直接掐掉——那是一次已经花掉的 agent 轮次。所以退出前先 drain：

```text
/restart 或 /shutdown
   ├─ 回复「正在重启…」
   ├─ 等运行中任务结束（最多 15s）
   │    └─ 超时后对剩余任务发取消，再等 1.5s
   └─ 退出（restart=42 / shutdown=0）
```

实测日志：

```json
{"target":"shutdown","msg":"waiting up to 15s for 1 running job(s)","fields":{"jobs":["JOB-2401"]}}
{"target":"shutdown","msg":"1 job(s) did not finish in time — cancellation requested","fields":{"jobs":["JOB-2401"]}}
{"target":"shutdown","msg":"exiting with code 42","fields":{"code":42}}
```

Ctrl-C 走同一条 drain 路径，最后以 `0` 退出。

### 退出码约定

| 退出码 | 含义 | 守护行为 |
|---|---|---|
| `42` | 请求重启 | 900ms 后拉起 |
| `0` | 主动停机（`/shutdown` / Ctrl-C） | **不拉起**，守护进程自己退出 |
| 其它 | 崩溃 | 指数退避后拉起，连续 5 次放弃 |

### 重启会留下孤儿任务——启动时必须收敛

重启杀掉的是 worker 线程，数据库里那行还是 `running`。不管它，任务就永远卡在
「运行中」，占着槽位、污染成功率。

所以 `Engine::new` 最后一步会做收敛：

```json
{"target":"engine","msg":"reconciled 1 orphaned job(s) left running by a restart"}
```

任务被标成 `failed`，结论写明原因：

```
进程重启导致中断（中断前状态 running），可重跑
```

---

## 6. 部署方式

### 便携 / 调试

```powershell
AgentDesk.exe --watchdog --headless     # 无界面，守护引擎
AgentDesk.exe --watchdog                # 带窗口，重启会重开窗口
```

### 开机自启（任务计划程序）

```powershell
schtasks /create /tn AgentDesk /tr "\"C:\...\AgentDesk.exe\" --watchdog --headless" `
         /sc onlogon /rl highest /f
```

### 作为 Windows 服务（推荐生产用）

用 [NSSM](https://nssm.cc/) 把 **watchdog** 本身注册成服务：

```powershell
nssm install AgentDesk "C:\...\AgentDesk.exe" "--watchdog --headless"
nssm set AgentDesk AppDirectory "C:\...\"
nssm set AgentDesk AppExit Default Restart
nssm start AgentDesk
```

注意：注册的是 `--watchdog` 那一层，不是子进程。这样服务管理器崩溃重启的
是守护进程，而 `/restart` 只重启子进程，比整服务重启快得多（实测 1.7s）。

### NSIS 安装包

安装器的启动项应指向 `AgentDesk.exe --watchdog`。当前 `bundle.windows.nsis` 没有配快捷方式参数，
要加的话在 `tauri.conf.json` 里补 `nsis.installerHooks`，或在安装后的快捷方式上加参数。

---

## 7. 排查

| 症状 | 看哪里 |
|---|---|
| `/restart` 没反应 | 回复里是否出现「不是由守护模式启动」 |
| 重启后起不来 | `workspace/logs/watchdog.log` 的 `child exited code`，再顺退避看崩溃循环 |
| 端口占用 | 引擎日志 `bind succeeded on attempt N`；N 大说明上个进程没退干净 |
| 回执没到聊天工具 | 引擎日志 `cli reply failed: ...`；先确认 `replyCommand` 在 `GET /api/config` 的 `config.replyCommand` 里 |
| 反复收到「重启成功」 | `restart.json` 的 `reported` 逻辑；正常情况发完即删 |
| 守护进程自己挂了 | 没有更上一层了——用服务管理器（NSSM `AppExit Restart`）兜底 |

---

## 8. 已知限制

| 限制 | 影响 | 方向 |
|---|---|---|
| 只守护一个子进程 | 多实例要多个 watchdog | 用 `AGENTDESK_WORKSPACE` 区分 + 各起一个 watchdog |
| GUI 模式重启会重开窗口 | 窗口闪一下 | 桌面场景建议只对引擎做热重启 |
| ~~drain 预算硬编码~~ | 已可配置：`config.shutdownDrainMs`（默认 15000，上限 300000） | — |
| 守护进程不写业务日志 | 只有 `watchdog.log` 一行行文本 | 它存在的意义就是引擎不在，保持极简 |
| 自动更新的**安装**部分未实现 | 只能手工装新包 | 需要你的签名私钥，见 [updates.md](../updates.md) |

已经做掉的（原先列在这张表里）：优雅停机、`/shutdown`、退出码 0 语义、
孤儿任务收敛、`--rollback-to`、`--migrate-dry-run`。


