// Run from the repository or an unpacked Windows evaluation release. No npm dependencies.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { execute, plan } from './04-plan/execute.mjs';
const dir = fileURLToPath(new URL('.', import.meta.url));
const root = path.resolve(dir, '../..');
const sample = path.join(root, 'eval/data/site');
const exe = [
  'bin/AgentDesk.exe',
  'src-tauri/target/release/agentdesk.exe',
  'src-tauri/target/debug/agentdesk.exe',
]
  .map((s) => path.join(root, s))
  .find((f) => fs.existsSync(f));
assert(exe, '请从完整交付目录运行，或先构建桌面程序');
const markers = { '01': 'PROMPT-A17', '02': 'NATIVE-A17', '03': 'MCP-A17', '04': 'PLAN-A17' };
const mode = process.argv[2] ?? 'all';
const live = process.argv[3] === '--live';
assert(mode === 'all' || Object.hasOwn(markers, mode), '使用 01、02、03、04 或 all');
assert(
  process.argv.length <= 4 || (live && process.argv.length === 5 && mode !== 'all'),
  '仅单个 Demo 支持 --live',
);
async function api(route, data) {
  const r = await fetch('http://127.0.0.1:8021/api/' + route, {
    method: data ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw Error('API ' + route + ' ' + r.status);
  return r.json();
}
async function wait(check, ms) {
  const until = Date.now() + ms;
  do {
    const result = await check();
    if (result) return result;
    await delay(120);
  } while (Date.now() < until);
  throw Error('等待超时，请检查本地引擎或 ACP 配置');
}
async function demo(id, guidance) {
  const server = createServer();
  server.listen(8021, '127.0.0.1');
  await once(server, 'listening');
  await new Promise((resolve) => server.close(resolve));
  const ws = fs.mkdtempSync(path.join(tmpdir(), 'ad-skill-'));
  const logs = path.join(ws, 'logs'),
    skills = path.join(ws, 'skills');
  const names = ['debug.log', 'fs.log'];
  let child;
  try {
    fs.mkdirSync(logs);
    for (const name of names) fs.copyFileSync(path.join(sample, name), path.join(logs, name));
    fs.copyFileSync(path.join(root, 'profiles/default/profile.json'), path.join(ws, 'profile.json'));
    fs.cpSync(path.join(dir, '01-prompt'), skills, { recursive: true });
    if (id === '02')
      fs.cpSync(path.join(dir, '02-native/.opencode'), path.join(ws, '.opencode'), { recursive: true });
    if (guidance) {
      const skill = path.join(skills, 'startup-access/SKILL.md');
      fs.writeFileSync(
        skill,
        fs.readFileSync(skill, 'utf8').split('## prompt')[0] + '## prompt\n\n' + guidance + '\n',
      );
    }
    const acp = live
      ? [process.execPath, path.join(root, 'scripts/acp-bridge.mjs')]
      : [process.execPath, path.join(dir, 'fixture-acp.mjs'), id];
    const env = {
      ...process.env,
      AGENTDESK_ACP_CMD: JSON.stringify(acp),
      AGENTDESK_WORKSPACE: ws,
      AGENTDESK_SKILLS_DIR: skills,
    };
    child = spawn(exe, ['--headless'], { env, cwd: root, windowsHide: true, stdio: 'ignore' });
    let error;
    child.on('error', (e) => {
      error = e;
    });
    const cfg = await wait(() => {
      if (error) throw error;
      assert.equal(child.exitCode, null, 'engine exited');
      return api('config').catch(() => null);
    }, 12000);
    assert.equal(path.resolve(cfg.workspace), ws);
    assert(!cfg.config.webhookUrl && !cfg.config.replyCommand);
    const mcpServers =
      id === '03'
        ? [
            {
              name: 'ad-skills',
              command: process.execPath,
              args: [path.join(dir, '03-mcp/server.mjs')],
              env: [],
            },
          ]
        : [];
    await api('config', {
      agentMode: 'opencode',
      historyMode: 'off',
      snapshotEnabled: true,
      sandboxAgent: true,
      mcpServers,
    });
    const job = await api('manual', { text: '启动停滞 device=A17 request_id=R1', files: names });
    const { job: j, events } = await wait(
      async () => {
        const v = await api('jobs/' + job.id);
        return ['done', 'failed', 'canceled', 'blocked'].includes(v.job.state) ? v : null;
      },
      live ? 190000 : 30000,
    );
    assert.equal(j.state, 'done');
    assert.equal(j.skillId, 'startup-access');
    assert.equal(j.report.findings.length, 2);
    assert(!j.report.evidence.some((e) => e.device === 'B03'));
    const calls = events.filter((e) => e.type === 'tool_call' && e.source === 'agent');
    const report = j.report.agent ?? '';
    console.log(
      id,
      live ? 'OpenCode' : 'offline',
      j.skillId,
      'findings',
      j.report.findings.length,
      'toolCalls',
      calls.length,
      'accepted',
      !!report,
    );
    assert(report, '没有有效的模型引用，请核对 ACP 启动、提示、工具权限和证据表');
    if (!live || id !== '01') assert(report.includes(markers[id]), '未见预期标记，不能确认技能正文到达');
    if (id === '02' || id === '03') {
      const name = id === '02' ? 'skill' : 'get_skill';
      const ok = calls.some(
        (c) =>
          new RegExp('(^|[^a-z])' + name + '($|[^a-z])', 'i').test(c.name) &&
          c.arg.includes('ad-startup-access') &&
          !(id === '02' && c.name.includes('get_skill')) &&
          events.some((e) => e.type === 'tool_result' && e.callId === c.callId && e.exitCode === 0),
      );
      assert(ok, '未能核实工具执行，请查运行时记录，不能仅凭文本标记判成功');
    }
    console.log('PASS', id, live ? '现场验证仍需人工复核证据' : markers[id]);
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    if (live) console.log('现场检查工作区，核对后按现场保留策略清理', ws);
    else if (path.dirname(ws) === path.resolve(tmpdir()) && path.basename(ws).startsWith('ad-skill-'))
      fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
const examples = {
  '01': () => demo('01'),
  '02': () => demo('02', '请调用原生 skill 工具加载 ad-startup-access，遵循正文，包括实验标记。'),
  '03': () =>
    demo('03', '请调用 get_skill 获取 id 为 ad-startup-access 的技能，遵循正文，包括实验标记。'),
  '04': async () => {
    const invalid = structuredClone(plan);
    invalid.steps[0].needs = ['review'];
    let reviews = 0;
    const review = async (text) => {
      reviews++;
      await demo('04', text);
    };
    await assert.rejects(execute(sample, review, invalid), /循环依赖/);
    await assert.rejects(
      execute(sample, review, plan, async (file) =>
        file === 'fs.log'
          ? ['device=B03 path=/cfg/B.ini EACCES']
          : fs.readFileSync(path.join(sample, file), 'utf8').trim().split(/\r?\n/),
      ),
      /必需证据/,
    );
    assert.equal(reviews, 0);
    await execute(sample, review);
    assert.equal(reviews, 1);
  },
};
for (const id of mode === 'all' ? Object.keys(examples) : [mode]) await examples[id]();
