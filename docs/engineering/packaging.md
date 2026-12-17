# 打包与数据升级

两件事：怎么产出安装包，以及装了新版本之后旧数据怎么办。

> 本文保留历史安装包和数据升级记录。当前便携 ZIP 见[快速开始](../../START-HERE.md)。
>
> `0.4.0` 安装包与便携版已产出。便携版冒烟通过（`portable.marker` 生效，数据落在 exe 同级 `workspace/`）。
> 之前的阻塞（Defender 误报 `nsis_tauri_utils.zip`）已自行解除。

---

## 0.1 0.4.0 包含的变化

相对上一个已发布版本（0.3.0）：

| 类别 | 变化 |
|---|---|
| ACP | **修复了引擎侧的 ACP 通道**：opencode 的数据目录不可写会让它的 logger 初始化失败，表现为"一行输出都没有就 EOF"。现在给 agent 设置隔离的 `XDG_*`（默认 `<workspace>/.opencode`） |
| 证据包 | prompt v2：排序日志行 + 技能命中 + 知识引用 + 只读工具清单 + 约束写事实；v1 保留可回退 |
| 快路径 | 确定性结论先出（实测 ttfi 58–71ms），agent 结果随后覆盖；`fastPath` 可关 |
| 感知 | 附件类型识别 + 4 类误关联告警；多附件不再互相覆盖 |
| triage | 三档（忽略/候选/自动）+ 候选态 `/api/candidates` 与 promote/dismiss，产出标注数据 |
| logpack | 五类日志按类型解析、时间对齐、关联键、黑匣子 diff |
| 归并 | 实体归一（中文/别名）+ incident 归并，`/api/incidents` |
| 并发 | 真限流闸门（`maxConcurrentJobs`），`/api/health` 报告 running/waiting |
| 去抖 | 附件到位提前开工、刷屏有总上限 |
| 检索 | mtime 索引缓存，未变文件不重解析 |
| 评测 | `npm run eval`（L1/L2/L3 断言）、`npm run probe:acp`（含 `--repeat N` 取多数）、`npm run review`（标注）、`npm run burst`（压测） |

### 验证记录

| 项 | 结果 |
|---|---|
| 测试 | 134 用例（57 单测 + 77 集成），连跑 4 轮全绿 |
| 评测 | `npm run eval` Pass |
| 便携版冒烟 | `AgentDesk.exe --migrate-dry-run` → workspace 解析到 exe 同级 |
| 安装包 | NSIS 构建成功，PE 头有效 |

---

## 0. 产物与验收

```
src-tauri/target/release/bundle/nsis/AgentDesk_0.4.0_x64-setup.exe   3.57 MB
    sha256 C51E6782D8BF199FF529B1ECC477E8F50DB695430DB9AD1071268D27F84A07A7

dist/AgentDesk-0.4.0-portable-win64.zip                            4.74 MB（sha256 F0D294D285CEE655728189730DBD3F7452D2D851028260EF74E8EFC4D5A00608）
  ├─ AgentDesk.exe              11.6 MB（release，引擎+界面同一进程）
  ├─ portable.marker            声明「便携版」：数据留在 exe 同级
  ├─ scripts/acp-bridge.mjs
  └─ skills/{db-connection-pool,gateway-5xx}
```

| 验证项 | 结果 |
|---|---|
| 安装包载荷 | `agentdesk.exe` 11.5MB + `uninstall.exe` + `acp-bridge.mjs` + 2 个 skill |
| 静默安装 | `/S /D=<dir>` 退出码 0，文件齐全 |
| 安装版数据目录 | `<LOCALAPPDATA>\AgentDeskData\workspace`（**不在安装目录内**，见 §2.3） |
| 便携版数据目录 | `<exe 同级>\workspace`（读到 `portable.marker`） |
| 便携版直接运行 | 窗口加载内嵌 UI，引擎起在 8021，任务列表实时刷新 |
---

## 1. 打包 NSIS

```bash
cd C:\Users\70700\Documents\deepseek-harness\default-workspace\desk
npm run desktop:build
```

预期产物：

```
src-tauri/target/release/bundle/nsis/AgentDesk_0.4.0_x64-setup.exe
```

### 配置要点（`src-tauri/tauri.conf.json`）

```json
"bundle": {
  "targets": ["nsis"],
  "resources": {
    "../scripts/acp-bridge.mjs": "scripts/acp-bridge.mjs",
    "../skills": "skills"
  },
  "windows": {
    "nsis": {
      "installMode": "currentUser",
      "languages": ["SimpChinese", "English"],
      "displayLanguageSelector": false,
      "installerIcon": "icons/icon.ico",
      "compression": "lzma"
    }
  }
}
```

| 决定 | 为什么 |
|---|---|
| `installMode: currentUser` | 不触发 UAC，装到 `%LOCALAPPDATA%`，升级不需要管理员 |
| 打包 `skills/` | 诊断知识是文件，装完就能用 |
| 打包 `acp-bridge.mjs` | ACP 桥是 Node 脚本，随包分发 |
| 不打包引擎 | 引擎是**同一个 Rust 二进制内的线程**，不是 sidecar，天然随包走 |
| `lzma` | 11MB 的 exe 能压到 4.5MB 左右 |

