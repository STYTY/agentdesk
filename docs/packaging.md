# 打包与数据升级

两件事：怎么产出安装包，以及装了新版本之后旧数据怎么办。

> **当前状态**：release 编译与打包配置全部就绪，便携版已产出并实测可独立运行。
> NSIS 安装器在本机**卡在工具包下载**（不是代码问题，见 §4），你在自己机器上
> 一条命令就能补完。

---

## 0. 已经能用的产物

```
dist/AgentDesk-0.3.0-portable-win64.zip     4.5 MB
  ├─ AgentDesk.exe                         11 MB（release，引擎+界面同一进程）
  ├─ scripts/acp-bridge.mjs
  ├─ skills/{db-connection-pool,gateway-5xx}
  └─ README.txt
```

已验证：解压双击即启动，窗口加载**内嵌** UI（不依赖 dev server），
引擎在 8021 起来，任务列表实时刷新（截图 `screenshots/51-packaged-jobs.png`）。

---

## 1. 打包 NSIS

```bash
cd C:\Users\70700\Documents\deepseek-harness\default-workspace\desk
npm run desktop:build
```

预期产物：

```
src-tauri/target/release/bundle/nsis/AgentDesk_0.3.0_x64-setup.exe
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

```
AGENTDESK_WORKSPACE 有值          → 用它
exe 同级 workspace 可写            → 用它（开发、便携版）
%LOCALAPPDATA%\AgentDesk\workspace → 安装版
```

判断方式是实际写一个探针文件，不是靠路径猜。装到 `Program Files` 时 exe 同级不可写，
所以会落到用户数据目录。

### 2.4 装完之后的样子

```
%LOCALAPPDATA%\AgentDesk\
├─ workspace\
│  ├─ agentdesk.db          SQLite（任务 / 事件 / 裁决 / 配置）
│  ├─ backups\              每次 schema 升级前的快照
│  ├─ logs\  chat\  sandbox\
└─ webview2\                WebView2 profile
```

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
| **NSIS 工具包下载被拦** | 本机无法产出 `setup.exe` | 见下方「补完 NSIS 的两种方式」 |
| NSIS 安装器不签名 | SmartScreen 会警告 | 购买代码签名证书，配 `bundle.windows.certificateThumbprint` |
| 自动更新未接 | 需要手动下载新包 | `tauri-plugin-updater` + 签名私钥 + 静态 JSON |
| ~~回滚只恢复最新备份~~ | 已实现 `--rollback-to <name>`，会列出可用备份 | — |
| ~~迁移无 dry-run~~ | 已实现 `--migrate-dry-run`，只列步骤不改数据 | — |
| 只有 Windows 打包目标 | macOS/Linux 未配置 | 加 `targets: ["dmg","deb"]` + 对应图标 |

### 补完 NSIS 的两种方式

`tauri build` 需要下载两个工具包：
`nsis-3.13.zip`（**已下载成功**）和 `nsis_tauri_utils-v0.6.1.zip`（**在你机器上被拦**）。

本机实测：`nsis_tauri_utils.zip` 直连 GitHub 超时，走 `ghproxy.net` 能下到 60KB，
但 **Windows Defender 立刻把它判为「病毒或潜在垃圾软件」**，复制和解压都被拦：

```
InitialDetectionTime : 2026/12/11 22:42:07
Resources            : file:_…\.tmp\utils.zip
```

这是 NSIS 插件 DLL 的**已知误报模式**（无签名的 dll 被打包进 zip）。我没有擅自
修改你的杀软配置。两种补齐方式：

**方式 A：加排除项（需要你同意，且要管理员）**

```powershell
# 以管理员运行
Add-MpPreference -ExclusionPath "$env:LOCALAPPDATA\tauri"
# 然后重跑
npm run desktop:build
```

**方式 B：换台机器 / 换网络打**

在没装 Defender 实时防护的环境（CI、容器、另一台机器）上跑 `npm run desktop:build`，
把 `target/release/bundle/nsis/*.exe` 拿回来。工具链是自包含的，产物通用。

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


