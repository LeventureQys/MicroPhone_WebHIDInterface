/**
 * 四期多样性统计：句子层面的重复、结尾集中度、模板占比、症状句集中度。
 *
 * 任务书 §四 要求「脚本报出每包最常见的结尾、模板占比、状态分布；同一目标若只出现在
 * 固定结尾或单一初态，退回重写」。这个脚本就是那份报表。
 *
 * 用法：
 *   node --import ./tools/voice/register-loader.mjs "工具/统计.mjs" [--packages A] [--split train] [--samples 20]
 */
import path from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..');

const argv = process.argv.slice(2);
const argOf = (name, fallback = '') => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const ONLY_PKG = argOf('packages') ? argOf('packages').split(',') : null;
const ONLY_SPLIT = argOf('split') ? argOf('split').split(',') : null;
const SAMPLE = Number(argOf('samples', '0'));

const work = JSON.parse(readFileSync(path.join(OUT, '清单/工单.json'), 'utf8'));

const texts = [];
const byPkg = new Map();
const frames = new Map();
const buckets = new Map();
const states = new Map();
const endings = new Map();
const symptomClauses = new Map();
const pairs = new Map();
let cells = 0;

for (const shard of work.shards) {
  if (ONLY_PKG && !ONLY_PKG.includes(shard.package)) continue;
  if (ONLY_SPLIT && !ONLY_SPLIT.includes(shard.split)) continue;
  const seedsPath = path.join(OUT, shard.seeds_file);
  if (!existsSync(seedsPath)) continue;
  const cellMap = new Map();
  for (const line of readFileSync(path.join(OUT, shard.cells_file), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const cell = JSON.parse(line);
    cellMap.set(cell.cell_id, cell);
    buckets.set(cell.bucket, (buckets.get(cell.bucket) ?? 0) + 1);
    states.set(cell.state_id, (states.get(cell.state_id) ?? 0) + 1);
    if (cell.pair_id) pairs.set(cell.pair_id, (pairs.get(cell.pair_id) ?? 0) + 1);
  }
  for (const line of readFileSync(seedsPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const seed = JSON.parse(line);
    const cell = cellMap.get(seed.cell_id);
    cells += 1;
    for (const text of seed.utterances) {
      texts.push(text);
      const key = `${shard.package}`;
      byPkg.set(key, (byPkg.get(key) ?? 0) + 1);
      const end = text.replace(/[。！…]+$/, '').slice(-4);
      endings.set(end, (endings.get(end) ?? 0) + 1);
      const frame = (seed.frames ?? [])[seed.utterances.indexOf(text)] ?? '?';
      frames.set(frame, (frames.get(frame) ?? 0) + 1);
      if (cell?.symptom_keys?.length) {
        const clause = text.split('，')[0];
        if (clause.length >= 6) symptomClauses.set(clause, (symptomClauses.get(clause) ?? 0) + 1);
      }
    }
  }
}

const total = texts.length;
const distinct = new Set(texts).size;
const top = (map, n = 8) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
const pct = (n) => ((100 * n) / total).toFixed(2) + '%';
const lengths = texts.map((t) => [...t].length).sort((a, b) => a - b);
const q = (p) => lengths[Math.min(lengths.length - 1, Math.floor(lengths.length * p))];

console.log(`口令 ${total} 条（${cells} 个单元）｜不同文本 ${distinct}（${pct(distinct)}）`);
console.log(`长度 min=${lengths[0]} p25=${q(0.25)} 中位=${q(0.5)} p75=${q(0.75)} p95=${q(0.95)} max=${lengths[lengths.length - 1]}`);
console.log(`逐包条数：${JSON.stringify(Object.fromEntries(byPkg))}`);
console.log(`\n最常见结尾（前 8）：`);
for (const [k, v] of top(endings)) console.log(`  ${String(v).padStart(6)}  ${pct(v).padStart(7)}  …${k}`);
console.log(`\n句框占比（前 12）：`);
for (const [k, v] of top(frames, 12)) console.log(`  ${String(v).padStart(6)}  ${pct(v).padStart(7)}  ${k}`);
console.log(`\n最常见首句片段（前 8）：`);
for (const [k, v] of top(symptomClauses)) console.log(`  ${String(v).padStart(6)}  ${pct(v).padStart(7)}  ${k}`);
console.log(`\n初态分布：${JSON.stringify(Object.fromEntries([...states.entries()].sort()))}`);
console.log(`\n桶分布：${JSON.stringify(Object.fromEntries(buckets.entries()))}`);
const pairKinds = [...pairs.values()].reduce((acc, n) => { acc[n] = (acc[n] ?? 0) + 1; return acc; }, {});
console.log(`反事实对：${pairs.size} 对（按每组条数分布 ${JSON.stringify(pairKinds)}）`);

if (SAMPLE > 0) {
  console.log(`\n随机抽样 ${SAMPLE} 条：`);
  const step = Math.max(1, Math.floor(texts.length / SAMPLE));
  for (let i = 0; i < texts.length && i / step < SAMPLE; i += step) console.log('  ' + texts[i]);
}
