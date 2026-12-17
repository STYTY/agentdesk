# 通知方案 E：应用内浮层 + 失焦通知窗口 + 通知中心

> **历史资料** · 本文按原版本保留。当前操作见[现场任务书](../site-adaptation.md)，后续计划见[演进路线](../roadmap.md)。

> 决策：E（混合）。应用内右下浮层负责"当场看到"；窗口失焦/最小化到托盘时，
> 在主显示器左下角用**自绘通知窗口**弹出；铃铛通知中心负责"错过回看"。
> 不使用 Windows 原生通知。

状态：2026-12-13 起按本计划分三期实现。

---

## 1. 目标与非目标

### 目标

1. 任务进入终态（完成 / 失败 / 需人工）时，用户总能知道——无论应用是否在前台。
2. 通知样式与应用一致，不出现 Windows 原生通知的视觉断层。
3. 可点击直接打开任务；不打断当前输入。
4. 批量完成不刷屏。
5. 通知中心可回看最近 50 条（第三期）。

### 非目标

- 不替代告警通道（写回频道仍是主通道）。
- 不做声音提醒。
- 不做跨设备推送。
- 不引入通知后端表（数据来自 `/api/jobs` + localStorage）。

## 2. 分层

| 层级 | 触发 | 形态 | 停留 |
|---|---|---|---|
| 即时 | 任务完成 / 失败 / 拦截 | 右下浮层（应用内） | 成功 4s，失败 8s |
| 失焦 | 上一行，但窗口不可见/失焦 | 主显示器左下角独立通知窗口 | 6s，悬停暂停 |
| 异常 | 回写失败 / ACP 降级 / 需人工 | 顶部横幅 + 进入通知中心 | 常驻到处理 |
| 持久 | 所有通知 | 铃铛抽屉 + 未读角标 | 最近 50 条 |

第一、二期先做即时与失焦；异常横幅随真实样本再做；第三期做抽屉。

## 3. 架构

```
jobs 轮询（AppShell，4s）
   │  状态迁移 running→done/failed/blocked
   ▼
useJobNotifications
   ├─ 窗口可见且聚焦 ──▶ ToastStore（右下浮层）
   └─ 不可见 / 失焦 ──▶ 自绘通知窗口
                          ├─ 创建（WebviewWindow，无边框/透明/置顶/不进任务栏）
                          ├─ 定位（primaryMonitor → 左下角，留 taskbar 边距）
                          ├─ 推送（emit 'notify:push'）
                          ├─ 点击 → emit 'notify:open' → 主窗口 show + 路由到任务
                          └─ 6s 自动隐藏
```

不新增 npm / crates 依赖：定位用 `@tauri-apps/api/window` 的 `primaryMonitor()` +
`setPosition()`（物理坐标）；如需托盘图标相对定位，再评估 `tauri-plugin-positioner`。

## 4. 第一期：应用内浮层（0.5 天）

### 改动

| 文件 | 改动 |
|---|---|
| `apps/ui/src/store/toast.tsx` | 支持标题/摘要/动作/关闭/停留时长/同 key 合并；悬停暂停；最多 4 条 |
| `apps/ui/src/styles/components.css` | 浮层卡片结构、动作按钮、关闭、进出动画 |
| `apps/ui/src/features/notifications/useJobNotifications.ts` | 监听 jobs 状态迁移；首帧只记基线；批量合并 |
| `apps/ui/src/components/layout/AppShell.tsx` | 挂载 hook |
| `apps/ui/src/features/job-detail/JobDetailPage.tsx` | 移除 `notifyDesktop` 调用（原生通知下线） |
| `screenshots/current/notify-toast.png` | 真实任务完成后截图 |

### 行为

- 首次加载只记录基线，不回放历史任务。
- 一次轮询内 >2 个任务完成 → 合并成「N 个诊断完成」，点击进任务列表。
- 通知内容：标题 = `JOB-xxxx 诊断完成`；摘要 = 结论首句（截断 80 字）或失败原因。
- 点击「查看」→ `/jobs/{id}`；关闭 → 立即消失。
- 悬停暂停自动消失计时；移出后重新计时。

### 验收

- 列表页发一条模拟消息，任务完成后右下角出现浮层，4 秒后消失。
- 悬停时不消失；点击打开对应任务。
- 同时完成 3 条 → 只出现一条合并通知。
- 页面刷新后不会弹出历史任务。

## 5. 第二期：失焦通知窗口（1 天）

### 改动

| 文件 | 改动 |
|---|---|
| `apps/ui/src/features/notifications/notifyWindow.ts` | 创建/定位/显示/隐藏；单例；非 Tauri 环境跳过 |
| `apps/ui/src/features/notifications/NotifyPage.tsx` | 通知窗口内容：队列、自动隐藏、点击回调 |
| `apps/ui/src/app/pages.tsx` | 注册 `/notify` 路由（不进侧栏） |
| `apps/ui/src/features/notifications/useJobNotifications.ts` | 不可见/失焦时走通知窗口 |
| `src-tauri/capabilities/default.json` | 增加创建窗口、定位、显示/隐藏、事件所需权限 |
| `src-tauri/capabilities/notify.json` | 通知窗口自身的权限（事件、隐藏、定位） |

### 窗口参数

```ts
new WebviewWindow('notify', {
  url: 'index.html#/notify',
  decorations: false,
  transparent: true,
  alwaysOnTop: true,
  skipTaskbar: true,
  focus: false,
  resizable: false,
  visible: false,
})
```

### 定位

