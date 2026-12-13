/**
 * 突发压测：同时打 N 条消息，验证并发门真的在限流。
 *
 * 断言三件事：
 *   1. 并发上限从未被突破（`/api/health` 的 running 峰值 ≤ maxConcurrentJobs）
 *   2. 确实出现过排队（waiting > 0），否则等于没限流
 *   3. N 个任务全部跑到终态（限流不能把任务丢掉）
 *
 * 用法：
 *   node scripts/burst.mjs                 # 默认 10 条、上限 2
 *   BURST_COUNT=20 BURST_MAX=4 node scripts/burst.mjs
 *   AGENTDESK_ENGINE=http://127.0.0.1:8021 node scripts/burst.mjs
 *
 * 注意：默认切到 skill 模式跑，因为 ACP 任务单条要几十秒，测限流不需要那么慢。
 */

const base = process.env.AGENTDESK_ENGINE || 'http://127.0.0.1:8021';
const count = Number(process.env.BURST_COUNT || 10);
const max = Number(process.env.BURST_MAX || 2);
const timeoutMs = Number(process.env.BURST_TIMEOUT_MS || 60_000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(path) {
  const res = await fetch(base + path, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`${path} → ${res.status}`);
  return res.json();
}
async function post(path, body) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  return res.json();
}

const terminal = new Set(['done', 'failed', 'blocked', 'canceled']);

async function main() {
  console.log(`[burst] ${base}  条数=${count}  上限=${max}`);

  const health0 = await get('/api/health');
  if (!health0.ok) throw new Error('engine 不可达');

  // 压测的是并发门，不是 triage：关掉 triage，确保每条消息都变成任务
  await post('/api/config', { agentMode: 'skill', maxConcurrentJobs: max, triageMode: 'off' });
  const cfg = await get('/api/config');
  if (cfg?.config?.triageMode !== 'off') {
    throw new Error(`配置未生效：triageMode=${cfg?.config?.triageMode}`);
  }
  console.log(`[burst] slots=${health0.slots} → 设置为 ${max}`);

  const before = new Set((await get('/api/jobs')).jobs.map((j) => j.id));

  const startedAt = Date.now();
  await Promise.all(
    Array.from({ length: count }, (_, i) =>
      post('/api/chat/send', {
        channel: `#burst-${i % 3}`,
        // 会话键 = channel:authorId；author 是显示名。
        // 只用 authorId 会被忽略，10 条消息会并成 3 个会话——这是踩过的坑。
        authorId: `U-burst-${i}`,
        text: `@AgentDesk 连接池打满，接口大面积 502，第 ${i} 条`,
      }),
    ),
  );
  console.log(`[burst] ${count} 条已发出，开始采样`);

  let peakRunning = 0;
  let peakWaiting = 0;
  let samples = 0;
  let done = 0;
  while (Date.now() - startedAt < timeoutMs) {
    const h = await get('/api/health');
    peakRunning = Math.max(peakRunning, h.running ?? 0);
    peakWaiting = Math.max(peakWaiting, h.waiting ?? 0);
    samples += 1;

    const jobs = (await get('/api/jobs')).jobs.filter((j) => !before.has(j.id));
    done = jobs.filter((j) => terminal.has(j.state)).length;
    if (done >= count) break;
    await sleep(150);
  }

  const jobs = (await get('/api/jobs')).jobs.filter((j) => !before.has(j.id));
  const ok = jobs.filter((j) => j.state === 'done').length;
  const failed = jobs.filter((j) => j.state === 'failed').length;
  const slots = jobs.map((j) => j.slot);

  const checks = {
    '创建任务数': jobs.length === count,
    '全部完成': ok === count,
    '并发未超限': peakRunning <= max,
    '出现排队': peakWaiting >= 1,
    '每个任务槽位合法': slots.every((s) => s >= 0 && s < max),
  };

  console.log(`[burst] 采样 ${samples} 次，耗时 ${Date.now() - startedAt}ms`);
  console.log(`[burst] 任务 ${jobs.length}：完成 ${ok}，失败 ${failed}`);
  console.log(`[burst] running 峰值=${peakRunning}（上限 ${max}）  waiting 峰值=${peakWaiting}`);
  console.log(`[burst] 槽位取值=${JSON.stringify([...new Set(slots)])}`);
  for (const [k, v] of Object.entries(checks)) console.log(`  ${v ? '✓' : '✗'} ${k}`);

  const pass = Object.values(checks).every(Boolean);
  console.log(pass ? '[burst] ✅ 通过' : '[burst] ❌ 未通过');
  process.exit(pass ? 0 : 1);
}

main().catch((e) => {
  console.error('[burst] 失败:', e.message);
  process.exit(2);
});


