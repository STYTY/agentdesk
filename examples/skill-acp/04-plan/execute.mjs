// Small fixed registry. No shell commands or executable expressions in the plan.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
export const plan = JSON.parse(await readFile(new URL('./plan.json', import.meta.url), 'utf8'));
export async function execute(dir, review, spec = plan, readLines) {
  const lines =
    readLines ??
    (async (name) =>
      (await readFile(join(dir, name), 'utf8'))
        .replace(/^\uFEFF/, '')
        .trim()
        .split(/\r?\n/));
  const steps = {
    debug: async () =>
      (await lines('debug.log')).filter((s) => /\bdevice=A17\b/.test(s) && /\brequest_id=R1\b/.test(s)),
    filesystem: async () =>
      (await lines('fs.log')).filter((s) => /\bdevice=A17\b/.test(s) && s.includes('EACCES')),
    history: async () =>
      (await lines('history.jsonl'))
        .map((s) => JSON.parse(s))
        .filter((x) => x.symptom.includes('EACCES'))
        .map((x) => x.id),
    compare: ({ debug, filesystem }) => {
      const file = debug.map((s) => s.match(/ open (\/\S+)/)?.[1]).find(Boolean);
      assert(
        file &&
          debug.some((s) => s.includes('open failed rc=13')) &&
          filesystem.some((s) => s.split(/\s+/).includes('path=' + file)),
        '缺少同设备、同路径的必需证据，停止复核',
      );
      return 'A17/R1 打开失败，匹配文件系统 EACCES。关联待验证。';
    },
    review: ({ compare, history }) =>
      review(
        'PLAN-A17 ' +
          compare +
          ' 参考案例 ' +
          history.join(',') +
          '。请复核反证，并在 hypothesis 中附上实验标记 PLAN-A17。',
      ),
  };
  // Validate the entire graph before any execution.
  assert.equal(spec.version, 1);
  const ids = new Set(spec.steps.map((s) => s.id));
  assert.equal(ids.size, spec.steps.length);
  assert.deepEqual(ids, new Set(Object.keys(steps)));
  const pending = new Map(spec.steps.map((s) => [s.id, s.needs]));
  const layers = [];
  while (pending.size) {
    const ready = [...pending]
      .filter(([, deps]) => Array.isArray(deps) && deps.every((d) => ids.has(d) && !pending.has(d)))
      .map(([id]) => id);
    assert(ready.length, '循环依赖或未知依赖');
    layers.push(ready);
    for (const id of ready) pending.delete(id);
  }
  for (const [id, required] of [
    ['compare', ['debug', 'filesystem']],
    ['review', ['compare', 'history']],
  ]) {
    const needs = spec.steps.find((s) => s.id === id).needs;
    assert(
      required.every((k) => needs.includes(k)),
      '缺少必需依赖',
    );
  }
  const result = {};
  for (const layer of layers) {
    console.log('执行层', layer.join(' + '));
    const entries = await Promise.all(layer.map(async (id) => [id, await steps[id](result)]));
    Object.assign(result, Object.fromEntries(entries));
  }
  return result.review;
}
