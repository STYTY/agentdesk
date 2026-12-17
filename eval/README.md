# eval

评测与能力探测。设计见 `docs/archive/optimization.md` §4，操作见 `docs/archive/handbook.md` §5。

```bash
npm run eval                     # 断言快照（不调模型）
npm run history                  # 历史库检索评测（Recall@1/3/5，不调模型）
npm run eval -- --strict         # CI：critical 失败则退出码 1
npm run probe:acp                # 探测当前环境的 ACP 能力（会调模型）
node eval/run.mjs --live http://127.0.0.1:8021   # 灌入用例后评测
```

| 路径 | 内容 |
|---|---|
| `data/` | 用例引用的日志样例 |
| `cases/*.jsonl` | 输入语料（--live 用） |
| `runs/` | 报告与能力探测结果（可提交的只有 capabilities.json） |
| `run.mjs` | 断言 + 指标 + 报告 |
| `history.mjs` | 历史库离线检索评测（Recall@k / MRR） |
| `data/history-sample.jsonl` | 300 条**合成**历史语料样例（由 `scripts/gen-history.mjs` 生成） |
| `probe.mjs` | ACP 能力探测 |

指标 ID 与门禁见 `docs/archive/optimization.md` §4.2。
