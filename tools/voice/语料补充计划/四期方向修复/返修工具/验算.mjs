/**
 * r4 执行器重放：校验独立预期、实际频响和二次确认。
 *
 * 1. 返回 `writes`：这一条计划实际发出的参数写请求（写入前 → 写入后），供 audit/replay 逐题追溯；
 * 2. 支持 `ref.allowed`：字段集合必须 ⊆ allowed（r3 用来查越权与「多写一个字段」）；
 * 3. 支持 `ref.unchanged`：这些字段必须零变化（用来到限、同值幂等题的核心判据）。
 *
 * 用法（cwd = 仓库根）：
 *   node --no-warnings --import ./tools/voice/register-loader.mjs \
 *     tools/voice/语料补充计划/四期方向修复/工具/验算.mjs < 行.jsonl
 * 每行是一个 JSON 数组，每项 {text, normalized, state, plan, reference, protect}。
 */
import {createInterface} from 'node:readline';
import {issue, verify as verifyToken} from '../../../contract/confirm.ts';
import {planToCommand} from '../../../contract/canonicalize.ts';
import {bandHasGain} from '../../../../../src/renderer/src/eq/types.ts';
import {bandGainDb} from '../../../../../src/renderer/src/eq/curve.ts';
import {EQ_PRESETS} from '../../../../../src/renderer/src/domain/quick-controls.ts';
import {SCENES, scenePatch} from '../../../../../src/renderer/src/domain/scenes.ts';

const names = {eq: 'eq', enc: 'enc', comp: 'comp', limit: 'limiter', noisegate: 'gate'};
const enables = {enc: 'enc.OnOff', comp: 'comp.Enable', limiter: 'limit.Enable', gate: 'noisegate.Enable'};
const held = {eq: /^eq\./, enc: /^enc\./, comp: /^comp\./, gate: /^noisegate\./, high: /^eq\.band[67]\./,
  mic: /^mic\./, loud: /^comp\.MakeUpGain$/, low: /^eq\.band3\./, brightness: /^eq\.band6\./,
  limiter: /^limit\./};
const spokenSwitches = {'麦克风静音': 'mic.mute', '耳机监听': 'hp.OnOff', '电平信号静音': 'mic.sigMute'};

function apply(state, plan, text, confirmed) {
  const bands = Array.from({length: 7}, (_, i) => state[`eq.band${i + 1}.gain`]);
  const result = planToCommand(plan, {params: state, bands}, {utterance: text, turnId: 'audit', confirmed});
  const after = {...state};
  if (confirmed || result.tier !== 'confirm') {
    for (const {param, value} of result.writes) after[param] = value;
    for (const {band, field, value} of result.bandWrites) after[`eq.band${band}.${field}`] = value;
    for (let n = 1; n <= 7; n++) if (!bandHasGain(after[`eq.band${n}.type`])) after[`eq.band${n}.gain`] = 0;
  }
  const delta = {};
  for (const [key, value] of Object.entries(after)) if (value !== state[key]) delta[key] = Number((value - state[key]).toFixed(7));
  const writes = [
    ...result.writes.map(({param, value}) => ({param, from: state[param], to: value})),
    ...result.bandWrites.map(({band, field, value}) => ({param: `eq.band${band}.${field}`, from: state[`eq.band${band}.${field}`], to: value})),
  ];
  return {result, after, delta, writes: (confirmed || result.tier !== 'confirm') ? writes : [],
    queuedWrites: (confirmed || result.tier !== 'confirm') ? [] : writes};
}

function response(state, hz) {
  let sum = 0;
  for (let n = 1; n <= 7; n++) {
    const band = Object.fromEntries(['type', 'freq', 'q', 'gain'].map((k) => [k, state[`eq.band${n}.${k}`]]));
    sum += bandGainDb({...band, index: n}, hz, 48000);
  }
  return sum;
}

