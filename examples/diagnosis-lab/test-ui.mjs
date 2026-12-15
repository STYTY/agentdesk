import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const p = await browser.newPage({ viewport: { width: 1360, height: 860 } });
  p.setDefaultTimeout(3000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  p.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  await p.goto(
    new URL(
      process.argv[2] === 'portable' ? '../../dist/AgentDesk-Diagnosis-Lab.html' : 'index.html',
      import.meta.url,
    ).href,
  );
  const click = (id) => p.click('#' + id);
  const values = () => p.locator('.stat b').allTextContents();
  assert.equal((await values())[0], '16', JSON.stringify(errors));
  await p.screenshot({ path: join(tmpdir(), 'adlab-chat.png') });
  await click('reset');
  await click('step');
  assert.equal((await values())[0], '2');
  await click('play');
  await p.waitForTimeout(360);
  await click('play');
  assert((await values())[0] > 2);
  await click('baseline');
  await p.uncheck('#cfg-autoFiles');
  await click('apply');
  assert.equal((await values())[2], '6');
  assert.match(await p.innerText('#diff'), /7 → 6/);
  await click('restore');
  await click('next');
  assert.equal((await values())[1], '5');
  await p.selectOption('#sample', 'load');
  await click('baseline');
  await p.fill('#cfg-slots', '1');
  await click('apply');
  assert.match(await p.innerText('#diff'), /2 → 1/);
  await p.fill('#cfg-slots', '0');
  await click('apply');
  assert(await p.isVisible('#error'));
  await click('restore');
  for (const width of [1440, 1024, 390]) {
    await p.setViewportSize({ width, height: 800 });
    for (const tab of ['chat', 'schedule']) {
      await click(tab);
      assert(
        await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        'overflow ' + tab + ' ' + width,
      );
    }
    if (width === 1024) await p.screenshot({ path: join(tmpdir(), 'adlab-schedule.png') });
  }
  await click('chat');
  await p.setInputFiles('#file', {
    name: 'safe.jsonl',
    mimeType: 'text/plain',
    buffer: Buffer.from(
      JSON.stringify({
        id: 'msg',
        at: 1,
        room: 'work',
        user: 'u1',
        text: '<img src=x>失败',
        device: 'A17',
        mentions: ['desk'],
      }),
    ),
  });
  await p.getByText('<img src=x>失败', { exact: true }).waitFor();
  assert.equal(await p.locator('img').count(), 0);
  const dl = p.waitForEvent('download');
  await click('export');
  assert.match((await dl).suggestedFilename(), /^chat-/);
  assert.deepEqual(errors, []);
  console.log('PASS offline UI, stepping, playback, A/B, invalid controls, import/export, 3 widths');
} finally {
  await browser.close();
}
