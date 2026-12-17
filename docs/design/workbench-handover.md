# AgentDesk 工作台 · 交接文档（2026-12-17）

> **先看状态**：本次交付是**已实测可运行的工作台实现 + 仍明确列出的未竟项**，不是四项需求全部 100% 关闭的最终验收。下面把完成证据、未竟缺口、运行/复跑方式、回退路径和文件范围一次写清，接任者无需翻聊天记录。

## 1. 基线与交付对象

- 仓库：`C:\Users\70700\Documents\ChatGPT\agentdesk`
- 远端：`origin` = `https://github.com/STYTY/agentdesk.git`；分支 `main`
- 起始基线：`e95971d`（`feat: add evidence-based diagnosis reviews, gated skill and knowledge releases and rollback`）
- 本轮工作树起始已有 54 条用户的未提交修改/删除；**本次提交只暂存工作台相关文件，不混入这些既有改动**（见 §9）。
- 设计文档目录 `docs/design/` 本身在起始时未被跟踪；其中 `gpui-*.md/png` 不是本工作台交付，不纳入本次提交。
- 所有测试/截图使用合成或隔离工作区数据；未使用真实现场日志/密钥；验证用进程均已停止。

## 2. 实现范围（已完成）

### 2.1 工作台壳与路由
- `/workbench` 为默认首页；左侧 84px 六入口 rail：工作台、聊天诊断、Agent 对话、主动诊断、查询与问询、知识管理。
- 聊天诊断保留原 13 个子模块二级导航，直接复用现有 `apps/ui` 页面与真实 `/api/jobs` 数据；原路由全部保留。
- 新页面全部 `React.lazy` 懒加载；深/浅主题沿用现有 tokens。
- 旧侧栏 `Sidebar.tsx` 保留但不再挂载；`WorkbenchSidebar.tsx` 为新壳。

### 2.2 命令中心
- 命令栏（Ctrl+K、Enter 首候选、Esc 清空、数字 1–5 快捷）；自然语言意图候选只预填/跳转，不自动发送/建单。
- 5 个模块卡片、快捷问题、真实 `/api/jobs` 最近任务、今日待办展开、今日快捷。
- **统一问题单注册表面板**：读取后端 `/api/workbench/cases`（经 Provider 同步）显示 AD-* 与 `↔ JOB-*` 关联、状态、来源，点击进 `/ask?q=<id>`。

### 2.3 Agent 对话
- 三栏：会话列表/新建、消息流+输入区、诊断上下文与能力开关。
- **自动真实诊断**：发送诊断类消息时自动上传本次会话真实 File 对象（`/api/manual/file`）→ 以 `clientCaseId` 调用 `/api/manual` 创建真实 JOB（`JOB-*`）→ 自动关联消息、候选/本地问题单；无需手工点按钮。种子/已有诊断卡保留手动「提交真实诊断」。
- **真实实时状态**：`RealJobStatus` 用 `useJobStream(jobId, 1500)` = REST 快照 + SSE 事件尾流（共享 `subscribeJobStream`，按 seq 合并）；运行中显示 `进度 N% · 流事件 N（SSE 实时）`、取消按钮；**有真实 verdict 后隐藏本地合成摘要/步骤/引用/置信度**，改显「真实引擎诊断结论」+真实 verdict；真实依据看真实任务详情。
- **软超时**：运行超过 30s 显示 `已超过 30s（保留本地草稿，可取消或查看真实任务）`（未用慢任务 E2E 验证，见 §5）。
- **本地问题单 ↔ 真实 JOB 关联**：`AD-2418 ↔ JOB-2402`；真实提交成功后自动写入后端问题单注册表并把状态/verdict 同步回本地 case（`realJobId`、`status`、`hypothesis`、`confidence`）；`AD-*` 与 `JOB-*` 的显式绑定后端保证唯一。
- 真实提交后 `RealJobStatus` 轮询/SSE 结果持久化到消息字段 `realState/realVerdict/realSeverity`。
- **仅本地/合成仍存在**：只读问答（如“七类日志如何解析”）仍是本地合成答案；真实自动流程只覆盖诊断分支；真实 token 级流式未实现。

