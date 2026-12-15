import './replay.js';
import './scheduler.js';
import { scenarios } from './scenarios.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const { replay, schedule } = globalThis.DiagnosisLab;
const rows = readFileSync(new URL('../../docs/chat-trigger-cases.csv', import.meta.url), 'utf8')
  .trim()
  .split(/\r?\n/)
  .slice(1);
assert.equal(rows.length, 81);
const results = {};
const failures = [];
for (const row of rows) {
  const [id, , , action, count, runs] = row.split(',');
  const { events, initial, until } = scenarios[id];
  const r = replay(events, {}, until, initial);
  results[id] = r;
  const actualCases = r.cases.filter(
    (c) => c.version > 0 && !initial.some((i) => i.origin.id === c.messages[0]),
  ).length;
  const actions = r.trace.map((x) => x.action);
  const final =
    r.tasks.length > 1
      ? 'SPLIT'
      : r.tasks[0]
        ? actions.find((a) => ['UPDATE', 'RERUN', 'RUN'].includes(a))
        : actions.at(-1);
  if (final !== action || r.tasks.length !== +runs || actualCases !== +count)
    failures.push([id, action, final, actualCases, r.tasks.length, actions]);
  assert.deepEqual(r, replay(events, {}, until, initial));
}
assert.deepEqual(failures, []);
assert.equal(Object.keys(results).length, 81);
const task = (id) => results[id].tasks[0];
assert.equal(task('A01').at, 5);
assert.equal(task('B08').files.length, 7);
assert.equal(task('B08').at, 10);
assert.equal(task('B09').at, 35);
assert.deepEqual(task('B12').files, ['filteredA17']);
assert(results.B13.cases[0].partial);
assert.deepEqual(results.C01.cases[0].people, ['u1', 'u2']);
assert.deepEqual(results.C02.cases[0].hashes, []);
assert.deepEqual(results.C05.cases[0].people, ['u1', 'u2']);
assert.equal(results.D04.cases[0].hashes.length, 4);
assert.equal(task('D05').at, 60);
assert.equal(task('D05').files.length, 4);
assert.equal(task('F07').at, 30);
assert.equal(results.F11.trace.filter((e) => e.action === 'STATUS').length, 20);
assert.equal(replay(scenarios.F02.events, { lookback: 119 }).tasks.length, 0);
assert.equal(replay(scenarios.B02.events, { autoFiles: false }).tasks.length, 0);
console.log('PASS 81 chat scenarios + boundary, association and determinism checks');
import './samples.js';
const { messages, load } = globalThis.DiagnosisLab;
const all = replay(messages);
assert.equal(all.tasks.length, 7);
assert.equal(all.cases.length, 6);
assert.deepEqual(schedule(all.tasks).stats, {
  calls: 5,
  peak: 2,
  spent: 5500,
  remaining: 500,
  waitP95: 37,
  elapsed: 127,
  fallback: 1,
  done: 6,
  duplicate: 0,
  canceled: 0,
});
const base = { at: 0, device: 'A17', id: 'a', agentSec: 10 };
const run = (entries, settings) =>
  schedule(
    entries.map((x) => ({ ...base, ...x })),
    settings,
  );
