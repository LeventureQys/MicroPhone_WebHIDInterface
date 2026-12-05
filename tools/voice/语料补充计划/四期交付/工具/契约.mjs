/**
 * 四期共用契约层：路径、配额、状态快照、L1 构造函数、执行器封装、确定性随机。
 *
 * 口径与 `全量交付/工具/plan.mjs` 一致：**语言由写手写，数值与动作由代码算**。
 * 四期的差别只有三处：
 *   1. 包号换成 A–F，每题多一份「种子台账」与子配额桶；
 *   2. 状态快照不再只有 6 个预设，而是按「模块开关 × 档位」展开成状态矩阵；
 *   3. 展开时多一道保留项自检（`preservesOf` 必须与台账里的保护项一致）。
 */
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const OUT = path.resolve(HERE, '..');
export const REPO = path.resolve(OUT, '../../../..');
export const OUT3 = path.join(REPO, 'tools/voice/语料补充计划/全量交付');

const mod = (rel) => import(pathToFileURL(path.join(REPO, rel)).href);
export const { planToCommand, preservesOf, specOfParamId, quantizeValue, tierOfParam } =
  await mod('tools/voice/contract/canonicalize.ts');
const { EQ_PRESETS } = await mod('src/renderer/src/domain/quick-controls.ts');

export const TARGETS = JSON.parse(readFileSync(path.join(REPO, 'tools/voice/schema/targets.json'), 'utf8'));
export const BASE_STATES = JSON.parse(readFileSync(path.join(OUT3, '清单/states.json'), 'utf8'));

// ---------------------------------------------------------------- 配额
/**
 * 四期 30 格配额。`new` = 新写行数，`reuse` = 旧库复核后复用行数，
 * `buckets` = 任务书 §二/§三 给的子配额（行数，按「新写 + 复用」合计给出，
 * 生成时按 new/(new+reuse) 比例折算到新写）。
 */
export const QUOTA = {
  A: {
    name: '持续噪声与人声清晰度',
    new: { train: 24000, dev: 600, test: 900 },
    reuse: { train: 6000 },
    buckets: { dual: 9000, voiceOnly: 7500, noiseOnly: 7500, satisfied: 6000 },
  },
  B: {
    name: '人声厚度、动态与高频保护',
    new: { train: 20000, dev: 480, test: 720 },
    reuse: { train: 4000 },
    buckets: { thickAndDyn: 9000, thickOnly: 7200, dynOnly: 4800, presetOnly: 3000 },
  },
  C: {
    name: '噪声时机与声源对象',
    new: { train: 15000, dev: 360, test: 540 },
    reuse: { train: 3000 },
    buckets: { duringSpeech: 4500, inPauses: 4500, transient: 3750, narrated: 2250 },
  },
  D: {
    name: 'EQ 定位及四字段',
    new: { train: 12000, dev: 360, test: 540 },
    reuse: { train: 6000 },
    buckets: { narrowPeak: 6000, fourFields: 4000, singleField: 4000, broadOrUnknown: 4000 },
  },
  E: {
    name: '人声音色词与可调范围',
    new: { train: 16000, dev: 360, test: 540 },
    reuse: { train: 2000 },
    buckets: { styleWithGoal: 6000, styleProtected: 6000, styleOnlyAmbiguous: 3000, styleOutOfRange: 3000 },
  },
  F: {
    name: '旧能力回放与不执行场景',
    new: { train: 9000, dev: 240, test: 360 },
    reuse: { train: 3000 },
    buckets: { singleField: 1500, scene: 1200, confirm: 1200, undo: 1000, consult: 2000, preset: 1300, forbidden: 800 },
  },
};

export const PACKAGES = ['A', 'B', 'C', 'D', 'E', 'F'];
export const ROWS_PER_CELL = 4;
export const SHARD_CELLS = 100;

/** 把行数按子配额比例分给各桶，返回每桶行数（合计严格等于 rows） */
export function distribute(rows, weights) {
  const keys = Object.keys(weights);
  const total = keys.reduce((n, k) => n + weights[k], 0);
  const exact = keys.map((k) => (rows * weights[k]) / total);
  const base = exact.map((v) => Math.floor(v));
  let rest = rows - base.reduce((a, b) => a + b, 0);
  const order = exact
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let n = 0; rest > 0; n++, rest -= 1) base[order[n % order.length].i] += 1;
  return Object.fromEntries(keys.map((k, i) => [k, base[i]]));
}

