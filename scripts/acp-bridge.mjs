/**
 * ACP bridge — an adapter for agents that do NOT speak ACP natively.
 *
 * The Rust engine launches agents as `ENGINE --cwd <dir>` and speaks ACP over
 * stdio. Not every CLI agent does. This bridge sits in between: it speaks ACP to
 * the engine on stdin/stdout, and translates to the wrapped agent's protocol.
 *
 * Usage:
 *   node scripts/acp-bridge.mjs --agent "some-agent --flag" --cwd <dir>
 *
 * Point the engine at it with:
 *   AGENTDESK_ACP_CMD="node scripts/acp-bridge.mjs --agent \"opencode run\""
 *
 * For a target that already speaks ACP (like `opencode acp`), the bridge is a
 * pure relay — useful for logging every frame, injecting skill prompts, or
 * pinning a working directory.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * Resolve the wrapped agent. `opencode` is frequently installed via npm global
 * and therefore NOT on PATH, so probe the usual locations before giving up.
 */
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
    '/opt/homebrew/bin/opencode',
  ];
  for (const p of candidates) {
    if (p && existsSync(p)) return p;
  }
  return 'opencode'; // last resort: hope it is on PATH
}

function parseArgs(argv) {
  const out = { agent: '', cwd: process.cwd(), log: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--agent') out.agent = argv[++i] ?? '';
    else if (a === '--cwd') out.cwd = argv[++i] ?? out.cwd;
    else if (a === '--log') out.log = true;
  }
  return out;
}

const opts = parseArgs(process.argv.slice(2));

if (!opts.agent) {
  opts.agent = `${resolveOpencode()} acp`;
}

const log = (...a) => {
  if (opts.log) console.error('[bridge]', ...a);
};

// Split "prog arg1 arg2" honouring simple quoting.
function splitCommand(cmd) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (const ch of cmd) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ' ') {
      if (cur) parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

const [prog, ...args] = splitCommand(opts.agent);
if (!prog) {
  console.error('[bridge] no target agent');
  process.exit(1);
}

const extra = args.includes('--cwd') ? [] : ['--cwd', opts.cwd];
log(`spawning ${prog} ${[...args, ...extra].join(' ')} in ${opts.cwd}`);

const child = spawn(prog, [...args, ...extra], {
  cwd: opts.cwd,
  stdio: ['pipe', 'pipe', 'inherit'],
  windowsHide: true,
});

let pending = 0;

// engine → agent
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim()) {
      pending++;
      try {
        const msg = JSON.parse(line);
        // Extension seam: append skill guidance to prompts here if a target
        // needs it, rather than changing the engine.
        if (opts.log && msg.method) log('→', msg.method);
      } catch {
        /* passthrough malformed frames untouched */
      }
      child.stdin.write(line + '\n');
    }
  }
});

process.stdin.on('end', () => {
  try {
    child.stdin.end();
  } catch {
    /* ignore */
  }
});

// agent → engine
let outBuf = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  outBuf += chunk;
  let i;
  while ((i = outBuf.indexOf('\n')) >= 0) {
    const line = outBuf.slice(0, i);
    outBuf = outBuf.slice(i + 1);
    if (line.trim()) {
      if (opts.log) {
        try {
          const msg = JSON.parse(line);
          if (msg.method) log('←', msg.method);
        } catch {
          /* ignore */
        }
      }
      process.stdout.write(line + '\n');
    }
  }
});

child.on('exit', (code) => {
  log(`agent exited ${code}`);
  process.exit(0);
});

child.on('error', (err) => {
  console.error('[bridge] spawn failed:', err.message, '| agent =', opts.agent);
  process.exit(1);
});

const shutdown = () => {
  try {
    child.kill();
  } catch {
    /* ignore */
  }
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
