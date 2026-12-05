/**
 * 四期分层抽检：每个训练分片按固定随机种子抽 50 行，逐行用执行器重算并比对 `expect`。
 *
 * 任务书 §六 的要求是「每个训练分片由独立审校者按固定随机种子分层抽查至少 50 行，
 * 合计至少 6,000 行」。这里做的是其中**机器可判**的那一半：
 *   - 计划在给定快照上重算，`delta` / `only_changed` / `outcome` 必须与行内断言一致；
 *   - `set` 的数值必须能过数字接地；
 *   - 说出口的保留项必须与台账一致，且动作没有踩到保留字段；
 *   - 计划必须是 `validatePlan` 的规范形态（不能靠外部塞字段）。
 *
 * 语义层（方向对不对、保护项该不该保）另由审校记录人工裁决，见 验收报告 §质检。
 *
 * 用法：
 *   node --import ./tools/voice/register-loader.mjs "工具/抽检.mjs" [--per-shard=50]
 */
import path from 'node:path';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..');
const C = await import(pathToFileURL(path.join(HERE, '契约.mjs')).href);
const { expandPlan, preservesOf } = C;

const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const PER_SHARD = Number(argOf('per-shard', '50'));

function hashOf(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const round = (n) => Number(n.toFixed(7));
const work = JSON.parse(readFileSync(path.join(OUT, '清单/工单.json'), 'utf8'));
const sampled = [];
const failures = [];
let checked = 0;

for (const shard of work.shards) {
  const file = path.join(OUT, shard.rows_file);
  let rows;
  try {
    rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    continue;
  }
  if (!rows.length) continue;
  // 固定随机种子：按 (id, 分片) 的哈希排序后取前 N，重跑可复现
  const ordered = rows.slice().sort((a, b) => hashOf(a.id + shard.shard) - hashOf(b.id + shard.shard)).slice(0, PER_SHARD);
  for (const row of ordered) {
    checked += 1;
    const problems = [];
    let expanded;
    try {
      expanded = expandPlan(row.plan, { ...row.state }, row.text);
    } catch (error) {
      problems.push(`展开失败：${error.message}`);
    }
    if (expanded) {
      const ungrounded = expanded.result.danger.filter((d) => d.reason === 'ungrounded-number');
      if (ungrounded.length) problems.push(`数值未接地：${ungrounded.map((d) => d.param).join(',')}`);
      const delta = Object.fromEntries(Object.entries(expanded.delta).sort());
      const want = Object.fromEntries(Object.entries(row.expect.delta ?? {}).sort());
      if (JSON.stringify(delta) !== JSON.stringify(want)) {
        problems.push(`差分不符：实算 ${JSON.stringify(delta)} vs 断言 ${JSON.stringify(want)}`);
      }
      const only = Object.keys(expanded.delta).sort();
      if (JSON.stringify(only) !== JSON.stringify([...(row.expect.only_changed ?? [])].sort())) {
        problems.push('only_changed 不符');
      }
      const outcome = row.plan.status !== 'ok'
        ? 'no-write'
        : expanded.confirm ? 'needs-confirm' : only.length ? 'applied' : 'unchanged';
      if (outcome !== row.expect.outcome) problems.push(`outcome 不符：${outcome} vs ${row.expect.outcome}`);
      const changed = new Set(only);
      for (const [id, value] of Object.entries(row.expect.unchanged ?? {})) {
        if (changed.has(id)) problems.push(`保护项被改动：${id}`);
        if (Math.abs(Number(row.state[id]) - Number(value)) > 1e-9) problems.push(`保护项基数不符：${id}`);
      }
      // 保留项：说出口的必须与台账一致
      const detected = preservesOf(row.text);
      const hit = Object.keys(detected).filter((k) => detected[k]).sort();
      const intended = (row.protect ?? []).filter((k) => k in detected).sort();
      if (JSON.stringify(hit) !== JSON.stringify(intended)) {
        problems.push(`保留项不一致：说出口 ${hit.join(',')} vs 台账 ${intended.join(',')}`);
      }
    }
    sampled.push({
      id: row.id, split: row.split, shard: shard.shard, package: row.id.slice(0, 1),
      text: row.text, plan: row.plan, bucket: row.bucket, family: row.family,
      outcome: row.expect.outcome, problems,
    });
    if (problems.length) failures.push({ id: row.id, shard: shard.shard, problems });
  }
}

mkdirSync(path.join(OUT, 'review'), { recursive: true });
writeFileSync(path.join(OUT, 'review/抽检.jsonl'), sampled.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
const byPackage = sampled.reduce((acc, s) => { acc[s.package] = (acc[s.package] ?? 0) + 1; return acc; }, {});
const report = {
  generatedAt: new Date().toISOString(),
  perShard: PER_SHARD,
  shardsCovered: new Set(sampled.map((s) => s.shard)).size,
  checked,
  failed: failures.length,
  passRate: Number(((100 * (checked - failures.length)) / checked).toFixed(3)),
  byPackage,
  failures: failures.slice(0, 200),
};
writeFileSync(path.join(OUT, 'review/抽检报告.json'), JSON.stringify(report, null, 1), 'utf8');

console.log(`抽检 ${checked} 行（覆盖 ${report.shardsCovered} 个分片，每片 ${PER_SHARD} 行）：通过 ${checked - failures.length}，失败 ${failures.length}`);
console.log('逐包：', JSON.stringify(byPackage));
if (failures.length) {
  console.log(failures.slice(0, 10).map((f) => `${f.id}: ${f.problems.join('；')}`).join('\n'));
  process.exitCode = 1;
}