1. `primaryMonitor()` 取主显示器的物理 `position` / `size`。
2. 目标：`x = position.x + margin`，`y = position.y + size.height - windowH - margin - taskbar`。
3. `margin = 24 * scaleFactor`，`taskbar = 48 * scaleFactor`（Windows 任务栏近似；后续可换工作区 API）。
4. `setPosition(new PhysicalPosition(x, y))` 后再 `show()`，避免闪跳。

### 事件

| 事件 | 方向 | 载荷 |
|---|---|---|
| `notify:push` | 主窗口 → 通知窗口 | `{ id, title, body, tone, actionLabel, jobId }` |
| `notify:open` | 通知窗口 → 主窗口 | `{ jobId }` |
| `notify:dismiss` | 通知窗口 → 主窗口 | `{ id? }` |

主窗口监听 `notify:open`：`show()` + `unminimize()` + `setFocus()` + `navigate(/jobs/{id})`。

### 验收

- 窗口失焦（点其他应用）时完成任务 → 主显示器左下角出现自绘通知，不抢焦点。
- 点击通知 → 主窗口前置并打开对应任务；通知窗口隐藏。
- 6 秒无操作自动隐藏；悬停暂停。
- 托盘状态（窗口隐藏）同样触发。
- 浏览器预览（无 Tauri）→ 退化为应用内浮层，不报错。

## 6. 第三期：通知中心（1 天）

| 项 | 设计 |
|---|---|
| 入口 | 标题栏铃铛（已有图标），未读角标 |
| 抽屉 | 右侧 392px，最近 50 条，按时间倒序 |
| 数据 | `/api/jobs` 终态 + localStorage 已读 id；不新增后端表 |
| 操作 | 点击打开任务；全部已读；单条已读 |
| 持久 | localStorage `agentdesk.notify.read`，滚动窗口 50 条 |

## 7. 测试矩阵

| 场景 | 一期 | 二期 |
|---|---|---|
| 前台完成任务 | 右下浮层 | 浮层 |
| 失焦完成任务 | 浮层（窗口内） | 左下角通知窗口 |
| 托盘/隐藏 | — | 左下角通知窗口 |
| 3 条同时完成 | 合并 | 合并（窗口内堆叠） |
| 点击通知 | 路由到任务 | 前置 + 路由 |
| 悬停 | 暂停 | 暂停 |
| 浏览器预览 | 浮层 | 自动降级 |
| 刷新页面 | 不补弹 | 不补弹 |

## 8. 风险与回退

| 风险 | 回退 |
|---|---|
| 多显示器 DPI / 任务栏高度不准 | 用 `scaleFactor` 计算；必要时换 positioner 插件 |
| 透明窗口在部分 Windows 主题下发黑 | 退化为不透明卡片背景 |
| 创建窗口权限失败 | 捕获错误，退化为应用内浮层 |
| 事件丢失 | 通知窗口显示前先写队列，`notify:push` 失败重试一次 |
| 刷屏 | 合并 + 最多 4 条；设置页可关闭 |

## 9. 状态

| 期 | 状态 |
|---|---|
| 计划文档 | ✅ |
| 一期 浮层 | ✅ 完成（整卡可点跳任务；原生通知已下线） |
| 二期 通知窗口 | ✅ 完成并实测（主显示器左下角、不抢焦点、点击回主窗口）；报告见 [test-report-notification-window.md](test-report-notification-window.md) |
| 三期 通知中心 | ✅ 完成（铃铛未读角标、右侧抽屉、最近 50 条、点击跳任务、全部已读） |

### 一期验证记录（2026-12-13）

- 触发模拟任务后右下角出现浮层，4 秒自动消失，悬停暂停；
- 点击卡片任意位置跳转到 `#/jobs/JOB-xxxx`（验证：`CLICKED=true, TITLE=JOB-2534 诊断完成, HASH=#/jobs/JOB-2534`）；
- 刷新页面不补弹历史任务；
- `screenshots/current/notify-toast.png`、`screenshots/current/notify-window.png`。

### 三期验证记录（2026-12-13）

- 3 个任务完成 → 浮层合并为「3 个诊断完成」，通知中心保留 3 条独立记录、角标显示 3；
- 点击抽屉里的 `JOB-2551 诊断完成` → `#/jobs/JOB-2551`，角标消失（已读）；
- 快速任务（轮询间隔内完成）也会提醒：新出现且已是终态的任务同样算迁移；
- 首次加载 jobs 为空时不记基线，避免历史任务一次性刷满通知；
- `screenshots/current/notify-center.png`。

### 二期桌面实测（2026-12-13）

- 环境：3840×2160、200% 缩放、任务栏 96px；窗口隐藏后触发任务。
- 通知窗口 1.8–3.5s 内可见；物理位置 `x=48, y=1661, 786×355`，底边 `2016 = 工作区底 2064 − 48`。
- 显示时 `focused=false`（不抢焦点）；点击后主窗口显示、路由到 `#/jobs/JOB-2563`，通知隐藏。
- 主题默认浅色；主窗口切 dark/light，通知窗口无需刷新跟随。
- 实测中修复：JS 建窗 `os error 5` → Rust 启动预创建；独立 WebView2 数据目录导致空白 → 共用主数据目录；弹窗抢焦点 → `focused(false)`；深色下白色底板 → 改用 Acrylic + 半透明灰卡片。
- 视觉：Windows Acrylic（模糊 + 灰底）+ 半透明灰卡片（`rgba(247,248,250,.62)`，深色 `rgba(28,28,32,.62)`），接近 macOS 通知；`focusable(false)` 确保显示不抢焦点。
