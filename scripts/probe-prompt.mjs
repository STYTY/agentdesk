/**
 * ACP prompt probe — the full turn against a real agent.
 *
 * Validates: session/prompt → session/update stream → agent→client permission
 * requests → stop reason. Answers permission requests with our never-ask policy
 * shape so we see whether redirection actually works.
 *
 * Usage: node scripts/probe-prompt.mjs
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { resolveOpencode } from '../apps/engine/src/agent/opencode-path.mjs';

const ROOT = path.resolve('workspace');
const LOG_DIR = path.join(ROOT, 'logs');
if (!existsSync(LOG_DIR)) mkdirSync(LOG_DIR, { recursive: true });

const LOG_FILE = path.join(LOG_DIR, 'order-api.log');
writeFileSync(
  LOG_FILE,
  [
    '2026-12-11T13:58:02.114Z INFO  order-api started pid=4821 version=2.14.3',
    '2026-12-11T13:58:11.902Z WARN  hikari pool saturation 91% active=182 idle=12 waiting=36',
    '2026-12-11T13:58:12.004Z ERROR jdbc: PostgreSQL: FATAL: remaining connection slots are reserved',
    '2026-12-11T13:58:12.101Z ERROR request failed status=502 path=/api/orders/detail',
    '2026-12-11T13:59:44.220Z WARN  pool saturation 100% active=200 idle=0 waiting=210',
    '2026-12-11T14:00:02.778Z ERROR HikariPool-1 - Connection is not available, request timed out after 30000ms',
    '2026-12-11T14:00:31.551Z ERROR jdbc: PostgreSQL: FATAL: remaining connection slots are reserved',
    '2026-12-11T14:01:10.009Z INFO  cron ledger-reconcile started batch=37',
    '2026-12-11T14:01:12.443Z WARN  transaction 67 opened, idle in transaction for 118s',
    '2026-12-11T14:01:58.310Z ERROR request failed status=502 path=/api/orders/list',
    '',
  ].join('\n'),
);

const bin = resolveOpencode();
if (!bin) {
  console.log('[probe] opencode not found');
  process.exit(1);
}

const child = spawn(bin, ['acp', '--cwd', ROOT], {
  cwd: ROOT,
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
});

let nextId = 10;
const pending = new Map();

function rpc(method, params, id = nextId++) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((resolve) => pending.set(id, resolve));
}
function respond(id, result) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  console.log('   ↩ reply', JSON.stringify(result).slice(0, 200));
}

let buf = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }

    if (msg.id != null && msg.method == null) {
      const r = pending.get(msg.id);
      if (r) {
        pending.delete(msg.id);
        r(msg.result ?? msg.error);
      }
      continue;
    }

    if (msg.method === 'session/update') {
      const u = msg.params?.update ?? {};
      switch (u.sessionUpdate) {
        case 'agent_message_chunk':
          process.stdout.write(u.content?.text ?? '');
          break;
        case 'tool_call':
          console.log(`\n[TOOL] ${u.title ?? u.kind} :: ${JSON.stringify(u.rawInput ?? {}).slice(0, 200)}`);
          break;
        case 'tool_call_update':
          if (u.status) console.log(`[TOOL ${u.status}]`);
          break;
        case 'available_commands_update':
          console.log('[CMDS]', u.availableCommands?.map((c) => c.name).join(', '));
          break;
        default:
          console.log(`[${u.sessionUpdate}]`, JSON.stringify(u).slice(0, 160));
      }
      continue;
    }

    if (msg.method === 'session/request_permission') {
      const opts = msg.params?.options ?? [];
      console.log(
        `\n[PERMISSION] ${JSON.stringify(msg.params?.toolCall?.rawInput ?? msg.params?.toolCall?.title ?? '').slice(0, 180)}`,
        'options:',
        opts.map((o) => o.optionId ?? o.kind).join('|'),
      );
      const allow = opts.find((o) => (o.optionId ?? o.kind ?? '').includes('allow'));
      respond(msg.id, allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' });
      continue;
    }

    console.log('[req]', msg.method, JSON.stringify(msg.params ?? {}).slice(0, 200));
    respond(msg.id, {});
  }
});

child.stderr.setEncoding('utf8');
child.stderr.on('data', (c) => {
  const t = String(c).trim();
  if (t) console.log('[stderr]', t.slice(0, 300));
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await sleep(1500);
const init = await rpc('initialize', {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: 'agentdesk', version: '0.1.0' },
});
console.log('[init]', JSON.stringify(init).slice(0, 300));

const session = await rpc('session/new', { cwd: ROOT, mcpServers: [] });
console.log('[session]', JSON.stringify(session).slice(0, 200));
const sessionId = session.sessionId;

const started = Date.now();
console.log('\n--- prompting ---\n');
const result = await Promise.race([
  rpc('session/prompt', {
    sessionId,
    prompt: [
      {
        type: 'text',
        text: [
          'You are diagnosing a production incident. Read the file logs/order-api.log.',
          'Identify the root cause in at most 3 sentences, and cite the exact log lines you used.',
          'Do not modify any files. Do not run destructive commands.',
        ].join(' '),
      },
    ],
  }),
  sleep(75_000).then(() => ({ timeout: true })),
]);

console.log('\n\n--- stop ---', JSON.stringify(result).slice(0, 400), `in ${Date.now() - started}ms`);
try {
  child.kill();
} catch {
  /* ignore */
}
await sleep(300);
process.exit(0);
