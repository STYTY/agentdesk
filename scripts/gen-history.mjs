#!/usr/bin/env node
/**
 * 生成可复现的历史诊断语料（合成数据，用于离线评测与演示）。
 *
 * 明确的合成数据：不是真实案例，只用于验证检索/评测管线。
 * 确定性：固定 seed + 固定基准时间，同一参数每次输出完全一致。
 *
 * 用法：
 *   node scripts/gen-history.mjs --count 10000 --out eval/data/history-sample.jsonl
 *   node scripts/gen-history.mjs --count 10000 --out workspace/history.jsonl
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
function opt(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const COUNT = Number(opt('count', '10000'));
const OUT = opt('out', 'eval/data/history-sample.jsonl');
const SEED = Number(opt('seed', '20261213'));

/* ── 确定性 PRNG（mulberry32）────────────────────────────────── */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(SEED);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];

/* ── 分类：症状模板 / 结论模板 / 实体 ───────────────────────── */
const CATEGORIES = [
  {
    id: 'pool-exhausted',
    skills: 'db-connection-pool',
    entities: ['order-db', 'order_pool', '订单库', '连接池'],
    symptoms: [
      '订单库连接池打满，接口大面积 502',
      'order-db 连接池耗尽，请求超时',
      '数据库连接数达到上限，remaining connection slots 报错',
      'hikari pool 饱和 94%，大量请求 502',
      '连接池被长事务占满，接口超时',
    ],
    conclusions: [
      '长事务（idle in transaction）占用连接未释放，连接池耗尽',
      '并发超过 max_connections，连接被耗尽；需扩容并排查泄漏',
      '连接池配置过小 + 慢查询堆积，导致获取连接超时',
    ],
  },
  {
    id: 'upstream-timeout',
    skills: 'gateway-5xx',
    entities: ['gateway', '支付网关', 'api-gateway', '上游'],
    symptoms: [
      '支付网关 502，上游超时',
      'api-gateway 大量 504，上游响应慢',
      '网关报 upstream timed out 502',
      '调用支付服务超时，网关返回 502',
      'order-api 502，上游连接超时',
    ],
    conclusions: [
      '上游服务响应超过网关超时阈值，需调大超时并排查上游慢请求',
      '上游实例健康检查失败被摘除，剩余实例过载',
      '网关重试风暴放大流量，触发上游限流',
    ],
  },
  {
    id: 'disk-full',
    skills: 'db-connection-pool',
    entities: ['日志盘', 'k8s node1', '数据盘', '磁盘'],
    symptoms: [
      'k8s node1 磁盘 92%，写入失败',
      '日志盘写满，应用无法写日志',
      '数据盘空间不足，数据库报错',
      'node 磁盘 inode 耗尽',
      '日志目录占满根分区',
    ],
    conclusions: [
      '日志未轮转导致磁盘写满，需清理并配置轮转',
      '临时文件堆积占满磁盘，需清理 /tmp 并加配额',
      'inode 被小文件耗尽，需定位目录并清理',
    ],
  },
  {
    id: 'oom',
    skills: 'gateway-5xx',
    entities: ['payment-service', '订单服务', 'java 应用', 'pod'],
    symptoms: [
      '订单服务 OOMKilled，pod 反复重启',
      'java 应用堆内存溢出，频繁 Full GC',
      'pod 内存超限被 kill，服务不可用',
      'payment-service 内存持续上涨后崩溃',
      '容器 OOM，重启后短时间又挂',
    ],
    conclusions: [
      '堆内存泄漏，需 dump 堆分析并修复泄漏点',
      '堆上限过小 + 缓存无上限，需调整 Xmx 与缓存淘汰',
      '内存超限被 kubelet 杀死，需提高 limit 或优化内存占用',
    ],
  },
  {
    id: 'config-error',
    skills: 'gateway-5xx',
    entities: ['订单服务', '支付服务', 'configmap', '配置中心'],
    symptoms: [
      '配置中心推送后服务大量报错',
      'configmap 更新后 pod 启动失败',
      '数据库地址配错，服务连不上',
      '超时参数配置错误导致大量失败',
      '发布配置后接口 500',
    ],
    conclusions: [
      '配置错误导致连接失败，需回滚配置并加校验',
      '配置中心推送未生效，部分实例配置不一致',
      '环境变量覆盖了配置文件，导致连接地址错误',
    ],
  },
  {
    id: 'dns',
    skills: 'gateway-5xx',
    entities: ['coredns', 'k8s', 'dns 解析'],
    symptoms: [
      '集群内 DNS 解析间歇性失败',
      'coredns 大量超时，服务调用失败',
      '解析 order-db 超时，连接建立失败',
      '跨命名空间调用解析不到地址',
      'DNS 5 秒超时导致请求堆积',
    ],
    conclusions: [
      'coredns 实例过载，需扩容并检查上游 DNS',
      'ndots 配置导致多次解析，需调整 search 域',
      '网络策略阻断 DNS 流量，需放行 53 端口',
    ],
  },
  {
    id: 'tls-cert',
    skills: 'gateway-5xx',
    entities: ['网关', '证书', 'https'],
    symptoms: [
      'HTTPS 访问报证书过期',
      '网关证书链不完整，部分客户端握手失败',
      '证书自动续期失败，服务不可用',
      'mTLS 握手失败，调用方被拒',
      '证书域名不匹配导致 502',
    ],
    conclusions: [
      '证书过期，需续期并补监控',
      '证书链缺少中间证书，需补全链',
      '自动续期任务失败，需修复 ACME 流程',
    ],
  },
  {
    id: 'queue-backlog',
    skills: 'db-connection-pool',
    entities: ['kafka', '消息队列', 'consumer', 'rabbitmq'],
    symptoms: [
      '消息队列积压百万条，消费延迟',
      'kafka consumer lag 持续上涨',
      'rabbitmq 队列堆积，消费线程卡住',
      '订单消息积压，下游处理不过来',
      '消费失败重试导致队列膨胀',
    ],
    conclusions: [
      '消费线程被慢调用阻塞，需扩容消费者并排查慢调用',
      '消费失败无限重试，需加死信队列与退避',
      '分区数不足限制并发，需扩分区',
    ],
  },
  {
    id: 'code-null-deref',
    skills: 'gateway-5xx',
    entities: ['order-service', '代码', '发版'],
    symptoms: [
      '发版后订单详情接口 NullPointerException',
      '新版本代码空指针，接口 500',
      'order-service 发版后大量 500',
      '代码异常导致订单查询失败',
      '灰度版本报数组越界',
    ],
    conclusions: [
      '空指针由未判空的新字段引起，需修复并回滚',
      '发版引入数组越界，需回滚并补测试',
      '反序列化失败导致 500，需兼容旧数据',
    ],
  },
  {
    id: 'deploy-rollback',
    skills: null,
    entities: ['发布', 'deployment', '回滚'],
    symptoms: [
      '发布后错误率飙升，准备回滚',
      'deployment 滚动更新卡住',
      '回滚后服务恢复，但配置未回滚',
      '发布窗口内大量 502',
      '灰度发布新版本异常',
    ],
    conclusions: [
      '新版本引入回归，需回滚并补验收',
      '滚动更新 maxUnavailable 配置不当，导致容量不足',
      '发布未回滚配置，需同步回滚配置项',
    ],
  },
];

