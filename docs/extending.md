# 怎么扩展

每个扩展点都只改**一处**。下面是具体操作，按「加什么」组织。

---

## 后端（Rust）

### 加一个聊天源

真实聊天工具接入就走这里。

```rust
// src/engine/source.rs
pub struct MyCliSource { /* 进程句柄、游标等 */ }

impl ChatSource for MyCliSource {
    fn name(&self) -> &'static str { "my-cli" }

    fn poll(&self, ctx: &SourceCtx) -> Vec<ChatMessage> {
        // 跑 CLI、解析输出、返回消息；不要在这里做去重
        vec![]
    }
}
```

然后在 `Engine::poll_chat_sources` 里按 `config.chat_source` 选中它。
**去重和游标由引擎统一负责**（`db.claim_key` + `SourceCursor`），源不需要关心。

约定：

| 谁负责 | 什么 |
|---|---|
| source | 把外部消息变成一个 `ChatMessage` |
| engine | `(channel, messageId)` 幂等、游标推进、落库、规则匹配 |

已实现：`FolderSource`（监视 `workspace/chat/inbox/*.json`，处理后移到 `processed/`）。
它是**所有适配器的参考实现**——真实 CLI 接入通常就是「跑命令 → 每行 JSON → 写进 inbox」。

### 加一个结果回写通道

```rust
// src/engine/sink.rs
pub struct FeishuSink { pub webhook: String }

impl ChatSink for FeishuSink {
    fn name(&self) -> &'static str { "feishu" }
    fn deliver(&self, d: &Delivery) -> Result<(), String> { /* ... */ }
}
```

在 `deliver_all` 里注册。`Delivery.text` 已经包含 `@提问者`，直接发。

已实现：`OutboxSink`（写 JSON 文件）、`WebhookSink`（curl POST，失败只记日志不影响任务）。

### 加一个诊断 skill

**不用写代码**。在 `skills/` 下建目录：

```markdown
---
name: 消息堆积诊断
matches: 堆积, lag, 消费延迟
---
## steps
- consumer-lag | 消费滞后 | high | 分区 {1} 落后 {2} 条 | partition=(\d+).*lag=(\d+)
- rebalance-storm | 频繁 rebalance | critical | 组内发生 {1} 次重平衡 | rebalance.*?(\d+) times
## prompt
先确认是消费能力不足还是分区倾斜，再看 rebalance 频率。
```

`POST /api/skills/reload` 热生效。规则是纯正则，同输入同输出。

### 加一个策略规则

改 `policy.rs::seed_rules`（或直接 `POST /api/policy/rules/:id/toggle` 调现有规则）。

裁决必须落在三值之内：`allow` / `deny` / `deny_redirect`。**不要加第四种**——
`session/request_permission` 是阻塞调用，任何「等一等」的语义都会把 agent 挂住。

### 加一个 HTTP 接口

```rust
// src/engine/http.rs
async fn my_handler(State(e): State<Arc<Engine>>) -> ApiResult<Json<Value>> {
    if not_found { return Err(AppError::not_found("...")) }
    Ok(Json(json!({ "ok": true })))
}
```
挂到 `router()`。错误统一走 `AppError`，响应体固定为 `{ error, code }`。

---

## 前端（React）

### 加一个页面

**一个文件**：`src/app/pages.tsx` 的数组加一项。

```tsx
{
  id: 'audit',
  path: '/audit',
  label: '审计日志',
  icon: 'file',
  group: '观测',
  Component: AuditPage,
  nav: true,
  badge: (ctx) => ctx.blockedCount,   // 可选
}
```

路由和侧栏都从这份清单派生。**不要再改 `routes.tsx` 或 `Sidebar.tsx`。**

`nav: false` 用于详情页这类不下沉到侧栏的路由。

### 加一个流式事件卡片

1. `src/lib/types.ts` 的 `JobEvent` 联合类型加一个分支
2. `src/components/domain/stream/registry.tsx` 里注册渲染器

```tsx
registerStreamRenderer('my_event', (ev) => {
  if (ev.type !== 'my_event') return null;
  return <MyCard data={ev.payload} />;
});
```

`EventStream.tsx` 是纯循环，永远不需要改。
组件放 `components/domain/`，自定义样式放 `styles/stream.css`。

### 加一个通用组件

`components/ui/` 放无业务语义的原语（Button/Badge/Card/Switch/Chips/Icon…）。
业务组件放 `components/domain/`，且**不取数**——数据只从 `features/*/use*.ts` 进。

### 调整主题

`styles/tokens.css` 里加变量，两个主题各一份。组件只读语义变量，不写死颜色。

---

## 三条不变量

1. **禁止组件内 fetch**。取数只在 `features/*/use*.ts`，`lib/api.ts` 是唯一网络出口。
2. **`policy_decision` 是裁决的唯一数据源**。前端不许自己推断「这条命令应该被允许」。
3. **幂等键是 `(channel, messageId)`**。任何新的消息入口都必须经过 `Engine::ingest`，否则重复投递会重复消耗 agent 轮次。

---

## 目录职责速查

```
src-tauri/src/engine/
├─ mod.rs        Engine：状态、任务生命周期、事件总线（唯一可变状态持有者）
├─ config.rs     类型化配置（替代早先的裸 JSON）
├─ error.rs      AppError / ApiResult，统一错误响应
├─ source.rs     ChatSource trait + FolderSource
├─ sink.rs       ChatSink trait + OutboxSink / WebhookSink
├─ policy.rs     never-ask 裁决（纯函数，必然返回）
├─ rules.rs      触发规则 + dry-run
├─ skills.rs     SKILL.md 解析 + 正则分析
├─ acp.rs        ACP 客户端（JSON-RPC over stdio）
├─ db.rs         SQLite（JSON 文档 + 索引列）
└─ http.rs       axum 路由与 handler

apps/ui/src/
├─ app/          pages.tsx（页面清单）+ routes.tsx（派生）
├─ components/
│  ├─ ui/        设计系统原语
│  ├─ layout/    标题栏 / 侧栏 / 状态栏 / AppShell
│  └─ domain/    业务组件 + stream/registry.tsx
├─ features/     每页一个目录，自带 use*.ts
├─ lib/          types / api / sse / format / notify
└─ styles/       tokens / base / components / pages / stream
```
