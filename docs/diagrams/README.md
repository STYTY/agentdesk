# 诊断流程与方案示意图

## 从输入到下一次诊断

[交互全图](diagnosis-cycle.html) · [矢量全图](diagnosis-cycle.svg) · [演进路线](../roadmap.md)

在浏览器打开交互全图，按阶段定位，点击节点查看判断依据、权限与失败处理。图中“实验”和“规划”标识仍需接入或开发的能力。橙色回路把补证和回归失败带回本次流程，绿色回路只影响后续任务。

![诊断受理、取证、输出、评测、归因、回归与策略反馈](diagnosis-cycle.svg)

交互全图的绘图代码与节点说明保存在同一个 HTML 文件中。修改后点“导出 SVG”更新同名矢量图。下方的旧图生成脚本只维护原有三张示意图。

## 早期分项设计

三张图对应 [analysis-skill-routing-history.md](../archive/analysis-skill-routing-history.md)：

| 图 | 源文件 | 内容 |
|---|---|---|
| 图 1 | `flow.svg` | 诊断全链路：现状与本次插入点 |
| 图 2 | `routing.svg` | 技能路由：旧 vs 新（打分 / 候选 / 裁决） |
| 图 3 | `history.svg` | 10k 历史库 + 代码库：数据 → 检索 → 注入 → 验证 |

## 重新生成

```bash
# 1. 生成 SVG（纯 Python，无第三方依赖）
python docs/diagrams/build.py

# 2. 转 PNG（Chrome headless；尺寸与 SVG 一致）
#    Windows PowerShell：
$chrome = "C:\Program Files\Google\Chrome\Application\chrome.exe"
foreach ($n in @("flow","routing","history")) {
  $svg = "file:///$PWD/docs/diagrams/$n.svg"
  & $chrome --headless=new --disable-gpu --hide-scrollbars `
      --force-device-scale-factor=1.6 --window-size=1680,1040 `
      --screenshot="$PWD/docs/diagrams/$n.png" $svg
}
```

尺寸：`flow` 1680×1010、`routing` 1560×850、`history` 1680×1040。
改图时只改 `build.py` 里的坐标/文案，不要手改 SVG。
