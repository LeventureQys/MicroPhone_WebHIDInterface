/**
 * 最小探针：从命令行读一份 plan + state，跑项目执行器 `planToCommand`，打印 JSON。
 *
 * 二期所有"实测列"都由它（或 expand.mjs 里同一段代码路径）产生，绝不手写数值。
 *
 *   node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
 *        --import ./tools/voice/register-loader.mjs "…/二期交付/tools/probe-plan.mjs" <input.json>
 *
 * 输入：{"cases":[{"id":"…","text":"…","state":{...},"plan":{...}}]}
 * 输出：{"results":[{"id":"…","tier":"…","writes":[…],"bandWrites":[…],"delta":{…},"outcome":"…"}]}
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../../../..');

const { planToCommand } = await import(
  pathToFileURL(path.join(REPO, 'tools/voice/contract/canonicalize.ts')).href
);
const { bandHasGain } = await import(
  pathToFileURL(path.join(REPO, 'src/renderer/src/eq/types.ts')).href
);

const round = (n) => Number(n.toFixed(7));

export function evaluate(row) {
  const state = row.state ?? {};
  const bands = Array.from({ length: 7 }, (_, n) => state[`eq.band${n + 1}.gain`] ?? 0);
  const result = planToCommand(row.plan, { params: state, bands }, {
    turnId: row.id ?? 'probe',
    utterance: row.text ?? '',
  });
  const changes = new Map(result.writes.map((w) => [w.param, w.value]));
  for (const w of result.bandWrites) changes.set(`eq.band${w.band}.${w.field}`, w.value);
  // 通滤波（LPF/HPF）的 gain 由软件保持 0：类型一变，增益归零也算一次写入
  for (let band = 1; band <= 7; band += 1) {
    const key = `eq.band${band}`;
    if (!bandHasGain(changes.get(`${key}.type`) ?? state[`${key}.type`])) changes.set(`${key}.gain`, 0);
  }
  if (result.tier === 'confirm') changes.clear();
  for (const [id, value] of changes) if (state[id] === value) changes.delete(id);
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
  };
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const input = process.argv[2];
  if (!input) {
    console.error('用法：probe-plan.mjs <input.json> [output.json]');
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
  const payload = JSON.stringify({ v: 1, results, errors }, null, 1);
  if (process.argv[3]) writeFileSync(process.argv[3], payload, 'utf8');
  else process.stdout.write(payload);
}
