# AgentDesk Gateway 0.1 · 本地文本网关

独立 Rust 服务与 ACP stdio 桥接器。单机、单一信任域、单访问令牌。默认只监听 127.0.0.1，只有离线 Mock，不会主动请求外部服务。示例 UI 的“模型网关”是静态设计样例，实际连接通过本目录的 TOML 和 AgentDesk 模式选择器管理。

## 快速验证

在仓库 gateway 目录执行，Windows PowerShell 示例。源码构建使用 Rust stable、Cargo.lock 和系统 C/C++ 工具链，测试环境为 Rust 1.97.1。使用已编译的 Windows 包时将 $gw 指向解压目录中的 agentdesk-gateway.exe，跳过 cargo 命令。

```powershell
cargo test --locked
cargo build --release --locked
$gw = (Resolve-Path .\target\release\agentdesk-gateway.exe).Path
$env:GATEWAY_CLIENT_TOKEN = [Guid]::NewGuid().ToString('N')
$env:AGENTDESK_GATEWAY_EXE = $gw
$env:AGENTDESK_GATEWAY_MODEL = 'diagnosis-fast'
$env:AGENTDESK_GATEWAY_PORT = '8317'
$env:AGENTDESK_GATEWAY_POLICY = 'local'
& $gw doctor gateway.toml
$service = Start-Process -FilePath $gw -ArgumentList 'serve','gateway.toml' -PassThru -WindowStyle Hidden
$headers = @{ Authorization = "Bearer $env:GATEWAY_CLIENT_TOKEN" }
$base = 'http://127.0.0.1:8317'
Invoke-RestMethod "$base/v1/models" -Headers $headers
$body = @{model='diagnosis-fast';messages=@(@{role='user';content='hello'})} | ConvertTo-Json -Depth 5
Invoke-RestMethod "$base/v1/chat/completions" -Method Post -Headers $headers -Body $body -ContentType 'application/json'
```

doctor 只验证配置、引用、启用渠道的环境凭据与进程路径，不代表已经连通模型。上例应返回含 [Gateway Mock] 的文字。服务端与客户端需使用同一个随机令牌，令牌至少 16 字节。只在本机受控会话中使用，不要把真实令牌写入仓库、配置、命令参数或截图。

### 接入桌面端

从同一 PowerShell 环境运行本次构建的桌面程序。不要在已运行的旧程序上直接验证，旧进程不会继承新环境变量。

```powershell
Start-Process -FilePath (Resolve-Path ..\src-tauri\target\release\agentdesk.exe)
```

在系统页面的 Agent 后端选择 Gateway，或通过配置页保存 gateway 模式。系统页开关只切换当前引擎，需持久化时用配置页。程序路径和令牌存在只代表已配置。若已有 AGENTDESK_ACP_CMD，Gateway 模式优先使用独立路径，不拼接命令字符串。其他模式保持原行为。

提交一条带脱敏日志附件的诊断，检查任务事件中的 AgentDesk Gateway 会话与文本。无附件的知识查询仍遵循已有业务分支。Mock 仅演示连通性；正式报告中的 Agent 假设仍要求输出最后一行合法 JSON，含 hypothesis 和有效 evidence 序号。服务不可用时保留本地规则结果。完成后切回 skill，确认没有运行中请求再停止自己启动的服务。

```powershell
if (-not $service.HasExited) { Stop-Process -Id $service.Id }
Remove-Item Env:GATEWAY_CLIENT_TOKEN
```

## 接入一个真实渠道