// ---------------------------------------------------------------- 状态
const clone = (o) => ({ ...o });
const EQ_FIELDS = ['type', 'freq', 'gain', 'q'];

/** 一台设备的 72 项工程量快照（缺项由 executor 兜默认值，但导出的 state 必须齐） */
export function fullState(params) {
  const out = { ...params };
  for (let band = 1; band <= 7; band++) {
    for (const field of EQ_FIELDS) {
      const key = `eq.band${band}.${field}`;
      if (!(key in out)) out[key] = TARGETS.paramSpecs[key]?.default ?? 0;
    }
  }
  return out;
}

/**
 * 状态矩阵。每个条目是「一种真实的初态」，覆盖任务书要求的
 * 模块关闭 / 已开低档 / 已开接近上限 / 到限 / 自定义 EQ。
 */
export const STATES = (() => {
  const f = fullState(BASE_STATES['出厂']);
  const mk = (id, label, patch, tags) => ({ id, label, params: fullState({ ...f, ...patch }), tags });

  const list = [
    mk('S01', '出厂默认', {}, ['出厂', 'enc-off', 'comp-off', 'gate-on', 'limit-off']),
    mk('S02', '降噪已开低档', { 'enc.OnOff': 1, 'enc.Level': 1 }, ['enc-on-low']),
    mk('S03', '降噪已开满档', { 'enc.OnOff': 1, 'enc.Level': 3 }, ['enc-on-max']),
    mk('S04', '压缩已开低档', { 'comp.Enable': 1, 'comp.Threshold': -6, 'comp.Rate': 2 }, ['comp-on-low']),
    mk('S05', '压缩已开接近上限', { 'comp.Enable': 1, 'comp.Threshold': -34, 'comp.Rate': 8 }, ['comp-on-strong']),
    mk('S06', '压缩已开且阈值到限', { 'comp.Enable': 1, 'comp.Threshold': -60, 'comp.Rate': 12 }, ['comp-at-limit']),
    mk('S07', '压缩关着但阈值已预置', { 'comp.Enable': 0, 'comp.Threshold': -18, 'comp.Rate': 3 }, ['comp-off-preset']),
    mk('S08', '噪声门已收到高档', { 'noisegate.Enable': 1, 'noisegate.threshold_db': -46, 'noisegate.ratio': 0.6 }, ['gate-strong']),
    mk('S09', '噪声门到限且门已开', { 'noisegate.Enable': 1, 'noisegate.threshold_db': -30, 'noisegate.ratio': 0.9 }, ['gate-at-limit']),
    mk('S10', '噪声门关着', { 'noisegate.Enable': 0, 'noisegate.threshold_db': -60 }, ['gate-off']),
    mk('S11', '限幅已开低档', { 'limit.Enable': 1, 'limit.Threshold': -3 }, ['limit-on-low']),
    mk('S12', '限幅到限', { 'limit.Enable': 1, 'limit.Threshold': -60, 'limit.Release': 0.5 }, ['limit-at-limit']),
    // 「限幅关着」不能与出厂态同参：同一份快照出现在两个状态里，
    // 反事实对就会变成「同文同状态」，导出后直接触发重复行校验
    mk('S13', '限幅关着但阈值已预置', { 'limit.Enable': 0, 'limit.Threshold': -9, 'limit.Release': 0.2, 'limit.Attack': 0.01 }, ['limit-off-preset']),
    mk('S14', '高频段接近上限', {
      'eq.band6.gain': 10.5, 'eq.band7.gain': 11, 'eq.band6.freq': 4000, 'eq.band7.freq': 12500,
    }, ['eq-high-near-max']),
    mk('S15', '低频段接近下限', { 'eq.band3.gain': -30, 'eq.band4.gain': -28 }, ['eq-low-near-min']),
    mk('S16', '自定义 EQ：第 6 段已挪到 3.2 k', {
      'eq.band6.freq': 3200, 'eq.band6.gain': 2, 'eq.band6.q': 2.4, 'eq.band3.gain': -1.5,
    }, ['eq-custom']),
    mk('S17', '自定义 EQ：第 5 段窄峰', { 'eq.band5.freq': 1250, 'eq.band5.q': 4, 'eq.band5.gain': 3.5 }, ['eq-custom']),
    mk('S18', '第 6 段换成低架', { 'eq.band6.type': 1, 'eq.band6.freq': 2500, 'eq.band6.gain': 1.5 }, ['eq-filter-type']),
    mk('S19', '第 4 段高通占位', { 'eq.band3.type': 3, 'eq.band3.freq': 90, 'eq.band4.gain': -2 }, ['eq-filter-type']),
    mk('S20', '偏暗且降噪开着', { 'eq.band6.gain': -5, 'eq.band7.gain': -4, 'enc.OnOff': 1, 'enc.Level': 1 }, ['dark']),
    mk('S21', '偏亮且压缩开着', { 'eq.band6.gain': 5, 'eq.band7.gain': 6, 'comp.Enable': 1, 'comp.Threshold': -12 }, ['bright']),
    mk('S22', '三分频动态已开', { 'drc3.Enable': 1, 'drc3.fc1': 1200, 'drc3.fc2': 3200 }, ['drc3-on']),
    mk('S23', '分量感偏低（低频下潜不足）', { 'eq.band3.gain': -8, 'eq.band4.gain': -3 }, ['thin-low']),
    mk('S24', '监听已开且降噪开着', { 'hp.OnOff': 1, 'enc.OnOff': 1, 'enc.Level': 2, 'comp.MakeUpGain': 3 }, ['monitor-on']),
  ];
  return Object.fromEntries(list.map((s) => [s.id, s]));
})();

