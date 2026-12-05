/**
 * 反事实对核对：逐对检查「同句换初态」与「同初态只换一条证据」是否真的成立。
 *
 * 判据（任务书 §六）：
 *   - `pair_kind='state'`：两句文本**完全相同**，且两份 `state` 快照**不同**；
 *   - `pair_kind='evidence'`：两份 `state` **相同**，且 `plan.ops` **不同**（换掉的证据要改变动作）。
 *
 * 用法：
 *   node --import ./tools/voice/register-loader.mjs "工具/配对核对.mjs"
 */
import path from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..');

const work = JSON.parse(readFileSync(path.join(OUT, '清单/工单.json'), 'utf8'));
const pairs = new Map();
for (const shard of work.shards) {
  for (const line of readFileSync(path.join(OUT, shard.rows_file), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (!row.pair_id) continue;
    const list = pairs.get(row.pair_id) ?? [];
    list.push(row);
    pairs.set(row.pair_id, list);
  }
}

const problems = [];
const byKind = { state: 0, evidence: 0 };
let checked = 0;
for (const [pairId, rows] of pairs) {
  byKind[rows[0].pair_kind] = (byKind[rows[0].pair_kind] ?? 0) + 1;
  // 一对 = 两条单元 × 4 行；按行号前 4 条与后 4 条配成组
  const half = Math.floor(rows.length / 2);
  if (half === 0) continue;
  const left = rows.slice(0, half);
  const right = rows.slice(half);
  const stateKey = (row) => JSON.stringify(row.state);
  const planKey = (row) => JSON.stringify(row.plan.ops);
  const leftStates = new Set(left.map(stateKey));
  const rightStates = new Set(right.map(stateKey));
  const sameStates = [...leftStates].some((s) => rightStates.has(s));
  const samePlan = planKey(left[0]) === planKey(right[0]);
  checked += 1;
  if (rows[0].pair_kind === 'state') {
    // 同句换初态：文本必须同、初态必须不同
    if (sameStates) problems.push({ pairId, kind: 'state', why: '两侧初态相同（换初态没生效）' });
    if (left[0].text !== right[0].text) problems.push({ pairId, kind: 'state', why: '两侧文本不同（不是同一句）' });
  } else {
    // 同初态只换一条证据：初态必须同、动作必须不同
    if (!sameStates) problems.push({ pairId, kind: 'evidence', why: '两侧初态不同（应保持同一初态）' });
    if (samePlan) problems.push({ pairId, kind: 'evidence', why: '两侧动作相同（换证据没有改变答案）' });
  }
}

const report = {
  generatedAt: new Date().toISOString(),
  pairsChecked: checked,
  byKind,
  violations: problems.length,
  examples: problems.slice(0, 20),
};
writeFileSync(path.join(OUT, 'audit/配对核对.json'), JSON.stringify(report, null, 1), 'utf8');
console.log(`核对 ${checked} 对（state ${byKind.state} / evidence ${byKind.evidence}）：违规 ${problems.length} 对`);
if (problems.length) {
  console.log(problems.slice(0, 10).map((p) => `${p.pairId} [${p.kind}] ${p.why}`).join('\n'));
  process.exitCode = 1;
}
