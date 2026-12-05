/**
 * 打印 `gen/rules.json` 的 13 维度 × 2 方向 × 3 档、7+2 个开关与 8 种场景说法（二期造题对表用）。
 * 只读。
 */
import { contract } from './lib/repo.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const { REPO } = await import('./lib/repo.mjs');
const doc = JSON.parse(readFileSync(path.join(REPO, 'tools/voice/gen/rules.json'), 'utf8'));

const fmt = (actions) => actions.map((a) => {
  if (a.kind === 'band') return `b${a.band}.${a.field}${a.delta >= 0 ? '+' : ''}${a.delta}`;
  if (a.kind === 'bandSet') return `b${a.band}.${a.field}=${a.value}`;
  if (a.kind === 'param') return `${a.id}${a.delta >= 0 ? '+' : ''}${a.delta}`;
  return `${a.id}=${a.value}`;
}).join(' ');

console.log('# 13 tune 维度\n');
for (const dim of doc.dims) {
  console.log(`## ${dim.id} ${dim.nameZh}  writable=${dim.writable.join(',')}`);

  for (const dir of ['more', 'less']) {
    const cells = ['slight', 'medium', 'strong'].map((s) => `${s}: ${fmt(dim[dir][s])}`);
    console.log(`- ${dir} | ${cells.join(' | ')}`);
  }
}

console.log('\n# toggles\n');
for (const [id, rule] of Object.entries(doc.toggle)) {
  console.log(`## ${id}`);
  console.log(`- on : ${fmt(rule.on)}`);
  console.log(`- off: ${fmt(rule.off)}`);
}

console.log('\n# scenarios\n');
for (const s of doc.scenarios) console.log(`## ${s.id} → ${s.baseScene}  patch=${fmt(s.patch)}`);

console.log('\n# turnCaps', JSON.stringify(doc.turnCaps));
console.log('# conditionals', JSON.stringify(doc.conditionals));
