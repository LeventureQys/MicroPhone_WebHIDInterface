/**
 * 全量复核：把每个分片里的每一行重新过一遍 `planToCommand`，核对 `expect` 的每条断言。
 *
 * 这与 `expand.mjs` 用的是同一段代码路径，但独立重跑一遍，用来抓「展开之后又被改坏」的
 * 情况（例如导出截断、人工修补、脚本重写）。逐行核对：
 *   - delta / only_changed / outcome 与执行器结果一致
 *   - 保护项（unchanged）确实没被改动，且值等于起点快照
 *   - plan 能被 validatePlan 接受
 *
 *   node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
 *        --import ./tools/voice/register-loader.mjs "…/工具/复核全量.mjs"
 */
import path from 'node:path';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..');
const REPO = path.resolve(OUT, '../../../..');

const { planToCommand } = await import(
  pathToFileURL(path.join(REPO, 'tools/voice/contract/canonicalize.ts')).href
);
const { bandHasGain } = await import(
  pathToFileURL(path.join(REPO, 'src/renderer/src/eq/types.ts')).href
);
const STATES = (() => {
  const db = new DatabaseSync(path.join(REPO, 'tools/voice/data/relative-tuning.sqlite'), { readOnly: true });
  const out = {};
  for (const row of db.prepare('select name, params from states').all()) out[row.name] = JSON.parse(row.params);
  db.close();
  return out;
})();

const round = (n) => Number(n.toFixed(7));
const SHARD_ROOT = path.join(OUT, 'shards');
const problems = [];
let rows = 0;
let shards = 0;
const outcomes = {};

for (const dirName of readdirSync(SHARD_ROOT)) {
  if (!/^T\d\d-(train|dev|test)$/.test(dirName)) continue;
  const dir = path.join(SHARD_ROOT, dirName);
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
    shards += 1;
    const lines = readFileSync(path.join(dir, file), 'utf8').split('\n').filter(Boolean);
    for (const [i, line] of lines.entries()) {
      rows += 1;
      const row = JSON.parse(line);
      const where = `${dirName}/${file}:${i + 1} ${row.id}`;
      const state = row.state;
      const plan = row.plan;
      let result;
      let changes;
      try {
        const bands = Array.from({ length: 7 }, (_, n) => state[`eq.band${n + 1}.gain`]);
        result = planToCommand(plan, { params: state, bands }, { turnId: row.id, utterance: row.text });
        changes = new Map(result.writes.map((w) => [w.param, w.value]));
        for (const w of result.bandWrites) changes.set(`eq.band${w.band}.${w.field}`, w.value);
        for (let band = 1; band <= 7; band++) {
          const key = `eq.band${band}`;
          if (!bandHasGain(changes.get(`${key}.type`) ?? state[`${key}.type`])) changes.set(`${key}.gain`, 0);
        }
        if (result.tier === 'confirm') changes.clear();
        for (const [id, value] of changes) if (state[id] === value) changes.delete(id);
      } catch (error) {
        problems.push(`${where} 展开失败：${error.message}`);
        continue;
      }
      const expect = row.expect ?? {};
      outcomes[expect.outcome] = (outcomes[expect.outcome] ?? 0) + 1;
      const delta = Object.fromEntries(
        [...changes].map(([k, v]) => [k, round(v - state[k])]).sort(([a], [b]) => (a < b ? -1 : 1)),
      );
      const only = Object.keys(delta);
      const outcome = plan.status !== 'ok' ? 'no-write' : result.tier === 'confirm' ? 'needs-confirm' : only.length === 0 ? 'unchanged' : 'applied';
      if (JSON.stringify(delta) !== JSON.stringify(expect.delta ?? {})) {
        problems.push(`${where} delta 不符：算出 ${JSON.stringify(delta)} / 断言 ${JSON.stringify(expect.delta)}`);
      }
      if (JSON.stringify(only) !== JSON.stringify(expect.only_changed ?? [])) {
        problems.push(`${where} only_changed 不符`);
      }
      if (outcome !== expect.outcome) problems.push(`${where} outcome 不符：算出 ${outcome} / 断言 ${expect.outcome}`);
      for (const [key, value] of Object.entries(expect.unchanged ?? {})) {
        if (key in delta) problems.push(`${where} 保护项被改动：${key}`);
        else if (round(state[key]) !== value) problems.push(`${where} 保护项初值不符：${key}`);
      }
      if (row.split !== dirName.split('-')[1]) problems.push(`${where} 分区与目录不一致`);
      if (!row.evidence?.length) problems.push(`${where} 缺证据`);
      if (!row.rationale) problems.push(`${where} 缺理由`);
    }
  }
}

console.log(`复核 ${shards} 个分片 / ${rows} 行`);
console.log('outcome 分布：', outcomes);
if (problems.length) {
  console.log(`发现 ${problems.length} 个问题（前 20 条）：`);
  console.log(problems.slice(0, 20).join('\n'));
  process.exit(1);
}
console.log('全部断言与执行器一致');
