---
name: 数据库连接池耗尽诊断
description: 依据 HikariCP / PostgreSQL 日志特征，定位连接池耗尽与长事务占用连接的根因
matches: 连接池, 502, 超时, timeout, too many connections, idle in transaction, remaining connection slots, 打满
---

## steps

- pool-saturation | 连接池饱和度告警 | high | 连接池饱和度达到 {1}%，已接近耗尽 | hikari pool saturation (\d+)%
- slot-exhausted | 连接槽位耗尽 | critical | PostgreSQL 报 remaining connection slots are reserved，实例级连接数已打满 | remaining connection slots are reserved
- conn-timeout | 获取连接超时 | high | HikariCP 获取连接超时 {1}ms，请求线程被阻塞 | request timed out after (\d+)ms
- idle-in-transaction | 长事务占用连接 | critical | 存在 idle in transaction 长事务，单条已持续 {1}s | idle in transaction for (\d+)s
- upstream-5xx | 上游返回 5xx | high | 请求因上游 order-db 失败返回 502 | error request failed status=502

## prompt

结合日志判断连接池耗尽的根因：是并发超过 max_connections，还是有长事务/连接泄漏占着不放。
用两条证据支撑结论，并给出「立即缓解」与「根治」两类建议。不要建议重启作为根治手段。
