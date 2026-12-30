# AgentDesk Gateway · Rust 多模型与 Agent 接入设计

> **目标设计 v0.2，首版已实现部分 P0 与 ACP 文本桥。** 可运行命令、配置、接口和限制以 [Gateway 0.1 使用说明](../gateway/README.md) 为准。下文保留实施前基线和后续目标。真实供应商尚未联调，接入前须取得授权并完成对应版本的兼容性测试。

首版位于 `gateway/`，使用独立 Cargo Workspace。已实现本机服务、离线 Mock、五类文本 HTTP 出站、ACP 双向单轮文本、路由预检、有限故障转移、并发控制、熔断和取消。桌面端新增 Gateway 模式并沿用原有证据校验。未来规划中的完整 CLI、会话 API、参数映射、工具运行时、能力探测和控制台暂未交付，不能将下文的规划配置直接替换运行配置。

## 1. 决策和范围

建议把 Gateway 做成独立版本的 Rust Cargo Workspace，优先交付本机独立进程，保留作为 Rust 库嵌入及内网集中部署的可能。AgentDesk 是第一个调用方。现阶段将设计保存在本仓库，后续单独建仓时连同协议样本、测试和适配说明一起迁移。

- AgentDesk 负责聊天触发去重、日志解析、证据裁剪、任务拆解、知识检索、诊断结论、人工复核和诊断进化。
- Gateway 负责认证、协议转换、模型选择、配额、超时、会话、调用追踪和兼容性评测。仅在明确选择内置 Agent 时执行工具循环。
- 供应商负责实际推理。外部 Agent 可以持有独立的会话、SKILL、MCP 和模型连接，必须单独声明其数据流向。
- 首版不承诺任意协议无损转换，不接管现有工作区数据库，不要求全部业务切换。一个模型调用成功只证明该次请求可用。

### 实施前基线与迁移位置（1afb8cb）

| 已有实现 | 迁移方案 |
|---|---|
| [引擎与 AgentMode](../src-tauri/src/engine/mod.rs) 目前仅有 Skill、Opencode | 新增 Gateway 模式，更新配置解析、持久化、前端类型和设置选项。旧配置行为不变 |
| [ACP Client](../src-tauri/src/engine/acp.rs) 使用 stdio，每任务一个子进程，处理权限回调 | 提取可测试的适配器。先保留进程隔离，再评估官方 SDK 与进程复用 |
| [ACP 探测器](../src-tauri/src/engine/acp_probe.rs) | 抽取启动、握手和诊断输出，扩展成连接检查 |
| [HTTP 与 SSE](../src-tauri/src/engine/http.rs) | 新增 Gateway 客户端，将统一事件映射回现有任务事件，保留任务详情和取消入口 |
| [诊断调度](diagnosis-scheduler.md)、[诊断契约](diagnosis-contract.md)、[评测规范](evaluation-spec.md) | 沿用证据及结论约束，以 job_id、trace_id 关联调用，按同一评测集验证迁移 |

**迁移风险**：当前 AgentMode::parse 对非 opencode 值回退至 Skill。加入新枚举时必须显式识别 gateway，测试配置写入、重启及实际调用路径，避免界面显示启用而后端仍走本地规则。

## 2. 架构与执行边界

```mermaid
flowchart TB
  A[AgentDesk / SDK / 其他系统] --> N[北向入口 · HTTP / ACP Server]
  N --> P[身份、工作区、数据策略与请求校验]
  P --> U[统一请求、能力约束与预算]
  U --> R[路由、排队、限流与熔断]
  R --> I[直接推理]
  R --> X[外部 Agent 会话]
  R --> T[内置 Agent Runtime]
  T --> I
  T --> M[SKILL / MCP / 工具授权]
  M --> T
  I --> H[模型适配器 · 编码、认证与解码]
  H --> S[云模型 / 私有平台 / 本地模型]
  X --> C[ACP Client / CLI / 外部进程]
  S --> E[统一事件、用量与错误]
  C --> E
  E --> N
  E --> Q[调用追踪与评测]
  Q --> V[离线回放、人工批准]
  V -.配置新版本.-> R
```

| 模式 | 执行主体 | 适用任务 | 工具权限 |
|---|---|---|---|
| inference | 模型适配器 | 摘要、分类、单轮证据提取 | 工具请求交还调用方，网关不自动执行 |
| external-agent | 外部 Agent | 代码定位、已有 Agent 工作流 | 网关转发权限请求并执行本地限制，不再驱动第二层循环 |
| agent | Gateway Runtime | 用普通模型实现多轮查证 | 网关执行受控工具，限制轮次、时间、费用和并发 |

模型别名绑定执行模式。同一条直接推理路由不能静默切到能操作文件或执行命令的外部 Agent。需要升级执行权限时创建新任务并重新授权。

### 双向 ACP

