/**
 * 人工/独立审校用的抽样包：按「包 × 桶 × 分区」分层，固定种子，可复现。
 *
 * 输出 `review/人工抽检-样本.jsonl`，每行给审校者足够判断的信息：
 * 原话、初态摘要、计划、执行后的净变化、目录里的保护项与禁止项。
 * 审校者只拿这份样本，不看生成脚本，也不看训练侧的分片顺序。
 *
 * 用法：
 *   node --import ./tools/voice/register-loader.mjs "工具/人工抽检样本.mjs" [--per=2] [--splits=train,dev,test]
 */
import path from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..');
const C = await import(pathToFileURL(path.join(HERE, '契约.mjs')).href);
const { STATES } = C;

const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const PER = Number(argOf('per', '2'));
const SPLITS = argOf('splits', 'train,dev,test').split(',');

function hashOf(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const work = JSON.parse(readFileSync(path.join(OUT, '清单/工单.json'), 'utf8'));
const buckets = new Map();
for (const shard of work.shards) {
  if (!SPLITS.includes(shard.split)) continue;
  const rows = readFileSync(path.join(OUT, shard.rows_file), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  for (const row of rows) {
    const key = `${row.id.slice(0, 1)}|${row.bucket}|${row.split}`;
    const list = buckets.get(key) ?? [];
    list.push(row);
    buckets.set(key, list);
  }
}

const pick = [];
for (const [key, rows] of [...buckets.entries()].sort()) {
  const ordered = rows.slice().sort((a, b) => hashOf(a.id) - hashOf(b.id)).slice(0, PER);
  for (const row of ordered) {
    const summary = {};
    for (const [id, value] of Object.entries(row.expect?.delta ?? {})) summary[id] = value;
    pick.push({
      id: row.id,
      split: row.split,
      package: row.id.slice(0, 1),
      bucket: row.bucket,
      family: row.family,
      text: row.text,
      state_ref: row.state_ref,
      state_label: row.state_label,
      initial_relevant: Object.fromEntries(
        ['enc.OnOff', 'enc.Level', 'comp.Enable', 'comp.Threshold', 'noisegate.Enable', 'noisegate.threshold_db',
          'limit.Enable', 'limit.Threshold', 'eq.band3.gain', 'eq.band4.gain', 'eq.band5.gain',
          'eq.band6.gain', 'eq.band7.gain'].map((k) => [k, row.state[k]]),
      ),
      plan: row.plan,
      delta: summary,
      outcome: row.expect?.outcome,
      protect: row.protect,
      forbid: row.forbid,
      rationale: row.rationale,
      pair_id: row.pair_id,
      pair_kind: row.pair_kind,
      symptom_only: row.symptom_only,
    });
  }
}
writeFileSync(path.join(OUT, 'review/人工抽检-样本.jsonl'), pick.map((p) => JSON.stringify(p)).join('\n') + '\n', 'utf8');
console.log(`人工抽检样本 ${pick.length} 行（${buckets.size} 个「包×桶×分区」单元，每单元 ${PER} 行）`);
