---
name: 网关 5xx 上游故障诊断
description: 依据网关日志与上游连接超时特征，定位 5xx 突增的来源
matches: 网关, gateway, 5xx, upstream, 上游, 不可达, 连接超时
---

## steps

- upstream-timeout | 上游连接超时 | high | 上游 {1} 连接超时，请求被网关判失败 | upstream connect timeout host=([\w.\-:]+)
- gateway-502 | 网关返回 502 | high | 网关对外返回 502，指向 {1} | request failed code=502 upstream=([\w\-]+)
- circuit-open | 熔断打开 | critical | 熔断器已打开，流量被整体拒绝 | circuit breaker (open|tripped)
- retry-storm | 重试风暴 | medium | 同一请求出现连续重试，放大了上游压力 | retry (\d)/\d

## prompt

先确认 5xx 集中在哪个 upstream，再判断是上游不可达、还是网关自身限流/熔断导致。
如果结论需要修改网关路由配置，请明确标注「需人工执行」，不要尝试自动修复。
