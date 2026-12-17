// End-to-end verification for the workbench UI against the local engine.
// Prerequisites: engine on 127.0.0.1:8021 and built UI preview on 127.0.0.1:5183.
// Usage: PLAYWRIGHT_CORE=<path to playwright-core> node scripts/workbench-e2e.mjs
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shotDir = process.env.WORKBENCH_SCREENSHOTS || path.join(root, 'docs', 'design', 'screenshots');
fs.mkdirSync(shotDir, { recursive: true });
const base = process.env.WORKBENCH_URL || 'http://127.0.0.1:5183/';
const executablePath = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

const errors = [];
const consoleErrors = [];
const externalRequests = [];
const failedResponses = [];
let passed = 0;

function ok(name, detail = '') {
  passed += 1;
  console.log(`PASS ${String(passed).padStart(2, '0')} ${name}${detail ? ' — ' + detail : ''}`);
}

async function main() {
  const browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  // Make the Ask code-source assertion self-contained: point the test repo at
  // the UI store where buildAgentReply actually lives (test workspace only).
  const repoRes = await fetch(base + 'api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      repos: [{ name: 'workbench-ui', path: path.join(root, 'apps', 'ui', 'src', 'store'), kind: 'code' }],
    }),
  });
  if (!repoRes.ok) throw new Error(`failed to configure E2E code repo: HTTP ${repoRes.status}`);
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') {
      consoleErrors.push(m.text());
      console.log('CONSOLE-ERROR', m.text(), m.location().url);
    }
  });
  page.on('requestfailed', (req) => console.log('REQUEST-FAILED', req.url(), req.failure()?.errorText));
  page.on('request', (req) => {
    const u = req.url();
    if (/^https?:/i.test(u) && !u.startsWith(base.replace(/\/$/, ''))) externalRequests.push(u);
  });
  page.on('response', (res) => {
    if (res.status() >= 400) {
      failedResponses.push(`${res.status()} ${res.url()}`);
      console.log('HTTP-ERROR', res.status(), res.url());
    }
  });

  const shot = async (name) => {
    await page.screenshot({ path: path.join(shotDir, name) });
    console.log(`SHOT ${name}`);
  };
  const heading = async (text) => {
    await page.locator('h1', { hasText: text }).first().waitFor({ timeout: 15000 });
  };
  const text = async (t, timeout = 15000) => {
    await page.getByText(t, { exact: false }).first().waitFor({ timeout });
  };

  // 1. Default route → command center + six rail modules.
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await heading('命令中心');
  const railText = (await page.locator('.wb-rail__item').allTextContents()).join('|');
  for (const item of ['工作台', '聊天诊断', 'Agent 对话', '主动诊断', '查询与问询', '知识管理']) {
    if (!railText.includes(item)) throw new Error(`rail missing ${item}: ${railText}`);
  }
  ok('default route is command center; six workbench modules in rail', railText.replace(/\s+/g, ' '));
  await page.getByText('最近处理', { exact: false }).waitFor();
  await text('JOB-', 15000);
  ok('command center reads real jobs from engine (/api/jobs) and shows recent job row');
  await shot('impl-workbench-command.png');

  // 2. Command bar intent → Agent page with prefilled draft (not auto-sent).
  await page.locator('.wb-cmdbar input').fill('订单库连接池打满 502');
  await page.locator('.wb-cmd-sugg__item').first().waitFor({ timeout: 5000 });
  ok('command bar shows intent suggestions for natural language', (await page.locator('.wb-cmd-sugg__item').count()) + ' candidates');
  await page.locator('.wb-cmdbar input').press('Enter');
  await heading('Agent 对话');
  const draftValue = await page.locator('.wb-composer textarea').inputValue();
  if (draftValue !== '订单库连接池打满 502') throw new Error(`agent draft mismatch: ${draftValue}`);
  ok('command bar Enter navigates to Agent dialog and only prefills draft');
  await shot('impl-workbench-agent.png');

  // 3. Sequential command: agent answer path is read-only and renders.
  const beforeMessages = await page.locator('.wb-agmsg').count();
  await page.locator('.wb-composer textarea').fill('七类日志如何解析');
  await page.locator('.wb-composer textarea').press('Enter');
  await page.getByText('七类日志由 manifest 描述', { exact: false }).first().waitFor({ timeout: 10000 });
  const afterMessages = await page.locator('.wb-agmsg').count();
  if (afterMessages <= beforeMessages) throw new Error('agent reply not appended');
  ok('Agent answer path appends a read-only answer card');

  // 3b. Diagnosis card can submit plain text to the real manual-diagnosis pipeline.
  const diagnosisCard = page.locator('.wb-agcard', { hasText: '诊断结论' }).first();
  let realJobId = '';
  const submitReal = diagnosisCard.getByRole('button', { name: '提交真实诊断' });
  if (await submitReal.count()) {
    await submitReal.click();
    await page.waitForURL(/#\/jobs\/JOB-\d+/, { timeout: 15000 });
    await page.locator('.crumb').waitFor({ timeout: 15000 });
    realJobId = page.url().split('#/')[1].split('/').pop();
    ok('Agent diagnosis submits text to real engine /api/manual and opens real job', page.url().split('#/')[1]);
    await page.locator('.wb-rail__item', { hasText: 'Agent 对话' }).click();
    await heading('Agent 对话');
  } else {
    const existingStatus = diagnosisCard.locator('.wb-realjob').first();
    await existingStatus.waitFor({ timeout: 15000 });
    realJobId = /JOB-\d+/.exec(await existingStatus.innerText())?.[0] ?? '';
    if (!realJobId) throw new Error('persisted real job id missing');
    ok('Agent diagnosis was already submitted and real job id persisted', realJobId);
  }
  const realStatus = page.locator('.wb-realjob', { hasText: realJobId }).first();
  await realStatus.waitFor({ timeout: 15000 });
  await page.waitForFunction(
    (id) => Array.from(document.querySelectorAll('.wb-realjob')).some((el) => el.textContent?.includes(id) && !el.textContent?.includes('读取中')),
    realJobId,
    { timeout: 15000 },
  );
  ok('Agent card backfills real job status/verdict via /api/jobs/{id}', (await realStatus.innerText()).replace(/\s+/g, ' ').slice(0, 120));
  await page.waitForFunction(
    (id) => Array.from(document.querySelectorAll('.wb-realjob')).some((el) => el.textContent?.includes(id) && el.textContent?.includes('真实结论')),
    realJobId,
    { timeout: 45000 },
  );
  ok('Agent card receives and persists formal real conclusion when job reaches terminal state', (await realStatus.innerText()).replace(/\s+/g, ' ').slice(0, 160));
  const linkedText = (await realStatus.innerText()).replace(/\s+/g, ' ');
  if (!/AD-\d+ ↔ 真实任务 JOB-\d+/.test(linkedText)) {
    throw new Error(`local case ↔ real JOB linkage missing: ${linkedText}`);
  }
  ok('Agent card shows local case ↔ real JOB linkage', linkedText.slice(0, 80));
  await page.waitForTimeout(900);
  const registry = await (await fetch(base + 'api/workbench/cases')).json();
  const registered = registry.cases.find((c) => c.id === 'AD-2418');
  if (!registered || registered.realJobId !== realJobId || registered.status !== 'done') {
    throw new Error(`case registry not synced: ${JSON.stringify(registered)}`);
  }
  ok('backend /api/workbench/cases registry stores linked case with realJobId and synced status', `${registered.id}→${registered.realJobId} ${registered.status}`);

  // 4. Chat diagnosis reuses existing real JobsPage / JobDetailPage.
  await page.goto(base + '#/jobs', { waitUntil: 'domcontentloaded' });
  await heading('诊断任务');
  const subnavText = (await page.locator('.wb-subnav .nav-item').allTextContents()).join('|');
  for (const label of ['诊断任务', '故障归并', '诊断技能', '案例知识库', 'Agent 与 MCP', '策略执行', '触发规则', '诊断进化', '评测中心', '指标看板', '运行日志', '系统状态', '设置']) {
    if (!subnavText.replace(/\s+/g, '').includes(label.replace(/\s+/g, ''))) throw new Error(`subnav missing ${label}: ${subnavText}`);
  }
  ok('chat diagnosis module keeps all 13 original pages as submodules');
  await page.locator('tr.is-clickable').first().waitFor({ timeout: 15000 });
  await shot('impl-workbench-chat-jobs.png');
  await page.locator('tr.is-clickable').first().click();
  await page.locator('.crumb').waitFor({ timeout: 15000 });
  await page.getByText('任务信息', { exact: false }).first().waitFor({ timeout: 10000 });
  ok('diagnosis task row opens the existing real job detail page');
  await shot('impl-workbench-chat-detail.png');

  // 5. Navigate via rail (SPA) to command center, then proactive flow.
  await page.locator('.wb-rail__item', { hasText: '工作台' }).click();
  await heading('命令中心');
  await page.locator('.wb-rail__item', { hasText: '主动诊断' }).click();
  await heading('主动诊断');
  await page.locator('.wb-routine').first().getByRole('button', { name: /试跑/ }).click();
  await page.getByText('试跑：A04 启动超时', { exact: false }).first().waitFor({ timeout: 8000 });
  ok('proactive trial run adds a pending candidate');
  const realTrial = page.locator('.wb-pro-detail .wb-casecard', { hasText: '巡检试跑已提交真实诊断' });
  await realTrial.waitFor({ timeout: 15000 });
  const trialText = (await realTrial.innerText()).replace(/\s+/g, ' ');
  if (!/JOB-\d+/.test(trialText)) throw new Error(`proactive real trial job id missing: ${trialText}`);
  ok('proactive trial run submits a real diagnosis job and links candidate', trialText.slice(0, 80));
  await page.locator('.wb-cand', { hasText: '试跑：A04 启动超时' }).first().click();
  await page.getByRole('button', { name: '确认成单' }).click();
  const openCase = page.getByRole('button', { name: /打开问题 AD-/ }).first();
  await openCase.waitFor({ timeout: 8000 });
  const caseLabel = (await openCase.innerText()).trim();
  await openCase.click();
  await heading('查询与问询');
  await page.locator('.wb-answer h2').filter({ hasText: 'AD-' }).first().waitFor({ timeout: 8000 });
  ok('confirming candidate creates local case and opens it in ask', caseLabel);

  // 6. Ask: query, sources, read-only modal, then bring to Agent.
  await page.locator('.wb-qbar input').fill('连接池');
  await page.locator('.wb-qbar input').press('Enter');
  const realJobSource = page.locator('.wb-source', { hasText: 'JOB-2401' }).first();
  await realJobSource.waitFor({ timeout: 10000 });
  ok('ask merges real engine history jobs from /api/jobs into sources', (await realJobSource.innerText()).replace(/\s+/g, ' ').slice(0, 100));
  await page.locator('.wb-qbar input').fill('buildAgentReply');
  await page.locator('.wb-qbar input').press('Enter');
  const realCodeSource = page.locator('.wb-source').filter({ has: page.locator('.wb-source__ic--code') }).first();
  await realCodeSource.waitFor({ timeout: 10000 });
  ok('ask maps real code repository citation from /api/knowledge/search to a code source', (await realCodeSource.innerText()).replace(/\s+/g, ' ').slice(0, 100));
  await page.locator('.wb-qbar input').fill('EACCES 配置读取失败');
  await page.locator('.wb-qbar input').press('Enter');
  await page.getByText('配置读取失败会中止启动', { exact: false }).first().waitFor({ timeout: 8000 });
  await page.locator('.wb-source').first().waitFor({ timeout: 5000 });
  const sourceCount = await page.locator('.wb-source').count();
  ok('ask returns structured answer with cited/uncited sources', `${sourceCount} visible source cards in current tab`);
  await page.waitForTimeout(3600);
  await shot('impl-workbench-ask.png');
  await page.locator('.wb-source').first().click();
  await page.locator('.wb-modal').waitFor({ timeout: 5000 });
  await page.locator('.wb-modal .icon-btn').click();
  await page.getByRole('button', { name: '带入 Agent 对话' }).click();
  await heading('Agent 对话');
  const askDraft = await page.locator('.wb-composer textarea').inputValue();
  if (!askDraft.includes('EACCES')) throw new Error(`ask→agent draft mismatch: ${askDraft}`);
  ok('ask source modal opens/closes; bring-to-Agent only prefills draft');

  // 7. Knowledge docs with real Vditor preview + local assets + import/source read-only.
  await page.locator('.wb-rail__item', { hasText: '知识管理' }).click();
  await heading('知识管理');
  await page.locator('.wb-kmdoc', { hasText: 'EACCES 配置读取失败' }).first().click();
  await page.locator('.wb-md-preview.vditor-reset').waitFor({ timeout: 20000 });
  await page.locator('.wb-md-preview.vditor-reset h1').filter({ hasText: 'EACCES 配置读取失败' }).first().waitFor({ timeout: 20000 });
  ok('Vditor preview renders imported/seed Markdown in read-only knowledge page');
  const bodyText = await page.locator('.wb-kmdocs').innerText();
  for (const forbidden of ['通过并发布', '提交审核', '复审到期']) {
    if (bodyText.includes(forbidden)) throw new Error(`review UI should not exist: ${forbidden}`);
  }
  ok('knowledge page has no review/publish/edit workflow');
  await shot('impl-workbench-knowledge.png');

  await page.getByRole('tab', { name: '源码' }).click();
  const src = await page.locator('.wb-km-source').innerText();
  if (!src.includes('# EACCES 配置读取失败')) throw new Error('source view missing markdown');
  ok('source tab shows raw Markdown as read-only preformatted text');

  const importInput = page.locator('.wb-kmdocs input[type=file]');
  await importInput.setInputFiles({
    name: 'e2e-import.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# E2E 导入文档\n\n## 结论\n\n通过 Vditor 只读预览查看。\n\n- 仅导入与查看\n'),
  });
  await page.locator('.wb-md-preview.vditor-reset h1').filter({ hasText: 'E2E 导入文档' }).first().waitFor({ timeout: 20000 });
  await page.getByText('通过 Vditor 只读预览查看', { exact: false }).first().waitFor({ timeout: 10000 });
  ok('importing a UTF-8 Markdown file adds it to list and renders with Vditor');
  await page.waitForTimeout(3600);
  await shot('impl-workbench-knowledge-import.png');

  // Security: imported Markdown must not execute scripts/handlers or keep javascript: links.
  await importInput.setInputFiles({
    name: 'unsafe-xss.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from([
      '# XSS 安全样本',
      '',
      '<script>window.__wbXss = "script"</script>',
      '',
      '<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" onerror="window.__wbXss = \'img\'">',
      '',
      '<iframe src="https://example.com/embed"></iframe>',
      '',
      '<img src="https://example.com/tracker.png" alt="remote">',
      '',
      '[危险链接](javascript:alert(1))',
      '',
      '正常段落仍可读。',
    ].join('\n')),
  });
  await page.locator('.wb-md-preview.vditor-reset h1').filter({ hasText: 'XSS 安全样本' }).first().waitFor({ timeout: 20000 });
  const xss = await page.evaluate(() => {
    const el = document.querySelector('.wb-md-preview');
    return {
      executed: window.__wbXss ?? null,
      scripts: el ? el.querySelectorAll('script').length : -1,
      handlers: el ? el.querySelectorAll('[onerror],[onclick],[onload]').length : -1,
      iframes: el ? el.querySelectorAll('iframe,object,embed').length : -1,
      remoteMedia: el
        ? Array.from(el.querySelectorAll('img,source,video,audio')).filter((m) => /^https?:/i.test(m.getAttribute('src') ?? '')).length
        : -1,
      jsLinks: el
        ? Array.from(el.querySelectorAll('a')).filter((a) => (a.getAttribute('href') ?? '').trim().toLowerCase().startsWith('javascript:')).length
        : -1,
      text: el ? el.textContent?.includes('正常段落仍可读。') : false,
    };
  });
  console.log('XSS-CHECK', JSON.stringify(xss));
  if (
    xss.executed !== null ||
    xss.scripts !== 0 ||
    xss.handlers !== 0 ||
    xss.jsLinks !== 0 ||
    xss.iframes !== 0 ||
    xss.remoteMedia !== 0 ||
    !xss.text
  ) {
    throw new Error(`Vditor sanitization check failed: ${JSON.stringify(xss)}`);
  }
  ok('Vditor preview + sanitizer strip script/event handlers/javascript: links/iframes/remote media');

  // 8. Real persistence: reload and confirm the imported Markdown came back from SQLite.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await heading('知识管理');
  const persistedDoc = page.locator('.wb-kmdoc', { hasText: 'E2E 导入文档' }).first();
  await persistedDoc.waitFor({ timeout: 15000 });
  await persistedDoc.click();
  await page.locator('.wb-md-preview.vditor-reset h1').filter({ hasText: 'E2E 导入文档' }).first().waitFor({ timeout: 20000 });
  ok('imported Markdown survives reload via file-backed /api/workbench/knowledge');

  // 9. Agent real attachment: selected file is uploaded via /api/manual/file and submitted with /api/manual.
  await page.locator('.wb-rail__item', { hasText: 'Agent 对话' }).click();
  await heading('Agent 对话');
  await page.locator('.wb-convlist .btn').click();
  await page.locator('.wb-thread input[type=file]').setInputFiles({
    name: 'e2e-debug.log',
    mimeType: 'text/plain',
    buffer: Buffer.from('2026-12-17 10:00:00 INFO e2e attachment evidence E4711\n'),
  });
  await page.locator('.wb-composer textarea').fill('A17 启动超时，带真实日志');
  await page.locator('.wb-composer textarea').press('Enter');
  const newDiagnosis = page.locator('.wb-agcard').filter({ hasText: '诊断结论' }).last();
  const autoStatus = newDiagnosis.locator('.wb-realjob').first();
  await autoStatus.waitFor({ timeout: 20000 });
  const autoText = (await autoStatus.innerText()).replace(/\s+/g, ' ');
  const attachmentJobId = /JOB-\d+/.exec(autoText)?.[0];
  if (!attachmentJobId) throw new Error(`automatic real diagnosis job missing: ${autoText}`);
  const attachmentDetail = await (await fetch(base + `api/jobs/${attachmentJobId}`)).text();
  if (!attachmentDetail.includes('e2e-debug.log')) {
    throw new Error(`real uploaded attachment missing from ${attachmentJobId}`);
  }
  ok('Agent automatically submits diagnosis with real selected file via /api/manual/file and /api/manual', attachmentJobId);

  // 10. Global safety: no console/page errors, no external network from Vditor/preview.
  if (errors.length) throw new Error('page errors: ' + errors.join(' | '));
  if (consoleErrors.length) throw new Error('console errors: ' + consoleErrors.join(' | '));
  if (externalRequests.length) throw new Error('external requests: ' + externalRequests.join(' | '));
  if (failedResponses.length) throw new Error('failed responses: ' + failedResponses.join(' | '));
  ok('no page/console errors and no external network requests during E2E');

  console.log(`\nE2E PASS: ${passed} checks.`);
  await browser.close();
}

main().catch(async (err) => {
  console.error('E2E FAIL:', err?.stack || err);
  if (errors.length) console.error('page errors:', errors);
  if (consoleErrors.length) console.error('console errors:', consoleErrors.slice(0, 10));
  if (externalRequests.length) console.error('external requests:', externalRequests);
  if (failedResponses.length) console.error('failed responses:', failedResponses);
  process.exit(1);
});
