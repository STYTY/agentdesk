/**
 * ACP handshake probe against a real agent (`opencode acp`).
 *
 * Sends initialize → session/new → session/prompt and dumps every frame, so the
 * client implementation matches reality instead of the spec we assumed.
 *
 * Usage: node scripts/probe-acp.mjs [cwd]
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { resolveOpencode, describeSearchPaths } from '../apps/engine/src/agent/opencode-path.mjs';

const bin = resolveOpencode();
console.log('[probe] opencode binary:', bin ?? 'NOT FOUND');
if (!bin) {
  console.log('[probe] searched:', describeSearchPaths());
  process.exit(1);
}

const cwd = process.argv[2] ?? path.resolve('.');
console.log('[probe] cwd:', cwd);

const child = spawn(bin, ['acp', '--cwd', cwd], {
  cwd,
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
});

const send = (method, params, id) => {
  const frame = { jsonrpc: '2.0', id, method, params };
  child.stdin.write(JSON.stringify(frame) + '\n');
  console.log('>>>', JSON.stringify(frame).slice(0, 260));
};

let buf = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    console.log('<<<', line.slice(0, 1500));
  }
});

child.stderr.setEncoding('utf8');
child.stderr.on('data', (c) => {
  const t = String(c).trim();
  if (t) console.log('[stderr]', t.slice(0, 400));
});

child.on('error', (e) => console.log('[spawn error]', e.message));
child.on('exit', (code) => console.log('[exit]', code));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await sleep(1200);

send(
  'initialize',
  {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: false }, terminal: false },
    clientInfo: { name: 'agentdesk', version: '0.1.0' },
  },
  1,
);

await sleep(2500);
send('session/new', { cwd, mcpServers: [] }, 2);

await sleep(3000);
console.log('--- done probing, killing ---');
try {
  child.kill();
} catch {
  /* ignore */
}
await sleep(400);
process.exit(0);
