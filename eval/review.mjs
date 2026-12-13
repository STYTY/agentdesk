/**
 * 标注/复核工具：把"这条诊断对不对"变成可计算的数据。
 *
 * 为什么单独存 `eval/labels.jsonl` 而不是写回快照：
 * 快照会被重新生成（重跑同一用例会覆盖），标签不该跟着丢；
 * 而且标签是人给的，属于独立证据，不该混进模型产物里。
 *
 * 用法：
 *   node eval/review.mjs --list [N]           # 最近 N 条待复核（默认 20）
 *   node eval/review.mjs --show <jobId>       # 看一条的结论与证据
 *   node eval/review.mjs --set <jobId> <label> [备注]
 *   node eval/review.mjs --unset <jobId>
 *   node eval/review.mjs --stats
 *
 * label 取值：
 *   true_positive   根因正确、可以照做
 *   false_positive  误报（本来不是问题）
 *   wrong_root      诊断指向了错误方向（有结论但错了）
 */

import { existsSync, readFileSync, appendFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LABELS = path.join(root, 'eval', 'labels.jsonl');
const VALID = new Set(['true_positive', 'false_positive', 'wrong_root']);

function resolveSnapshotDir() {
  const candidates = [
    process.env.AGENTDESK_SNAPSHOTS,
    path.join(root, 'workspace', 'snapshots'),
    path.join(root, 'desk', 'workspace', 'snapshots'),
    path.join(root, 'src-tauri', 'target', 'debug', 'workspace', 'snapshots'),
    path.join(root, 'src-tauri', 'target', 'release', 'workspace', 'snapshots'),
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  return candidates[1];
}

function loadLabels() {
  const map = new Map();
  if (!existsSync(LABELS)) return map;
  for (const line of readFileSync(LABELS, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const v = JSON.parse(t);
      if (v.jobId) map.set(v.jobId, v);
    } catch {
      /* 坏行跳过，不阻塞 */
    }
  }
  return map;
}

function snapshots() {
  const dir = resolveSnapshotDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => path.join(dir, f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    .map((f) => {
      try {
        return JSON.parse(readFileSync(f, 'utf8'));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

const brief = (s, n) => (s ?? '').replace(/\s+/g, ' ').slice(0, n);

function cmdList(n) {
  const labels = loadLabels();
  const snaps = snapshots().slice(0, n);
  if (!snaps.length) {
    console.log('[review] 没有快照；先跑一次诊断');
    return 1;
  }
  console.log(`[review] 最近 ${snaps.length} 条（✓=已标注）`);
  for (const s of snaps) {
    const l = labels.get(s.jobId);
    const mark = l ? '✓' : ' ';
    console.log(
      `  ${mark} ${s.jobId}  ${s.result?.state ?? '-'}  ttfi=${s.timing?.ttfi ?? '-'}ms  ${brief(s.result?.verdict, 70)}`,
    );
    console.log(`      Q: ${brief(s.input?.question, 80)}`);
    if (l) console.log(`      标签: ${l.label}${l.note ? ' — ' + l.note : ''}`);
  }
  const total = snapshots().length;
  console.log(`[review] 已标注 ${labels.size} / 快照 ${total}`);
  return 0;
}

function cmdShow(jobId) {
  const s = snapshots().find((x) => x.jobId === jobId);
  if (!s) {
    console.error(`[review] 找不到快照 ${jobId}`);
    return 2;
  }
  const l = loadLabels().get(jobId);
  console.log(`job ${s.jobId}  state=${s.result?.state}  severity=${s.result?.severity ?? '-'}`);
  console.log(`问题: ${s.input?.question ?? ''}`);
  console.log(`结论: ${s.result?.verdict ?? ''}`);
  const findings = s.derived?.skillId ? `skill=${s.derived.skillId}` : 'skill=-';
  console.log(`证据: ${findings} 日志行=${(s.derived?.logLines ?? []).length} 引用=${(s.derived?.citations ?? []).length}`);
  for (const c of (s.derived?.citations ?? []).slice(0, 5)) console.log(`  - ${c.path}:${c.line} ${brief(c.snippet, 80)}`);
  console.log(`标签: ${l ? `${l.label}${l.note ? ' — ' + l.note : ''}（${l.at}）` : '未标注'}`);
  return 0;
}

function cmdSet(jobId, label, note) {
  if (!VALID.has(label)) {
    console.error(`[review] label 必须是 ${[...VALID].join(' / ')}`);
    return 2;
  }
  const s = snapshots().find((x) => x.jobId === jobId);
  if (!s) {
    console.error(`[review] 找不到快照 ${jobId}（标签必须对应真实快照）`);
    return 2;
  }
  // 覆盖同一 jobId 的旧标签：读全量、去掉旧的、追加新的
  const kept = [];
  if (existsSync(LABELS)) {
    for (const line of readFileSync(LABELS, 'utf8').split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try {
        const v = JSON.parse(t);
        if (v.jobId !== jobId) kept.push(JSON.stringify(v));
      } catch {
        /* 丢弃坏行 */
      }
    }
  }
  kept.push(JSON.stringify({ jobId, label, note: note ?? '', at: new Date().toISOString() }));
  writeFileSync(LABELS, kept.join('\n') + '\n', 'utf8');
  console.log(`[review] ${jobId} → ${label}${note ? `（${note}）` : ''}`);
  return 0;
}

function cmdUnset(jobId) {
  if (!existsSync(LABELS)) return 0;
  const kept = readFileSync(LABELS, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .filter((l) => {
      try {
        return JSON.parse(l).jobId !== jobId;
      } catch {
        return false;
      }
    });
  writeFileSync(LABELS, kept.length ? kept.join('\n') + '\n' : '', 'utf8');
  console.log(`[review] 已移除 ${jobId} 的标签`);
  return 0;
}

function cmdStats() {
  const labels = loadLabels();
  const counts = { true_positive: 0, false_positive: 0, wrong_root: 0 };
  for (const l of labels.values()) if (counts[l.label] != null) counts[l.label] += 1;
  const total = labels.size;
  console.log(`[review] 标注总数 ${total}`);
  for (const [k, v] of Object.entries(counts)) console.log(`  ${k}: ${v}`);
  if (total === 0) {
    console.log('  还没有标签。先 --list 看几条，再用 --set 打标。');
  } else if (total < 10) {
    console.log(`  样本不足（${total}/10），eval 暂不计算 L3 精确率。`);
  } else {
    const good = counts.true_positive;
    console.log(`  根因正确率 = ${good}/${total} = ${((good / total) * 100).toFixed(1)}%`);
  }
  return 0;
}

const argv = process.argv.slice(2);
const flag = (f) => argv.indexOf(f);
try {
  if (flag('--list') >= 0) {
    const n = Number(argv[flag('--list') + 1] || 20);
    process.exit(cmdList(Number.isFinite(n) && n > 0 ? n : 20));
  } else if (flag('--show') >= 0) {
    process.exit(cmdShow(argv[flag('--show') + 1]));
  } else if (flag('--set') >= 0) {
    const i = flag('--set');
    process.exit(cmdSet(argv[i + 1], argv[i + 2], argv[i + 3]));
  } else if (flag('--unset') >= 0) {
    process.exit(cmdUnset(argv[flag('--unset') + 1]));
  } else if (flag('--stats') >= 0) {
    process.exit(cmdStats());
  } else {
    console.log('用法: node eval/review.mjs --list [N] | --show <jobId> | --set <jobId> <label> [备注] | --unset <jobId> | --stats');
    process.exit(1);
  }
} catch (e) {
  console.error('[review] 失败:', e.message);
  process.exit(2);
}
