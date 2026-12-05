/**
 * atom → 行：分配 ID、按 split 编号、跑执行器、做硬性校验。
 *
 * 这里做的校验是**出库前最后一道**，任何一条不过都直接抛，宁可少出行也不写坏行：
 *  - plan 过 `validatePlan`（由 planToCommand 内部抛 E_PLAN_INVALID）
 *  - 动作数 1–4；status 与 ops 一致
 *  - `must_preserve` 与实际差分不相交
 *  - `required_modules` 全部出现在实际差分的模块集合里（status=ok 时）
 *  - `forbidden_params` 与实际差分不相交（支持 `前缀*` 通配）
 *  - 非 ok 状态必须零写入
 *  - `set`/`offset` 的数字必须能在原话里找到（执行器会给 ungrounded-number，这里再断言一次）
 */
import { evaluate, groupsOf } from './repo.mjs';
import { GROUP_NAME } from '../gen/common.mjs';

const PKG_PREFIX = { A: 'A', B: 'B', C: 'C', D: 'D' };

function matchParam(pattern, param) {
  if (pattern.endsWith('*')) return param.startsWith(pattern.slice(0, -1));
  return param === pattern;
}

export async function assemble({ pkg, split, atoms, shardSize = 500 }) {
  const rows = [];
  const review = [];
  let atomIndex = 0;
  for (const atom of atoms) {
    atomIndex += 1;
    let variantIndex = 0;
    for (const item of atom.variants) {
      variantIndex += 1;
      const id = `${PKG_PREFIX[pkg]}-${split}-${String(atomIndex).padStart(5, '0')}-${String(variantIndex).padStart(2, '0')}`;
      const row = await buildRow({ pkg, split, id, atom, item });
      rows.push(row.sft);
      review.push(row.review);
    }
  }
  return { rows, review, shardSize };
}

export async function buildRow({ pkg, split, id, atom, item }) {
  const state = item.state;
  const plan = item.plan;
  const text = item.text;
  let result;
  try {
    result = await evaluate({ id, text, state, plan });
  } catch (error) {
    throw new Error(`[${id}] 执行器拒绝：${error.message}\n  原话：${text}\n  计划：${JSON.stringify(plan)}`);
  }
  const meta = item.meta;
  const groups = groupsOf(result.delta);
  const groupNames = groups.map((g) => GROUP_NAME[g] ?? g);

  // ---- 硬性校验 ----
  // 先清 danger：被丢弃的动作会让后面的"必需模块"校验误判成标签写错，真正的病因是接地/白名单。
  for (const danger of result.danger) {
    if (danger.reason === 'ungrounded-number') {
      throw new Error(`[${id}] 数值不接地：${danger.param}\n  原话：${text}`);
    }
    if (danger.reason === 'excluded' && plan.status === 'ok') {
      throw new Error(`[${id}] 有计划项被丢弃（excluded）：${danger.param}\n  原话：${text}`);
    }
  }
  if (plan.status === 'ok' && (plan.ops.length < 1 || plan.ops.length > 4)) {
    throw new Error(`[${id}] 动作数越界：${plan.ops.length}`);
  }
  if (plan.status !== 'ok' && result.changed.length > 0) {
    throw new Error(`[${id}] status=${plan.status} 却产生了写入：${result.changed.join(',')}`);
  }
  for (const preserve of meta.must_preserve ?? []) {
    for (const changed of result.changed) {
      if (matchParam(preserve, changed)) {
        throw new Error(`[${id}] 保护项被改动：${preserve} ⊃ ${changed}\n  原话：${text}`);
      }
    }
  }
  if (plan.status === 'ok' && result.outcome === 'applied') {
    for (const module of meta.required_modules ?? []) {
      if (!groupNames.includes(module)) {
        throw new Error(`[${id}] 必需模块没被写入：${module}（实际 ${groupNames.join('/') || '无'}）\n  原话：${text}\n  差分：${JSON.stringify(result.delta)}`);
      }
    }
  }
  for (const forbidden of meta.forbidden_params ?? []) {
    for (const changed of result.changed) {
      if (matchParam(forbidden, changed)) {
        throw new Error(`[${id}] 禁改字段被改动：${forbidden} ⊃ ${changed}\n  原话：${text}`);
      }
    }
  }

  const sft = { id, text, state, plan, family: atom.family };

  const unchanged = {};
  for (const [key, value] of Object.entries(state)) {
    if (!result.changed.includes(key)) unchanged[key] = value;
  }

  const review = {
    id,
    old_id: null,
    seed_id: atom.groupId,
    group_id: atom.groupId,
    split,
    pkg,
    family: atom.family,
    source_type: meta.source_type ?? '合成',
    source_id: meta.source_id ?? `二期/${atom.familyId}`,
    text,
    raw_asr: meta.raw_asr ?? '',
    normalized_text: meta.normalized_text ?? text,
    user_goal: meta.user_goal,
    symptoms: meta.symptoms ?? [],
    available_evidence: meta.available_evidence ?? [],
    constraints: meta.constraints ?? [],
    required_modules: meta.required_modules ?? [],
    allowed_modules: meta.allowed_modules ?? [],
    forbidden_params: meta.forbidden_params ?? [],
    acoustic_limits: meta.acoustic_limits ?? [],
    state_ref: item.stateRef ?? 'factory',
    state_patch: item.statePatch ?? null,
    missing: item.missing ?? [],
    plan,
    accepted_alternatives: meta.accepted_alternatives ?? [],
    expected_outcome: result.outcome,
    required_changes: result.delta,
    must_preserve: unchanged,
    reason: meta.reason,
    listening_criteria: meta.listening_criteria ?? [],
    actual_diff: result.delta,
    actual_route: 'planToCommand',
    danger: result.danger,
    confirm_state: result.tier === 'confirm' ? 'needs-confirm' : null,
    curve_check: meta.curve_check ?? null,
    device_readback: null,
    review_status: meta.review_status ?? '程序验证+人审草案',
    evidence_level: meta.evidence_level ?? '程序验证（planToCommand 差分）',
    reviewer: '执行代理（DSH）程序验证；独立人工复核待补',
    version: '二期-v1',
    scenario: meta.scenario ?? '',
    forbid: meta.forbid ?? [],
    rationale: meta.reason,
    flags: meta.flags ?? [],
    coverage: meta.coverage ?? [],
  };
  return { sft, review };
}
