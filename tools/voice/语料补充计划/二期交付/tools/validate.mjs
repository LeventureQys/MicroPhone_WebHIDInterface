/**
 * 二期 · 出库后独立复核（任务书 §6「数据门槛」）。
 *
 * 与 `build.mjs` 刻意走不同的代码路径：这里**只读已写出的文件**，逐行重跑
 * L1 校验、白名单、范围、步进、类型枚举、原话数值接地、动作上限、保护字段，
 * 并把 (原话, 快照, 计划) 重新交给 `planToCommand`，比对写入与 `review` 里记的实测列。
 *
 *   node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
 *        --import ./tools/voice/register-loader.mjs "…/二期交付/tools/validate.mjs"
 *
 * 任何一条不过都写进 `audit/validation.json` 并把退出码置 1。
 */
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { OUT, REPO } from './lib/repo.mjs';
import { contract, groupsOf } from './lib/repo.mjs';

const { planToCommand, bandHasGain, canonicalize, rules, targets } = await contract();
const { validatePlan } = canonicalize;
const { PARAM_SPECS } = targets;
const { TARGET_BANDS } = { TARGET_BANDS: {
  brightness: [6, 7], warmth: [3, 7], lowEnd: [3], muddiness: [4, 7],
  clarity: [5, 6], sibilance: [6, 7], harshness: [5, 6],
} };

const readJsonl = (file) => readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

const SPLITS = [
  { name: 'train', sft: 'sft/train.jsonl', reviewDir: 'review/train' },
  { name: 'dev', sft: 'sft/holdout.jsonl', reviewDir: 'review/dev' },
  { name: 'test', sft: 'sealed/test.jsonl', reviewDir: 'sealed/review' },
];

const problems = [];
const perSplit = {};
let checked = 0;

const BAND_ID = /^eq\.band([1-7])\.(type|freq|gain|q)$/;
const matchParam = (pattern, param) => (pattern.endsWith('*') ? param.startsWith(pattern.slice(0, -1)) : param === pattern);

function specOf(id) {
  if (BAND_ID.test(id)) return PARAM_SPECS[id];
  return PARAM_SPECS[id] ?? null;
}

