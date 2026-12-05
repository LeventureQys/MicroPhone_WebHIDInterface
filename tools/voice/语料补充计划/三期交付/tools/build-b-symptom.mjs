/**
 * 三期 · 生成 B 包症状驱动样本（单独落盘，不并入已开跑的 M3 语料）。
 *
 *   node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
 *        --import ./tools/voice/register-loader.mjs "…/三期交付/tools/build-b-symptom.mjs"
 *
 * 输出：`sft/train-b-symptom.jsonl` + `review/train/B-symptom.jsonl`，并打印可用/丢弃统计。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { OUT, rel } from './lib3.mjs';
import { contract } from '../../二期交付/tools/lib/repo.mjs';
import { symptomRows } from './gen/b-symptom.mjs';

const { planToCommand, bandHasGain } = await contract();

function run(plan, state, id, text) {
  const bands = Array.from({ length: 7 }, (_, n) => state[`eq.band${n + 1}.gain`] ?? 0);
  const res = planToCommand(plan, { params: state, bands }, { turnId: id, utterance: text });
  const changes = new Map(res.writes.map((w) => [w.param, w.value]));
  for (const w of res.bandWrites) changes.set(`eq.band${w.band}.${w.field}`, w.value);
  for (let band = 1; band <= 7; band += 1) {
    const key = `eq.band${band}`;
    if (!bandHasGain(changes.get(`${key}.type`) ?? state[`${key}.type`])) changes.set(`${key}.gain`, 0);
  }
  if (res.tier === 'confirm') changes.clear();
  for (const [k, v] of changes) if (state[k] === v) changes.delete(k);
  const round = (n) => Number(n.toFixed(7));
  const delta = Object.fromEntries([...changes].map(([k, v]) => [k, round(v - (state[k] ?? 0))]));
  const after = { ...state };
  for (const [k, v] of changes) after[k] = v;
  return { res, delta, after, outcome: res.tier === 'confirm' ? 'needs-confirm'
    : Object.keys(delta).length === 0 ? 'unchanged' : 'applied' };
}

const accepted = [];
const dropped = [];
for (const row of symptomRows()) {
  let out;
  try {
    out = run(row.plan, row.state, row.id, row.text);
  } catch (error) {
    dropped.push({ id: row.id, why: `执行器拒绝：${error.message}` });
    continue;
  }
  const danger = out.res.danger ?? [];
  if (danger.length > 0) { dropped.push({ id: row.id, why: JSON.stringify(danger) }); continue; }
  if (Object.keys(out.delta).length === 0) { dropped.push({ id: row.id, why: '零差分' }); continue; }
  accepted.push({ row, out });
}

const sft = accepted.map(({ row }) => ({
  id: row.id, text: row.text, state: row.state, plan: row.plan, family: row.family,
}));
const review = accepted.map(({ row, out }) => ({
  id: row.id, family: row.family, pkg: 'B', split: 'train-pending',
  source_type: '合成（三期症状驱动补足）', text: row.text, user_goal: row.why,
  state_ref: row.state_ref, plan: row.plan, actual_diff: out.delta, after: out.after,
  expected_outcome: out.outcome, required_changes: out.delta,
  review_status: '程序验证（未并入 M3）', evidence_level: '三期补足',
  reviewer: '执行代理（DSH）', flags: ['pending-merge'], coverage: ['symptom-eq'],
}));

const write = (file, rows) => {
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
};
write(path.join(OUT, 'sft', 'train-b-symptom.jsonl'), sft);
write(path.join(OUT, 'review', 'train', 'B-symptom.jsonl'), review);

const eqFieldCounts = accepted.map(({ out }) => Object.keys(out.delta)
  .filter((k) => /^eq\.band\d\./.test(k)).length);
console.log(JSON.stringify({
  generated: symptomRows().length,
  accepted: accepted.length,
  dropped: dropped.length,
  dropSample: dropped.slice(0, 3),
  withTwoPlusEqFields: eqFieldCounts.filter((n) => n >= 2).length,
  files: [rel(path.join(OUT, 'sft', 'train-b-symptom.jsonl')),
    rel(path.join(OUT, 'review', 'train', 'B-symptom.jsonl'))],
}, null, 1));
