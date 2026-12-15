// Bridge smoke test only. Isolated local engine, fixed synthetic data, no production IM or model.
import './replay.js';
import './scheduler.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { spawn } from 'node:child_process';
const root = fileURLToPath(new URL('../../', import.meta.url));
const { replay, schedule } = globalThis.DiagnosisLab;
const events = [
  { ruleHit: true },
  { historyHit: true },
  {},
  { needsTool: true, canTool: true },
  { needsTool: true, canTool: false },
].map((work, i) => ({
  id: 'x' + i,
  user: 'u1',
  room: 'work',
  text: '启动失败请定位',
  mentions: ['desk'],
  device: 'A17',
  at: i,
  request: 'test' + i,
  files: [{ hash: 'sample', device: 'A17' }],
  work,
}));
const chat = replay([...events, events[0], { ...events[0], id: 'q', at: 16, text: '进度', files: [] }]);
assert.equal(chat.tasks.length, 5);
const { tasks } = schedule(chat.tasks, { slots: 1 });
assert.deepEqual(
  tasks.map((t) => t.level),
  ['L1', 'L2', 'L3', 'L4', 'LOCAL'],
);
const exe = [
  'bin/AgentDesk.exe',
  'src-tauri/target/release/agentdesk.exe',
  'src-tauri/target/debug/agentdesk.exe',
]
  .map((s) => join(root, s))
  .find((s) => fs.existsSync(s));
assert(exe, '先构建桌面程序或使用完整 ZIP');
const port = createServer();
port.listen(8021, '127.0.0.1');
await once(port, 'listening');
await new Promise((r) => port.close(r));
const ws = fs.mkdtempSync(join(tmpdir(), 'ad-lab-'));
const data = join(root, 'eval/data/site');
async function api(route, body) {
  const r = await fetch('http://127.0.0.1:8021/api/' + route, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  assert(r.ok, route + ' HTTP ' + r.status);
  return r.json();
}
async function poll(fn) {
  for (let i = 0; i < 130; i++) {
    const v = await fn();
    if (v) return v;
    await wait(100);
  }
  throw Error('引擎等待超时');
}
let child;
try {
  fs.mkdirSync(join(ws, 'logs'));
  for (const n of ['debug.log', 'fs.log']) fs.copyFileSync(join(data, n), join(ws, 'logs', n));
  fs.copyFileSync(join(data, 'history.jsonl'), join(ws, 'history.jsonl'));
  fs.copyFileSync(join(root, 'profiles/default/profile.json'), join(ws, 'profile.json'));
  child = spawn(exe, ['--headless'], {
    windowsHide: true,
    stdio: 'ignore',
    cwd: root,
    env: {
      ...process.env,
      AGENTDESK_WORKSPACE: ws,
      AGENTDESK_SKILLS_DIR: join(root, 'examples/skill-acp/01-prompt'),
      AGENTDESK_ACP_CMD: JSON.stringify([process.execPath, join(root, 'eval/site-acp.mjs')]),
    },
  });
  const cfg = await poll(() => api('config').catch(() => null));
  assert.equal(resolve(cfg.workspace), resolve(ws));
  assert(!cfg.config.webhookUrl && !cfg.config.replyCommand);
  let calls = 0;
  for (const t of tasks) {
    const model = t.start !== null;
    const mcpServers =
      t.level === 'L4'
        ? [
            {
              name: 'sample',
              command: process.execPath,
              args: [join(root, 'scripts/site-mcp.mjs'), join(data, 'history.jsonl')],
              env: [],
            },
          ]
        : [];
    await api('config', {
      agentMode: model ? 'opencode' : 'skill',
      historyMode: t.level === 'L2' ? 'on' : 'off',
      mcpServers,
    });
    await api('history/reload', {});
    if (t.level === 'L2') {
      const hit = await api('studio', { op: 'search', text: 'EACCES' });
      assert(hit.hits.some((h) => h.id === 'H01'));
    }
    const { id } = await api('manual', {
      text: '启动停滞 EACCES device=A17 request_id=R1',
      files: ['debug.log', 'fs.log'],
    });
    const { job, events: seen } = await poll(async () => {
      const v = await api('jobs/' + id);
      return ['done', 'failed', 'canceled', 'blocked'].includes(v.job.state) && v;
    });
    assert.equal(job.state, 'done');
    assert.equal(job.skillId, 'startup-access');
    assert.equal(job.report.findings.length, 2);
    assert(!job.report.evidence.some((e) => e.device === 'B03'));
    assert.equal(Boolean(job.report.agent), model);
    if (model) calls++;
    if (t.level === 'L4') {
      assert.match(job.report.agent, /MCP-H01/);
      assert(seen.some((e) => e.type === 'tool_call' && e.name === 'lookup_cases' && e.source === 'agent'));
    }
    console.log(
      'PASS',
      t.id,
      t.level,
      job.skillId,
      job.report.evidence.length,
      'evidence',
      job.durationMs,
      'ms',
    );
  }
  assert.equal(calls, 2);
  console.log(
    'PASS 7 input events -> 5 independent diagnostic routes -> 2 simulated ACP reviews, 1 local MCP lookup',
  );
} finally {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const stopped = once(child, 'exit');
    child.kill();
    await stopped;
  }
  fs.rmSync(ws, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
}
