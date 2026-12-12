/**
 * 工具调用能力探测：这个免费模型到底会不会调用工具？
 *
 * 这决定了"让 agent 自己去查证据"是否可行，也决定了权限往返次数是否有意义。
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
const toolCalls = [];
const texts = [];
const thoughts = String.length;
let buf = '';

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
      const opts = m.params?.options ?? [];
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { outcome: 'selected', optionId: (opts.find(o => o.kind === 'allow_once') ?? opts[0])?.optionId } }) + '\n');
      toolCalls.push({ kind: 'permission', title: m.params?.toolCall?.title });
      continue;
    }
    if (m.method && m.id !== undefined) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'nope' } }) + '\n');
      continue;
    }
    const u = m.params?.update;
    if (!u) continue;
    if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      toolCalls.push({ kind: u.sessionUpdate, title: u.title ?? u.toolName, status: u.status });
    } else if (u.sessionUpdate === 'agent_message_chunk' && u.content?.text) {
      texts.push(u.content.text);
    }
  }
});

const withTimeout = (p, ms, l) => {
  let t;
  return Promise.race([p, new Promise((_, r) => { t = setTimeout(() => r(new Error(`${l} timeout`)), ms); })]).finally(() => clearTimeout(t));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ask(label, prompt) {
  const { sessionId } = await withTimeout(send('session/new', { cwd, mcpServers: [] }), 30_000, 'new');
  const before = { tools: toolCalls.length, texts: texts.length };
  const t = Date.now();
  const r = await withTimeout(
    send('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }),
    180_000,
    label,
  );
  const ms = Date.now() - t;
  const newTools = toolCalls.slice(before.tools);
  const answer = texts.slice(before.texts).join('');
  console.log(`\n=== ${label} (${ms}ms) ===`);
  console.log('tool_calls:', newTools.length, JSON.stringify(newTools.slice(0, 5)));
  console.log('answer:', answer.slice(0, 400).replace(/\n/g, ' '));
  console.log('usage:', JSON.stringify(r.usage ?? {}));
  return { label, ms, tools: newTools.length, usage: r.usage };
}

async function main() {
  await withTimeout(send('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: false }, terminal: false, subagents: true },
    clientInfo: { name: 'agentdesk-probe', version: '0.0.3' },
  }), 30_000, 'init');

  const rows = [];
  rows.push(await ask('列目录（期望用工具）', '请用你的工具列出当前工作目录下的所有文件名，然后告诉我有几个。'));
  rows.push(await ask('读文件（期望用工具）', '请读取当前目录下的 a.txt 并告诉我内容。'));
  rows.push(await ask('问子agent能力', '你有 task 或 subagent 这类可以派生下级任务的工具吗？直接回答有或没有，并列出你能用的工具名。'));

  console.log('\n--- 汇总 ---');
  for (const r of rows) console.log(`${r.label}: ${r.ms}ms tools=${r.tools} ${JSON.stringify(r.usage ?? {})}`);
  console.log('累计 tool_call/permission 事件:', toolCalls.length, JSON.stringify(toolCalls.slice(0, 8)));
}

main().catch((e) => console.error('fatal:', e.message)).finally(async () => {
  await sleep(300); child.kill('SIGKILL'); process.exit(0);
});