### 2.4 主动诊断
- 三栏：计划、候选队列、候选详情；新建巡检（名称必填校验）、启停、候选 Tab；确认成单（继承候选 `realJobId`）、忽略/重开/静默、带入预填。
- **手动试跑**：新增 pending 候选后立即调用真实 `/api/manual` 建立真实 JOB，并绑定候选 `realJobId`（详情可打开真实任务）。
- **应用进程内定时调度**（R37）：`Routine` 有 `intervalSecs`（默认 3600）与 `nextRunAt`；`WorkbenchProvider` 每 3s 检查到期且启用的计划，推进 nextRunAt/last/hits+1，创建 `巡检自动：<计划名>` 候选，调用真实 `/api/manual` 执行并绑定真实 JOB。计划/候选通过 `/api/workbench/state` 持久化。
- **仍不是 Rust/OS 后台调度**：定时器只在桌面应用打开且前端加载时运行；窗口隐藏/系统休眠/WebView 后台节流未保证；候选“证据/检测器”仍为固定模板 + 本地合成，没有真实日志/设备扫描器；无 interval 可视化编辑。

### 2.5 查询与问询
- 三栏：范围/仓库过滤/最近查询、结构化答案、已引用/未引用来源面板；来源弹窗、引用/反馈、带入 Agent 只预填。
- 每次查询并行真实调用 `/api/knowledge/search?q=&limit=5` 与 `/api/jobs?q=`；真实 citations（source=`docs` → 知识，其他 source → 代码仓来源 + repo 标记）与真实历史任务（JOB 编号、状态、verdict 摘要）并入已引用来源；失败透明提示。
- 真实 `/api/jobs?q=` 是整串子串匹配（非分词）；本地预置解释层仍在，代码仓/历史/知识真实来源已验证。

### 2.6 知识管理（Vditor 4.0.1）
- 仅导入 + 只读查看：文档列表/搜索/移除，Vditor 只读预览与源码只读；无审核/编辑/版本/发布。
- 导入 `.md/.markdown` UTF-8，单篇 ≤512KB、约 ≤1.25MB 总量、单次 ≤10 个；副本保存到工作区 `workbench/knowledge/<id>.json`（临时文件+rename），不触碰原文件；示例文档在新工作区自动入文件；旧 state.knowledgeDocs 首次迁移到文件。
- **安全**：`sanitizePreviewHtml` 通过 `Vditor.preview` 的 `transform` 在 HTML 插入前清理 script/iframe/object/embed/form/link/meta/base、on*/srcdoc、javascript:/vbscript:/data:text/html 链接、http(s) 远程媒体 src/srcset、style url()/expression()；提交后再做一次后置 `sanitizePreview` 纵深防御。E2E 安全样例验证无脚本执行、无 iframe/远程图片 DOM、无 `javascript:` 链接、无 `https://example.com/tracker.png` 请求。
- Vditor 资源本地化到 `apps/ui/public/vditor/dist/{js,images}`（lute、i18n、icons、highlight.js、katex、mermaid、images，约 9.8MB）；`hljs.enable=false`、`cdn:'/vditor'`。命令中心不加载 Vditor（探针确认）。

### 2.7 持久化 / 后端 / 安全配置
- `GET/POST /api/workbench/state`：SQLite `kv` key `workbench.state.v1`；仅 `agent` 对象 + `cases/routines/candidates/knowledgeDocs` 数组，规范化 JSON 上限 1,500,000 bytes，缺/坏形状 400；新工作区返回 `state:null`。
- `GET/POST /api/workbench/knowledge`，`DELETE /api/workbench/knowledge/{id}`：文件级知识副本；id 白名单防路径穿越；文件名/扩展名/UTF-8/大小校验。
- `GET/POST /api/workbench/cases`：问题单注册表存 SQLite `kv` key `workbench.cases.v1`（≤500 条/512KB）；id/title 校验；`realJobId` 必须 `JOB-*` 且唯一（冲突 409）；自动 `updatedAt`。`/api/manual` 支持 `clientCaseId`，真实 JOB 创建同请求即注册/关联 canonical case。
- Rust SQLite 测试 90 项通过（详见 §4），含状态坏形状/超限、知识文件导入/列表/删除/路径/UTF-8、问题单唯一 realJobId/持久化、`clientCaseId` 自动注册、**跨工作区隔离**（state/cases/knowledge）。
- Tauri CSP 已配置（`src-tauri/tauri.conf.json app.security.csp`）：

