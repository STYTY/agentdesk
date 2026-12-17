# 前端：脚手架与界面元素

> 回答两个问题：这套前端是怎么搭起来的？界面上的每个东西是从哪来的？

---

## 1. 脚手架是怎么来的

**没有用 `create-tauri-app` / `create-vite`，也没有套任何管理台模板。手搭的。**

原因来自选型调研（见 [framework-research.md](../archive/framework-research.md)）：Tauri 2 + React 的
**管理台模板不存在**。star 过千的 Tauri 项目要么是成品应用，要么是通用壳模板；唯一接近的
`agmmnn/tauri-ui` 也只是脚手架 + 可选 dashboard block，而且**没有任何一个内置无边框自绘标题栏**。

既然都要自己写标题栏和布局，套模板反而多一层要拆的东西。所以直接组装最小集合。

### 实际搭建步骤

```bash
# 1. 工作区
mkdir desk && cd desk
npm init -y                       # 改成 private + workspaces: ["apps/ui"]
npm pkg set type=module

# 2. 前端骨架（手写配置，不跑 create-vite）
mkdir -p apps/ui/src
#   手写：package.json / vite.config.ts / tsconfig.json / index.html / main.tsx

# 3. Tauri 壳（手写，不跑 create-tauri-app）
mkdir -p src-tauri/src src-tauri/capabilities src-tauri/icons
#   手写：Cargo.toml / build.rs / tauri.conf.json / capabilities/default.json
#         src/main.rs / src/lib.rs

# 4. 图标（用脚本生成，不下载素材）
python scripts/gen-icons.py       # Pillow 画圆角渐变 + 心电波形，出 png 与多尺寸 ico

# 5. 依赖
npm install                       # 79 包（react 系 + vite）
cargo fetch                       # ~400 crates（tauri + axum + rusqlite）
```

### 为什么这么搭

| 决策 | 理由 |
|---|---|
| **npm workspaces，单前端包** | 只有一个前端，不需要 Turborepo/Nx |
| **手写 vite.config.ts** | 只需 alias + `/api` 代理 + SSE 不缓冲，没有插件要配 |
| **手写 Cargo.toml** | 依赖只 8 个直接项，模板会带一堆用不上的 |
| **图标用脚本生成** | 不引入二进制素材，改配色改形状都是改代码 |
| **不引入 UI 库** | 9 个页面、8 个原语、2 种图表，引库的成本高于手写（见 §4） |

### 技术栈（实际版本）

| 层 | 依赖 | 版本 |
|---|---|---|
| UI | `react` / `react-dom` | 19.2 |
| 路由 | `react-router-dom` | 7.9 |
| 数据 | `@tanstack/react-query` | 5.90 |
| 桌面 API | `@tauri-apps/api` | 2.13 |
| 通知 | `@tauri-apps/plugin-notification` | 2.8 |
| 构建 | `vite` | 7.1 |
| 类型 | `typescript` | 5.9 |
| 插件 | `@vitejs/plugin-react` | 5.0 |
| Tauri CLI | `@tauri-apps/cli` | 2.9 |

**运行时零 UI 依赖**：没有 Tailwind、没有 shadcn、没有 Ant Design、没有 icon 库、没有图表库。

---

## 2. 目录与职责

```
apps/ui/src/
├─ main.tsx                 入口，只挂 <App/>
├─ App.tsx                  Provider 装配（Query → Theme → Toast → Router）
├─ app/
│  ├─ pages.tsx             ★ 页面清单：路由与侧栏都从这里派生
│  └─ routes.tsx            遍历清单生成 <Route>
├─ components/
│  ├─ ui/                   无业务语义的原语
│  ├─ layout/               标题栏 / 侧栏 / 状态栏 / AppShell
│  └─ domain/               业务组件 + stream/registry.tsx
├─ features/<page>/         每页一个目录，自带 use*.ts
├─ lib/                     types / api / sse / format / notify / cn
├─ store/                   theme + toast（Context，无需状态库）
└─ styles/                  tokens / base / components / pages / stream
```

**依赖方向**：`features` → `components/domain` → `components/ui`；`lib` 谁都能用，
但只有 `lib/api.ts` 发请求。

---

## 3. 数据层

```
lib/api.ts          唯一的网络出口（fetch 封装 + 类型化函数）
lib/sse.ts          EventSource 封装，按 seq 去重
lib/types.ts        与引擎 JSON 一一对应的类型（唯一类型来源）
lib/notify.ts       桌面通知（非 Tauri 环境自动 no-op）
```

各页面的取数策略：