1. 复制 gateway.toml 为 local.toml，把 examples/channels.toml 中目标渠道和路由附在末尾。两份样例均不含真实密钥。local.toml 已忽略。
2. 按正式服务控制台填写 base_url、上游部署名和环境变量引用，设置 enabled=true。base_url 保留租户和版本前缀。默认不使用系统代理、不跟随重定向。仅环回端点允许 HTTP 或无认证。自定义固定头限非敏感 X- 前缀；认证支持 bearer 或指定 X- 头。
3. 服务端 server.max_data_policy、客户端 data_policy 和渠道 trust 分别控制出站范围。默认 local，可选 intranet 或 external，客户端不能提高服务端上限。内网标记由管理员核实，不能替代防火墙。外部 Agent 即使在本地运行，也要核实下游流向。未获准前不得外发实际数据。
4. 执行 doctor local.toml，再用 serve local.toml 启动。桌面进程的 AGENTDESK_GATEWAY_MODEL 选路由别名，AGENTDESK_GATEWAY_POLICY 设置获准的范围。只提供网关令牌给桌面客户端，上游密钥应独立配置在服务进程环境。
5. custom-http 只接受单轮非流式文本。设 AGENTDESK_GATEWAY_STREAM=0 可从桌面桥接到该类渠道。映射支持 $.model、$.session_id、$.request_id、$.input.last_user_text 及点分对象字段，示例见 examples。无任意脚本执行。
6. 对外部 ACP 使用已审核的绝对程序路径、独立参数数组，按现场实际设置 trust，保留 environment_mode=allowlist。每请求一个子进程及临时目录，拒绝权限申请，不传 MCP。此约束不提供操作系统级沙箱，不能运行不可信程序。

## HTTP 契约

所有接口需要 Authorization Bearer 令牌。拒绝含 Origin 的浏览器请求。管理和调用共用本地令牌，不能将此版暴露给外部用户。

| 方法与路径 | 行为 |
|---|---|
| GET /v1/models | 已启用且在服务端策略范围内的路由别名 |
| POST /v1/chat/completions | 文本消息，stream 可选，返回 JSON 或 SSE；响应头 x-run-id |
| POST /admin/routes/explain | 与 chat 相同的请求体，返回静态合规目标顺序，不调用上游，不保证实时有配额 |
| GET /admin/health | 进程状态、活动请求数、每渠道可用并发、最近成功耗时、熔断状态；非主动健康探测 |
| POST /api/runs/{id}/cancel | 幂等通知本地运行取消，已结束时 active=false。上游是否终止或仍计费取决于提供商 |

请求接受 model、messages、stream、max_tokens、session_id 和 data_policy。仅支持字符串内容，允许首条 system、user 和 assistant，末条必须为 user。session_id 只用于单目标映射，不存储历史。调用方负责传完整历史。不支持的字段会拒绝，工具调用不可用。流内错误输出 error 对象并关闭，不发送成功结束标志。缺少用量时为 null。非流式模式完成前没有响应头，客户端可通过断开请求取消。

路由 priority 按 targets 顺序，latency 按最近成功调用总耗时排序，冷启动按配置顺序。限制全局并发、排队容量和渠道并发，满载可尝试下一合规目标。只有建立连接失败、429、503 且无会话绑定的普通推理请求可自动切换。已输出文本的失败不重试，不把 Mock 当作真实服务的后备。连续三次计入的传输故障打开渠道熔断 30 秒。配置改动需重启。

## 回放与交付边界

```powershell
cargo fmt --check
cargo test --locked
cargo build --release --locked
python -X utf8 tests/smoke.py target/release/agentdesk-gateway.exe
python -X utf8 tests/smoke.py target/release/agentdesk-gateway.exe ../src-tauri/target/release/agentdesk.exe
```

Python 仅用于标准库模拟测试。第二条 smoke 命令需要同一仓库构建的桌面程序，使用独立目录和动态端口，验证附件诊断、ACP、HTTP、证据序号和报告。测试使用本地伪服务，无真实云端请求。

已实现 OpenAI Chat、Responses、Anthropic Messages、Ollama、custom-http 文本出站、外部 ACP stdio 和单次文本 ACP 入站。Gemini 等提供 OpenAI 兼容端点时可按模板另测。没有完成原生 Gemini/云身份、MCP 和 SKILL 执行循环、会话恢复、多租户、独立管理凭据、计费、热更新、长稳压测或完整管理控制台。不能将 mock 通过当作真实供应商验收。设计目标见 [Gateway 方案](../docs/gateway-design.md)。
