#!/usr/bin/env node
/**
 * Lock verification.
 *
 * `package-lock.json` and `Cargo.lock` already pin the full tree. This script
 * guards the things a lockfile cannot:
 *
 *   1. nobody re-introduces a `^` / `~` range in the manifests
 *   2. the manifests and the lockfiles agree (a hand-edited version that the
 *      lock does not have would fail later, at `npm ci` / `cargo build --locked`)
 *   3. the toolchain is pinned, not floating on `stable`
 *
 * Run: npm run verify:lock   (also part of `npm run check`)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const notes = [];

const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(root, p));

/* ── 1. lockfiles present ─────────────────────────────────────────── */

for (const [file, hint] of [
  ['package-lock.json', 'npm install'],
  ['src-tauri/Cargo.lock', 'cargo build'],
]) {
  if (!exists(file)) problems.push(`缺少 ${file}（先跑 ${hint}）`);
}

/* ── 2. no version ranges in manifests ────────────────────────────── */

const RANGE = /^[\^~><=*]|^\d+\.x|^latest$|^\*$/;

function checkManifest(file) {
  const pkg = JSON.parse(read(file));
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
      if (RANGE.test(spec) || /^\d+(\.\d+){0,2}\s*-/.test(spec)) {
        problems.push(`${file} · ${name} = "${spec}" 不是精确版本（用 x.y.z）`);
      }
      if (/^workspace:/.test(spec)) continue;
    }
  }
  return pkg;
}

checkManifest('package.json');
checkManifest('apps/ui/package.json');

/* ── 3. manifest ↔ lockfile agreement ─────────────────────────────── */

const lock = JSON.parse(read('package-lock.json'));
const resolved = lock.packages ?? {};
const findResolved = (name) => {
  const hit = Object.keys(resolved).find(
    (k) => k === `node_modules/${name}` || k.endsWith(`/node_modules/${name}`),
  );
  return hit ? resolved[hit].version : null;
};

for (const file of ['package.json', 'apps/ui/package.json']) {
  const pkg = JSON.parse(read(file));
  for (const [name, spec] of Object.entries({
    ...(pkg.dependencies ?? {}),
    ...(pkg.devDependencies ?? {}),
  })) {
    const got = findResolved(name);
    if (!got) {
      problems.push(`${file} · ${name} 在 package-lock.json 里没有解析结果`);
    } else if (got !== spec) {
      problems.push(`${file} · ${name} 声明 ${spec}，lock 里是 ${got}`);
    }
  }
}

/* ── 4. Cargo direct deps pinned exactly ──────────────────────────── */

const cargoToml = read('src-tauri/Cargo.toml');

/** Lines belonging to a given `[section]`, without the section header. */
function depLines(name) {
  const out = [];
  let cur = null;
  for (const raw of cargoToml.split('\n')) {
    const t = raw.trim();
    if (t.startsWith('[')) {
      cur = t.replace(/[[\]]/g, '');
      continue;
    }
    if (cur === name) out.push(t);
  }
  return out;
}

const cargoLock = read('src-tauri/Cargo.lock');
const lockedVersion = (name) => {
  const re = new RegExp(`\\[\\[package\\]\\]\\nname = "${name}"\\nversion = "([^"]+)"`);
  return cargoLock.match(re)?.[1] ?? null;
};

let cargoPinned = 0;
for (const dep of ['dependencies', 'build-dependencies', 'dev-dependencies']) {
  for (const line of depLines(dep)) {
    if (!line || line.startsWith('#')) continue;
    // `name = "=1.2.3"` or `name = { version = "=1.2.3", features = [...] }`
    const m =
      line.match(/^([A-Za-z0-9_-]+)\s*=\s*"([^"]+)"/) ??
      line.match(/^([A-Za-z0-9_-]+)\s*=\s*\{[^}]*version\s*=\s*"([^"]+)"/);
    if (!m) continue;
    const [, name, spec] = m;
    if (!spec.startsWith('=')) {
      problems.push(`Cargo.toml · ${name} = "${spec}" 未锁定（用 "=x.y.z"）`);
      continue;
    }
    cargoPinned += 1;
    const pinned = spec.slice(1);
    const got = lockedVersion(name);
    if (got && got !== pinned) {
      problems.push(`Cargo.toml · ${name} 锁定 ${pinned}，Cargo.lock 里是 ${got}`);
    }
  }
}

/* ── 5. toolchain pinned ──────────────────────────────────────────── */

if (!exists('rust-toolchain.toml')) {
  problems.push('缺少 rust-toolchain.toml（Rust 版本会跟着 stable 漂移）');
} else {
  const channel = read('rust-toolchain.toml').match(/channel\s*=\s*"([^"]+)"/)?.[1] ?? '';
  if (!/^\d+\.\d+\.\d+$/.test(channel)) {
    problems.push(`rust-toolchain.toml · channel = "${channel}" 不是精确版本`);
  } else {
    notes.push(`Rust  ${channel}`);
  }
}

if (!exists('.nvmrc')) {
  problems.push('缺少 .nvmrc');
} else {
  const nv = read('.nvmrc').trim();
  if (!/^\d+\.\d+\.\d+$/.test(nv)) problems.push(`.nvmrc = "${nv}" 不是精确版本`);
  else notes.push(`Node  ${nv}`);
}

if (exists('.npmrc')) {
  const npmrc = read('.npmrc');
  if (!/save-exact\s*=\s*true/.test(npmrc)) {
    problems.push('.npmrc 未设置 save-exact=true（新装的包会带 ^ 前缀）');
  }
} else {
  problems.push('缺少 .npmrc（save-exact 不会生效）');
}

/* ── report ───────────────────────────────────────────────────────── */

const npmPinned = Object.keys(resolved).filter((k) => k.startsWith('node_modules/')).length;

console.log('版本锁定检查');
console.log(`  npm 锁定包  ${npmPinned}`);
console.log(`  cargo 直接依赖锁定  ${cargoPinned}`);
for (const n of notes) console.log(`  ${n}`);

if (problems.length === 0) {
  console.log('\n✓ 全部通过：清单精确、与 lock 一致、工具链固定');
  process.exit(0);
}

console.log(`\n✗ ${problems.length} 个问题：`);
for (const p of problems) console.log(`  - ${p}`);
process.exit(1);
