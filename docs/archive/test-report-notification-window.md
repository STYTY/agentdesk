# 通知窗口真实桌面定位测试报告

> **历史资料** · 本文按原版本保留。当前操作见[现场任务书](../site-adaptation.md)，后续计划见[演进路线](../roadmap.md)。

- 日期：2026-12-13 23:5x
- 对象：方案 E 二期「失焦/托盘时的自绘通知窗口」
- 结论：**通过（PASS）**，位置、显示/隐藏、点击回主窗口、不抢焦点、主题跟随均符合预期；有 1 项环境限制（测试后段屏幕进入锁屏，桌面级截图不可用，见 §6）。

---

## 1. 测试环境

| 项 | 值 |
|---|---|
| 系统 | Windows（桌面会话，`UserInteractive=true`） |
| 主显示器 | `\\.\DISPLAY1`，3840×2160，DPI 缩放 **200%** |
| 工作区 | 3840×2064（任务栏 96px） |
| 应用 | `src-tauri/target/debug/agentdesk.exe`（debug 构建） |
| UI | Vite preview `http://127.0.0.1:5183`（生产构建） |
| 引擎 | 应用内启动，`127.0.0.1:8021`，`agentMode=skill`、`triageMode=off` |
| 调试通道 | WebView2 `--remote-debugging-port=9222`（CDP） |
| 主题 | 浅色（默认；`agentdesk.theme=light`） |

## 2. 方法

1. 启动 Tauri 应用（主窗口 + 启动时预创建并隐藏的通知窗口）。
2. 通过 CDP 在**主窗口**调用 `plugin:window|hide`，模拟"关闭到托盘"。
3. 通过 HTTP 触发一条模拟诊断任务（`POST /api/chat/demo`）。
4. 轮询 `notify_geometry` 命令，直到通知窗口 `visible=true`。
5. 在**通知窗口**里读取 `screenX/screenY/outerWidth/outerHeight/devicePixelRatio` 与卡片内容。
6. CDP 截图通知窗口。
7. 点击卡片，验证主窗口显示、路由到任务、通知窗口隐藏。
8. 切换主窗口主题（light→dark→light），验证通知窗口跟随。

复现命令：

```bash
node scripts/notify-desktop-test.mjs screenshots/current
# 需要先启动应用并设置 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222
```

## 3. 实测结果

### 3.1 触发前

```json
{ "main_visible": false, "main_focused": false,
  "notify": { "x": 48, "y": 1661, "width": 786, "height": 355,
              "visible": false, "focused": false } }
```

### 3.2 显示

- 任务完成后 **1.8–6.3 秒**内通知窗口可见（多次运行：3.45s / 3.3s / 2.7s / 1.8s / 6.3s；受 4 秒 jobs 轮询影响）。
- 窗口几何（物理像素）：

```json
{ "x": 48, "y": 1661, "width": 786, "height": 355,
  "visible": true, "focused": false }
```

- 页面内测量（CSS 像素，DPR=2）：

```json
{ "screenX": 31, "screenY": 832, "outerWidth": 381, "outerHeight": 171,
  "devicePixelRatio": 2, "vis": "visible", "focus": true }
```

- 卡片内容：`JOB-2563 诊断完成` + 根因摘要。

### 3.3 位置核对（主显示器左下角）

| 量 | 期望 | 实测 | 结论 |
|---|---|---|---|
| 左边距 | 24 CSS × 2 = **48 px** | `x=48` | ✅ |
| 底边 | 工作区底 2064 − 24 CSS×2 = **2016 px** | `y + height = 1661 + 355 = 2016` | ✅ |
| 尺寸 | 380×170 逻辑（WebView2 边框会略大） | 786×355 物理 ≈ 393×177.5 CSS | ✅（含边框/阴影） |

> 说明：`x=48` 是**窗口外框**位置；`screenX=31` 是 webview 内容区原点（窗框内偏移），
> 二者差值 ≈ 13 物理像素，属正常窗口边框，不影响左下角对齐。

### 3.4 不抢焦点

- 显示时 `notify.focused = false`（窗口本身未获得焦点；builder 使用 `focused(false) + focusable(false)`）。
- 主窗口保持 `visible=false / focused=false`。

### 3.5 点击跳转

```json
{ "click": "clicked",
  "after": { "main_visible": true, "hash": "#/jobs/JOB-2563",
             "notify": { "visible": false } } }
```

