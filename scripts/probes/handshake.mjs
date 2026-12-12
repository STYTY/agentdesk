/**
 * ACP 握手探针：把每一帧原样打出来。
 *
 * 用途：客户端实现要对着真实帧写，而不是对着规范猜。这是最早的一个探针，
 * 保留它是因为"看原始帧"在排查协议兼容性时仍然最快。
 *
 * 用法：node scripts/probes/handshake.mjs [cwd]
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

function resolveOpencode() {
  if (process.env.OPENCODE_BIN && existsSync(process.env.OPENCODE_BIN)) {
    return process.env.OPENCODE_BIN;
  }
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const candidates = [
    path.join(home, 'Apps', 'npm-global', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'),
    path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'),
    path.join(home, '.local', 'bin', 'opencode'),
    '/usr/local/bin/opencode',
  ];
  for (const p of candidates) if (p && existsSync(p)) return p;
  return null;
}

const bin = resolveOpencode();
console.log('[probe] opencode binary:', bin ?? 'NOT FOUND');
if (!bin) process.exit(1);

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
    clientCapabilities: {
      fs: { readTextFile: true, writeTextFile: false },
      terminal: false,
      subagents: true,
    },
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
