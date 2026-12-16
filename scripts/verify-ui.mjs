// Optional browser acceptance. Run from repository root after npm ci and cargo build.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-visual-'));
console.log(ws);
for (const port of [8021, 5183])
  await new Promise((resolve, reject) => {
    let s = createServer();
    s.on('error', reject);
    s.listen(port, '127.0.0.1', () => s.close(resolve));
  });
const ui = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'apps/ui', '--strictPort'], {
  stdio: 'ignore',
  windowsHide: true,
});
const engine = spawn(
  process.env.AGENTDESK_EXE || path.resolve('src-tauri/target/debug/agentdesk.exe'),
  ['--headless'],
  { env: { ...process.env, AGENTDESK_WORKSPACE: ws }, stdio: 'ignore', windowsHide: true },
);
let browser;
try {
  const base = 'http://127.0.0.1:5183/';
  for (let n = 0; n < 60; n++) {
    if (
      await fetch(base + 'api/config')
        .then((r) => r.ok)
        .catch(() => false)
    )
      break;
    await sleep(200);
  }
  assert.equal((await (await fetch(base + 'api/config')).json()).workspace, ws);
  await fetch(base + 'api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"agentMode":"skill"}',
  });
  const prep = (...args) =>
    execFileSync('python', ['-X', 'utf8', 'scripts/prepare_site.py', ...args], { encoding: 'utf8' });
  const sample = 'eval/data/site/';
  const csv = path.join(ws, 'test.csv'),
    jsonl = path.join(ws, 'test.jsonl');
  fs.writeFileSync(csv, '现象描述,原因\n开机失败,读取失败\n开机失败,读取失败\n,原因未知');
  assert.equal(JSON.parse(prep('convert', csv, jsonl)).accepted, 1);
  fs.copyFileSync(sample + 'history.jsonl', path.join(ws, 'history.jsonl'));
  prep('install', ws, 'knowledge', jsonl, '--apply');
  assert.equal(fs.readFileSync(path.join(ws, 'history.jsonl'), 'utf8'), fs.readFileSync(jsonl, 'utf8'));
  const backups = path.join(ws, 'site-backups');
  prep('rollback', ws, path.join(backups, fs.readdirSync(backups)[0]), '--apply');
  assert.equal(
    fs.readFileSync(path.join(ws, 'history.jsonl'), 'utf8'),
    fs.readFileSync(sample + 'history.jsonl', 'utf8'),
  );
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const p = await browser.newPage({ viewport: { width: 1360, height: 850 } }),
    errors = [];
  p.setDefaultTimeout(9000);
  p.on('pageerror', (e) => errors.push(e.message));
  const shot = (name) => p.screenshot({ path: path.join(ws, name + '.png') });
  const audit = [];
  async function measure(key) {
    if (!process.env.AUDIT) return;
    const { width: w, height: h } = p.viewportSize();
    let report = await p.evaluate(() => {
      const visible = (e) =>
        e.getBoundingClientRect().width > 0 &&
        e.getBoundingClientRect().height > 0 &&
        e.checkVisibility();
      let nodes = [...document.querySelectorAll('body *')].filter(visible);
      const items = nodes.filter(
        (e) =>
          e.matches(
            'button,input,select,textarea,h1,h2,h3,.card,.stat,.nav-item,th,td,.tag,.ph,.toolbar,.sidebar,.page,.card__h,.app__main,[role=button],dialog,svg,summary,.notify-card',
          ) || Array.from(e.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim()),
      );
      const details = items.map((e) => {
        const r = e.getBoundingClientRect(),
          style = getComputedStyle(e);
        const clipped =
          e.clientWidth > 0 &&
          e.scrollWidth > e.clientWidth + 2 &&
          style.overflowX !== 'auto' &&
          style.overflowX !== 'scroll';
        const tall =
          e.clientHeight > 0 && e.scrollHeight > e.clientHeight + 2 && style.overflowY === 'hidden';
        const outside = r.right > window.innerWidth + 1 || r.left < 0;
        return {
          node: e.tagName + '.' + String(e.className).slice(0, 44),
          text: (e.innerText || e.placeholder || '').trim().slice(0, 30),
          x: Math.round(r.x),
          y: Math.round(r.y),
          w: Math.round(r.width),
          h: Math.round(r.height),
          font: style.fontSize,
          weight: style.fontWeight,
          line: style.lineHeight,
          clipped,
          tall,
          outside,
          ellipsis: style.textOverflow === 'ellipsis',
        };
      });
      const controls = items.filter((e) => e.matches('button,select,input,textarea,.nav-item'));
      const overlaps = [];
      for (let i = 0; i < controls.length; i++)
        for (let j = i + 1; j < controls.length; j++) {
          let a = controls[i],
            b = controls[j];
          // A modal intentionally covers the inert controls on the page below.
          if (a.closest('dialog:modal') !== b.closest('dialog:modal')) continue;
          if (a.contains(b) || b.contains(a)) continue;
          const x = a.getBoundingClientRect(),
            y = b.getBoundingClientRect();
          if (
            Math.min(x.right, y.right) - Math.max(x.left, y.left) > 3 &&
            Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 3
          )
            overlaps.push([a.outerHTML.slice(0, 55), b.outerHTML.slice(0, 55)]);
        }
      return { details, overlaps };
    });
    const flags = report.details.filter((d) => (d.clipped || d.tall || d.outside) && !d.ellipsis);
    console.log(
      w,
      key,
      report.details.length,
      flags.length,
      report.overlaps.length,
      flags
        .slice(0, 3)
        .map((d) => d.node + ' ' + d.text.slice(0, 8))
        .join(' | '),
    );
    audit.push({ key, w, h, ...report });
  }
  const goto = async (k) => {
    await p.goto(base + '#/' + k);
    await sleep(500);
  };
  const click = (t) => p.getByRole('button', { name: t, exact: true }).first().click();
  await goto('jobs');
  await shot('jobs');
  assert.equal(await p.locator('html').getAttribute('data-theme'), 'light');
  await p.getByText('手动诊断', { exact: false }).first().click();
  await p.locator('dialog textarea').first().fill('设备无法启动 device=A17');
  await p.locator('input[type=file]').setInputFiles(
    fs
      .readdirSync(sample)
      .filter((s) => s.endsWith('.log'))
      .map((s) => sample + s),
  );
  await measure('manual');
  await shot('manual');
  await click('开始诊断');
  await p.locator('.ev-list details').first().waitFor();
  await p.getByText('对外简报预览').waitFor();
  await p.getByRole('button', { name: '复制简报' }).waitFor();
  assert(!/fs\.log|A17|EACCES/.test(await p.locator('.brief-preview p').innerText()));
  await click('DEBUG 2');
  assert.equal(await p.locator('.ev-list details').count(), 2);
  await shot('detail');
  const detailUrl = p.url();
  await p.getByLabel('实际原因').fill('启动配置读取失败');
  await click('提交复核');
  await goto('knowledge');
  await click('审核通过');
  await p.getByText('已通过', { exact: true }).waitFor();
  await click('参与诊断');
  await p.getByPlaceholder('输入现象，查看相似原因').fill('启动配置');
  await click('检索');
  await p
    .getByText(/排序分/)
    .first()
    .waitFor();
  await shot('knowledge');
  await goto(detailUrl.split('#/')[1]);
  await p.getByLabel('实际原因').fill('配置目录授权缺失');
  await click('生成复盘草稿');
  await p.getByLabel(/原文特征/).fill('EACCES');
  await click('载入合成样例');
  await click('运行隔离对照');
  await p.getByText(/对照通过 · 1 .*2/).waitFor();
  await p
    .locator('.toasts')
    .evaluateAll((items) => items.forEach((e) => (e.style.visibility = 'hidden')));
  await p.locator('.app__main').evaluate((e) => (e.scrollTop = 0));
  await shot('evolution');
  await p
    .locator('.toasts')
    .evaluateAll((items) => items.forEach((e) => e.style.removeProperty('visibility')));
  const feature = p.getByLabel(/原文特征/);
  await feature.fill('edited');
  assert.equal(await p.getByRole('button', { name: '发布候选' }).count(), 0);
  await feature.fill('EACCES');
  await p.getByLabel(/已审核证据/).check();
  await click('发布候选');
  await p.getByLabel(/确认仅撤回/).check();
  await click('撤回发布');
  await p.getByText(/已撤回 · 配置目录授权缺失/).waitFor();
  await goto('skills');
  await p.locator('.studio-grid button').first().click();
  await p.getByLabel(/试跑日志/).fill('hikari pool saturation 99%');
  await click('试跑规则');
  await p.locator('.studio pre').waitFor();
  await shot('skills');
  await goto('connect');
  await click('添加本地服务模板');
  await shot('connect');
  await goto('settings');
  await click('添加代码库');
  await shot('settings');
  await goto('jobs');
  await click('模拟消息');
  await sleep(1500);
  if (process.env.AUDIT) {
    await p.addStyleTag({ content: '.toasts{display:none!important}' });
    for (const [w, h] of [
      [1024, 680],
      [1440, 900],
    ]) {
      await p.setViewportSize({ width: w, height: h });
      for (const key of [
        'jobs',
        'detail',
        'incidents',
        'skills',
        'knowledge',
        'connect',
        'policy',
        'rules',
        'settings',
        'evaluation',
        'evolution',
        'metrics',
        'logs',
        'system',
      ]) {
        await goto(key === 'detail' ? detailUrl.split('#/')[1] : key);
        if (key === 'evolution') {
          assert(
            await p.locator('.sidebar').evaluate((e) => e.scrollHeight <= e.clientHeight + 1),
            '导航栏超高',
          );
        }
        if (key === 'settings') await click('添加代码库');
        if (key === 'skills') await p.locator('.studio-grid button').first().click();
        await p.locator('.app__main').evaluate((e) => (e.scrollTop = 0));
        await sleep(220);
        await measure(key);
        await shot(key + w);
      }
    }
  }
  await goto('jobs');
  await p.getByText('手动诊断', { exact: false }).first().click();
  await p.locator('dialog textarea').first().fill('启动失败 device=A17');
  const big = path.join(ws, 'early-debug.log');
  fs.writeFileSync(
    big,
    'INFO device=A17 open\nERROR device=A17 EACCES early\n' + ('x'.repeat(1023) + '\n').repeat(9216),
  );
  await p.locator('input[type=file]').setInputFiles(big);
  await click('开始诊断');
  await p
    .getByText(/全文扫描/)
    .first()
    .waitFor({ timeout: 30000 });
  await p.locator('.ev-list summary').filter({ hasText: 'early-debug.log:2' }).first().waitFor();
  await shot('large-log');
  await goto('jobs');
  fs.writeFileSync(
    path.join(ws, 'logs', 'case.agentdesk.json'),
    JSON.stringify({
      version: 1,
      packageId: 'UI-01',
      parserVersion: 'fixture-v1',
      status: 'ready',
      files: [{ path: 'early-debug.log', source: 'debug' }],
    }),
  );
  fs.copyFileSync(big, path.join(ws, 'logs', 'early-debug.log'));
  await p.getByText('手动诊断', { exact: false }).first().click();
  await p.locator('dialog textarea').first().fill('device=A17');
  await p.locator('dialog textarea').last().fill('case.agentdesk.json');
  await click('开始诊断');
  await p.getByText(/日志包 UI-01/).waitFor({ timeout: 30000 });
  await p
    .getByText(/缓存命中/)
    .first()
    .waitFor();
  await shot('bundle');
  await goto('logs');
  const scrollArea = p.locator('.evlog').first();
  await scrollArea.waitFor();
  await scrollArea.evaluate((e) => (e.scrollTop = e.scrollHeight));
  await sleep(250);
  assert((await scrollArea.locator('.ev').count()) > 0);
  assert((await scrollArea.locator('.ev').count()) < 60);
  await goto('metrics');
  await p.getByText('日志扫描与缓存').first().waitFor();

  await goto('evaluation');
  await click('冻结内置样例');
  await p
    .getByText(/七源验证样例/)
    .first()
    .waitFor({ state: 'attached', timeout: 15000 });
  for (const label of ['V0', 'V1']) {
    await p.getByPlaceholder('例如 V0 · 未适配').fill(label);
    await click('开始综合评测');
    await p.getByText(new RegExp(label + ' · 3 次诊断')).waitFor({ timeout: 30000 });
    if (label === 'V0') await click('运行评测');
  }
  await p.locator('.eval select').first().selectOption({ index: 2 });
  await click('执行对比');
  await p.locator('.eval-gate').waitFor();
  await measure('comparison');
  await shot('comparison');
  await click('用例明细');
  assert.equal(await p.locator('.eval tbody tr').count(), 3);
  await measure('cases');
  await shot('cases');
  await p.locator('.eval tbody select').first().selectOption('true_positive');
  await p.locator('.eval h3').filter({ hasText: '复核 1' }).waitFor();
  await p.setViewportSize({ width: 380, height: 170 });
  await goto('notify');
  await measure('notification');
  await shot('notification');
  if (process.env.AUDIT) fs.writeFileSync(path.join(ws, 'audit.json'), JSON.stringify(audit, null, 2));
  await click('关闭');
  assert.equal(await p.locator('.notify-card').count(), 0);
  assert.deepEqual(errors, []);
  console.log(
    'PASS UI / evolution + rollback / evaluation + comparison / manual + upload / review / search / skill / MCP form / settings / chat / notify / import + rollback',
  );
} finally {
  await browser?.close();
  ui.kill();
  engine.kill();
}
