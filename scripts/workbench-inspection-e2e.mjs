// Focused E2E: app-process proactive inspection scheduler runs a due routine
// against the real engine and creates a pending candidate linked to a real JOB.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const base = process.env.WORKBENCH_URL || 'http://127.0.0.1:5183/';
const executablePath = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const browser = await chromium.launch({ headless: true, executablePath });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await fetch(base + 'api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentMode: 'skill', historyMode: 'off', triageMode: 'off', debounceMs: 100 }),
    });
    await page.goto(base + '#/proactive', { waitUntil: 'domcontentloaded' });
    await page.locator('h1', { hasText: '主动诊断' }).waitFor({ timeout: 20000 });

    // Let the provider hydrate and persist its seed routines.
    let state = null;
    for (let i = 0; i < 30; i++) {
      const j = await (await fetch(base + 'api/workbench/state')).json();
      state = j.state;
      if (state?.routines?.length) break;
      await sleep(250);
    }
    if (!state?.routines?.length) throw new Error('workbench state routines not persisted');
    const routines = state.routines.map((r) =>
      r.id === 'R1' ? { ...r, enabled: true, intervalSecs: 2, nextRunAt: Date.now() - 1 } : r,
    );
    const saved = await fetch(base + 'api/workbench/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent: state.agent, cases: [], routines, candidates: state.candidates, knowledgeDocs: [] }),
    });
    if (!saved.ok) throw new Error('failed to save due routine: ' + saved.status);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('h1', { hasText: '主动诊断' }).waitFor({ timeout: 20000 });
    const autoCandidate = page.locator('.wb-cand', { hasText: '巡检自动：启动超时巡检' }).first();
    await autoCandidate.waitFor({ timeout: 20000 });
    await autoCandidate.click();
    const realCard = page.locator('.wb-pro-detail .wb-casecard', { hasText: '巡检试跑已提交真实诊断' });
    await realCard.waitFor({ timeout: 15000 });
    const cardText = (await realCard.innerText()).replace(/\s+/g, ' ');
    const jobId = /JOB-\d+/.exec(cardText)?.[0];
    if (!jobId) throw new Error('no real JOB linked to auto candidate: ' + cardText);
    const jobDetail = await (await fetch(base + `api/jobs/${jobId}`)).text();
    if (!jobDetail.includes('主动巡检定时执行')) throw new Error('auto inspection job question missing');
    console.log('SCHEDULED', cardText.slice(0, 120), '| job=' + jobId);
    const after = await (await fetch(base + 'api/workbench/state')).json();
    const r1 = after.state.routines.find((r) => r.id === 'R1');
    if (!r1 || r1.hits < 13 || !(r1.nextRunAt > Date.now())) throw new Error('routine schedule/hits not advanced: ' + JSON.stringify(r1));
    console.log('ROUTINE', JSON.stringify({ last: r1.last, hits: r1.hits, intervalSecs: r1.intervalSecs, nextRunAtFuture: r1.nextRunAt > Date.now() }));
    if (errors.length) throw new Error('page errors: ' + errors.join(' | '));
    console.log('INSPECTION SCHEDULER E2E PASS');
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('INSPECTION E2E FAIL', err?.stack || err);
  process.exit(1);
});
