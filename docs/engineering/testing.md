# 测试与用例看护

本页保留早期测试分组和故障案例。当前用例规模、桌面构建与现场回放见[交付验收](../acceptance.md)。

```bash
npm run test          # cargo test
npm run check         # typecheck + test，提交前跑这个
```

无外部依赖：不需要数据库、不需要网络、不需要 agent、不绑定端口（API 测试用
`tower::oneshot` 直接驱动 router）。临时目录用 `std::env::temp_dir()` 现造。

---

## 1. 用例分区

| 分区 | 测什么 | 数量 |
|---|---|---|
| `never_ask` | 策略裁决：放行/拒绝/改道的边界 | 8 |
| `intake` | 消息→任务：幂等、聚合、触发、暂停 | 8 |
| `diagnosis` | SKILL 解析、分析、选择、文件事实 | 7 |
| `knowledge_path` | 分词、检索、配置健康 | 4 |
| `visibility` | 可见性判定、脱敏 | 5 |
| `data_safety` | 迁移、备份、回滚、降级拒绝、配置修复 | 6 |
| `operator` | 命令解析与执行 | 4 |
| `api` | HTTP 契约：信封、排序、404、兜底不可关 | 6 |

---

## 2. 这轮测试立刻抓出的 5 个真 bug

写完测试第一次跑，5 个红。全部是**产品缺陷，不是测试写错**。

### 2.1 破坏性命令被降级成「拒绝并改道」

```
rm -rf /var/lib/postgresql  →  期望 Deny，实际 DenyRedirect
```

`matches()` 里有一段「防注入」守卫：如果参数里出现 `rm -rf` / `drop table`，就判该
正则规则不匹配。本意是防止 `psql -c "select ...; drop table ..."` 被 SQL 只读规则放行，
但**守卫被套在了所有 cmd_regex 规则上**——包括 `pr-destructive` 自己。

结果：`rm -rf` 永远匹配不到破坏性规则，一路落到兜底 → `deny_redirect`。
硬拒绝变成了「换条路再试」，这等于把红线变成了建议。

**修法**：守卫只对 `verdict == Allow` 的规则生效。

### 2.2 前缀白名单把 `psql` 放行了

```
psql -c "select 1; drop table orders"  →  期望非 Allow，实际 Allow
```

白名单里有 `ps`，而 `cmd.starts_with("ps")` 对 `psql ...` 为真。同理 `cat` 会放行
`catastrophe`。

**修法**：前缀匹配后要求词边界（空白 / 结尾 / `-` / 引号）。

### 2.3 裁决耗时 5ms，超出「必须亚毫秒」的隐含要求

```
500 次裁决用了 2.76s
```

`evaluate` 每次调用都 `Regex::new(...)` 重新编译。它跑在
`session/request_permission` 的调用栈里，agent 在等这个返回值。

**修法**：`OnceLock<Mutex<HashMap>>` 缓存编译结果。修完 500 次 < 20ms。

### 2.4 API 有两种错误信封

```
GET /api/jobs/NOPE  →  { "error": "job not found" }      ← 没有 code
其它端点            →  { "error": "...", "code": "..." }
```

客户端想按失败类型分支时会踩空。

**修法**：`err()` 辅助函数统一补 `code`，与 `AppError` 对齐。

### 2.5 回滚不认识非 `agentdesk.db` 的库文件

```
备份目录里读写 a.db，回滚却写死 agentdesk.db
```

生产库里文件就叫 `agentdesk.db`，所以现场不会炸；但便携版/测试用别的名字时回滚会失败——
而这种代码只会在最需要它的时候被执行。

**修法**：回滚时扫描备份目录里唯一的 `*.db`，按原名找 sidecar。

> 另外把 `@AgentDesk status`（省略前缀）也接受为命令：用户就是这么打的。
> 但**未知的 `/foo` 不再被当作命令**——一个手滑不该把消息吃掉。

