#!/usr/bin/env node
/**
 * 历史库离线检索评测：不调模型，只看"能不能召回同类案例"。
 *
 * 指标：Recall@1/3/5、MRR（按 category 判定对错）。
 * 切分：按时间（有 at 时用最近 10% 做 test，其余做索引；没有 at 就按行序后 10%）。
 *
 * 用法：
 *   node eval/history.mjs                     # 默认 eval/data/history.jsonl
 *   node eval/history.mjs --file workspace/history.jsonl --top 5
 *   node eval/history.mjs --file ... --json   # 机器可读
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const args = process.argv.slice(2);
function opt(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const FILE = path.resolve(root, opt('file', 'eval/data/history.jsonl'));
const TOP = Number(opt('top', '5'));
const JSON_OUT = args.includes('--json');

/* ── 与 Rust 端一致的词法：ASCII 词 + 中文二元组 ─────────────── */
const STOP = new Set([
  '的', '了', '是', '在', '和', '与', '及', '也', '都', '就', '这', '那', '有', '无',
  '一个', '我们', '你们', '他们', '现在', '可能', '好像', '大概', '还是',
]);

function tokens(text) {
  const out = [];
  let ascii = '';
  let cjk = [];
  const flushAscii = () => {
    if (ascii.length >= 2) out.push(ascii);
    ascii = '';
  };
  const flushCjk = () => {
    if (cjk.length >= 2) {
      for (let i = 0; i + 1 < cjk.length; i += 1) out.push(cjk[i] + cjk[i + 1]);
    }
    cjk = [];
  };
  for (const ch of String(text).toLowerCase()) {
    if (/[a-z0-9._-]/.test(ch)) {
      flushCjk();
      ascii += ch;
    } else if (/[\u4e00-\u9fa5]/.test(ch)) {
      flushAscii();
      cjk.push(ch);
    } else {
      flushAscii();
      flushCjk();
    }
  }
  flushAscii();
  flushCjk();
  const base = out.filter((t) => t && !STOP.has(t));
  // 中英混写是运维数据的常态：把常见词映射到同一概念，减少"换个说法就召不回"
  const expanded = new Set(base);
  for (const t of base) {
    const c = SYNONYMS[t];
    if (c) expanded.add(c);
  }
  return [...expanded];
}

const SYNONYMS = {
  连接池: 'pool',
  数据库: 'db',
  网关: 'gateway',
  上游: 'upstream',
  超时: 'timeout',
  磁盘: 'disk',
  空间: 'disk',
  内存: 'memory',
  证书: 'cert',
  队列: 'queue',
  积压: 'backlog',
  配置: 'config',
  发布: 'deploy',
  回滚: 'rollback',
  解析: 'dns',
  空指针: 'npe',
  异常: 'error',
  报错: 'error',
  打满: 'exhausted',
  耗尽: 'exhausted',
  溢出: 'oom',
};

/** 与 Rust `entity::extract` 对齐的粗略实体抽取：ASCII 标识、大写缩写、中文服务名 */
function entities(text) {
  const out = new Set();
  const raw = String(text);
  for (const m of raw.matchAll(/[A-Za-z][A-Za-z0-9._-]{2,}/g)) out.add(m[0].toLowerCase());
  for (const m of raw.matchAll(/\b[A-Z]{2,}\b/g)) out.add(m[0].toLowerCase());
  for (const m of raw.matchAll(/[\u4e00-\u9fa5]{2,6}(?:库|服务|网关|集群|缓存|数据库|队列|中间件)/g)) {
    out.add(m[0]);
  }
  return [...out];
}

/* ── 加载与切分 ─────────────────────────────────────────────── */
if (!fs.existsSync(FILE)) {
  console.error(`[history] 找不到语料：${FILE}`);
  console.error('  先运行：node scripts/gen-history.mjs --count 10000 --out eval/data/history.jsonl');
  process.exit(2);
}

const raw = fs.readFileSync(FILE, 'utf8').split('\n').filter((l) => l.trim());
const rows = [];
let bad = 0;
for (const line of raw) {
  try {
    const r = JSON.parse(line);
    if (!r.symptom && !r.conclusion) {
      bad += 1;
      continue;
    }
    rows.push({
      id: r.id ?? `H-${rows.length + 1}`,
      symptom: String(r.symptom ?? ''),
      conclusion: String(r.conclusion ?? ''),
      category: r.category ?? null,
      at: typeof r.at === 'number' ? r.at : null,
    });
  } catch {
    bad += 1;
  }
}
if (rows.length < 20) {
  console.error(`[history] 可用记录太少（${rows.length}），无法评测`);
  process.exit(2);
}

