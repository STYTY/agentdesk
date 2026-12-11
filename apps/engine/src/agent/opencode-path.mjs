/**
 * Locate the `opencode` binary.
 *
 * Users install it in wildly different ways (npm global, homebrew, cargo, plain
 * download), so we probe in order and let OPENCODE_BIN win outright.
 */
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const WIN = process.platform === 'win32';

function candidates() {
  const out = [];
  if (process.env.OPENCODE_BIN) out.push(process.env.OPENCODE_BIN);

  // 1. on PATH
  try {
    const cmd = WIN ? 'where' : 'which';
    const raw = execFileSync(cmd, ['opencode'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    for (const line of raw.split(/\r?\n/)) {
      const p = line.trim();
      if (!p) continue;
      // prefer the real binary over the .cmd shim
      if (WIN && /\.(cmd|ps1)$/i.test(p)) {
        const dir = path.dirname(p);
        out.push(path.join(dir, 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'));
      }
      out.push(p);
    }
  } catch {
    /* not on PATH */
  }

  // 2. npm global root
  try {
    const root = execFileSync(WIN ? 'npm.cmd' : 'npm', ['root', '-g'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: WIN,
    }).trim();
    out.push(path.join(root, 'opencode-ai', 'bin', WIN ? 'opencode.exe' : 'opencode'));
  } catch {
    /* npm not available */
  }

  // 3. well-known per-user locations
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (WIN) {
    out.push(
      path.join(home, 'Apps', 'npm-global', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'),
      path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'),
      path.join(home, 'AppData', 'Roaming', 'npm', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'),
    );
  } else {
    out.push(
      path.join(home, '.opencode', 'bin', 'opencode'),
      path.join(home, '.local', 'bin', 'opencode'),
      '/usr/local/bin/opencode',
      '/opt/homebrew/bin/opencode',
    );
  }
  return out.filter(Boolean);
}

let cached;
export function resolveOpencode() {
  if (cached !== undefined) return cached;
  for (const p of candidates()) {
    try {
      if (existsSync(p)) {
        cached = p;
        return cached;
      }
    } catch {
      /* ignore */
    }
  }
  cached = null;
  return cached;
}

export function describeSearchPaths() {
  return candidates();
}