```text
default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval';
style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:;
font-src 'self' data:; media-src 'self' data: blob:;
connect-src 'self' http://127.0.0.1:8021 ipc: http://ipc.localhost;
worker-src 'self' blob:; frame-src 'none'; object-src 'none';
base-uri 'self'; form-action 'none'
```

- `apps/ui/vite.config.ts` 的 `preview.headers` 设置同一 CSP 供浏览器 E2E；dev HMR 不受限。
- 仍保留 `'unsafe-inline'`（主题内联脚本 + React/Vditor style）和 `'wasm-unsafe-eval'`；这是已知宽松点。

## 3. 架构与关键文件

```
apps/ui/src/
  App.tsx                          WorkbenchProvider 包裹路由
  app/routes.tsx                   新增 5 个 lazy 路由（/workbench,/agent,/proactive,/ask,/knowledge-docs）
  app/pages.tsx                    原页面 manifest 原样复用
  components/layout/AppShell.tsx   WorkbenchSidebar + Suspense
  components/layout/WorkbenchSidebar.tsx
  features/workbench/
    WorkbenchPage.tsx              命令中心 + 统一问题单注册表面板
    AgentChatPage.tsx              自动真实诊断/SSE/进度/取消/真实结论接管
    ProactivePage.tsx              计划/候选/试跑/自动调度展示
    AskPage.tsx                    真实知识/代码/历史来源合并
    KnowledgeDocsPage.tsx          导入/只读/Vditor/前后置安全清洗
  features/job-detail/useJobStream.ts  pollMs 可选参数（默认 5000）
  lib/api.ts                       新增 workbench state/knowledge/cases/manual helpers
  store/workbench.tsx              Provider：状态持久化、cases 注册表同步、知识文件、巡检调度
  styles/workbench.css             新页面样式
apps/ui/public/vditor/dist/...     Vditor 本地运行时资源（约 9.8MB）
apps/ui/public/favicon.ico
src-tauri/src/engine/http.rs       workbench 后端 API + tests hooks
src-tauri/tests/engine.rs          Rust 契约/安全/隔离测试（90 项总）
scripts/workbench-e2e.mjs          27 项 Chromium 预览 E2E（自动配置 test repo）
scripts/workbench-inspection-e2e.mjs 主动诊断调度 focused E2E
scripts/workbench-webview2-e2e.mjs 真实 WebView2 CDP focused E2E
scripts/workbench-perf.mjs         headless 性能探针（非 W 验收）
docs/design/workbench-*.md,html,css  设计/测试/里程碑文档
```

## 4. 验证证据（均为实际执行）

| 检查 | 命令/环境 | 结果 |
|---|---|---|
| 仓库检查 | `npm run check`（R40） | exit 0；Rust 全量 **90 passed / 0 failed**（R28 时 89 + R40 隔离测试） |
| 站点回放 | `node scripts/site.mjs verify`（R31，改动后） | **验收通过 27 项** |
| 既有 UI 审计 | `scripts/verify-ui.mjs`（R31） | **PASS**（evolution/rollback/evaluation/manual/upload/review/search/skill/MCP/settings/chat/notify/import） |
| 工作台主 E2E | `node scripts/workbench-e2e.mjs`（R38，全新工作区 + 带 CSP preview + release 引擎） | **27/27 PASS**（含真实知识/代码/历史来源、注册表、AD↔JOB、真实附件自动诊断、XSS/远程媒体清洗、无外部请求） |
| 真实 WebView2 核心 E2E | `scripts/workbench-webview2-e2e.mjs`（R39；便携隔离 final exe + `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222` + Playwright CDP） | **PASS**：命令中心/引擎正常；Agent 自动真实诊断 `AD-2419↔JOB-2401·完成·真实结论`；打包 CSP 下真实 API 可调用；知识管理 Vditor 正常 |
| 巡检调度 focused E2E | `scripts/workbench-inspection-e2e.mjs`（R37，R1 改 2s 到期） | **PASS**：自动候选 `巡检自动：启动超时巡检` ↔ 真实 `JOB-2401`；hits 12→13、nextRunAt 未来 |
| 真实 WebView2 冒烟 | R30（CUA）R28 exe | PASS：命令中心 + 知识 Vditor；CSP 未阻断核心 UI |
| 引擎合成压测 | `python scripts/bench-site.py --jobs 10000 --rounds 100`（R14） | `pageP95Ms 71.72, searchMs 197.0`（非 W 矩阵/非前端） |
| Headless UI 探针 | `node scripts/workbench-perf.mjs`（R19） | 冷启动命令中心 177ms；Vditor 301ms；命令中心不加载 Vditor；JS heap 4.5→17.6MiB（单次，非验收） |
| 最终桌面构建 | `npm run desktop:build`（R39 时点，含 R29–R38 UI） | 成功；NSIS `src-tauri/target/release/bundle/nsis/AgentDesk_0.5.0_x64-setup.exe` = 7,449,412 bytes（约 7.10MiB）；此后仅新增测试/文档，无产品代码改动（R40 只增 Rust 测试） |

