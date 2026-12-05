/**
 * 三期 · 执行层批量求值（第 4 层：执行与回读）。
 *
 * 输入 JSON：`{cases:[{id,text,state,plan}]}`
 * 输出 JSON：每个 case 的 tier / writes / bandWrites / danger / preview / after（72 项）
 *
 * 与二期 `probe-plan.mjs` 的区别：这里**额外给出执行后的 72 项快照**，因为三期验收要求
 * "写前写后 72 项回读"，而不仅是写入集。
 *
 *   node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
 *        --import ./tools/voice/register-loader.mjs "…/三期交付/tools/eval-plan.mjs" <in.json> <out.json>
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// tools → 三期交付 → 语料补充计划 → voice → tools → 仓库根
const REPO = path.resolve(HERE, '../../../../..');

const { planToCommand } = await import(
  pathToFileURL(path.join(REPO, 'tools/voice/contract/canonicalize.ts')).href
);
const { bandHasGain } = await import(
  pathToFileURL(path.join(REPO, 'src/renderer/src/eq/types.ts')).href
);

const round = (n) => Number(n.toFixed(7));

function evaluate(row) {
  const state = row.state ?? {};
  const bands = Array.from({ length: 7 }, (_, n) => state[`eq.band${n + 1}.gain`] ?? 0);
  const result = planToCommand(row.plan, { params: state, bands }, {
    turnId: row.id ?? 'case',
    utterance: row.text ?? '',
  });
  const changes = new Map(result.writes.map((w) => [w.param, w.value]));
  for (const w of result.bandWrites) changes.set(`eq.band${w.band}.${w.field}`, w.value);
  // 通滤波的 gain 由软件保持 0：类型一变，增益归零也算一次写入
  for (let band = 1; band <= 7; band += 1) {
    const key = `eq.band${band}`;
    if (!bandHasGain(changes.get(`${key}.type`) ?? state[`${key}.type`])) changes.set(`${key}.gain`, 0);
  }
  if (result.tier === 'confirm') changes.clear();
  for (const [id, value] of changes) if (state[id] === value) changes.delete(id);

  const after = { ...state };
  for (const [id, value] of changes) after[id] = value;

  const delta = Object.fromEntries(
    [...changes].map(([k, v]) => [k, round(v - (state[k] ?? 0))]).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  const outcome = row.plan.status !== 'ok'
    ? 'no-write'
    : result.tier === 'confirm'
      ? 'needs-confirm'
      : Object.keys(delta).length === 0
        ? 'unchanged'
        : 'applied';
  return {
    id: row.id,
    tier: result.tier,
    outcome,
    writes: result.writes,
    bandWrites: result.bandWrites,
    changed: Object.keys(delta),
    delta,
    danger: result.danger,
    say: result.say,
    preview: result.preview,
    undo: result.undo,
    before: state,
    after,
    changed_count: Object.keys(delta).length,
    unchanged_count: Object.keys(state).length - Object.keys(delta).length,
  };
}

const input = process.argv[2];
const output = process.argv[3];
if (!input || !output) {
  console.error('用法：eval-plan.mjs <in.json> <out.json>');
  process.exit(2);
}
const doc = JSON.parse(readFileSync(input, 'utf8'));
const cases = Array.isArray(doc) ? doc : doc.cases ?? [];
const results = [];
const errors = [];
for (const row of cases) {
  try {
    results.push(evaluate(row));
  } catch (error) {
    errors.push({ id: row.id, error: String(error && error.message ? error.message : error) });
  }
}
writeFileSync(output, JSON.stringify({ v: 1, results, errors }, null, 1) + '\n', 'utf8');
console.log(JSON.stringify({ cases: cases.length, ok: results.length, errors: errors.length }));
