# 通知方案示意（用真实界面渲染）

这些 PNG 不是产品功能，是**设计示意**：在运行中的任务列表页注入通知样式后截图，
配色、字号、圆角都取自真实应用的 CSS 变量。

| 文件 | 方案 | 内容 |
|---|---|---|
| `notify-A.png` | A 增强浮层 | 右下角两条 toast（完成 + 失败），自动消失、可点击 |
| `notify-B.png` | B 浮层 + 通知中心 | toast + 标题栏铃铛未读角标 + 右侧通知抽屉 |
| `notify-C.png` | C 常驻横幅 | 顶部异常横幅（回写失败，需处理）+ 一条失败 toast |
| `notify-E.png` | E 混合（推荐） | 横幅 + toast + 铃铛角标，三种层级同时出现 |

## 重新生成

```bash
# 需要引擎 8021 + vite preview 5183
node scripts/screenshot.mjs \
  "http://127.0.0.1:5183/#/jobs" \
  docs/mockups/notify-A.png 2600
```

`notify-mock.js` 是注入脚本模板：把 `__MODE__` 换成 `A` / `B` / `C` / `E`，
作为 `SHOT_JS` 环境变量传给 `screenshot.mjs` 即可。

## 说明

- 方案 D（安静模式）没有截图：它的形态就是"不弹任何东西"，只有侧栏角标/列表行变化。
- 截图里的任务数据来自本地测试库，不代表真实业务数据。
