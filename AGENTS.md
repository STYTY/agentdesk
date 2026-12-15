# 现场开发 Agent 操作单

目标是在独立副本用实际数据适配 AgentDesk。仅在获准的目录工作。保留原始资料和原版 ZIP，不把真实日志、内部路径、模型配置、SQLite 或密钥放进提交和通用分发包。开始前记录版本或清单摘要、工作区、修改范围。遇到与本次无关的修改保留它。

1. 读 START-HERE.md、docs/site-adaptation.md 与 docs/handoff.md。应用未运行时先执行 node scripts/site.mjs doctor 和 node scripts/site.mjs verify。26 项有一项失败就先修第一处失败，记录命令、错误、工作区和最小输入。不要改预期来通过。
2. 只用隔离工作区和脱敏样本。先本地规则、知识关闭。根据 docs/parser-spec.md 逐个来源建立正常、异常、其他设备、缺时间样本。先通 DEBUG 与文件系统，再加其余五类。逐项记录期望文件、行、请求、时间差、不得出现的设备。
3. 复制 profiles/default/profile.json，先配文件名和字段再加时间偏移。根据 docs/profile-spec.md 验证。若无法解析，先留最小失败测试，再改 src-tauri/src/engine/site.rs 或 logpack。不要硬编码客户词表。
4. 按 docs/knowledge-spec.md 清洗知识。预留按故障分组的测试集，先观察再启用。用 docs/evaluation-spec.md 做同集比较。错因逐条标注。按 docs/optimization-playbook.md 每次只调整一类参数。
5. 需要模型时再按 docs/diagnosis-contract.md 接入。未获准不可把真实日志发往外部服务。检查工具调用原文和返回。禁用工具、慢响应、引用越界要保留本地结果。
6. 修改代码后跑 npm run check、桌面构建、26 项回放和对应 UI 测试。配置变更做一次 docs/rollback.md 回退演练。输出变更文件、输入集版本、前后指标、失败清单、回退路径、剩余依赖；尚未运行的测试明确标记。不要自行上线、推送或发送数据。