// 状态快照必须两两不同：否则「同句换初态」的反事实对会退化成同一条样本
{
  const seen = new Map();
  for (const [id, state] of Object.entries(STATES)) {
    const key = JSON.stringify(state.params);
    if (seen.has(key)) throw new Error(`状态快照重复：${id} 与 ${seen.get(key)} 完全相同`);
    seen.set(key, id);
  }
}

export const STATE_IDS = Object.keys(STATES);

export function stateById(id) {
  const s = STATES[id];
  if (!s) throw new Error(`未知状态 ${id}`);
  return clone(s.params);
}

// ---------------------------------------------------------------- L1 构造
export const T = (target, direction, strength) => ({
  v: 1, status: 'ok', ops: [{ kind: 'tune', target, direction, strength }], say: '', confidence: 1,
});
export const ops = (...list) => ({ v: 1, status: 'ok', ops: list, say: '', confidence: 1 });
export const setP = (param, value) => ({ kind: 'set', param, value });
export const offP = (param, value) => ({ kind: 'offset', param, value });
export const toggleP = (target, on) => ({ kind: 'toggle', target, on });
export const eqP = (o) => ({ kind: 'eq', ...o });
export const sceneP = (scene) => ({ kind: 'scene', scene });
export const toneP = (tone) => ({ kind: 'tone', tone });
export const recipeP = (recipe) => ({ kind: 'recipe', recipe });
export const undoP = () => ({ kind: 'undo' });
export const unsupP = () => ({ v: 1, status: 'unsupported', ops: [], say: '', confidence: 0.75 });
/** clarify 的 question 在展开阶段由种子覆盖；规划阶段先给一个占位，好让 `validatePlan` 过得去 */
export const clarP = (question = '先动哪一种') => ({
  v: 1, status: 'clarify', ops: [], question, say: '', confidence: 0.5,
});

// ---------------------------------------------------------------- 执行器
const round = (n) => Number(n.toFixed(7));

/**
 * 在给定快照上展开计划，返回**净变化**。
 * 与 `全量交付/工具/expand.mjs#expandPlan` 同一口径：confirm 层整轮零写入，
 * 通滤波段的增益按 0 处理，前后值相同的字段不算变化。
 */
export function expandPlan(plan, params, text = '') {
  const bands = Array.from({ length: 7 }, (_, n) => params[`eq.band${n + 1}.gain`]);
  const result = planToCommand(plan, { params, bands }, { turnId: 'four', utterance: text });
  const changes = new Map(result.writes.map((w) => [w.param, w.value]));
  for (const w of result.bandWrites) changes.set(`eq.band${w.band}.${w.field}`, w.value);
  const confirm = result.tier === 'confirm';
  if (confirm) changes.clear();
  for (const [id, value] of changes) if (params[id] === value) changes.delete(id);
  const delta = Object.fromEntries([...changes].map(([k, v]) => [k, round(v - params[k])]));
  return { result, changes, delta, confirm };
}