**注意**：R39 之后 R40 只新增 Rust 测试未重打 NSIS；当前源构建 final 包与 R39 包功能等价（测试文件不进 exe）。若再改产品代码需重新 `desktop:build`。

## 5. 未竟项 / 已知限制（不能标为已完成）

1. **Agent 取消按钮点击 / 30s 软超时未实测**：R35/R36 两次用 `AGENTDESK_ACP_CMD + SLOW_CANCEL_TEST` 慢夹具失败（引擎任务立即完成，未进入慢任务）；按钮出现/进度/SSE 已由 R34/R38 实测，但“点击后真实任务 canceled”和软超时提示可见性无证据。需要先查清 ACP fixture 注入或用可控慢任务替身。
2. **Agent 只读问答仍是本地合成回答**；真实自动流程只覆盖诊断分支。真实 token 级流式未实现（当前是任务级 SSE 事件流 + REST 快照）。
3. **主动诊断调度不是 Rust/OS 后台**：`WorkbenchProvider` 前端 `setInterval(3s)` 仅在应用打开时运行；无真实设备/日志扫描器，候选证据/检测器仍是模板/合成；无 interval UI 编辑入口。
4. **统一 ID/问题单模型仅部分收口**：后端有 `workbench.cases.v1` 注册表 + 唯一 `realJobId` + 真实提交同请求自动注册；但记录 id 仍是本地 `AD-*`（非真实 JOB id 为 canonical），真实任务仍存 `jobs` 表、问题单存 `workbench.cases.v1`（两套表 + 同步，不是单一事务/单一模型）；Ask/Command Center 用 Provider 内存 cases，非实时注册表查询；未提交的种子 case 仍是本地演示，与真实结论仍可能并存（真实 verdict 卡片内容已隐藏合成层）。
5. **完整安全验收未做**：R40 只验证跨工作区隔离（state/cases/knowledge）；未覆盖受限来源/私密 JOB/写操作权限/UI 显隐矩阵；CSP 保留 `'unsafe-inline'`/`'wasm-unsafe-eval'`；WebView2 只做了 R39 核心路径 E2E，不是 27 项全量。
6. **W01–W09 正式性能验收未做**：仅 R14 引擎 HTTP 基线、R19 单次 headless 探针；无多轮预算、事件窗口化、GB 日志、资源生命周期优化。
7. **CUA 审批**：R30 后一次对 final exe 的 CUA getApp 返回 `APP_ACCESS_TIMED_OUT`；按规则未重试；R39 改用 WebView2 remote debugging CDP 替代成功。后续若需 CUA 交互，需用户重新授权。
8. 原仓库大量既有未提交用户改动未处理（未纳入本次提交，见 §9）。

## 6. 运行 / 构建 / 复跑

前提：Node ≥20.19（实测 v24.22.1）、Rust/Tauri 工具链、Python 3.13（仅 bench）、Google Chrome 路径默认 `C:/Program Files/Google/Chrome/Application/chrome.exe`；临时 Playwright Core 装在 `%TEMP%\ad-e2e-tools\node_modules\playwright-core`（不在仓库依赖）。