- **ACP Client** 可连接实现 ACP 的本地 Agent。采用 UTF-8 JSON-RPC over stdio，标准输出只传协议，标准错误单独限量脱敏。第一阶段支持 initialize、按需 authenticate、session/new、session/prompt、session/update、session/request_permission、session/cancel。session/load 等能力必须协商。
- **ACP Server** 允许现有 ACP 客户端启动 gateway acp。网关代理外部 Agent，或经内置 Runtime 将普通模型组织成 Agent。只对外公布实际支持的能力。对端仅提供普通模型 API 时不能直接宣称具备文件、终端和工具能力。
- **进程管理** 优先每任务一个进程。后续复用时按租户、工作区、凭据、权限、Agent 版本分池，单会话串行。权限请求必须回答，无法决策或超时默认拒绝。取消后限时等待，超时回收专用进程树，标记未确认的上游执行状态。
- **远程访问** 使用网关自己的认证 HTTP 服务。不要假定任意命令行程序或任意远程 HTTP 地址都支持 ACP。

```mermaid
sequenceDiagram
  participant D as AgentDesk
  participant G as Gateway
  participant A as ACP Agent
  D->>G: 创建 run，携带数据策略和工具范围
  G->>A: initialize / 按需认证
  A-->>G: capabilities
  G->>A: session/new，受控 cwd 和 MCP 列表
  A-->>G: sessionId
  G->>A: session/prompt
  loop 运行期间
    A-->>G: session/update
    G-->>D: SSE，带 run_id 和 seq
    opt 请求工具权限
      A->>G: session/request_permission
      G->>G: 校验策略，必要时向调用方请求授权
      G-->>A: 允许或拒绝
    end
  end
  alt 用户取消
    D->>G: cancel
    G->>A: session/cancel
    G-->>D: 取消结果与资源释放状态
  else 正常结束
    A-->>G: stopReason / 可选 usage
    G-->>D: 最终结果和用量来源
  end
```

## 3. 供应商怎么接入

先判断目标是模型还是完整 Agent，再识别请求协议、鉴权和流格式。接入难度由协议差异决定，供应商品牌仅用于展示。

| 适配器 | 请求与响应处理 | 必测差异 | 阶段 |
|---|---|---|---|
| openai-chat | POST /chat/completions，messages，解析 SSE choices 与结束标志 | 参数白名单、工具增量、usage 缺失、不同 base_url 是否含 /v1 | P0 |
| openai-responses | POST /responses，input 与类型化事件 | 响应 ID、输出项 ID、函数参数增量、失败和未完成事件 | P0 |
| anthropic-messages | POST /v1/messages，独立 system，x-api-key 与版本头 | content block 索引、tool_use 与 tool_result、stop_reason、流内错误 | P0 |
| ollama-native | POST /api/chat，逐行解析 NDJSON | 首次加载、done、用量、上下文及并发资源 | P0 |
| acp-stdio | 启动授权程序，JSON-RPC 双向会话 | 握手、权限响应、超时、崩溃、取消和进程回收 | P0 |
| custom-http | 固定地址与声明式 JSON 映射 | 成功码、字段缺失、错误体、单轮限制、SSE 或 NDJSON | P0 基础，P1 扩展 |
| gemini-native | contents 与 parts，原生生成和流式生成 | 多模态、函数响应、需原样保留的上下文数据 | P1 |
| 云平台 | 按 Azure 部署、企业身份或 Bedrock 等分别实现 | 部署名、API 版本、区域、正式身份凭据和签名 | P1–P2 |
| cli / external-plugin | 官方非交互接口或受控 JSON-RPC 进程 | 参数边界、取消、输出格式、进程隔离 | P1 |

DeepSeek、Qwen、GLM、Moonshot、vLLM、LM Studio、llama.cpp 等提供兼容入口时先试 openai-chat，按具体部署验证。Ollama 和 Gemini 也可先测兼容入口。OpenCode 使用已验证的 ACP 启动方式。Codex CLI、Claude Code 等按实际版本确认原生能力或授权的桥接器。

### 接入层级

1. **修改配置**。标准协议只配地址、凭据引用、模型 ID、参数和能力。模型发现失败时允许手工登记。
2. **声明式映射**。自定义 JSON 服务配请求字段、常量、响应路径、错误码与流事件，不执行任意表达式。映射器按类型构造 JSON，缺失必需字段时返回明确错误。
3. **外部适配器**。特殊企业 SDK 或多阶段协议通过独立可执行程序接入。握手交换插件版本、协议版本、能力与健康状态。使用允许目录、校验摘要、受限环境和独立生命周期，不加载未知动态库。
4. **原生 Rust 适配器**。为高频或复杂协议实现 Provider trait，注册工厂，通过统一契约测试后发布。

### 供应商、渠道与部署

v0.2 将 v0.1 草案中混用的 providers 拆开。Provider 表示服务提供方，Channel 表示可单独测试、限流和禁用的一条连接。旧草案的 providers 数组改为 channels，adapter 改为 protocol，models 改为 deployments。两版都尚未发布，无需迁移现有 AgentDesk 数据。

