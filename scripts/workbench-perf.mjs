// Workbench UI performance baseline probe (not a formal W01-W09 acceptance run).
// Prereqs: engine on 127.0.0.1:8021 and built UI preview on 127.0.0.1:5183.
// Usage: PLAYWRIGHT_CORE=<path> node scripts/workbench-perf.mjs
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const base = process.env.WORKBENCH_URL || 'http://127.0.0.1:5183/';
const executablePath = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

async function main() {
  const browser = await chromium.launch({ headless: true, executablePath });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    let t = performance.now();
    await page.goto(base + '#/workbench', { waitUntil: 'domcontentloaded' });
    await page.locator('h1', { hasText: '命令中心' }).waitFor({ timeout: 30000 });
    await page.locator('.wb-launch').first().waitFor({ timeout: 30000 });
    const coldCommandCenterMs = Math.round(performance.now() - t);

    const pageInfo = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      const paints = Object.fromEntries(
        performance.getEntriesByType('paint').map((p) => [p.name, Math.round(p.startTime)]),
      );
      const resources = performance.getEntriesByType('resource').map((r) => ({
        name: r.name.replace(location.origin, ''),
        ms: Math.round(r.duration),
        kb: Math.round((r.transferSize || 0) / 1024),
      }));
      const jobsCalls = resources.filter((r) => r.name.startsWith('/api/jobs'));
      const vditorLoaded = resources.some((r) => r.name.includes('vditor'));
      return {
        nav: nav ? { domContentLoaded: Math.round(nav.domContentLoadedEventEnd), loadEvent: Math.round(nav.loadEventEnd) } : null,
        paints,
        apiJobsRequests: jobsCalls.length,
        apiJobsMaxMs: jobsCalls.length ? Math.max(...jobsCalls.map((r) => r.ms)) : null,
        vditorLoadedOnCommandCenter: vditorLoaded,
        resourceCount: resources.length,
        jsHeapMiB: performance.memory ? Math.round((performance.memory.usedJSHeapSize / 1048576) * 10) / 10 : null,
      };
    });

    t = performance.now();
    await page.locator('.wb-rail__item', { hasText: '知识管理' }).click();
    await page.locator('h1', { hasText: '知识管理' }).waitFor({ timeout: 30000 });
    await page.locator('.wb-md-preview.vditor-reset h1').first().waitFor({ timeout: 30000 });
    const knowledgeVditorMs = Math.round(performance.now() - t);

    const after = await page.evaluate(() => ({
      jsHeapMiB: performance.memory ? Math.round((performance.memory.usedJSHeapSize / 1048576) * 10) / 10 : null,
      vditorResources: performance
        .getEntriesByType('resource')
        .filter((r) => r.name.includes('vditor'))
        .map((r) => r.name.replace(location.origin, '').replace('/vditor/dist/js/', '')),
    }));

    console.log(JSON.stringify({
      note: 'synthetic local workspace; headless Chromium; single run; not W01-W09 acceptance',
      coldCommandCenterMs,
      knowledgeVditorMs,
      pageInfo,
      after,
      pageErrors: errors.length,
    }, null, 2));
    if (errors.length) process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('PERF FAIL', err?.stack || err);
  process.exit(1);
});
