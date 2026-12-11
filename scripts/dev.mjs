#!/usr/bin/env node
/**
 * Dev orchestrator: starts the mock engine and the Vite dev server together,
 * prefixes their output, and shuts both down on Ctrl+C.
 *
 * Zero dependencies — we deliberately avoid `concurrently`/`npm-run-all`.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const C = {
  engine: '\x1b[38;5;173m',
  ui: '\x1b[38;5;111m',
  dim: '\x1b[2m',
  reset: '\x1b[0m',
};

const children = [];

function launch(name, cmd, args, color) {
  const child = spawn(cmd, args, {
    cwd: root,
    shell: process.platform === 'win32',
    env: { ...process.env, FORCE_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const tag = `${color}${name.padEnd(6)}${C.reset} ${C.dim}│${C.reset} `;
  const pipe = (stream) => {
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) process.stdout.write(tag + line + '\n');
    });
  };
  pipe(child.stdout);
  pipe(child.stderr);

  child.on('exit', (code) => {
    process.stdout.write(`${tag}exited with code ${code}\n`);
  });

  children.push(child);
  return child;
}

console.log(`\n${C.dim}AgentDesk dev — engine :8021 · ui http://127.0.0.1:5183${C.reset}\n`);

launch('engine', process.execPath, ['apps/engine/src/server.mjs'], C.engine);
launch('ui', npmCmd, ['run', 'dev', '--workspace', 'ui'], C.ui);

function shutdown() {
  for (const c of children) {
    if (!c.killed) {
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(c.pid), '/f', '/t'], { stdio: 'ignore' });
        } else {
          c.kill('SIGTERM');
        }
      } catch {
        /* ignore */
      }
    }
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