// 有 category 才算 ground truth；没有的样本不参与召回评估
const labeled = rows.filter((r) => r.category);
if (labeled.length < 20) {
  console.error('[history] 带 category 的记录不足 20 条，无法算 Recall');
  process.exit(2);
}

const hasAt = labeled.every((r) => r.at !== null);
let train;
let test;
if (hasAt) {
  const sorted = [...labeled].sort((a, b) => a.at - b.at);
  const cut = Math.floor(sorted.length * 0.9);
  train = sorted.slice(0, cut);
  test = sorted.slice(cut);
} else {
  const cut = Math.floor(labeled.length * 0.9);
  train = labeled.slice(0, cut);
  test = labeled.slice(cut);
}

/* ── 索引 ───────────────────────────────────────────────────── */
const df = new Map();
const docs = train.map((r) => ({
  ...r,
  text: `${r.symptom} ${r.conclusion}`.toLowerCase(),
}));
for (const d of docs) {
  for (const t of new Set(tokens(`${d.symptom} ${d.conclusion}`))) {
    df.set(t, (df.get(t) ?? 0) + 1);
  }
}
const N = docs.length;
const idf = (t) => Math.log((N + 1) / ((df.get(t) ?? 0) + 1)) + 1;

function query(text, k) {
  const q = new Set(tokens(text));
  const ents = entities(text);
  if (q.size === 0) return [];
  const scored = [];
  for (const d of docs) {
    let s = 0;
    for (const t of q) {
      if (d.text.includes(t)) s += idf(t);
    }
    for (const e of ents) {
      if (e && d.text.includes(e)) s += 1.5;
    }
    if (s > 0) scored.push({ doc: d, score: s });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, k);
}

/* ── 评测 ───────────────────────────────────────────────────── */
const K = Math.max(TOP, 5);
let hit1 = 0;
let hit3 = 0;
let hit5 = 0;
let mrr = 0;
const perCat = new Map();

for (const t of test) {
  const hits = query(t.symptom, K);
  const rank = hits.findIndex((h) => h.doc.category === t.category);
  if (rank === 0) hit1 += 1;
  if (rank >= 0 && rank < 3) hit3 += 1;
  if (rank >= 0 && rank < 5) hit5 += 1;
  if (rank >= 0) mrr += 1 / (rank + 1);
  // 每类召回率
  const rec = perCat.get(t.category) ?? { n: 0, hit: 0 };
  rec.n += 1;
  if (rank >= 0 && rank < 3) rec.hit += 1;
  perCat.set(t.category, rec);
}

const pct = (n) => `${((n / test.length) * 100).toFixed(1)}%`;
const result = {
  file: FILE,
  train: train.length,
  test: test.length,
  skipped: bad,
  recallAt1: hit1 / test.length,
  recallAt3: hit3 / test.length,
  recallAt5: hit5 / test.length,
  mrr: mrr / test.length,
  perCategory: Object.fromEntries(
    [...perCat.entries()].sort().map(([c, v]) => [
      c,
      { n: v.n, recallAt3: v.hit / v.n },
    ]),
  ),
};

if (JSON_OUT) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(`[history] ${FILE}`);
  console.log(`  语料 ${rows.length} 条（跳过 ${bad}）· 索引 ${train.length} · 测试 ${test.length}`);
  console.log(`  Recall@1 ${pct(hit1)} · Recall@3 ${pct(hit3)} · Recall@5 ${pct(hit5)} · MRR ${result.mrr.toFixed(3)}`);
  console.log('  分类别 Recall@3：');
  for (const [c, v] of Object.entries(result.perCategory)) {
    console.log(`    ${c.padEnd(18)} ${(v.recallAt3 * 100).toFixed(1)}% (n=${v.n})`);
  }
  if (result.recallAt3 < 0.5) {
    console.log('\n  ⚠ Recall@3 < 50%：按方案门槛不应进入 prompt 注入阶段，先改检索/语料。');
    process.exitCode = 1;
  }
}
