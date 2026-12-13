# 方案示意图

三张图对应 [analysis-skill-routing-history.md](../analysis-skill-routing-history.md)：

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