---

## 3. 测什么、为什么不测什么

### 重点测

| 风险 | 为什么值得测 |
|---|---|
| 策略裁决 | 一个错误的 `allow` 就是一次生产写操作 |
| 幂等键 | 重复投递 = 重复消耗 agent 轮次 = 重复烧钱 |
| 对话聚合 | 聚合错了要么漏诊断，要么把两件事混成一个任务 |
| 迁移/回滚 | 审计数据丢了没法补 |
| HTTP 信封 | 前端全部按这些形状写 |

### 故意不测

| 不测 | 原因 |
|---|---|
| ACP 真协议 | 依赖外部二进制 + 网络 + 模型；用 `scripts/probe-*.mjs` 手工验证 |
| WebView2 窗口 | 需要图形会话；用 CDP 脚本 `scripts/cdp.mjs` 验证 |
| NSIS 打包 | 一次性发布动作，靠打包后手工冒烟 |
| 前端组件渲染 | 6 个页面靠 `tsc` + 构建 + 截图守；引 jsdom/vitest 的收益不抵成本 |

---

## 4. 用例写成什么样

三条约定：

**1. 一个测试只说一件事，断言带中文理由**

```rust
assert!(
    d.redirect_hint.is_some(),
    "拒绝写操作时必须下发改道指令，否则 agent 不知道要换路子"
);
```

失败时能直接看出「为什么这条断言存在」，不用回来读代码。

**2. 测「不变量」，不测「当前行为」**

```rust
// 好：不管规则怎么加，空规则集都不能等于放行
fn disabling_every_rule_still_yields_a_deny()

// 坏：把 pr-write-cmd 的正则原文抄一遍
fn kubectl_restart_matches_this_exact_regex()
```

**3. 回归测试要写注释说明它曾经怎么坏**

```rust
#[test]
fn status_reports_without_deadlocking() {
    // Regression: /status used to take the conversations Mutex twice inside
    // one format! statement, which deadlocked the whole request.
}
```

---

## 4.5 一个必须记住的坑：临时目录要防撞

用例是并行跑的，临时目录名如果只用时间戳，Windows 的时钟粒度足够粗，
两个线程会在同一 tick 里拿到**同一个目录**。表现是：

```
test result: FAILED. 1 passed; 5 failed
```

隔几分钟重跑又全绿 —— 最难查的那种失败。

所以临时目录名 = `tag + 纳秒 + 进程内自增计数器`：

```rust
static SEQ: AtomicU64 = AtomicU64::new(0);
let n = SEQ.fetch_add(1, Ordering::Relaxed);
std::env::temp_dir().join(format!("agentdesk-test-{tag}-{nanos}-{n}"))
```

修完后连跑 8 轮，8×60 全绿。

**顺带一条纪律**：偶发失败必须当场定性，不能「重跑过了就交付」。
这次就是靠立刻复跑发现「过 / 不过」交替，才定位到目录撞车而不是业务逻辑问题。

---

## 5. 加到 CI 里
```yaml
- run: npm ci
- run: npm run typecheck      # 前端类型
- run: npm run test           # 引擎 48 用例
- run: cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings
```

`npm run check` = 前两条，提交前跑够了。

---

## 6. 还没覆盖的（按优先级）

| 缺口 | 影响 | 建议 |
|---|---|---|
| ~~`run_turn` 端到端~~ | 已实现：`pipeline::one_message_runs_the_whole_pipeline` 覆盖消息→聚合→解析→skill→结论→回写 | — |
| `sink` 回写内容 | `Delivery.text` 的措辞没断言 | 抽成纯函数后补 |
| ~~并发~~ | 已实现：`two_conversations_run_without_interfering` 验证事件流不串台 | — |
| 前端 | 只有类型检查 | 若页面继续增长，再引 vitest |
| ~~性能~~ | 已实现：`decision_p99_stays_under_two_milliseconds` | — |