```powershell
# 在仓库根
npm install                      # 已有 node_modules 时通常无需
npm run dev                      # Vite dev: http://127.0.0.1:5183（不含 preview CSP 头）
npm run check                    # verify:lock + typecheck + Rust 全量（90 tests）
npm run build --workspace ui     # 生产构建（Vite）
npm run desktop:build            # Tauri release + NSIS
node scripts/site.mjs verify     # 27 项独立临时工作区回放
$env:PLAYWRIGHT_CORE="$env:TEMP\ad-e2e-tools\node_modules\playwright-core"
$env:AGENTDESK_EXE="C:\Users\70700\Documents\ChatGPT\agentdesk\src-tauri\target\release\agentdesk.exe"
node scripts/verify-ui.mjs       # 既有 UI 审计（dev + 独立引擎）
```

主 E2E 复跑（Terminal A 引擎、Terminal B preview）：
```powershell
# A: 全新隔离工作区启动 release 引擎，例如：
$ws=Join-Path $env:TEMP ("ad-wb-"+[guid]::NewGuid().ToString('N').Substring(0,8)); New-Item -ItemType Directory "$ws\logs" -Force | Out-Null
Copy-Item profiles\default\profile.json "$ws\profile.json"
$env:AGENTDESK_WORKSPACE=$ws; $env:AGENTDESK_SKILLS_DIR=(Join-Path (Get-Location) 'skills'); & .\src-tauri\target\release\agentdesk.exe --headless
# B:
npm run preview --workspace ui -- --host 127.0.0.1 --strictPort
# C: 先配置 agentMode=skill/historyMode=off/triageMode=off + POST /api/chat/demo，再：
$env:PLAYWRIGHT_CORE=...; node scripts/workbench-e2e.mjs
```
- E2E 脚本会自动 POST `/api/config` 设置测试代码仓 `workbench-ui → apps/ui/src/store`（Ask 代码来源断言用）；工作区必须全新，否则旧状态/旧 `realJobId` 会污染测试。
- 巡检调度专项：全新工作区 + preview，`node scripts/workbench-inspection-e2e.mjs`（脚本会读取 state、把 R1 设为 2s 到期）。
- WebView2 专项：把 release exe 复制到临时目录 + `portable.marker` + `skills`；设 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=9222 --remote-allow-origins=*'` 启动；用 CDP 跑 `node scripts/workbench-webview2-e2e.mjs`（注意该脚本会调用 `http://127.0.0.1:8021/api/config`）。结束后 Stop-Process 并删除临时目录。

## 7. 数据与回退

- 不改现有 Rust `jobs` 等表结构/迁移；新增数据只在 kv `workbench.state.v1`、`workbench.cases.v1` 和目录 `workbench/knowledge/`；旧数据仍可读。
- 回退 UI：`git revert <本次 commit>`（或回到 `e95971d`）即可移除工作台路由/壳/新页面；`apps/ui/public/vditor` 与 `package.json` 的 vditor 依赖需一起回退。
- 回退 CSP：`src-tauri/tauri.conf.json` 的 `app.security.csp` 恢复 `null`、`vite.config.ts` 移除 `WORKBENCH_CSP`/`preview.headers`（注意：这降低安全性，不建议作为生产回退，除非诊断 CSP 冲突并已评估）。
- 回退数据：工作区 `workbench/knowledge` 删除即可移除导入副本（原文件从未被改动）；`kv` 中 workbench.* 可清空让 UI 回到种子数据。
- 正常回退前先关闭定向定时器/应用（当前调度器在应用进程内，关闭应用即停止）。
- 不自动删除原文件/不迁移已有 jobs；未做不可逆删除。

## 8. 建议后续顺序

1. 取消点击/软超时补可控慢任务 E2E；只读问答决定接真实检索/模型。
2. 巡检调度下沉 Rust/tokio，真实设备/日志扫描器或明确标注检测器边界；interval UI。
3. 统一 ID 深水区：真实 JOB 作为 canonical（或明确 AD 为唯一问题单 id + JOB 为外部执行幂等键），前端实时查询注册表，消除两套存储/同步；真实 verdict 完全替代合成草稿。
4. 完整安全验收（权限矩阵、WebView2 27 项/越权/跨区/敏感数据脱敏）；W01–W09 正式性能。
5. 全部通过后补/更新交接与发布说明、重新打 final NSIS、推远端 `main`。