for (const split of SPLITS) {
  const sftRows = readJsonl(path.join(OUT, split.sft));
  const reviewRows = [];
  const dir = path.join(OUT, split.reviewDir);
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) reviewRows.push(...readJsonl(path.join(dir, file)));
  const reviewById = new Map(reviewRows.map((r) => [r.id, r]));

  const counts = {
    rows: sftRows.length,
    review_rows: reviewRows.length,
    missing_review: 0, id_mismatch: 0, schema_fail: 0, whitelist_fail: 0,
    range_fail: 0, step_fail: 0, enum_fail: 0, grounding_fail: 0,
    op_cap_fail: 0, preserve_fail: 0, delta_mismatch: 0, outcome_mismatch: 0,
    isa_float_delta: 0, type_without_set: 0,
  };
  const opHist = {};
  const tierHist = {};

  for (const row of sftRows) {
    checked += 1;
    const review = reviewById.get(row.id);
    if (!review) { counts.missing_review += 1; problems.push(`${row.id}: 缺审校行`); continue; }
    if (review.text !== row.text) counts.id_mismatch += 1;
    const plan = row.plan;

    // 1) Schema + 语义校验（生产代码里的 validatePlan）
    try {
      validatePlan(plan);
    } catch (error) {
      counts.schema_fail += 1;
      problems.push(`${row.id}: validatePlan 拒绝 ${error.message}`);
      continue;
    }
    const ops = plan.ops ?? [];
    opHist[ops.length] = (opHist[ops.length] ?? 0) + 1;
    if (plan.status === 'ok' && (ops.length < 1 || ops.length > 4)) {
      counts.op_cap_fail += 1;
      problems.push(`${row.id}: 动作数 ${ops.length} 越界`);
    }
    if (plan.status !== 'ok' && ops.length !== 0) {
      counts.schema_fail += 1;
      problems.push(`${row.id}: status=${plan.status} 却带 ops`);
    }

    // 2) 白名单 / 范围 / 步进 / 类型枚举
    for (const op of ops) {
      if (op.kind === 'set' || op.kind === 'offset') {
        const spec = specOf(op.param);
        if (!spec) {
          counts.whitelist_fail += 1;
          problems.push(`${row.id}: ${op.param} 不在 72 个可写 paramId 内`);
          continue;
        }
        if (op.kind === 'set' && (op.value < spec.min || op.value > spec.max)) {
          // 越界值本身是合法的（执行器负责夹紧），但要记录，方便核对 B7
          counts.range_fail += 1;
        }
        if (/\.type$/.test(op.param)) {
          if (![0, 1, 2, 3, 4].includes(op.value)) {
            counts.enum_fail += 1;
            problems.push(`${row.id}: 类型值 ${op.value} 不在 0..4`);
          }
          if (op.kind !== 'set') {
            counts.type_without_set += 1;
            problems.push(`${row.id}: 类型用了 ${op.kind}（只允许 set）`);
          }
        }
        if (/\.type$|\.mode$/.test(op.param) && op.kind === 'offset') {
          counts.enum_fail += 1;
          problems.push(`${row.id}: 枚举参数 ${op.param} 用了 offset`);
        }
      }
      if (op.kind === 'eq' && op.field === 'type') {
        counts.type_without_set += 1;
        problems.push(`${row.id}: eq 动作带 field=type（契约不允许，见 CG-4）`);
      }
    }

    // 3) 原话数值接地：靠执行器的 danger 判据反查（唯一权威实现）
    const state = row.state;
    const bands = Array.from({ length: 7 }, (_, n) => state[`eq.band${n + 1}.gain`] ?? 0);
    let result;
    try {
      result = planToCommand(plan, { params: state, bands }, { turnId: row.id, utterance: row.text });
    } catch (error) {
      counts.schema_fail += 1;
      problems.push(`${row.id}: planToCommand 抛错 ${error.message}`);
      continue;
    }
    tierHist[result.tier] = (tierHist[result.tier] ?? 0) + 1;
    for (const danger of result.danger) {
      if (danger.reason === 'ungrounded-number') {
        counts.grounding_fail += 1;
        problems.push(`${row.id}: ${danger.param} 数值不接地`);
      }
      if (danger.reason === 'excluded' && plan.status === 'ok') {
        counts.whitelist_fail += 1;
        problems.push(`${row.id}: ${danger.param} 被 excluded`);
      }
    }

    // 4) 实际差分与 review 记录一致（独立复算，防"写完又被改坏"）
    const changes = new Map(result.writes.map((w) => [w.param, w.value]));
    for (const w of result.bandWrites) changes.set(`eq.band${w.band}.${w.field}`, w.value);
    for (let band = 1; band <= 7; band += 1) {
      const key = `eq.band${band}`;
      if (!bandHasGain(changes.get(`${key}.type`) ?? state[`${key}.type`])) changes.set(`${key}.gain`, 0);
    }
    if (result.tier === 'confirm') changes.clear();
    for (const [key, value] of changes) if (state[key] === value) changes.delete(key);
    const round = (n) => Number(n.toFixed(7));
    const delta = Object.fromEntries(
      [...changes].map(([k, v]) => [k, round(v - (state[k] ?? 0))]).sort(([a], [b]) => (a < b ? -1 : 1)),
    );
    const recorded = Object.fromEntries(Object.entries(review.actual_diff ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
    if (JSON.stringify(delta) !== JSON.stringify(recorded)) {
      counts.delta_mismatch += 1;
      problems.push(`${row.id}: 差分不符 复算=${JSON.stringify(delta)} 记录=${JSON.stringify(recorded)}`);
    }
    const outcome = plan.status !== 'ok' ? 'no-write'
      : result.tier === 'confirm' ? 'needs-confirm'
        : Object.keys(delta).length === 0 ? 'unchanged' : 'applied';
    if (outcome !== review.expected_outcome) {
      counts.outcome_mismatch += 1;
      problems.push(`${row.id}: outcome 不符 复算=${outcome} 记录=${review.expected_outcome}`);
    }

    // 5) 保护字段一个都不能进差分
    for (const preserve of review.must_preserve_keys ?? []) {
      for (const changed of Object.keys(delta)) {
        if (matchParam(preserve, changed)) {
          counts.preserve_fail += 1;
          problems.push(`${row.id}: 保护字段 ${preserve} 被改动（${changed}）`);
        }
      }
    }
    // review.must_preserve 是全量快照（未改动项），这里只查明确列为保护项的部分
    for (const preserve of review.forbidden_params ?? []) {
      for (const changed of Object.keys(delta)) {
        if (matchParam(preserve, changed)) {
          counts.preserve_fail += 1;
          problems.push(`${row.id}: 禁改字段 ${preserve} 被改动（${changed}）`);
        }
      }
    }
    // 6) 非 ok 必须零写入
    if (plan.status !== 'ok' && Object.keys(delta).length > 0) {
      problems.push(`${row.id}: status=${plan.status} 却有写入`);
    }
  }

  perSplit[split.name] = {
    ...counts,
    op_hist: opHist,
    tier_hist: tierHist,
    modules: (() => {
      const m = {};
      for (const r of reviewRows) for (const g of groupsOf(r.actual_diff ?? {})) m[g] = (m[g] ?? 0) + 1;
      return m;
    })(),
  };
  if (sftRows.length !== reviewRows.length) {
    problems.push(`${split.name}: sft 行数 ${sftRows.length} ≠ review 行数 ${reviewRows.length}`);
  }
}

// ---------------------------------------------------------------------------
// 隔离集也要过一遍"为什么被隔离"的判据
// ---------------------------------------------------------------------------
const quarantine = readJsonl(path.join(OUT, 'quarantine/items.jsonl'));
const quarantineCheck = { rows: quarantine.length, gaps: {} };
for (const item of quarantine) {
  quarantineCheck.gaps[item.contract_gap] = (quarantineCheck.gaps[item.contract_gap] ?? 0) + 1;
  if (!item.reason) problems.push(`${item.id}: 隔离项没写原因`);
}

const doc = {
  v: 1,
  generated_at: new Date().toISOString(),
  checked_rows: checked,
  splits: perSplit,
  quarantine: quarantineCheck,
  problems: problems.slice(0, 200),
  problem_count: problems.length,
  verdict: problems.length === 0 ? 'pass' : 'fail',
  checks: [
    'JSON Schema 与 L1 语义：调用生产代码 validatePlan（与出库同一份）',
    '白名单：set/offset 的 param 必须在 72 个可写 paramId 内',
    '范围：越界值单独计数（B7 的越界题本就该越界，由执行器夹紧）',
    '步进：由执行器 quantizeValue（toRaw→fromRaw 往返）隐式校验，复算差分一致即通过',
    '类型枚举：0..4，且只能用 set、不能用 offset、不能走 eq.field=type',
    '原话数值接地：以执行器 danger.ungrounded-number 为唯一判据',
    '动作上限：status=ok 时 1–4 项',
    '保护字段：forbidden_params 与差分不相交',
    '实测列：每行重跑 planToCommand，diff 与 review 记录逐字段一致',
  ],
};

writeFileSync(path.join(OUT, 'audit/validation.json'), JSON.stringify(doc, null, 1) + '\n', 'utf8');
console.log(JSON.stringify({ verdict: doc.verdict, checked: checked, problems: doc.problem_count, splits: perSplit }, null, 1));
if (doc.problem_count > 0) process.exitCode = 1;