---

## 2. 打包后必须成立的两个行为

这两条是「装了能用」和「装完白屏」的分界线，都已经实现。

### 2.1 窗口加载什么（`lib.rs::ui_target`）

```
AGENTDESK_UI_URL 有值        → 用它
5183 端口可连（dev）          → http://127.0.0.1:5183
否则                          → 内嵌 index.html（tauri.localhost）
```

### 2.2 内嵌 UI 怎么连到引擎（`lib/runtime.ts`）

这是最容易漏的一环：

| 运行方式 | 页面来源 | `/api` 怎么走 |
|---|---|---|
| 浏览器 dev | `http://127.0.0.1:5183` | Vite 代理 → 8021 |
| 打包后 | `http://tauri.localhost` | **没有代理**，必须写绝对地址 → `http://127.0.0.1:8021` |

所以 `lib/api.ts` 和 `lib/sse.ts` 都走 `apiUrl(path)`，在 Tauri 里自动加前缀。
引擎的 CORS 是放开的，跨源 SSE 也正常。

> 漏掉这条的表现就是：窗口起来了、界面画出来了，但右上角一直显示「引擎未连接」，
> 列表全是骨架屏。

### 2.3 数据放哪（`http.rs::workspace_dir`）

**这一条是打包安全的关键**：NSIS 卸载器执行 `RMDir /r $INSTDIR`，数据只要在安装目录里，
卸载就会连它一起删。

```
AGENTDESK_WORKSPACE 有值              → 用它
<exe>/portable.marker 存在             → <exe>/workspace      （便携版显式声明）
<exe>/workspace/agentdesk.db 存在      → 先迁移出去再使用       （老安装兼容）
否则                                   → %LOCALAPPDATA%\AgentDeskData\workspace
```

- 安装版：`%LOCALAPPDATA%\AgentDesk`（程序）与 `%LOCALAPPDATA%\AgentDeskData`（数据）**平级**，
  卸载只删前者。
- 「目录可写」不再作为「便携版」的判据：安装目录同样可写，靠猜会正好把数据放进雷区。
  便携版由 `portable.marker` 明确声明。
- 老版本把数据放在安装目录内的，首次启动会**逐个文件搬出去**（目标已存在也能搬）；
  若目标里已有库，则用目标、原样保留旧库并告警——绝不在两个库之间猜哪个才是真的。
- `AGENTDESK_DEBUG_WS=1` 打印每一跳的选择理由，排查数据目录问题先开它。

### 2.4 装完之后的样子

```
%LOCALAPPDATA%\
├─ AgentDesk\                      ← 安装目录，卸载会整个删掉
│  ├─ agentdesk.exe
│  ├─ uninstall.exe
│  ├─ scripts\acp-bridge.mjs
│  └─ skills\
└─ AgentDeskData\workspace\        ← 数据，卸载不受影响
   ├─ agentdesk.db                任务 / 事件 / 裁决 / 配置
   ├─ backups\                    每次 schema 升级前的快照
   ├─ logs\                       agentdesk.jsonl + watchdog.log
   ├─ chat\{inbox,outbox}\
   └─ sandbox\<jobId>\            agent 只能看到这里
```

引擎监听 `127.0.0.1:8021`，窗口通过它取数。
### 2.5 ACP 在安装版里的限制

引擎不依赖 Node；只有 **ACP 桥**需要。

| 环境 | 行为 |
|---|---|
| 有 Node + opencode | `opencode` 模式，真 agent 诊断 |
| 有 Node 没 opencode | 降级 `skill` 模式 |
| 没 Node | 降级 `skill` 模式（确定性诊断仍可用） |

装完打开「系统状态」能看到当前模式和找不到的路径，不会静默失败。

## 3. 数据升级：备份 → 迁移 → 校验 → 失败回滚

### 版本存在哪

`kv` 表 `schema.version`，缺省视为 `1`。当前目标版本是 `migrate::SCHEMA_VERSION = 2`。

### 启动流程

```
读 schema.version
   ├─ 等于目标 → 只做校验，不改数据
   ├─ 低于目标 → ① 备份 db + -wal + -shm
   │             ② 事务内逐条迁移
   │             ③ 校验
   │                ├─ 通过 → commit
   │                └─ 失败 → 回滚文件 + 报错退出
   └─ 高于目标 → 拒绝启动（降级安装不许碰新数据）
```

拒绝降级这条很重要：用 0.2 的二进制打开 0.3 的库，会让新字段被旧代码覆盖。

**备份为什么要连 `-wal` 一起拷**：WAL 模式下未 checkpoint 的数据在 `-wal` 里，
只拷 `.db` 会静默丢掉最近写入。

### 迁移步骤怎么写

```rust
// migrate.rs
pub const SCHEMA_VERSION: u32 = 2;

fn steps() -> Vec<Step> {
    vec![Step {
        to: 2,
        name: "backfill job.kind / visibility / messageCount",
        apply: |conn| { /* ... */ Ok(()) },
    }]
}
```

规则：