## 9. 本次提交范围（严格 selective staging）

纳入本次提交（工作台相关）：
- `apps/ui/index.html`, `apps/ui/package.json`, `apps/ui/vite.config.ts`, `apps/ui/src/App.tsx`, `apps/ui/src/app/routes.tsx`, `apps/ui/src/components/layout/AppShell.tsx`, `apps/ui/src/components/layout/WorkbenchSidebar.tsx`, `apps/ui/src/features/workbench/`, `apps/ui/src/features/job-detail/useJobStream.ts`, `apps/ui/src/lib/api.ts`, `apps/ui/src/store/workbench.tsx`, `apps/ui/src/styles/index.css`, `apps/ui/src/styles/workbench.css`, `apps/ui/public/`（Vditor 运行时 + favicon）
- `package-lock.json`（vditor 依赖）
- `src-tauri/src/engine/http.rs`, `src-tauri/tauri.conf.json`, `src-tauri/tests/engine.rs`
- `scripts/workbench-e2e.mjs`, `scripts/workbench-inspection-e2e.mjs`, `scripts/workbench-perf.mjs`, `scripts/workbench-webview2-e2e.mjs`
- 工作台设计/测试/交接文档：`docs/design/workbench-*.md/html/css`、`docs/design/README.md`、`docs/design/screenshots/impl-workbench-*.png`、`docs/design/screenshots/wb-B-*.png`、`docs/design/screenshots/wb-A-inbox.png` 等同批工作台图（不含 `gpui-*`）
- 注：`docs/README.md` 被用户基线已有修改并含我们加的工作台链接；为避免混入用户其他文档改动，本次是否纳入见提交 `git show --stat`。如未纳入，工作台交付文档仍位于 `docs/design/`。

**明确不纳入**（用户既有改动/其他工作）：
- `README.md`, `START-HERE.md`, `docs/README.md`（若未纳入）, `docs/acceptance.md`, `docs/acp-findings.md`, 其余 `docs/` 既有删除/修改、`docs/archive/`、`docs/engineering/`、`docs/integration/`、`docs/diagrams/diagnosis-cycle.*`、`docs/design/gpui-plan.md`、`gpui-*.png`
- `src-tauri/src/engine/history.rs`、`src-tauri/src/engine/snapshot.rs`、`eval/README.md`、`examples/**`、`docs/**` 非本工作台；这些是起始已有用户改动/其他未跟踪文件，保留在工作树不提交。

## 10. 提交、远端与最终包

- **实现提交**：`6361943`（`feat(workbench): add command-center workbench with real-engine integrations`），60 个 selective staged 文件（13,504 insertions），未包含用户既有未提交改动。已在 2026-12-17 推送到 `origin/main`（`e95971d..6361943 main -> main`，push exit 0，本地 `main` 已跟踪 `origin/main`）。本交接文档及里程碑的最后记录更新在随后一个 docs 提交中同步远端。
- 推送环境注意：本机系统代理在 `127.0.0.1:7890`（git 默认未读取系统代理），首次直连失败；使用 `git -c http.proxy=http://127.0.0.1:7890 -c https.proxy=http://127.0.0.1:7890 push -u origin main` 成功。后续推送可用同样参数（如代理仍在运行）。
- 最终 NSIS 安装包（本地，不提交到 git）：`src-tauri/target/release/bundle/nsis/AgentDesk_0.5.0_x64-setup.exe`，R39 构建 **7,449,412 bytes**。
- 最新实拍截图（Chromium 27 项 E2E 时点 R38）在 `docs/design/screenshots/impl-workbench-*.png`，另导出到 `C:\Users\70700\Downloads\AgentDesk工作台-当前界面实测-2026-12-17\`（含 `实测说明.md` 与 WebView2 截图）。
- 里程碑完整证据历史：`docs/design/workbench-implementation-milestones.md`（M0–M3、R1–R41、S*）。