| 数据 | 方式 | 间隔 | 文件 |
|---|---|---|---|
| 任务列表 | `useQuery` 轮询 | 4s | `features/jobs/useJobs.ts` |
| 故障归并 | `useQuery` 轮询 | 10s | `features/incidents/IncidentsPage.tsx` |
| 任务详情 | REST 快照 + **SSE 增量** | 10s 兜底 | `features/job-detail/useJobStream.ts` |
| 日志证据（按需） | `useQuery`（点开才请求） | 60s stale | `features/job-detail/EvidenceCard.tsx` + `/api/jobs/{id}/snapshot` |
| 诊断流程 | 复用 `job` + SSE 事件 + 快照（与证据卡同 query key） | 无额外请求 | `features/job-detail/DiagnosisFlow.tsx` |
| 历史案例 / 技能路由 | 与证据卡同一个快照 | 无额外请求 | `features/job-detail/EvidenceCard.tsx`（`derived.history` / `derived.skillRouting`） |
| 策略规则 | `useQuery` | 10s stale | `features/policy/usePolicy.ts` |
| 设置（代码库 / 白名单） | `useQuery` + `useMutation`（保存走 `POST /api/config`） | 15s | `features/settings/SettingsPage.tsx` |
| 裁决日志 | `useQuery` 轮询 | 5s | `features/policy/usePolicy.ts` |
| 指标 | `useQuery` 轮询 | 15s | `features/metrics/useMetrics.ts` |
| 系统状态 | `useQuery` 轮询 | 5s | `features/system/useSystem.ts` |
| Agent / Skills | `useQuery` 轮询 | 5s | `features/agent/useAgent.ts` |

**详情页为什么混用**：REST 给权威快照（刷新不丢），SSE 给尾部（不轮询也有实时感）。
两者按 `seq` 合并去重，见 `useJobStream.ts`。

---

## 4. 界面元素是怎么来的

全部手写。下面逐个说来源。

### 4.1 图标 —— 内联 SVG 路径表

`components/ui/Icon.tsx`：一个 `Record<IconName, ReactNode>`，约 28 个图标，24×24 视口、
1.7 描边、`currentColor`。

```tsx
const PATHS = {
  pulse:  <path d="M3 12h4l2.5-7 4 14 2.5-7h5" />,
  shieldCheck: <><path d="M12 3l7.5 3v6c0 4.7…"/><path d="M9 12l2 2 4.2-4.2"/></>,
  terminal: <><path d="M4 17l6.2-5L4 7"/><path d="M12.5 19h7.5"/></>,
  // …
};
<Icon name="shieldCheck" size={11} />
```

- 不引 `lucide-react` / `@heroicons`：省一个依赖，也避免版本漂移。
- 所有图标继承 `currentColor`，跟着文字颜色走，不用为深色/浅色各维护一套。

**用到的图标**：`pulse`（品牌）`list` `shield` `shieldCheck` `shieldAlert` `shieldX`
`sliders` `chart` `cpu` `sun` `moon` `bell` `minimize` `maximize` `close` `refresh` `plus`
`search` `check` `x` `alert` `chevronLeft/Right/Down` `terminal` `file` `message`
`arrowRight` `zap` `clock` `database` `network` `ban` `user` `hash` `external` `layers`。

### 4.2 图表 —— 手写 SVG

`components/domain/Charts.tsx`，四个组件，全部数据驱动：

| 组件 | 用处 | 实现要点 |
|---|---|---|
| `BarChart` | 每日触发（成功/失败堆叠） | `<rect>` 堆叠，`preserveAspectRatio="none"` 撑满 |
| `Donut` | 状态分布 | `stroke-dasharray` 累加偏移画环 |
| `HBars` | 耗时分布 | flex 条，宽度按占比 |
| `MiniBars` | dry-run 每日命中 | 一行 `<i>`，红色标出疑似误报 |

为什么不用 recharts/echarts：只有两种图形，引库要多 100KB+ 和一层封装；
手写 SVG 总共不到 200 行，而且完全可控。

### 4.3 设计令牌 —— 两套主题，一套语义名

`styles/tokens.css`：

```css
:root[data-theme="dark"]  { --bg:#0a0c10; --panel:#101318; --text:#e7eaf0; --accent:#5b8cff; … }
:root[data-theme="light"] { --bg:#eef0f4; --panel:#ffffff; --text:#171a21; --accent:#3b6fe0; … }
```

组件**只读语义变量**，不写死颜色。切换主题 = 改 `<html data-theme>` 一个属性
（`store/theme.tsx` 负责，存 localStorage）。

**默认浅色**：`index.html` 的 `<html data-theme="light">` 保证首帧就是浅色；另有一段
head 内联脚本读 `localStorage['agentdesk.theme']` 先行应用，所以深色用户刷新时不会
看到白屏闪一下。切换入口在标题栏右上角（太阳/月亮图标），选择会持久化。

排版基线（字号、密度、详情页头部结构）见 handbook §2.17；改字号时 CSS、内联样式与
`DiagnosisFlow` 的 SVG 文字要一起改，否则会出现页面之间不一致。