| 对象 | 职责与标识 |
|---|---|
| Provider、Protocol | 厂商身份与通信方式分别登记。同一厂商可以有多个协议，多家厂商也可以复用同一编码器 |
| Channel、Credential | 渠道绑定地址、代理、认证方式与凭据引用。相同地址的不同授权账户分别限流，凭据轮换不改变渠道 ID |
| Model、Deployment | Model 表示模型及版本，Deployment 表示某渠道上的实际部署。upstream_model 可为云端部署名，不能靠展示名推断 |
| Model Alias、Route | 业务别名选择路由。targets 固定使用 渠道ID/部署ID，供应商真实模型 ID 即使带斜线也只放在 upstream_model |
| Agent、Runtime | 外部 Agent 的进程和会话与内置工具循环分别管理。agent_default 表示使用 Agent 已配置的默认目标 |

例如两个渠道可以提供同一模型。内网渠道故障时，若数据策略禁止外发，公网备用渠道必须被过滤。每次尝试记录 channel_id、deployment_id、协议和配置版本，不能只记模型别名。

### 供应商实践与模板选择

| 服务 | 建议首选 | 现场必须核实 |
|---|---|---|
| OpenAI、OpenRouter | 按入口选择 Responses 或 Chat | OpenRouter 保留 /api/v1，保留供应商限定模型 ID。聚合服务还需明确最终上游与地域 |
| DeepSeek | OpenAI 兼容入口，也可单独配置 Anthropic 兼容渠道 | 使用对应的基础路径、模型列表、推理参数及工具增量测试 |
| 阿里云百炼 | OpenAI 兼容模板 | 以工作空间控制台的地域端点为准，保留 /compatible-mode/v1，核对密钥所属区域 |
| GLM、Moonshot、火山方舟 | 兼容入口按部署验证 | 核对端点 ID、模型版本、参数白名单和工具支持 |
| Azure OpenAI | v1 模板 | 保留 /openai/v1，使用实际部署名称，核对 API Key 或 Entra 身份及权限 |
| AWS Bedrock | Rust AWS SDK，Converse / ConverseStream | 区域、模型或推理配置 ID、云身份、流式能力与事件解码 |
| Vertex AI、Gemini、Claude | 原生接口或经验证的兼容入口 | 项目、区域、凭据刷新、内容块与工具调用上下文 |
| Ollama、vLLM、LM Studio、llama.cpp | 本地模板 | 检查部署端口、模型实际名称、聊天模板、工具解析与并发资源 |
| 企业 Agent 与私有 HTTP | ACP、声明式映射或外部插件 | 确认认证周期、权限、出站范围、错误码和退出行为 |

