/**
 * 进度与待办：读 `清单/工单.json`，打印每个包/分区的完成度与下一批待办分片。
 *
 *   node "…/工具/待办.mjs" [--next=40]
 */
import path from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..');
const work = JSON.parse(readFileSync(path.join(OUT, '清单/工单.json'), 'utf8'));
const argv = process.argv.slice(2);
const nextArg = argv.find((a) => a.startsWith('--next='));
const NEXT = Number(nextArg ? nextArg.split('=')[1] : 40);

const groups = new Map();
for (const s of work.shards) {
  const key = `${s.package}-${s.split}`;
  if (!groups.has(key)) groups.set(key, { total: 0, seeds: 0, done: 0, partial: 0, rows: 0, target: 0 });
  const g = groups.get(key);
  g.total += 1;
  g.target += s.rows;
  if (existsSync(path.join(OUT, s.seeds_file))) g.seeds += 1;
  if (s.status === 'done') { g.done += 1; g.rows += s.rows ?? 0; }
  if (s.status === 'partial') { g.partial += 1; g.rows += s.rows ?? 0; }
}

console.log('包-分区        分片  有种子  完成  行数/目标      进度');
for (const key of [...groups.keys()].sort()) {
  const g = groups.get(key);
  const pct = ((g.rows / g.target) * 100).toFixed(1).padStart(5);
  console.log(
    `${key.padEnd(13)} ${String(g.total).padStart(4)} ${String(g.seeds).padStart(6)} ${String(g.done).padStart(5)}  ${String(g.rows).padStart(6)}/${String(g.target).padEnd(6)} ${pct}%`,
  );
}
const totals = [...groups.values()].reduce((a, g) => ({
  rows: a.rows + g.rows, target: a.target + g.target, done: a.done + g.done, total: a.total + g.total,
}), { rows: 0, target: 0, done: 0, total: 0 });
console.log(`合计：${totals.rows}/${totals.target} 行（${((totals.rows / totals.target) * 100).toFixed(2)}%），完成分片 ${totals.done}/${totals.total}`);

const todo = work.shards.filter((s) => !existsSync(path.join(OUT, s.seeds_file)));
console.log(`\n待写种子的分片 ${todo.length} 个，前 ${NEXT} 个：`);
for (const s of todo.slice(0, NEXT)) console.log(`  ${s.shard}  cells=${s.cells} rows=${s.rows}`);