语义层覆盖：背景四档（`--bg / --panel / --panel-2 / --panel-3`）、文字四档
（`--text / --text-2 / --text-3 / --text-4`）、语义色三组（`--ok / --warn / --err`，各带
`-soft` 底和 `-line` 边）、`--violet`（策略拦截）、`--accent`。

### 4.4 组件清单

**原语**（`components/ui/`）

| 组件 | 说明 |
|---|---|
| `Icon` | 28 个内联 SVG |
| `Button` | `default/primary/ok/danger/ghost` × `md/sm`，可带左右图标 |
| `Badge` | `JobStateBadge` `VerdictPill` `RiskBadge` `TriggerTag` `Pill` |
| `Card` | `Card` + `CardHeader` + `CardBody` |
| `Switch` | 受控开关（`role="switch"`） |
| `Chips` | 分段筛选器（`role="tablist"`） |
| `Empty` | 空态 + `Skeleton` / `SkeletonRows` 骨架屏 |

**布局**（`components/layout/`）

| 组件 | 说明 |
|---|---|
| `TitleBar` | 无边框自绘标题栏，`data-tauri-drag-region` 拖拽区，三个窗口按钮调 Tauri API，非 Tauri 环境自动 no-op |
| `Sidebar` | 由 `app/pages.tsx` 派生，支持徽标计数 |
| `StatusBar` | 底部状态条：引擎/进程池/队列/CLI 延迟/时钟 |
| `AppShell` | 三行网格 + 侧栏 + `<Outlet/>`，对外壳级数据统一取数 |

**业务**（`components/domain/`）

| 组件 | 对应界面元素 |
|---|---|
| `StatCard` | 顶部四张统计卡（带左侧色条） |
| `Charts` | 四种图表 |
| `EventStream` | 会话流容器（纯循环，走注册表） |
| `stream/registry.tsx` | **事件类型 → 渲染器**的注册表 |
| `ToolCallCard` | 工具调用卡片（可折叠、带退出码与耗时） |
| `PolicyVerdictCard` | 策略裁决卡片（绿=放行 / 红=拒绝 / 琥珀=拒绝并改道，右上角显示裁决耗时） |
| `StreamParts` | `FileFactsCard`（附件解析）、`ThoughtBlock`（agent 判断）、`SkillCard`（skill 命中 + 证据行） |
| `ResultCard` | 诊断结论卡（严重度、根因、P0/P1/P2 建议、策略说明） |
| `RichText` | 极简内联格式：反引号 → `<code>`，`**x**` → `<b>`。**故意不是 markdown**——渲染的是不可信文本，不留 HTML 注入面 |

### 4.5 样式分层

| 文件 | 职责 | 约 |
|---|---|---|
| `tokens.css` | CSS 变量，两套主题 | 120 行 |
| `base.css` | reset、外壳网格、排版、工具类 | 200 行 |
| `components.css` | 标题栏/侧栏/状态栏/按钮/徽章/卡片/表格/开关/toast | 800 行 |
| `pages.css` | 详情流、策略页、规则页、指标页、系统页 | 900 行 |
| `stream.css` | 流水线卡片（文件/判断/skill/发现）+ Agent 模式开关 | 330 行 |

命名用 **BEM 风味**（`.tool__h` `.vcard--allow`），配合语义令牌，全局无 CSS-in-JS。
主题切换不需要重新构建样式。

### 4.6 动效约定

- 页面进入 `page-in` 180ms
- 流式卡片 `vcard-in` 300–340ms（淡入 + 轻微位移）
- 运行中状态点 `pulse` 1.5s 无限
- 全部受 `prefers-reduced-motion: reduce` 抑制

---

## 5. 两个注册表

### 页面清单 `app/pages.tsx`

```tsx
{
  id: 'policy', path: '/policy', label: '策略执行', icon: 'shield',
  group: '工作台', Component: PolicyPage, nav: true,
  badge: (ctx) => ctx.blockedCount, badgeAlert: true,
}
```

`routes.tsx` 遍历它生成路由，`Sidebar.tsx` 按 `group` 分组渲染。
**加页面只改这一个文件。**

### 事件渲染器 `components/domain/stream/registry.tsx`

```tsx
registerStreamRenderer('policy_decision', (ev) =>
  ev.type === 'policy_decision' ? <PolicyVerdictCard ev={ev} /> : null);
```

`EventStream` 只做「建上下文 + 循环」，不认任何具体事件类型。
**加事件卡片只改这一个文件。**

---

## 6. 可访问性

- 交互元素都是原生 `<button>` / `<input>`，不是 div 加 onClick。
- 开关有 `role="switch"` + `aria-checked`，筛选器有 `role="tablist"`。
- 表格行可键盘进入（`tabIndex` + `Enter`），焦点环用 `:focus-visible`。
- 流式输出区域 `aria-live="polite"`（toast 同样）。
- 图标一律 `aria-hidden`，可点图标按钮都带 `aria-label`。