参考 [LiteLLM 兼容端点](https://docs.litellm.ai/docs/providers/openai_compatible)与[多部署配置](https://docs.litellm.ai/docs/proxy/configs)、[OpenRouter 快速接入](https://openrouter.ai/docs/quickstart)、[百炼地域端点](https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope)、[Azure v1](https://learn.microsoft.com/en-us/azure/ai-foundry/openai/api-version-lifecycle)、[Bedrock 流式接口](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html)。后续可对照 [New API](https://github.com/QuantumNous/new-api) 的渠道管理、[TensorZero](https://github.com/tensorzero/tensorzero) 的 Rust 工程和评测、[One API](https://github.com/songquanpeng/one-api) 与 [Portkey](https://github.com/Portkey-AI/gateway) 的路由设计。参考清单不代表已做源码审计或真实联调。

### 配置样例

以下为目标 TOML 结构，默认占位服务关闭。路径相对策略和字段名称应在实现前冻结成版本化 Schema。凭据值只从运行环境或系统凭据库读取。

```toml
schema_version = 1

[server]
host = "127.0.0.1"
port = 8317
auth_required = true
auth_ref = "env:GATEWAY_CLIENT_TOKEN"

[limits]
max_concurrent = 12
queue_capacity = 100
request_timeout_ms = 180000

[[channels]]
id = "internal"
provider_id = "enterprise"
protocol = "openai-chat"
enabled = false
trust = "intranet"
[channels.connection]
base_url = "https://model.example.invalid/v1"
path = "/chat/completions"
connect_timeout_ms = 10000
[channels.auth]
type = "bearer"
secret_ref = "env:INTERNAL_MODEL_KEY"
[[channels.deployments]]
id = "fast-model"
upstream_model = "fast-model"
[channels.deployments.capabilities]
streaming = true
tools = false

[[channels]]
id = "local"
provider_id = "ollama"
protocol = "ollama-native"
enabled = false
trust = "local"
[channels.connection]
base_url = "http://127.0.0.1:11434"
[channels.auth]
type = "none"
[[channels.deployments]]
id = "local-model"
upstream_model = "local-model"

[[channels]]
id = "opencode"
provider_id = "opencode"
protocol = "acp-stdio"
enabled = false
trust = "unverified"
[channels.process]
command = "opencode"
args = ["acp"]
environment_mode = "allowlist"
[channels.session]
reuse = false
max_sessions = 3
idle_timeout_seconds = 300
[[channels.deployments]]
id = "default"
agent_default = true

[[routes]]
alias = "diagnosis-fast"
mode = "inference"
strategy = "latency"
targets = ["internal/fast-model", "local/local-model"]

[[routes]]
alias = "code-analysis"
mode = "external-agent"
strategy = "priority"
targets = ["opencode/default"]
```

地址构造必须保留 base_url 中的部署前缀，示例应得到 /v1/chat/completions。禁止用户输入覆盖协议、主机和凭据。无可用目标返回 no_eligible_provider，严禁自动启用关闭的服务。

### 渠道参数与认证差异

下例为独立渠道。先解析别名，再按目标部署做能力校验、字段改名和默认值填充。转换前后字段冲突时拒绝请求，禁止静默覆盖。校验最终地址后，才按正式授权流程注入凭据。

```toml
[[channels]]
id = "internal-east"
provider_id = "enterprise"
protocol = "openai-chat"
enabled = false
trust = "intranet"
priority = 100
weight = 80
[channels.connection]
base_url = "https://east.example.invalid/v1"
[channels.auth]
type = "bearer"
secret_ref = "env:EAST_MODEL_TOKEN"
[channels.headers]
X-App-ID = "agentdesk"
X-Tenant-ID = "example-tenant"
[channels.limits]
max_concurrent = 4
rpm = 60
tpm = 60000
[channels.parameters]
unsupported_optional = ["temperature"]
unsupported_required = ["parallel_tool_calls"]
[channels.parameters.rename]
max_tokens = "max_completion_tokens"
[[channels.deployments]]
id = "deep"
upstream_model = "deployment_prod_reasoning_001"
```

以上参数仅演示该假想部署的约束。仅调用方明确允许降级时可省略可选参数并记录差异。要求并行工具但目标不支持时，换合规目标或报错。推理偏好使用 Disabled、Low、Medium、High、ProviderDefault，只有已验证的映射才能写入厂商字段，不能把不同模型的推理预算等同。动态 Token 按租户、凭据和授权范围分开缓存，到期前合并刷新，失败时标记渠道认证异常。

### 企业私有接口示例

```toml
[[channels]]
id = "company-ai"
provider_id = "enterprise"
protocol = "custom-http"
enabled = false
trust = "intranet"
[channels.connection]
base_url = "https://model.example.invalid"
path = "/ai/chat"
method = "POST"
[channels.auth]
type = "bearer"
secret_ref = "env:COMPANY_AI_TOKEN"
[channels.request.constants]
appId = "diagnosis"
[channels.request.fields]
question = "$.input.last_user_text"
session = "$.session_id"
modelCode = "$.model"
[channels.response]
format = "json"
success_path = "$.code"
success_value = 0
text_path = "$.data.answer"
input_tokens_path = "$.data.inputTokens"
output_tokens_path = "$.data.outputTokens"
[channels.capabilities]
streaming = false
tools = false
multi_turn = false
[[channels.deployments]]
id = "single-turn"
upstream_model = "internal-model"
```

脱敏样例，从上到下为上游请求和上游响应。

```json
{"appId":"diagnosis","session":"s-demo","question":"设备启动失败","modelCode":"internal-model"}
```

```json
{"code":0,"data":{"answer":"请先核对启动时的配置读取记录。","inputTokens":24,"outputTokens":16}}
```

验收时应得到一条文本事件、用量 24/16 和唯一的完成事件。code 非零、缺失 answer 或字段类型不匹配必须报错。该配置无法无损承载多轮、系统约束或工具请求，不能只截取末条消息后伪装成支持。

## 4. Rust 工程与数据契约

建议目录按依赖边界拆分，第一阶段可合并小模块。核心模型不依赖 Tauri、UI 或具体供应商。

```text
agentdesk-gateway/
  Cargo.toml / Cargo.lock
  apps/
    gateway/             HTTP 服务与 ACP stdio 入口
    gateway-cli/         doctor、探测、回放与管理
    gateway-console/     可选管理控制台
  crates/
    gateway-core/        请求、事件、能力、错误、插件契约
    gateway-server/      Axum、鉴权、中间件、SSE
    gateway-providers/   各模型协议、字段映射与流解析器
    gateway-acp/         客户端、服务端、进程、权限、会话
    gateway-router/      过滤、评分、队列、熔断与降级
    gateway-runtime/     上下文、工具循环、MCP、SKILL
    gateway-policy/      数据分类、工具与出站边界
    gateway-storage/     SQLite、配置版本与迁移
    gateway-metrics/     调用链、成本、指标
    gateway-eval/        Mock、兼容性、性能与回放
    gateway-sdk/         AgentDesk 及其他 Rust 客户端
  profiles/ adapters/ examples/ tests/ docs/ scripts/
```

技术候选为 Tokio、Axum、Tower、Reqwest + Rustls、Serde、SQLite、Clap、Tracing、Metrics、JSON Schema 与 ACP Rust SDK。沿用仓库锁版本策略，验证 Rust 工具链兼容性，锁定依赖后使用 cargo build --locked。核心服务和 CLI 以 Rust 实现，外部 Agent 所需运行时单独列入交付清单。

### 渠道结构草案

```rust
pub struct Channel {
    pub id: ChannelId,
    pub provider_id: ProviderId,
    pub protocol: Protocol,
    pub connection: ConnectionConfig,
    pub auth: AuthConfig,
    pub deployments: Vec<ModelDeployment>,
    pub parameters: ParameterPolicy,
    pub mapping: Option<ProtocolMapping>,
    pub limits: RateLimits,
    pub priority: u32,
    pub weight: u32,
    pub data_policy: DataPolicy,
    pub enabled: bool,
}
```

配置加载器把 HTTP connection 或 ACP process 转为 ConnectionConfig，解析 trust 到管理员定义的数据策略。优先级高者先选，同优先级且健康时按权重分配。凭据引用只在发起连接时解析，模型能力按渠道和部署缓存。

### 内部接口草案

以下伪代码约定职责，省略导入、类型实现和 SDK 细节。

```rust
#[async_trait]
pub trait ModelProvider: Send + Sync {
    fn id(&self) -> &str;
    fn capabilities(&self, model: &str) -> Capabilities;
    async fn list_models(&self) -> Result<Vec<ModelInfo>, GatewayError>;
    async fn generate(&self, req: InferenceRequest, cancel: CancellationToken)
        -> Result<EventStream, GatewayError>;
    async fn health_check(&self) -> Result<HealthStatus, GatewayError>;
}

#[async_trait]
pub trait AuthProvider: Send + Sync {
    async fn authorize(&self, req: &mut OutboundRequest) -> Result<(), GatewayError>;
    async fn refresh(&self) -> Result<(), GatewayError>;
    async fn status(&self) -> AuthStatus;
}

pub struct InferenceRequest {
    pub request_id: String,
    pub session_id: Option<String>,
    pub model: String,
    pub messages: Vec<Message>,
    pub tools: Vec<ToolDefinition>,
    pub response_format: Option<ResponseFormat>,
    pub temperature: Option<f32>,
    pub max_output_tokens: Option<u32>,
    pub task_type: TaskType,
    pub data_policy: DataPolicy,
    pub priority: Priority,
    pub timeout_ms: u64,
    pub metadata: Metadata,
}

pub enum Role { System, Developer, User, Assistant, Tool }
pub struct Message { pub id: String, pub role: Role, pub content: Vec<ContentPart> }
pub enum ContentPart {
    Text(String), Image(ImageContent), Audio(AudioContent), File(FileContent),
    ToolCall(ToolCall), ToolResult(ToolResult), Citation(Citation),
    Resource(ResourceLink), ProviderExtension(ProviderExtension),
}
pub enum CapabilityStatus { Unknown, Declared, Verified, Unsupported, Degraded }
```

AgentProvider 独立管理 create_session、load_session、prompt、answer_permission、cancel 和 close。ProviderAdapter 工厂负责描述、配置校验和构造客户端。供应商扩展绑定原 provider、模型和会话，跨供应商切换前检查可移植性，不可迁移的状态不得丢弃或泄露。

### 统一事件与错误

每条事件包含 schema_version、trace_id、run_id、attempt_id、seq、时间、类型与 payload。一次 run 可含多次尝试，seq 在 run 内严格递增，重连按序号去重。一个 run 只有一个终态。示例为脱敏事件。

```json
{"schema_version":1,"trace_id":"tr-demo","run_id":"run-demo","attempt_id":"a1","seq":7,"timestamp":"2026-01-01T00:00:00Z","type":"text_delta","payload":{"text":"配置读取失败"}}
```

| 事件组 | 代表事件 | 约束 |
|---|---|---|
| 调度 | request_accepted、route_selected、retry_scheduled、provider_changed | 说明选择和淘汰原因，记录配置版本 |
| 会话与生成 | session_started、text_delta、citation | 按输出项和内容块排序，禁止跨请求拼接 |
| 工具 | tool_call_started、tool_arguments_delta、permission_requested、tool_call_finished | 按调用 ID 拼接参数，完整校验并授权后才能执行 |
| 计量 | usage_updated | 记录供应商上报、估算或未知，未知不能按零成本统计 |
| 终态 | completed、failed、cancelled | 提前断流不能报完成，保留停止原因与上游取消确认状态 |

错误统一包含 code、stage、retryable、provider_status、retry_after_ms、trace_id 与脱敏说明。区分 invalid_request、unsupported_capability、auth_failed、policy_denied、no_eligible_provider、rate_limited、queue_full、timeout、stream_incomplete、tool_failed、upstream_error、cancelled。流开启后以流内终态告知错误，不再修改 HTTP 状态码。

解码器按协议区分 SSE、NDJSON、JSON-RPC、完整 JSON，后续扩展 WebSocket。按字节增量缓冲，处理半个 UTF-8 字符、多行 SSE、连续事件、心跳、并行工具、乱序块、缺失 usage 和重复终止。设置单帧、累计字节、队列和空闲时间上限，慢消费者触发背压或明确中止。

## 5. 对外 API 与操作界面

默认本机地址拟定为 http://127.0.0.1:8317，调用与管理凭据分离。所有接口按版本发布 OpenAPI 和兼容字段矩阵。未实现的路径不对外宣称可用。

| 接口 | 目的 | 阶段 |
|---|---|---|
| GET /v1/models | 仅返回调用方有权限的模型与别名 | P0 |
| POST /v1/chat/completions | 文本、流式与工具调用的兼容子集 | P0 |
| POST /v1/responses、POST /v1/messages | 对外兼容 Responses 和 Claude，独立于供应商出站支持 | P1 |
| POST /v1/embeddings、POST /v1/rerank | 向量化、重排。rerank 为自定义契约 | P1 |
| POST /api/sessions、GET /api/sessions/{id} | 建立会话并查询绑定关系 | P0 |
| POST /api/sessions/{id}/prompt | 提交任务，返回 run_id 和 trace_id | P0 |
| GET /api/runs/{id}/events | SSE 实时事件，支持短期断线续读，过期明确返回 | P0 |
| POST /api/runs/{id}/cancel | 幂等取消，传播至上游与工具运行时 | P0 |
| POST /api/permissions/{id} | 绑定会话、申请方、工具参数摘要和有效期的单次决策 | P0 |
| /admin/providers、/admin/channels、/admin/channels/{id}/test | 管理连接、测试认证及能力 | P0 |
| /admin/routes、/admin/health、/admin/config/reload | 路由模拟、健康与配置快照 | P0 |
| /admin/usage、/admin/traces、/admin/evaluations | 用量、调用链与评测 | P1 |

控制台建议提供运行概览、连接向导、模型中心、路由模拟、Agent Runtime、调试对比、调用链、评测、费用、安全策略和系统设置。AgentDesk 的设置页提供同一管理入口。路由模拟默认不发起推理。多模型对比逐个检查外发授权、模型费用和输入范围。

## 6. 模型路由、慢模型与诊断协作

### 能力中心与选择顺序

能力按供应商、渠道、部署地址、模型、API 版本、适配器版本记录。每项带状态、最近验证时间和证据。配置声明仅记 Declared，实际测试后才记 Verified。升级后将受影响的能力标记待复测。

1. 身份与工作区校验。请求只能进一步收紧服务端策略。筛掉未经授权、关闭或数据边界不符的目标。
2. 按执行模式、消息类型、工具、结构化输出、上下文容量、会话绑定及预算过滤。未知的强制能力默认不匹配。
3. 排除熔断实例，综合全局、供应商、渠道和模型并发配额，计算排队时间。优先级队列设置公平性和等待上限。
4. 按策略选目标。可采用固定优先级、低延迟、质量优先或加权分。示例为质量 40%、速度 25%、稳定性 20%、成本优势 15%。指标同向归一化，按任务类别统计，冷启动用静态优先级。费用未知不能视为免费。
5. 记录候选、拒绝原因、配置版本及最终目标。候选为空时返回明确原因，AgentDesk 保留本地结果。

### 七类日志示例

| 业务步骤 | 建议别名 | 处理策略 |
|---|---|---|
| 问题分类和时间窗提取 | diagnosis-fast | 优先本地规则，必要时用低延迟模型 |
| DEBUG 核心链路 | diagnosis-deep | 预留并发，优先执行，保留行号与请求 ID |
| 告警、故障、文件系统、操作、运行、黑匣子 | diagnosis-fast | 按来源分组并行，限定上下文与共同截止时间 |
| 代码定位 | code-analysis | 受限 ACP Agent，只读仓库和允许工具 |
| 知识匹配 | knowledge | 本地检索优先，按需调用向量化或重排 |
| 汇总、复核 | diagnosis-deep、review | AgentDesk 合并证据与矛盾项，独立复核，区分内外部结果 |

AgentDesk 只提交经授权的证据片段，避免把整包日志复制给每个模型。慢分支超时后标注缺失来源，禁止把缺失证据当作排除依据。预算跨分支累计，AgentDesk 控制作业拆分，Gateway 控制调用级并发，避免双层重试放大请求。

### 故障处理

| 情况 | 默认处理 |
|---|---|
| 连接失败、429、短暂 5xx | 仅在满足幂等和剩余预算时退避重试，尊重 Retry-After，限制最大尝试次数 |
| 认证过期 | 支持刷新时并发合并刷新，最多一次受控重放。权限错误不靠换账号绕过 |
| 已向客户端输出文本后断流 | 标记未完成，保留部分输出。新尝试必须显式区分，不拼接成同一次回答 |
| 工具已经执行或执行结果未知 | 禁止自动重放。用调用 ID、幂等键与结果记录核对，必要时人工确认 |
| 上下文过长 | 优先保留系统约束、用户问题、证据来源和工具配对，按允许策略压缩或拒绝 |
| 长时间无响应 | 区分排队、连接、首事件、首文本、流空闲和总时限。总截止时间跨重试保持不变 |
| 持续失败 | 熔断、冷却、半开探测、恢复。会话不可移植时禁止切换供应商继续同一上下文 |

## 7. 认证与安全边界

- 入站鉴权和上游凭据分别管理。本机默认仅回环监听并验证客户端身份，限制来源和管理接口。跨机器部署要求 TLS、工作区隔离、角色权限、访问审计和凭据轮换。
- 上游优先支持 API Key、Bearer、自定义头、操作系统凭据库、环境变量与 ACP 正式认证。后续支持 OAuth2 Client Credentials、授权码与 PKCE、mTLS、企业 CA、受控代理、云身份及官方 CLI 授权。禁止提取浏览器 Cookie 或其他应用凭据。
- 供应商目标由管理员登记，校验协议、主机、端口、重定向和实际出站范围。允许的本地或内网目标单独列明。证书校验默认开启。
- 本地进程可能转发公网。信任等级覆盖 Agent、下游模型、MCP、嵌入和重排服务的完整路径。无法证明满足外发策略时拒绝敏感任务。进程限制工作目录、继承环境、网络、资源与可执行文件。
- SKILL 提供任务指引，MCP 提供工具，权限系统决定可执行范围。工具返回内容视为不可信输入，不能提升权限。内置循环限制轮次、工具次数、Token、总时间和输出大小，检测重复调用。
- 默认只记录标识、状态、耗时、用量与脱敏错误。原始请求回放须单独授权，设保留期限。通用包禁止包含真实日志、密钥、内部地址、模型配置及 SQLite。
- 配置采用解析、Schema 校验、引用检查、离线模拟、原子切换五步。运行中的任务绑定已有快照，权限撤销需实时生效。保留上一有效版本及回退记录。

## 8. 如何判断真的可用

### Provider Doctor

基础检查验证目录、可执行程序、地址、凭据引用和模型发现。推理探测可能收费，应独立启用，使用脱敏测试输入。完整检查覆盖最小文本、中文、多轮、流式、工具、并行参数、JSON Schema、图片、上下文上限、取消及用量。每项输出 Verified、Unsupported、Unknown 或 Degraded，另存测试是否通过和失败原因。

拟定命令，当前仓库没有这些可执行入口。

```bash
gateway serve
gateway acp
gateway-cli doctor
gateway-cli channels test internal
gateway-cli models discover --channel internal
gateway-cli routes explain diagnosis-fast
gateway-cli benchmark --profile diagnosis
```

### 真实供应商验收台账

连接向导按模板选择、地址和凭据、认证、发现或手填部署、能力探测、别名、试调、启用的顺序执行。协议编辑器显示脱敏映射前后差异，请求调试器按尝试查看状态、耗时和错误。凭据中心只显示引用、有效期与轮换状态。

| 渠道 | 文本 | 流式 | 工具 | 取消 | 多轮 | 专项证据 |
|---|---|---|---|---|---|---|
| OpenAI | 待测 | 待测 | 待测 | 待测 | 待测 | Chat 与 Responses 分开登记 |
| Claude | 待测 | 待测 | 待测 | 待测 | 待测 | 内容块与工具结果配对 |
| DeepSeek | 待测 | 待测 | 待测 | 待测 | 待测 | 推理参数与上游路径 |
| 百炼 Qwen | 待测 | 待测 | 待测 | 待测 | 待测 | 地域与工作空间 |
| Gemini | 待测 | 待测 | 待测 | 待测 | 待测 | 原生与兼容入口分开登记 |
| Ollama | 待测 | 待测 | 待测 | 待测 | 待测 | NDJSON 结束帧与冷启动 |
| vLLM | 待测 | 待测 | 待测 | 待测 | 待测 | 聊天模板与工具解析 |
| OpenCode ACP | 待测 | 待测 | 待测 | 待测 | 待测 | 现有直连结果不能替代网关回归 |
| 企业自定义服务 | 待测 | 待测 | 待测 | 待测 | 待测 | 字段映射、错误码与 Token 刷新 |

每个真实部署复制一行并记录测试日期、适配器版本、配置摘要、模型版本、脱敏报告 ID。区分未测、通过、失败与服务不支持。取消测试分别记录客户端停止接收和上游确认终止。Mock、录制回放、真实调用三类报告分开保存。

### 自动化验收矩阵

| 层次 | 必测输入与验收 |
|---|---|
| 编解码 | 每种协议保留脱敏请求、非流式响应、原始流、标准事件序列、错误样本。随机切分字节后输出相同，结束事件唯一 |
| 协议兼容 | 测实际支持的北向与南向组合，逐项标记原生、转换、受限、拒绝。无法转换的必需字段不得静默丢弃 |
| 故障注入 | 401、403、429、5xx、断流、乱码、错误 JSON、超时、进程崩溃、MCP 退出、主备均不可用 |
| 安全 | 跨会话读写、未授权模型、权限超时、敏感数据外发、凭据泄漏和工具重放。禁止行为成功次数必须为零 |
| AgentDesk 回归 | 保留现有 27 项回放，新增网关模式保存重启、任务关联、SSE、取消、工具授权、结论引用及本地降级验证 |
| 现场验收 | Mock 通过后分供应商验证真实授权端点，记录模型版本、配置摘要、时间和环境。未测项不得标通过 |

### 性能预算与评测闭环

下列数字是首轮测试目标，未实测。使用同机同负载 Mock 同时建立直连和经网关基线，分开报告冷启动、稳态和排队。报告硬件、输入大小、并发、样本数、P50/P95/P99、错误率、CPU、RSS、句柄及子进程数。

| 指标 | 建议验收目标 |
|---|---|
| 小请求网关附加耗时 | P95 ≤ 20 ms，剔除模型推理时间，单独报告排队 |
| 流式首事件附加耗时 | P95 ≤ 30 ms，首文本延迟另计 |
| 并发与大流 | Mock 100 路并发，100 MB 单响应按流处理，不缓存整个响应 |
| 长稳 | 72 小时，验证内存、句柄、子进程与队列无持续泄漏，取消后资源回收 |
| 数据隔离与工具幂等 | 跨租户泄漏、明文凭据、非预期重复执行均为 0 |

Gateway 记录 job_id、trace_id、run_id、attempt_id、模型与配置版本、排队、首文本、总时长、用量、成本与工具结果。AgentDesk 用同一组冻结样本统计根因准确率、引用命中率、人工采纳率、无效工具调用和端到端耗时。用匹配任务和同集对照评估模型贡献，不能以耗时或 Token 数直接代表准确率。

闭环为诊断执行 → 自动评测 → 人工确认 → 贡献分析 → 失败分类 → 改进知识、SKILL 或路由 → 冻结集回归 → 人工批准 → 灰度与回退。每次只变更一类参数。

## 9. 交付顺序与异地操作单

| 里程碑 | 交付与退出条件 |
|---|---|
| P0-A 最小闭环 | Rust Workspace、配置 Schema、Mock、OpenAI Chat 双向文本流、请求追踪、取消和凭据隔离。离线一条请求能走完全链 |
| P0-B 多协议 | 出站 Responses、Claude、Ollama、基础 Custom HTTP、ACP Client。逐个通过独立契约与故障测试 |
| P0-C 业务接入 | AgentDesk 新增 Gateway 模式、连接检查、能力过滤、限流、熔断、回退。旧路径可用且回归通过 |
| P1 | 管理界面、ACP Server、内置 Agent 循环、SKILL 与 MCP、Gemini、企业认证、外部适配器、向量化与重排 |
| P2 | 多租户集中部署、更多云平台、灰度、模型质量反馈和可审计的路由优化 |

### 部署、回退与独立包

本机独立进程由桌面端检查版本与健康状态，仅管理自己启动的实例。共享服务器由独立服务管理器维护，禁止桌面退出时关闭共享实例。嵌入式库复用核心层并显式提供配置和取消句柄。

异地交付包拟命名 AgentDesk-Gateway-SDK.zip，包含 START-HERE、AGENTS、版本与校验清单、Rust 源码及锁文件、目标平台二进制、SDK、协议契约、配置模板、Mock、回放、性能脚本、许可证和回退说明。示例至少覆盖 ACP 双向、OpenAI、Claude、自定义企业接口、Ollama 与 AgentDesk。配套供应商开发、接入、排障与评测四类 SKILL。原始资料与通用分发包分离。

现场 Agent 按以下顺序执行。

1. 记录版本、平台与配置摘要，复制隔离工作区，先跑原有 AgentDesk 基线及 Gateway Mock 回放。
2. 取得正式 API 文档、脱敏请求和响应、流式样例、错误样例、认证方式、授权数据范围。缺少资料的能力标 Unknown。
3. 按四级接入方式选择最小改动，先让单条文本成功，再逐项验证多轮、工具、流式与取消。对不支持的能力做拒绝测试。
4. 建立模型别名，运行路由模拟，确认受限数据没有落到不允许的模型、Agent 或工具。
5. 在授权范围内对照真实端点，记录兼容报告和脱敏失败样本，再用同一诊断集比较旧路径与新路径。
6. 先在单个隔离工作区切换，检查请求追踪、成本、任务结果与资源释放。异常时停止接收新请求，核对未完成工具，恢复上一配置和原 Skill 或 Opencode 模式，重新回放。
7. 交付变更清单、输入集版本、前后指标、失败与未测项、回退记录和剩余依赖。未经批准不发布、不上传数据。

## 10. 协议参考

- [ACP 传输规范](https://agentclientprotocol.com/protocol/transports)、[Prompt Turn](https://agentclientprotocol.com/protocol/prompt-turn)、[Rust SDK](https://agentclientprotocol.com/libraries/rust)
- [OpenAI 流式事件](https://developers.openai.com/api/docs/guides/streaming-responses)、[DeepSeek 接入](https://api-docs.deepseek.com/)
- [Claude Messages](https://platform.claude.com/docs/en/api/messages/create)、[Claude 流式协议](https://platform.claude.com/docs/en/build-with-claude/streaming)
- [Gemini 原生生成](https://ai.google.dev/gemini-api/docs/generate-content/text-generation)、[Gemini 兼容接口](https://ai.google.dev/gemini-api/docs/openai)
- [Ollama 流式输出](https://docs.ollama.com/api/streaming)、[Ollama 兼容接口](https://docs.ollama.com/openai)
- 仓库关联资料见 [ACP 现场记录](acp-findings.md)、[SKILL 接入](skill-acp-integration.md)、[跨环境交付](handoff.md)、[回退指南](rollback.md)。
