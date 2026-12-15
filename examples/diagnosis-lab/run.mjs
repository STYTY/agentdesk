import './replay.js';
import './scheduler.js';
import './samples.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const { replay, schedule, messages, load, policy, limits } = globalThis.DiagnosisLab;
const [mode = 'chat', path = '-', settings = '-', out, baseline] = process.argv.slice(2);
assert(
  ['chat', 'schedule'].includes(mode),
  'node run.mjs chat|schedule [input.jsonl|-] [settings.json|-] [report.json] [baseline.json]',
);
const read = (p) =>
  readFileSync(p, 'utf8')
    .replace(/^\uFEFF/, '')
    .trim();
const contents = path === '-' ? null : read(path);
const input =
  contents == null
    ? mode === 'chat'
      ? messages
      : load
    : contents.startsWith('[')
      ? JSON.parse(contents)
      : contents
          .split(/\r?\n/)
          .filter((x) => x.trim())
          .map((x) => JSON.parse(x));
const config = settings === '-' ? {} : JSON.parse(read(settings));
for (const k of Object.keys(config)) assert(['chat', 'schedule'].includes(k), '不支持的配置分组 ' + k);
for (const [name, defaults] of [
  ['chat', policy],
  ['schedule', limits],
])
  for (const k of Object.keys(config[name] || {})) assert(Object.hasOwn(defaults, k), '未知参数 ' + k);
const applied = { chat: { ...policy, ...config.chat }, schedule: { ...limits, ...config.schedule } };
const hash = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const chat = mode === 'chat' ? replay(input, applied.chat) : null;
const execution = schedule(chat ? chat.tasks : input, applied.schedule);
const summary = { events: input.length, requests: execution.tasks.length, ...execution.stats };
const report = {
  schema: 1,
  mode,
  inputHash: hash(input),
  settingsHash: hash(applied),
  settings: applied,
  summary,
  chat,
  execution,
};
if (baseline) {
  const old = JSON.parse(read(baseline));
  assert(
    old.schema === 1 && old.mode === mode && old.inputHash === report.inputHash,
    '模式或输入不一致，拒绝比较',
  );
  const diff = {};
  for (const k of Object.keys(summary))
    if (summary[k] !== old.summary[k]) diff[k] = [old.summary[k], summary[k]];
  const trace = (r) => (r.chat ? r.chat.trace : r.execution.log);
  const group = (r) => {
    const map = new Map();
    for (const e of trace(r)) {
      const k = JSON.stringify([e.room ?? e.scope, e.id]);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push([e.at, e.action ?? e.state, e.reason]);
    }
    return map;
  };
  const a = group(old),
    b = group(report);
  const changes = [...new Set([...a.keys(), ...b.keys()])]
    .filter((k) => hash(a.get(k) ?? []) !== hash(b.get(k) ?? []))
    .map((k) => ({ key: JSON.parse(k), before: a.get(k) ?? [], after: b.get(k) ?? [] }));
  report.comparison = { baseline: old.settingsHash, diff, changes };
  console.log('变化', diff, '变化消息或任务', changes.length);
}
if (out) writeFileSync(out, JSON.stringify(report, null, 2), { flag: 'wx' });
console.log(JSON.stringify(summary));
if (!out) console.table((chat ? chat.trace : execution.log).slice(-30));
