/**
 * 单包试跑：造 atom → 成行 → 打印统计与若干样本，不写任何文件。
 * 用法：node … tools/gen/preview.mjs A
 */
import { buildA } from './a.mjs';
import { buildB } from './b.mjs';
import { buildD } from './d.mjs';
import { buildC } from './c.mjs';
import { assemble } from '../lib/assemble.mjs';
import { groupsOf } from '../lib/repo.mjs';

const which = (process.argv[2] ?? 'A').toUpperCase();
const split = process.argv[3] ?? 'train';
const show = Number(process.argv[4] ?? 6);

const builders = { A: buildA, B: buildB, C: buildC, D: buildD };
const builder = builders[which];
if (!builder) throw new Error(`还没有 ${which} 的生成器`);

const seenTexts = new Set();
const atoms = builder(split, seenTexts);
const { rows, review } = await assemble({ pkg: which, split, atoms });

const familyCount = {};
for (const row of review) {
  familyCount[row.family] ??= { atoms: new Set(), rows: 0, groups: {} };
  familyCount[row.family].atoms.add(row.group_id);
  familyCount[row.family].rows += 1;
  const g = groupsOf(row.actual_diff).join('+') || 'none';
  familyCount[row.family].groups[g] = (familyCount[row.family].groups[g] ?? 0) + 1;
}
console.log(`# atoms=${atoms.length} rows=${rows.length} split=${split}\n`);
for (const [family, info] of Object.entries(familyCount)) {
  console.log(`${family}\tatoms=${info.atoms.size}\trows=${info.rows}\t组=${JSON.stringify(info.groups)}`);
}
const dupTexts = new Map();
for (const row of rows) dupTexts.set(row.text, (dupTexts.get(row.text) ?? 0) + 1);
const dup = [...dupTexts.values()].filter((n) => n > 1).length;
console.log(`\n重复行文本数（同文本出现>1 次）：${dup}`);
const outcomes = {};
for (const row of review) outcomes[row.expected_outcome] = (outcomes[row.expected_outcome] ?? 0) + 1;
console.log(`outcome=${JSON.stringify(outcomes)}`);
const opCounts = {};
for (const row of rows) opCounts[(row.plan.ops ?? []).length] = (opCounts[(row.plan.ops ?? []).length] ?? 0) + 1;
console.log(`动作数=${JSON.stringify(opCounts)}`);

console.log('\n# 样本');
for (let i = 0; i < Math.min(show, rows.length); i += 1) {
  const row = rows[i];
  const rev = review[i];
  console.log(`\n[${row.id}] ${row.family}`);
  console.log(`  原话：${row.text}`);
  console.log(`  计划：${JSON.stringify(row.plan)}`);
  console.log(`  状态：${rev.state_ref}  期望：${rev.expected_outcome}`);
  console.log(`  差分：${JSON.stringify(rev.actual_diff)}`);
  console.log(`  模块：${groupsOf(rev.actual_diff).join(',') || '无'}`);
}
