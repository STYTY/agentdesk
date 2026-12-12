/**
 * 子 agent 实测：强制 agent 使用 task 工具，观察是否出现子会话。
 *
 * 关注：
 *   1. 是否出现新的 sessionId（子会话）
 *   2. 是否出现 subagent_update / session_message 事件
 *   3. task 工具的 tool_call 是否可见
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

function resolveOpencode() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  for (const p of [
    process.env.OPENCODE_BIN,
    path.join(home, 'Apps', 'npm-global', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'),
    path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'),
  ].filter(Boolean)) if (existsSync(p)) return p;
  return null;
}

const bin = resolveOpencode();
if (!bin) { console.error('opencode not found'); process.exit(1); }
const cwd = process.argv[2] ?? process.cwd();
const child = spawn(bin, ['acp', '--cwd', cwd], { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

let nextId = 1;
const pending = new Map();
const parentSession = new Set();
const allSessions = new Set();
const events = [];
const text = [];
let buf = '';
let permissions = 0;

function send(method, params) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((res, rej) => pending.set(id, { res, rej }));
}

child.stdout.setEncoding('utf8');
child.stdout.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }

    if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) {
      const p = pending.get(m.id);
      if (p) {
        pending.delete(m.id);
        m.error ? p.rej(Object.assign(new Error(m.error.message), { code: m.error.code })) : p.res(m.result);
      }
      continue;
    }
    if (m.method === 'session/request_permission') {
      permissions++;
      const opts = m.params?.options ?? [];
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: m.id,
        result: { outcome: 'selected', optionId: (opts.find(o => o.kind === 'allow_once') ?? opts[0])?.optionId },
      }) + '\n');
      events.push({ kind: 'permission', sessionId: m.params?.sessionId, title: m.params?.toolCall?.title });
      continue;
    }
    if (m.method && m.id !== undefined) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'nope' } }) + '\n');
      continue;
    }

    const sid = m.params?.sessionId;
    if (sid) allSessions.add(sid);
    const u = m.params?.update;
    const kind = u?.sessionUpdate ?? m.method ?? 'notification';
    events.push({ kind, sessionId: sid, title: u?.title ?? u?.toolName });
    if (kind === 'agent_message_chunk' && u?.content?.text) text.push(u.content.text);
  }
});

const withTimeout = (p, ms, l) => {
  let t;
  return Promise.race([p, new Promise((_, r) => { t = setTimeout(() => r(new Error(`${l} timeout`)), ms); })]).finally(() => clearTimeout(t));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await withTimeout(send('initialize', {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: true, writeTextFile: false },
      terminal: false,
      subagents: true, // 明确声明支持子会话
    },
    clientInfo: { name: 'agentdesk-probe', version: '0.0.4' },
  }), 30_000, 'init');

  const { sessionId } = await withTimeout(send('session/new', { cwd, mcpServers: [] }), 30_000, 'new');
  parentSession.add(sessionId);
  console.log('父会话:', sessionId);

  const before = events.length;
  const prompt =
    '必须使用 task 工具派生一个子 agent（explore 类型），让这个子 agent 去统计当前目录下 .txt 文件的数量，' +
    '然后把它返回的结果告诉我。不要自己直接执行命令，必须走 task 工具。';

  const t = Date.now();
  let res, err;
  try {
    res = await withTimeout(
      send('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }),
      240_000,
      'task prompt',
    );
  } catch (e) { err = e.message; }
  const ms = Date.now() - t;

  const during = events.slice(before);
  const childSessions = [...allSessions].filter((s) => !parentSession.has(s));
  const kinds = [...new Set(during.map((e) => e.kind))];
  const taskCalls = during.filter((e) => /task/i.test(String(e.title ?? '')));

  console.log(`\n耗时: ${ms}ms  ${err ? 'ERR ' + err : ''}`);
  console.log('usage:', JSON.stringify(res?.usage ?? {}));
  console.log('\n所有出现过的 sessionId:', [...allSessions].join(', '));
  console.log('子会话（非父会话）:', childSessions.length ? childSessions.join(', ') : '(无)');
  console.log('本轮事件类型:', JSON.stringify(kinds));
  console.log('权限请求次数:', permissions);
  console.log('task 相关 tool_call:', taskCalls.length, JSON.stringify(taskCalls.slice(0, 6)));
  console.log('\n回答:', text.join('').slice(0, 500).replace(/\n/g, ' '));

  // 判定
  console.log('\n--- 判定 ---');
  console.log('出现子会话      :', childSessions.length > 0 ? '是' : '否');
  console.log('出现 subagent_update:', kinds.some((k) => /subagent/i.test(k)) ? '是' : '否');
  console.log('出现 session_message:', kinds.some((k) => /session_message/i.test(k)) ? '是' : '否');
  console.log('task 工具被调用  :', taskCalls.length > 0 ? '是' : '否');
}

main().catch((e) => console.error('fatal:', e.message)).finally(async () => {
  await sleep(300); child.kill('SIGKILL'); process.exit(0);
});