- 通知窗口隐藏；
- 主窗口被显示并路由到对应任务；
- `main_focused` 在首次运行中为 `true`，后续运行中为 `false`（Windows 前台锁定策略可能阻止程序主动抢焦点，但窗口已可见并完成跳转）。

### 3.6 主题一致性与默认浅色

- 默认主题为 `light`（`ThemeProvider` 无存储值时）。
- 通知窗口与主窗口共享 localStorage，主窗口切换主题后通知窗口**无需刷新**跟随：
  - 主窗口设为 `dark` → 通知窗口 `data-theme="dark"`
  - 主窗口设为 `light` → 通知窗口 `data-theme="light"`
- 卡片使用与主界面相同的 CSS 变量（浅色浅灰、深色深灰），并随主题切换；不再出现"深色卡片 + 白色底板"。

### 3.7 视觉：macOS 风格灰玻璃

- Windows 上为通知窗口启用 **Acrylic** 效果（`Effect::Acrylic`，圆角 14），提供模糊 + 灰底；
- 页面保持透明，卡片叠加 `rgba(247,248,250,0.62)` + `backdrop-filter: blur(22px)`，
  深色主题为 `rgba(28,28,32,0.62)`；
- 真实桌面截图 `desktop-notify-live.png`：灰色半透明卡片、圆角、柔和阴影，接近 macOS 通知。

## 4. 测试中发现并修复的问题

| # | 问题 | 现象 | 修复 |
|---|---|---|---|
| 1 | JS 运行时创建窗口失败 | `plugin:webview|create_webview_window` 返回 `拒绝访问 (os error 5)` | 改为 **Rust 启动时预创建**通知窗口，运行时只 `show` |
| 2 | 运行时建窗卡死 | 从 IPC 命令里 `WebviewWindowBuilder::build()` 不返回（主线程死锁） | 同上：窗口在 `setup` 阶段创建 |
| 3 | 独立 WebView2 数据目录 | 第二个浏览器进程，CDP 看不到、页面空白 | 通知窗口与主窗口**共用** `agentdesk-data/webview2` |
| 4 | 弹窗抢焦点 | 显示时 `focused=true` | builder 增加 `.focused(false)` |
| 5 | 深色主题下白色底板 | 深色卡片外围一块白 | 窗口背景设为当前 `--panel`；卡片 `height:100%` 填满窗口 |
| 6 | 隐藏窗口无法判断 | `document.hasFocus()` 在 WebView2 隐藏时仍可能为 true | `shouldDetach()` 改用 Tauri `isFocused()/isVisible()` |

## 5. 产物

| 文件 | 内容 |
|---|---|
| `screenshots/current/notify-desktop-window.png` | 通知窗口 CDP 截图（浅色卡片，JOB-2563） |
| `screenshots/current/desktop-notify-live.png` | **真实桌面截图**：灰玻璃卡片位于主显示器左下角、任务栏上方（JOB-2572） |
| `scripts/notify-desktop-test.mjs` | 端到端测试脚本（触发/测量/截图/点击） |
| `scripts/cdp-eval.mjs` / `cdp-shot.mjs` | CDP 调试工具 |
| `src-tauri/src/lib.rs` | 预创建通知窗口、定位、`show_notify_window`、`notify_geometry` |

## 6. 限制与后续

1. **桌面级截图已补齐**：解锁后重新实测，`desktop-notify-live.png` 显示卡片在主显示器左下角、
   任务栏上方；与 Tauri 几何/CDP 坐标一致。
2. **窗口外框尺寸**比逻辑值大 ~13×7.5 CSS（WebView2/DWM 边框）；定位按 `outer_size` 计算，底边对齐正确。
3. **前台激活**受 Windows 前台锁定影响：点击后主窗口可见且已路由，`setFocus()` 可能被系统忽略。
4. 通知窗口在应用启动时即创建（隐藏），首次显示无创建延迟，但会常驻一个隐藏 WebView2 实例。

## 7. 判定

**PASS**。核心需求均已实测：

- 主显示器**左下角**：`x=48`，底边 `2016`（工作区底 − 24 CSS 边距）✅
- 失焦/托盘时可用：主窗口 `visible=false` 时通知出现 ✅
- 不抢焦点：显示时 `focused=false` ✅
- 点击跳转：主窗口显示 + `#/jobs/JOB-2563`，通知隐藏 ✅
- 与主界面同色、默认浅色、跟随切换 ✅