const tests = {
  'all levels': () =>
    assert.deepEqual(
      run([
        { query: true },
        { id: 'b', ruleHit: true },
        { id: 'c', historyHit: true },
        { id: 'd' },
        { id: 'e', needsTool: true, canTool: true },
      ]).tasks.map((t) => t.level),
      ['L0', 'L1', 'L2', 'L3', 'L4'],
    ),
  'conflict escalates': () =>
    assert.equal(run([{ historyHit: true, ruleHit: true, conflict: true }]).tasks[0].level, 'L3'),
  'missing inputs': () => assert.equal(run([{ missing: true }]).tasks[0].state, 'waiting'),
  'de-duplicate': () => assert.equal(run([{}, {}]).stats.duplicate, 1),
  'device serial': () => assert.equal(run([{}, { id: 'b' }]).tasks[1].start, 10),
  'case serial': () => assert.equal(run([{}, { version: 2, device: 'B03' }]).tasks[1].start, 10),
  'parallel slots': () => assert.equal(run([{}, { device: 'B03', id: 'b' }]).stats.peak, 2),
  priority: () => assert.equal(run([{ priority: 0 }, { id: 'b', priority: 3 }]).tasks[1].start, 0),
  age: () =>
    assert.equal(
      run(
        [
          { priority: 3, agentSec: 45 },
          { id: 'b', priority: 0 },
          { id: 'c', at: 43, priority: 3 },
        ],
        { age: 10 },
      ).tasks[1].start,
      45,
    ),
  'cancel queued': () => assert.equal(run([{}, { id: 'b', cancelAt: 4 }]).stats.calls, 1),
  'cancel running': () => assert.equal(run([{ cancelAt: 2 }, { id: 'b' }]).tasks[1].start, 2),
  timeout: () => assert.equal(run([{}], { timeout: 9 }).stats.fallback, 1),
  'timeout equality': () => assert.equal(run([{}], { timeout: 10 }).stats.done, 1),
  'queue expiry': () => assert.equal(run([{}, { id: 'b' }], { queue: 10 }).stats.fallback, 1),
  disabled: () => assert.equal(schedule(load, { agent: false }).stats.calls, 0),
  'tools denied': () => assert.equal(run([{ needsTool: true, canTool: false }]).stats.calls, 0),
  'tools exhausted': () => assert.equal(run([{ needsTool: true, canTool: true, tools: 3 }]).stats.calls, 0),
  'token ceiling': () => assert.equal(run([{}, { id: 'b' }], { tokenBudget: 800 }).stats.calls, 1),
  'bad references': () => assert.equal(run([{ badRef: true }]).stats.fallback, 1),
  'tool failure': () => assert.equal(run([{ failed: true }]).stats.fallback, 1),
  'invalid config': () => assert.throws(() => schedule(load, { slots: 0 })),
  'no overlap under load': () => {
    for (const slots of [1, 2, 4, 8]) {
      const r = schedule(
        Array.from({ length: 150 }, (_, i) => ({
          ...base,
          id: 'J' + i,
          at: i % 10,
          priority: i % 4,
          device: 'D' + (i % 7),
          agentSec: 1 + (i % 5),
        })),
        { slots, queue: 1000, tokenBudget: 200000 },
      );
      assert.equal(r.stats.done, 150);
      assert(r.stats.peak <= slots);
      for (const a of r.tasks)
        for (const b of r.tasks)
          if (a !== b && a.device === b.device) assert(a.end <= b.start || a.start >= b.end);
    }
  },
};
for (const fn of Object.values(tests)) fn();
console.log('PASS', Object.keys(tests).length, 'scheduler checks + integrated replay');

const origin = scenarios.A01.events[0];
assert.equal(replay([origin, { ...origin, rev: 2, at: 40 }]).tasks.length, 1);
assert.equal(replay([{ ...origin, text: '为什么启动失败' }]).tasks.length, 1);
const incomplete = replay([
  origin,
  {
    ...origin,
    id: 'supp',
    at: 9,
    ref: 'm',
    files: [
      { device: 'A17', hash: 'later', state: 'pending' },
      { device: 'A17', hash: 'new' },
    ],
  },
]);
assert.equal(incomplete.tasks.length, 1);
assert.equal(incomplete.trace.at(-1).action, 'ASK');
assert.equal(replay([origin, { ...origin, kind: 'delete', rev: 2, at: 9 }]).tasks[0].cancelAt, 9);
assert.equal(run([{ priority: 0 }, { version: 2, priority: 3 }]).tasks[0].start, 0);
console.log('PASS revision, pending supplement, cancellation and version ordering checks');