/* ── 生成 ─────────────────────────────────────────────────── */
const BASE_AT = Date.UTC(2026, 0, 1, 0, 0, 0); // 固定基准，保证可复现
const lines = [];
const perCat = new Map();

for (let i = 0; i < COUNT; i += 1) {
  const cat = CATEGORIES[i % CATEGORIES.length];
  // 最后 10% 用"没在索引里出现过"的措辞，避免评测变成模板记忆测试
  const isTest = i >= Math.floor(COUNT * 0.9);
  const pool = isTest ? cat.symptoms.slice(-1) : cat.symptoms.slice(0, -1);
  const symptom = pick(pool.length > 0 ? pool : cat.symptoms);
  // 20% 的情况带一句上下文，让现象不总是千篇一律
  const extra = rand() < 0.2 ? `（${pick(['夜间', '高峰', '发布后', '巡检发现', '用户反馈'])}）` : '';
  const noise = rand() < 0.5 ? ` trace=${Math.floor(rand() * 0xffffff).toString(16)}` : '';
  const conclusion = pick(cat.conclusions);
  const at = BASE_AT + i * 60_000; // 每分钟一条，时间单调，便于按时间切分
  lines.push(
    JSON.stringify({
      id: `H-${String(i + 1).padStart(5, '0')}`,
      symptom: symptom + extra + noise,
      conclusion,
      category: cat.id,
      at,
    }),
  );
  perCat.set(cat.id, (perCat.get(cat.id) ?? 0) + 1);
}

const dir = path.dirname(OUT);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(OUT, lines.join('\n') + '\n', 'utf8');

console.log(`[gen-history] ${COUNT} 条 → ${OUT}（合成数据，seed=${SEED}）`);
for (const [id, n] of [...perCat.entries()].sort()) {
  console.log(`  ${id.padEnd(18)} ${n}`);
}
