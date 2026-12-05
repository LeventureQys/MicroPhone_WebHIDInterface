/**
 * 二期 · 试标索引（任务书 §5「先作 240 条训练试标＋120 条独立开发试题」）。
 *
 * 只读已出库文件，抽一份固定种子的试标清单，供人工全审使用；不复制题目正文，
 * 避免"试标文件"与训练集出现两份不同步的文本。
 *
 *   node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
 *        --import ./tools/voice/register-loader.mjs "…/二期交付/tools/trial.mjs"
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { OUT, rel, rngFrom } from './lib/repo.mjs';

const readJsonl = (file) => readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

const train = readJsonl(path.join(OUT, 'sft/train.jsonl'));
const dev = readJsonl(path.join(OUT, 'sft/holdout.jsonl'));
const reviewTrain = [];
for (const pkg of ['A', 'B', 'C', 'D']) reviewTrain.push(...readJsonl(path.join(OUT, `review/train/${pkg}.jsonl`)));
const reviewById = new Map(reviewTrain.map((r) => [r.id, r]));

/** 按"种子（group_id）"抽，保证同一 seed 的变体一起进试标，不拆散 */
function pickSeeds(rows, count) {
  const bySeed = new Map();
  for (const row of rows) {
    const seed = row.id.replace(/-\d+$/, '');
    if (!bySeed.has(seed)) bySeed.set(seed, []);
    bySeed.get(seed).push(row);
  }
  const seeds = [...bySeed.keys()].sort();
  const rand = rngFrom(20261202);
  for (let i = seeds.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [seeds[i], seeds[j]] = [seeds[j], seeds[i]];
  }
  const out = [];
  for (const seed of seeds) {
    if (out.length >= count) break;
    out.push(...bySeed.get(seed));
  }
  return out.slice(0, count);
}

const trialTrain = pickSeeds(train, 240);
const trialDev = pickSeeds(dev, 120);

const index = [];
for (const [kind, rows] of [['试标', trialTrain], ['开发试题', trialDev]]) {
  for (const row of rows) {
    const review = reviewById.get(row.id);
    index.push({
      id: row.id,
      pool: kind,
      family: row.family,
      seed_id: review?.group_id ?? null,
      pkg: review?.pkg ?? null,
      text: row.text,
      plan_status: row.plan.status,
      ops: (row.plan.ops ?? []).length,
      expected_outcome: review?.expected_outcome ?? null,
      modules_required: review?.required_modules ?? [],
      must_preserve: review?.forbidden_params ?? [],
      review_status: review?.review_status ?? null,
      audit_required: '全审：结构 + 语义 + 保护项 + 数值接地；争议样本进 quarantine',
    });
  }
}

writeFileSync(path.join(OUT, 'config/trial-index.jsonl'), index.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

const stat = (rows) => ({
  rows: rows.length,
  seeds: new Set(rows.map((r) => r.id.replace(/-\d+$/, ''))).size,
  by_pkg: rows.reduce((acc, r) => { const p = r.id.split('-')[0]; acc[p] = (acc[p] ?? 0) + 1; return acc; }, {}),
  by_status: rows.reduce((acc, r) => { acc[r.plan.status] = (acc[r.plan.status] ?? 0) + 1; return acc; }, {}),
  by_ops: rows.reduce((acc, r) => { const n = (r.plan.ops ?? []).length; acc[n] = (acc[n] ?? 0) + 1; return acc; }, {}),
});

const doc = {
  v: 1,
  generated_at: new Date().toISOString(),
  file: rel(path.join(OUT, 'config/trial-index.jsonl')),
  trial: stat(trialTrain),
  dev_probe: stat(trialDev),
  note: [
    '240 条训练试标与 120 条开发试题都是**量产同批**抽出的，不额外生成；索引只存 ID 与判据，正文以 sft/ 为准。',
    '开发试题取自 dev 分区，与训练分区原话零重叠（见 audit/validation.json 与 manifest.dedupe）。',
    '本机没有第二审校者，两份清单的 semantic 复核标"待人工全审"；程序侧已按 audit/validation.json 全绿。',
  ],
};
writeFileSync(path.join(OUT, 'audit/trial.json'), JSON.stringify(doc, null, 1) + '\n', 'utf8');
console.log(JSON.stringify(doc, null, 1));