- **只追加，不改已发布步骤**。改了等于对老用户的数据执行了另一段逻辑。
- 步骤必须**幂等**（`CREATE INDEX IF NOT EXISTS`、按条件 UPDATE）。
- 步骤跑在事务里，返回 `Err` 就整体回滚。

### 校验规则

| 检查 | 级别 | 说明 |
|---|---|---|
| `jobs` / `rules` / `decisions` 的 JSON 能否解析 | **error** | 坏了会在 UI 里表现为缺行 |
| `events.data` 是否 `json_valid` | **error** | 事件流不能重放 |
| `pr-default` 兜底规则是否存在 | warning | 缺了会阻塞 agent |
| `kv.config` 是否合法 JSON | warning | 会回退到默认配置 |

**error 触发回滚，warning 只上报**——一个文案问题不该把用户的数据退回上一个版本。

### 手动操作

```bash
# 看状态：版本、备份列表、上次迁移做了什么、配置被修过什么
curl localhost:8021/api/schema

# 立刻校验
curl -X POST localhost:8021/api/schema/validate

# 危险操作前手动打点
curl -X POST localhost:8021/api/schema/backup
```

回滚（程序起不来时用）：

```bash
AgentDesk.exe --rollback
```

输出：

```
[agentdesk] workspace: C:\Users\…\AgentDesk\workspace
[agentdesk] 已从备份恢复: …\workspace\backups\v2-1796999475210
[agentdesk] 现有备份:
  v2-1796999475210 · 148 KB
  v1-1796999463721 · 128 KB
```

它恢复的是**最新**的一份备份。要恢复更早的，直接拷 `backups\<name>\agentdesk.db*` 覆盖过去。

### 配置的校验与修复

配置在 `kv.config`，字段随版本增加，所以启动时会过一遍 `Config::validate_and_repair`：

| 字段 | 修复规则 |
|---|---|
| `debounceMs` | 越界 → clamp 到 500..120000 |
| `chatPollMs` | 越界 → clamp 到 500..60000 |
| `resultVisibility` | 非 channel/private/restricted → 回退 `channel` |
| `commandPrefix` / `chatInbox` / `chatOutbox` | 空 → 回默认值 |
| `knowledgeMaxFiles` | 0 → 400 |
| `repos[]` | 空名或重名 → 移除 |

修复记录会写进系统日志，并通过 `/api/schema` 的 `configNotes` 暴露出来。

---

## 4. 已知限制

| 限制 | 影响 | 方向 |
|---|---|---|
| NSIS 安装器不签名 | SmartScreen 会警告 | 购买代码签名证书，配 `bundle.windows.certificateThumbprint` |
| 自动更新的**安装**未实现 | 检查能力已有（`/api/update/check`），安装需签名私钥 | 见 [updates.md](../updates.md) |
| ~~回滚只恢复最新备份~~ | 已实现 `--rollback-to <name>`，会列出可用备份 | — |
| ~~迁移无 dry-run~~ | 已实现 `--migrate-dry-run`，只列步骤不改数据 | — |
| 只有 Windows 打包目标 | macOS/Linux 未配置 | 加 `targets: ["dmg","deb"]` + 对应图标 |

### Defender 误报的处理记录（已解除）

第一次打包时卡在工具包下载：

```text
Downloading nsis_tauri_utils-v0.6.1.zip
failed to bundle project: `timeout: global`
```

直连 GitHub 超时；走 `ghproxy.net` 能下到 60KB，但 Windows Defender 立刻判为
「病毒或潜在垃圾软件」，复制和解压都被拦（无签名 NSIS 插件 DLL 的已知误报）。
次日重试时误报已解除，`nsis_tauri_utils.zip` 正常下载并校验通过，打包一次成功。

> 如果再遇到：不要让打包流程依赖这一步的手工干预，直接用缓存。
> `%LOCALAPPDATA%\tauri\NSIS-3.13` 已就位；只要 `nsis_tauri_utils.dll` 在
> `Plugins\x86-unicode\` 下，Tauri 会跳过下载。加排除项要管理员权限，属运维决定。

### 静默安装必须带 `/D=`

**实测坑**：`setup.exe /S` 退出码 0，但**什么也没装**（不报错、不建目录）。
必须显式给目录：

```powershell
# 能装
Start-Process .\AgentDesk_0.4.0_x64-setup.exe -ArgumentList '/S', '/D=C:\path\to\install'

# 装不上（静默失败，退出码仍是 0）
.\AgentDesk_0.4.0_x64-setup.exe /S
```

批量化部署时务必用 `/D=`，并且**校验目标目录里出现 `agentdesk.exe`**，
不要只看退出码。
---

## 5. 升级路径建议

```
0.3 → 0.4
  ├─ 装包前：curl -X POST /api/schema/backup
  ├─ 安装器直接覆盖（currentUser 不需要卸载）
  ├─ 首次启动：自动备份 → 迁移 → 校验
  └─ 若起不来：AgentDesk.exe --rollback
```

安装器不会动 `%LOCALAPPDATA%\AgentDesk\workspace`，所以**覆盖安装不丢数据**；
卸载默认只删程序目录，用户数据保留。