function verify(row) {
  const {state, plan, normalized, text, reference: ref} = row;
  const utterance = normalized ?? text ?? '';
  const {result, after, delta, writes, queuedWrites} = apply(state, plan, utterance, row.simulateConfirmed);
  const fields = Object.keys(delta);
  const active = [...new Set(fields.map((k) => names[k.split('.')[0]]).filter((m) => m && (!enables[m] || after[enables[m]] === 1)))].sort();
  const issues = [];
  const equal = (a, b) => Math.abs(a - b) < 1e-6;
  const exact = (values, actual = after) => Object.entries(values ?? {}).every(([k, v]) => equal(actual[k], v));
  if (result.danger.some((d) => d.reason !== 'confirm-required') || result.tier === 'excluded') issues.push('executor');
  if (ref.noWrite && (fields.length || writes.length)) issues.push('expected-zero-writes');
  if (ref.sayPattern && !new RegExp(ref.sayPattern).test(plan.say)) issues.push('response-semantics');
  if (ref.requiredChange?.some((key) => !(key in delta))) issues.push('required-net-change');
  if (ref.effective?.some((key) => !active.includes(key))) issues.push('effective-modules');
  if (ref.status && ref.status !== plan.status) issues.push('status');
  if (ref.strengthOf) {
    for (const [target, strength] of Object.entries(ref.strengthOf)) {
      const hits = (plan.ops ?? []).filter((op) => op.kind === 'tune' && op.target === target);
      if (hits.some((op) => op.strength !== strength)) issues.push('strength');
    }
  }
  if (ref.style && !(text ?? '').includes(ref.style)) issues.push('missing-style');
  if (!exact(ref.exact)) issues.push('exact-fields');
  if (ref.only && fields.some((k) => !ref.only.includes(k))) issues.push('unexpected-field');
  if (ref.allowed && [...fields, ...writes.map((write) => write.param)].some((k) => !ref.allowed.includes(k))) issues.push('not-allowed');
  if (ref.unchanged && ref.unchanged.some((k) => k in delta)) issues.push('should-hold');
  if (row.protect.some((h) => [...fields, ...writes.map((write) => write.param)].some((k) => held[h]?.test(k)))) {
    issues.push('protected-field');
  }
  // A wrong L1 label stays wrong when the product guard suppresses its proposed write.
  if (row.protect.length && result.preview.some((note) => /^保留.*：删除/.test(note))) issues.push('protected-intent');
  // modules 为空数组表示「本条不约束生效模块」（例如主动把某个模块关掉的那一类）。
  if (ref.modules && ref.modules.length && (JSON.stringify(active) !== JSON.stringify([...new Set(ref.modules)].sort()) ||
      fields.some((k) => !ref.modules.includes(names[k.split('.')[0]])))) issues.push('modules');
  if (Object.entries(ref.signed ?? {}).some(([k, sign]) => !(delta[k] * sign > 0))) issues.push('direction');
  if (ref.signed?.['noisegate.threshold_db'] === 1 && after['noisegate.threshold_db'] <= -80) issues.push('gate-threshold');
  let curve;
  if (ref.curve) {
    const [hz, sign] = ref.curve;
    curve = [hz / 2, hz, 2 * hz].filter((f) => f >= 20 && f <= 20000)
      .map((f) => [f, Number((response(after, f) - response(state, f)).toFixed(5))]);
    if (curve.some(([f, d]) => (f === hz ? !(sign * d >= 1 && sign * d <= 3) : Math.abs(d) > 0.5))) issues.push('frequency-response');
  }
  let bassResponse;
  if (ref.bassResponse) {
    const rule = ref.bassResponse;
    const deltaAt = (hz) => Number((response(after, hz) - response(state, hz)).toFixed(5));
    bassResponse = Object.fromEntries([...rule.bassHz, ...rule.comparisonHz].map((hz) => [hz, deltaAt(hz)]));
    const target = rule.bassHz.map((hz) => rule.sign * bassResponse[hz]);
    const outside = Math.max(...rule.comparisonHz.map((hz) => Math.abs(bassResponse[hz])));
    const average = target.reduce((sum, value) => sum + value, 0) / target.length;
    if (Math.min(...target) < rule.minEffectDb || outside > rule.maxOutsideDb ||
        average - outside < rule.minSeparationDb) issues.push('bass-frequency-response');
  }
  let confirmation;
  if (ref.confirm) {
    const addressed = Object.entries(spokenSwitches).filter(([label]) => text.includes(label));
    const verbs = text.match(/打开|关闭/g) ?? [];
    if (addressed.length !== 1 || verbs.length !== 1 || Object.keys(ref.confirm).length !== 1 ||
        ref.confirm[addressed[0]?.[1]] !== Number(verbs[0] === '打开')) issues.push('spoken-confirmation');
    const pending = issue('audit', plan);
    const authorized = verifyToken(pending, pending.token, {...plan, confirmToken: pending.token}) === 'ok';
    const invalid = verifyToken(pending, pending.token + 'invalid', plan);
    const next = apply(state, plan, utterance, authorized);
    const invalidAttempt = apply(state, plan, utterance, invalid === 'ok');
    confirmation = {authorized, invalidToken: invalid, invalidWrites: invalidAttempt.writes,
      delta: next.delta, writes: next.writes, say: next.result.say};
    if (result.tier !== 'confirm' || writes.length || fields.length || !authorized || invalid !== 'mismatch' ||
        invalidAttempt.writes.length || Object.keys(invalidAttempt.delta).length ||
        !exact(ref.confirm, next.after) ||
        Object.keys(ref.confirm).some((k) => !(k in next.delta)) ||
        [...Object.keys(next.delta), ...next.writes.map((x) => x.param)].some((k) => !(k in ref.confirm))) issues.push('confirmation');
  }
  if (ref.undo) {
    const h = ref.history;
    const before = {...state, ...h.before};
    const previous = apply(before, h.plan, h.utterance ?? '', false);
    if (!result.undo || fields.length || !Object.keys(previous.delta).length || !exact(ref.undo, before) ||
        !exact(state, previous.after)) issues.push('undo-fixture');
  }
  if (ref.preset) {
    const [kind, value] = ref.preset;
    const expected = {...state};
    if (kind === 'scene') {
      const patch = scenePatch(SCENES.find((s) => s.id === value), Array.from({length: 7}, (_, i) => state[`eq.band${i + 1}.gain`]));
      Object.assign(expected, patch.params);
      patch.gains.forEach((v, i) => { expected[`eq.band${i + 1}.gain`] = v; });
    } else EQ_PRESETS[value].forEach((v, i) => { expected[`eq.band${i + 1}.gain`] = v; });
    if (result[kind] !== value || !exact(expected)) issues.push('preset');
  }
  return {issues, delta, writes, queuedWrites, active, tier: result.tier,
    ...(curve ? {curve} : {}), ...(bassResponse ? {bassResponse} : {}), ...(confirmation ? {confirmation} : {})};
}

for await (const line of createInterface({input: process.stdin, crlfDelay: Infinity})) {
  const rows = JSON.parse(line);
  process.stdout.write(JSON.stringify(rows.map(verify)) + '\n');
}
