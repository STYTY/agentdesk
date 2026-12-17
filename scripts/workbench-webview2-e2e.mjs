// WebView2 E2E over WebView2's remote-debugging port (after CUA approval was
// unavailable). Requires a portable app instance launched with
// WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=9222 ...'.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const cdp = process.env.WEBVIEW2_CDP || 'http://127.0.0.1:9222';
const engine = process.env.WEBVIEW2_ENGINE || 'http://127.0.0.1:8021/api';

async function main() {
  const cfg = await fetch(engine + '/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentMode: 'skill', historyMode: 'off', triageMode: 'off', debounceMs: 100 }),
  });
  if (!cfg.ok) throw new Error('engine config failed: ' + cfg.status);
  const browser = await chromium.connectOverCDP(cdp);
  try {
    const pages = browser.contexts().flatMap((c) => c.pages());
    const page = pages.find((p) => p.url().includes('tauri.localhost')) ?? pages[0];
    if (!page) throw new Error('no WebView2 page');
    const consoleErrors = [];
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    const txt = await page.locator('body').innerText();
    if (!txt.includes('命令中心') || !txt.includes('Tauri 2 · WebView2') || !txt.includes('引擎正常')) {
      throw new Error('WebView2 shell/status not loaded correctly');
    }
    console.log('SHELL ok — 命令中心 + Tauri 2 · WebView2 + 引擎正常');
    await page.locator('.wb-rail__item', { hasText: 'Agent 对话' }).click();
    await page.locator('h1', { hasText: 'Agent 对话' }).waitFor({ timeout: 15000 });
    await page.locator('.wb-convlist .btn').evaluate((el) => el.click());
    await page.locator('.wb-composer textarea').evaluate((el, value) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, 'A17 启动超时，验证 WebView2 自动诊断');
    await page.locator('.wb-composer .btn--primary').evaluate((el) => el.click());
    const status = page.locator('.wb-realjob').first();
    await status.waitFor({ timeout: 20000 });
    await page.waitForFunction(
      () => {
        const t = document.querySelector('.wb-realjob')?.textContent ?? '';
        return t.includes('真实结论') || t.includes('失败') || t.includes('受阻') || t.includes('已取消');
      },
      undefined,
      { timeout: 40000 },
    );
    const statusText = (await status.innerText()).replace(/\s+/g, ' ');
    const jobId = /JOB-\d+/.exec(statusText)?.[0];
    if (!jobId) throw new Error('automatic real JOB not linked in WebView2: ' + statusText);
    const detail = await (await fetch(`${engine}/jobs/${jobId}`)).text();
    if (!detail.includes('WebView2 自动诊断')) throw new Error('real job detail missing prompt');
    console.log('AGENT-AUTO', statusText.slice(0, 170));

    await page.locator('.wb-rail__item', { hasText: '知识管理' }).evaluate((el) => el.click());
    await page.locator('h1', { hasText: '知识管理' }).waitFor({ timeout: 15000 });
    await page.locator('.wb-md-preview.vditor-reset h1').first().waitFor({ timeout: 20000 });
    console.log('KNOWLEDGE Vditor rendered in WebView2');
    if (consoleErrors.length) throw new Error('console errors: ' + consoleErrors.join(' | '));
    console.log('WEBVIEW2 E2E PASS');
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('WEBVIEW2 E2E FAIL', err?.stack || err);
  process.exit(1);
});
