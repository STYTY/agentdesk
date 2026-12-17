# 工程资料

[返回文档导航](../README.md) · [当前交付验收](../acceptance.md) · [下一版计划](../roadmap.md)

## 开发与调试

| 任务 | 参考资料 |
|---|---|
| 理解引擎、任务状态和数据流 | [架构](architecture.md) · [诊断流程示意图](../diagrams/README.md) |
| 调接口、看事件与报告 | [HTTP 与 SSE 基础接口](api.md) · [现场接口](../handoff.md) · [评测接口](../evaluation-spec.md) · [复盘接口](../evolution-handoff.md) |
| 新增页面、消息源或技能 | [扩展点](extending.md) · [前端结构](frontend.md) · [界面验收](../ui-audit.md) |
| 排查遗漏、误报与异常退出 | [失效模式](failure-modes.md) · [运行日志](logging.md) · [守护进程](daemon.md) |

## 构建与交付

依次查阅[版本锁定](versions.md)、[构建步骤](build.md)、[测试说明](testing.md)、[安装包及数据升级](packaging.md)和[更新检查](../updates.md)。便携 ZIP 的构建入口见[快速开始](../../START-HERE.md)。

基础工程文档保留了不同开发阶段的示例。当前接口以[引擎路由](../../src-tauri/src/engine/http.rs)为准，测试数量以同版验收记录为准。