/** 计划**静态**碰到的字段（含未产生差分的），用于保护项相容性判断 */
const EQ_TYPE_WORDS_PROBE = { 0: '峰值', 1: '低架', 2: '高架', 3: '高通', 4: '低通' };

/**
 * 探针原话：把计划里所有 `set` 的数值（与滤波器类型的中文说法）写进一句话。
 *
 * 为什么需要：`set` 要过「数字接地」——数值不在原话里，执行器会把这条写入降级成
 * `ungrounded-number` 并丢掉。规划阶段拿空原话试跑，所有 `set` 都会「零写入」，
 * 于是「这条计划到底改了什么」就被误判成空动作。真实原话由组句器保证含这些数值。
 */
export function probeUtterance(plan) {
  const parts = [];
  for (const op of plan.ops ?? []) {
    if (op.kind === 'set' || op.kind === 'offset') {
      parts.push(String(op.value).replace('-', '-'));
      const m = /^eq\.band[1-7]\.type$/.exec(op.param);
      if (m) parts.push(EQ_TYPE_WORDS_PROBE[op.value] ?? '');
    }
  }
  return parts.join(' ');
}export function touchedIds(plan) {
  const ids = new Set();
  for (const op of plan.ops ?? []) {
    if (op.kind === 'set' || op.kind === 'offset') ids.add(op.param);
    else if (op.kind === 'eq') {
      if (typeof op.band === 'number') ids.add(`eq.band${op.band}.${op.field ?? 'gain'}`);
      else if (typeof op.centerHz === 'number') {
        const band = bandForHz(op.centerHz);
        if (band) ids.add(`eq.band${band}.${op.field ?? 'gain'}`);
      }
    }
  }
  // 展开后的实际写入也补进来（tune 会落到具体寄存器）
  try {
    const params = fullState(BASE_STATES['出厂']);
    const res = expandPlan(plan, params, '');
    for (const id of res.changes.keys()) ids.add(id);
  } catch { /* 校验错误的计划由主流程报 */ }
  return [...ids];
}

/** 症状定位用：把频率折到最近的均衡段（3–7 段），与 `bandForCenterHzByState` 同口径 */
export function bandForHz(hz) {
  const table = [63, 250, 1000, 4000, 12500];
  let best = null;
  let bestD = Infinity;
  table.forEach((center, i) => {
    const d = Math.abs(Math.log(hz / center));
    if (d < bestD) { bestD = d; best = i + 3; }
  });
  return best;
}

/** 开关类 tune/toggle 目标对应的「模块是否生效」寄存器 */
export const ENABLE_OF = {
  compression: 'comp.Enable',
  limiter: 'limit.Enable',
  noiseFloor: 'enc.OnOff',
  gate: 'noisegate.Enable',
  multiband: 'drc3.Enable',
  rgbMode: 'rgb.OnOff',
  mute: 'mic.mute',
  monitor: 'hp.OnOff',
  signalMute: 'mic.sigMute',
};

/** 保护项 → 该保护项封死的字段前缀（与 canonicalize 的 PRESERVE 语义对齐） */
export const PROTECT_BLOCKS = {  high: ['eq.band6.', 'eq.band7.'],
  low: ['eq.band3.'],
  brightness: ['eq.band6.', 'eq.band7.'],
  enc: ['enc.'],
  gate: ['noisegate.'],
  comp: ['comp.'],
  limiter: ['limit.'],
  loudness: ['comp.MakeUpGain'],
  onlyThis: [],
  undo: [],
};

export function protectConflicts(plan, protectKeys) {
  const touched = touchedIds(plan);
  const out = [];
  for (const key of protectKeys) {
    for (const prefix of PROTECT_BLOCKS[key] ?? []) {
      const hit = touched.find((id) => id.startsWith(prefix));
      if (hit) out.push(`${key}↔${hit}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- 随机
/** 确定性 PRNG（mulberry32），种子来自 cell_id 的 FNV-1a，保证重跑字节一致 */
export function seededRng(seedText) {
  let h = 0x811c9dc5;
  for (let i = 0; i < seedText.length; i++) {
    h ^= seedText.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const pick = (rng, arr) => arr[Math.floor(rng() * arr.length) % arr.length];
export const pickN = (rng, arr, n) => {
  const copy = [...arr];
  const out = [];
  while (out.length < n && copy.length) out.push(copy.splice(Math.floor(rng() * copy.length), 1)[0]);
  return out;
};

export { EQ_PRESETS };
