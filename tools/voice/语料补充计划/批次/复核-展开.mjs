/**
 * 批次复核：用项目自己的展开器核对 `expect` 里的每一条断言。
 *
 * 为什么不手算差分：`contract/canonicalize.ts#planToCommand` 才是 dB / Hz 数值的唯一产地，
 * 它还会做单轮上限（EQ 6 dB）、寄存器夹紧量化、条件动作与 tier 分层。手算的差分一旦和
 * 执行器对不上，训练出来的标签就是错的，所以这里直接跑同一条代码路径。
 *
 * 用法（在仓库根目录执行，`--import` 的绝对/相对路径都按 cwd 解析）：
 *
 *   node --disable-warning=ExperimentalWarning \
 *        --import ./tools/voice/register-loader.mjs \
 *        "tools/voice/语料补充计划/批次/复核-展开.mjs"
 *
 * 只读：不写任何文件，退出码 1 表示有断言不符。
 */
import path from 'node:path';
import process from 'node:process';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../../..');
const { planToCommand } = await import(
  pathToFileURL(path.join(REPO, 'tools/voice/contract/canonicalize.ts')).href
);
const { bandHasGain } = await import(
  pathToFileURL(path.join(REPO, 'src/renderer/src/eq/types.ts')).href
);

const STATES = (() => {
  const db = new DatabaseSync(path.join(REPO, 'tools/voice/data/relative-tuning.sqlite'), {
    readOnly: true,
  });
  const out = {};
  for (const row of db.prepare('select name, params from states').all()) {
    out[row.name] = JSON.parse(row.params);
  }
  db.close();
  return out;
})();

const round = (n) => Number(n.toFixed(7));
const sorted = (entries) => Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

function expand(plan, params, text, turnId) {
  const bands = Array.from({ length: 7 }, (_, n) => params[`eq.band${n + 1}.gain`]);
  const result = planToCommand(plan, { params, bands }, { turnId, utterance: text });
  const changes = new Map(result.writes.map((w) => [w.param, w.value]));
  for (const w of result.bandWrites) changes.set(`eq.band${w.band}.${w.field}`, w.value);
  // 高通 / 低通段的增益由软件保持为 0，不算变化（与 datagen/relative.mjs 同口径）
  for (let band = 1; band <= 7; band++) {
    const key = `eq.band${band}`;
    if (!bandHasGain(changes.get(`${key}.type`) ?? params[`${key}.type`])) changes.set(`${key}.gain`, 0);
  }
  if (result.tier === 'confirm') changes.clear();
  for (const [id, value] of changes) if (params[id] === value) changes.delete(id);
  return { result, changes };
}

const problems = [];
const files = readdirSync(HERE).filter((name) => name.endsWith('.jsonl')).sort();
let rows = 0;

for (const file of files) {
  const lines = readFileSync(path.join(HERE, file), 'utf8').split('\n');
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    const where = `${file}:${index + 1}`;
    const row = JSON.parse(line);
    rows += 1;
    const base = STATES[row.state_ref];
    if (!base) {
      problems.push(`${where} 起点不在 states.name 内：${row.state_ref}`);
      return;
    }
    const params = { ...base, ...(row.state_patch ?? {}) };
    // 导出顺序：载入起点 → 应用补丁 → 移除缺失键（缺键交执行器兜底默认值）
    for (const key of row.missing ?? []) delete params[key];

    let result;
    let changes;
    try {
      ({ result, changes } = expand(row.plan, params, row.text, row.id));
    } catch (error) {
      problems.push(`${where} 展开失败：${error.message}`);
      return;
    }
    if (result.tier === 'confirm') problems.push(`${where} 落在 confirm 层，断言无法直接比对`);

    const delta = sorted([...changes].map(([k, v]) => [k, round(v - params[k])]));
    const onlyChanged = Object.keys(delta).sort();
    const expected = row.expect ?? {};
    if (JSON.stringify(delta) !== JSON.stringify(sorted(Object.entries(expected.delta ?? {})))) {
      problems.push(
        `${where} delta 不符：算出 ${JSON.stringify(delta)}，断言 ${JSON.stringify(expected.delta)}`,
      );
    }
    if (JSON.stringify(onlyChanged) !== JSON.stringify([...(expected.only_changed ?? [])].sort())) {
      problems.push(
        `${where} only_changed 不符：算出 ${JSON.stringify(onlyChanged)}，断言 ${JSON.stringify(expected.only_changed)}`,
      );
    }
    const outcome =
      row.plan.status !== 'ok' ? 'no-write' : onlyChanged.length === 0 ? 'unchanged' : 'applied';
    if (outcome !== expected.outcome) {
      problems.push(`${where} outcome 不符：算出 ${outcome}，断言 ${expected.outcome}`);
    }
    for (const [key, value] of Object.entries(expected.unchanged ?? {})) {
      if (key in delta) {
        problems.push(`${where} 保护项被改动：${key}`);
      } else if (round(params[key]) !== value) {
        problems.push(`${where} 保护项初值不符：${key} 快照 ${params[key]}，断言 ${value}`);
      }
    }
    // 允许改动的项必须在 only_changed 里，禁止改动的项必须不在
    if (expected.only_changed && expected.only_changed.length > 4) {
      problems.push(`${where} 变更项超过 4 个`);
    }
  });
}

console.log(`复核 ${files.length} 个批次 / ${rows} 行（展开器：contract/canonicalize.ts）`);
if (problems.length) {
  console.log(problems.join('\n'));
  process.exit(1);
}
console.log('全部断言与执行器一致');
