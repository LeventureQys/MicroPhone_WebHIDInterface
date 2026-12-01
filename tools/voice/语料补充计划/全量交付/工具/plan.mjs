/**
 * 全量语料：单元规划（cells）。
 *
 * 设计原则：**语言由人/模型写，数值与动作由代码定。**
 * 这里只产出「种子单元」（cell）——一条明确的调音意图 + 起点 + 要保护的东西 + 场景 + 限制条件。
 * 4 条自然口令、1 句播报和 1 段标注理由由 SubAgent 按单元填写（见 `seeds/`）。
 * 展开、限幅、夹紧、差分一律由 `expand.mjs` 调 `contract/canonicalize.ts` 计算。
 *
 * 用法：
 *   node --disable-warning=ExperimentalWarning --import ./tools/voice/register-loader.mjs \
 *        "tools/voice/语料补充计划/全量交付/工具/plan.mjs" [--packages T01,T02] [--force]
 */
import path from 'node:path';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const OUT = path.resolve(HERE, '..');
const REPO = path.resolve(OUT, '../../../..');

const { planToCommand } = await import(
  pathToFileURL(path.join(REPO, 'tools/voice/contract/canonicalize.ts')).href
);
const { bandForCenterHz } = await import(
  pathToFileURL(path.join(REPO, 'tools/voice/contract/rules.ts')).href
);
const { findRegister, eqBandAddr } = await import(
  pathToFileURL(path.join(REPO, 'src/renderer/src/device/registers.ts')).href
);
const TARGETS = JSON.parse(readFileSync(path.join(REPO, 'tools/voice/schema/targets.json'), 'utf8'));
const INDEX = JSON.parse(readFileSync(path.join(OUT, '清单/参数索引.json'), 'utf8'));

// ---------------------------------------------------------------- 配额
export const QUOTA = {
  T01: { train: 30000, dev: 600, test: 900 },
  T02: { train: 18000, dev: 360, test: 540 },
  T03: { train: 16800, dev: 336, test: 504 },
  T04: { train: 9600, dev: 192, test: 288 },
  T05: { train: 12000, dev: 240, test: 360 },
  T06: { train: 9600, dev: 192, test: 288 },
  T07: { train: 7200, dev: 144, test: 216 },
  T08: { train: 6000, dev: 120, test: 180 },
  T09: { train: 6000, dev: 120, test: 180 },
  T10: { train: 4800, dev: 96, test: 144 },
};

const ADDR_ROW = new Map();
for (const row of INDEX) {
  const addr = String(row['地址'] ?? '');
  if (addr.startsWith('0x')) ADDR_ROW.set(addr.toLowerCase(), row['V0.4 工作表与行'] ?? null);
}
const hex = (n) => '0x' + n.toString(16).toUpperCase().padStart(4, '0');

// ---------------------------------------------------------------- 状态
const STATES = (() => {
  const src = JSON.parse(readFileSync(path.join(OUT, '清单/states.json'), 'utf8'));
  return src;
})();
const STATE_NAMES = Object.keys(STATES);

// ---------------------------------------------------------------- 场景与限制
const SCEN = [
  ['直播带货', '直播'], ['播客访谈', '播客'], ['线上开会', '开会'], ['网课录课', '网课'],
  ['唱歌录音', '唱歌'], ['游戏开黑', '开黑'], ['配音旁白', '旁白'], ['有声书录制', '有声书'],
  ['ASMR 轻声', '轻声'], ['设备试音', '试音'], ['短视频口播', '短视频'], ['电话会议', '电话'],
  ['人物采访', '采访'], ['赛事解说', '解说'], ['新闻播报', '播报'], ['睡前电台', '电台'],
  ['户外录制', '户外'], ['厨房直播', '厨房'], ['答疑直播', '答疑'], ['语音日记', '日记'],
];

const CONS = [
  { key: 'keepLow', zh: '低音不要动', blocks: ['eq.band3.'] },
  { key: 'keepHigh', zh: '高频不要动', blocks: ['eq.band6.', 'eq.band7.'] },
  { key: 'keepMid', zh: '中频不要动', blocks: ['eq.band4.', 'eq.band5.'] },
  { key: 'keepLoud', zh: '音量不要跟着变', blocks: ['comp.', 'limit.'] },
  { key: 'keepEnv', zh: '降噪先别改', blocks: ['enc.'] },
  { key: 'keepGate', zh: '门控别碰', blocks: ['noisegate.'] },
  { key: 'keepDry', zh: '别换音色、别加效果', blocks: ['tone', 'scene', 'recipe'] },
  { key: 'onlyThis', zh: '只改这一处，别顺手改别的', blocks: [] },
  { key: 'undoable', zh: '要能一步退回原样', blocks: [] },
  { key: 'complaint', zh: '先说现在哪里不对，再说想要什么', blocks: [] },
  { key: 'negation', zh: '用否定说法表达（不是要 A，而是要 B）', blocks: [] },
  { key: 'doubleNeg', zh: '用双重否定表达（不要变亮也不要变闷）', blocks: [] },
  { key: 'pairWish', zh: '同一场景的正向愿望说法', blocks: [] },
  { key: 'pairComplaint', zh: '同一场景的反向抱怨说法', blocks: [] },
];

// ---------------------------------------------------------------- 动作与参数
const bandAddr = (band, field) => eqBandAddr(band - 1, field);

/**
 * 计划会碰到的参数：**静态**列出（set/offset 的 param、eq 的段号字段），
 * 再补上展开后的实际写入。
 *
 * 为什么不能只看展开结果：set 的取值可能刚好等于某个起点的当前值，展开后「没有变化」，
 * 于是保护项检查会误把这个字段当成可保护项；一旦换到别的起点就变成「保护项被改动」。
 */
function touchedIds(plan) {
  const ids = new Set();
  for (const op of plan.ops ?? []) {
    if (op.kind === 'set' || op.kind === 'offset') ids.add(op.param);
    else if (op.kind === 'eq') {
      const band = op.band ?? (typeof op.centerHz === 'number' ? bandForCenterHz(op.centerHz) : 'unsupported');
      if (typeof band === 'number') ids.add(`eq.band${band}.${op.field ?? 'gain'}`);
    }
  }
  const base = STATES['出厂'];
  const bands = Array.from({ length: 7 }, (_, n) => base[`eq.band${n + 1}.gain`]);
  try {
    const result = planToCommand(plan, { params: base, bands }, { turnId: 'plan', utterance: '' });
    for (const w of result.writes) ids.add(w.param);
    for (const w of result.bandWrites) ids.add(`eq.band${w.band}.${w.field}`);
  } catch {
    /* 展开失败由主流程统一报 */
  }
  return [...ids];
}

const CONFIRM_IDS = new Set(['mic.mute', 'mic.sigMute', 'hp.OnOff']);

function incompatible(plan, cons) {
  const touched = touchedIds(plan);
  if (cons.blocks.length === 0) return false;
  return touched.some((id) => cons.blocks.some((b) => id.startsWith(b)));
}

/** 参数规格（工程量），供 T03/T05 取值 */
function specOf(paramId) {
  const m = /^eq\.band([1-7])\.(type|freq|gain|q)$/.exec(paramId);
  const addr = m ? bandAddr(Number(m[1]), m[2]) : (TARGETS.paramSpecs[paramId] && null);
  if (m) {
    const reg = findRegister(addr);
    return reg ? { min: reg.min, max: reg.max, step: reg.step, unit: reg.unit, addr } : null;
  }
  return TARGETS.paramSpecs[paramId] ? { ...TARGETS.paramSpecs[paramId], addr: null } : null;
}

/** 步进对齐的合法取值：min、min+step、四分之一、中点、四分之三、max-step、max（去重、截断到 3 个） */
function legalValues(spec, count = 3, seedShift = 0) {
  const { min, max, step } = spec;
  const span = max - min;
  const raw = [
    min, min + step, min + span * 0.25, min + span * 0.5, min + span * 0.75, max - step, max,
  ];
  const seen = new Set();
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const index = (i + seedShift) % raw.length;
    let v = raw[index];
    v = min + Math.round((v - min) / step) * step;
    v = Math.min(max, Math.max(min, Number(v.toFixed(6))));
    const key = v.toFixed(6);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
    if (out.length >= count) break;
  }
  return out;
}

// ---------------------------------------------------------------- 单元
let cellSeq = 0;
/** 补量批用独立 ID 前缀与分片号，避免与正常批次撞号 */
let ID_PREFIX = '';
let SHARD_BASE = 0;
let SHIFT = 0;
const cells = [];

/**
 * @param {object} o pkg, family, plan, state_ref, protect, scenario, cons, pair_id, extra
 */
function addCell(o) {
  const cons = o.cons ?? CONS.find((c) => c.key === 'onlyThis');
  cellSeq += 1;
  cells.push({
    cell_id: `${o.pkg}-${o.split}-${ID_PREFIX}${String(cellSeq).padStart(6, "0")}`,
    package: o.pkg,
    split: o.split,
    family: o.family,
    plan: o.plan,
    state_ref: o.state_ref ?? '出厂',
    state_patch: o.state_patch ?? {},
    missing: o.missing ?? [],
    protect: o.protect ?? [],
    scenario: o.scenario ?? SCEN[0][0],
    constraint_key: cons.key,
    constraint: o.constraintText ?? cons.zh,
    pair_id: o.pair_id ?? null,
    allow_say: o.plan.status !== 'clarify',
    forbid: o.forbid ?? [],
    note: o.note ?? '',
  });
}

function pickScenario(i, split) {
  const base = split === 'train' ? 0 : split === 'dev' ? 7 : 13;
  return SCEN[(i + base + SHIFT) % SCEN.length][0];
}

/** 从兼容限制里按序挑一个 */
function pickCons(plan, i, split, pool = CONS) {
  const ok = pool.filter((c) => !incompatible(plan, c));
  const list = ok.length ? ok : [CONS[0]];
  const base = split === 'train' ? 0 : split === 'dev' ? 3 : 5;
  return list[(i + base + SHIFT) % list.length];
}

function stateFor(plan, i) {
  const touched = touchedIds(plan);
  const high = touched.some((id) => /^eq\.band[67]\.gain$/.test(id));
  const low = touched.some((id) => /^eq\.band3\.gain$/.test(id));
  // 只在与动作真正相关时换起点：高频动作才展开高段起点，低频动作才展开低段起点
  if (high) {
    const pool = ['出厂', '出厂', '偏暗', '偏亮', '高频近上限', '自定义动态'];
    return pool[i % pool.length];
  }
  if (low) {
    const pool = ['出厂', '出厂', '低频近下限', '自定义动态'];
    return pool[i % pool.length];
  }
  return '出厂';
}

/** 保护项：限制条件里没被本次动作碰到的段/参数 */
function protectFor(plan, cons) {
  const touched = touchedIds(plan);
  const out = [];
  for (const b of cons.blocks) {
    if (touched.some((id) => id.startsWith(b))) continue;    if (b === 'eq.band3.') out.push('eq.band3.gain');
    else if (b === 'eq.band6.') out.push('eq.band6.gain');
    else if (b === 'eq.band7.') out.push('eq.band7.gain');
    else if (b === 'eq.band4.') out.push('eq.band4.gain');
    else if (b === 'eq.band5.') out.push('eq.band5.gain');
    else if (b === 'enc.') out.push('enc.Level');
    else if (b === 'noisegate.') out.push('noisegate.threshold_db');
    else if (b === 'comp.') out.push('comp.Threshold');
    else if (b === 'limit.') out.push('limit.Threshold');
  }
  // 确认层参数（静音/监听）不能作为保护项断言：它们的写入本来就要二次确认
  return [...new Set(out)].filter((id) => !CONFIRM_IDS.has(id));
}

const FORBID_TEXT = {
  'eq.band3.gain': '减少或增加第 3 段低频增益',
  'eq.band4.gain': '动第 4 段（250 Hz）造成闷堵',
  'eq.band5.gain': '动第 5 段（1 kHz）改变人声靠前/靠后',
  'eq.band6.gain': '动第 6 段（4 kHz）',
  'eq.band7.gain': '动第 7 段（12.5 kHz）',
  'eq.band1.gain': '动高通段增益（该段增益恒为 0）',
  'eq.band2.gain': '动低通段增益（该段增益恒为 0）',
  'enc.Level': '改环境降噪档位',
  'noisegate.threshold_db': '改噪声门阈值',
  'comp.Threshold': '改压缩阈值',
  'limit.Threshold': '改限幅阈值',
};

function forbidFor(plan, protect) {
  const out = [];
  for (const p of protect) {
    const text = FORBID_TEXT[p];
    if (text) out.push(text);
  }
  if (!out.length) out.push('下发与本条目标无关的第二条动作');
  if (plan.kind !== 'recipe' && plan.kind !== 'scene' && plan.kind !== 'tone') {
    if (!out.some((t) => t.includes('音色'))) out.push('切换音色或加载场景预设');
  }
  return out;
}

// ---------------------------------------------------------------- 包生成器
const T = (target, direction, strength) => ({
  v: 1, status: 'ok',
  ops: [{ kind: 'tune', target, direction, strength }],
  say: 'X', confidence: 1,
});
const setP = (param, value) => ({
  v: 1, status: 'ok', ops: [{ kind: 'set', param, value }], say: 'X', confidence: 1,
});
const offP = (param, value) => ({
  v: 1, status: 'ok', ops: [{ kind: 'offset', param, value }], say: 'X', confidence: 1,
});
const toggleP = (target, on) => ({
  v: 1, status: 'ok', ops: [{ kind: 'toggle', target, on }], say: 'X', confidence: 1,
});
const eqP = (op) => ({ v: 1, status: 'ok', ops: [{ kind: 'eq', ...op }], say: 'X', confidence: 1 });
const sceneP = (scene) => ({ v: 1, status: 'ok', ops: [{ kind: 'scene', scene }], say: 'X', confidence: 1 });
const toneP = (tone) => ({ v: 1, status: 'ok', ops: [{ kind: 'tone', tone }], say: 'X', confidence: 1 });
const recipeP = (recipe) => ({ v: 1, status: 'ok', ops: [{ kind: 'recipe', recipe }], say: 'X', confidence: 1 });
const undoP = () => ({ v: 1, status: 'ok', ops: [{ kind: 'undo' }], say: 'X', confidence: 1 });
const unsupP = () => ({ v: 1, status: 'unsupported', ops: [], say: 'X', confidence: 0.75 });
const clarP = () => ({ v: 1, status: 'clarify', ops: [], question: 'X', say: '', confidence: 0.5 });

const TIMBRE = ['brightness', 'warmth', 'lowEnd', 'muddiness', 'clarity', 'sibilance', 'harshness'];
const DIRS = ['more', 'less'];
const STRENGTHS = ['slight', 'medium', 'strong'];

function genTune({ pkg, split, targets, rows, familyFor, pool, extraCons = [] }) {
  const slots = [];
  for (const t of targets) for (const d of DIRS) for (const s of STRENGTHS) slots.push(T(t, d, s));
  const need = Math.round(rows / 4);
  const per = Math.ceil(need / slots.length);
  let n = 0;
  const poolAll = [...pool, ...extraCons];
  for (let i = 0; i < per && n < need; i++) {
    for (const plan of slots) {
      if (n >= need) break;
      const cons = pickCons(plan, i, split, poolAll);
      const scenario = pickScenario(i * 3 + slots.indexOf(plan), split);
      const state = stateFor(plan, n, true);
      addCell({
        pkg, split, family: familyFor(plan), plan, scenario, cons, state_ref: state,
        protect: protectFor(plan, cons),
      });
      n++;
    }
  }
}

function genT03({ pkg, split, rows }) {
  const fields = TARGETS.paramIds;
  const need = Math.round(rows / 4);
  const per = Math.ceil(need / fields.length);
  let n = 0;
  for (let i = 0; i < per && n < need; i++) {
    for (const [fi, param] of fields.entries()) {
      if (n >= need) break;
      const spec = specOf(param);
      if (!spec) continue;
      // 枚举 / 开关类不做相对增减：canonicalize 对 .type/.mode/.Enable/开关 的相对量一律判 ungrounded
      const isEnum = /\.type$|\.mode$|\.enable$|\.onoff$|^mic\.mute$|^mic\.sigmute$/i.test(param);
      const values = isEnum
        ? [0, 1, Math.min(2, spec.max)].filter((v) => v >= spec.min && v <= spec.max)
        : legalValues(spec, 3, (i + fi) % 7);
      const value = values[(i + fi) % values.length];
      const useOffset = !isEnum && i % 3 === 2;
      let plan;
      if (useOffset) {
        const amount = Number((spec.step * (i % 4 === 0 ? 3 : 1)).toFixed(6));
        const sign = (i + fi) % 2 === 0 ? 1 : -1;
        plan = offP(param, Number((sign * Math.max(amount, spec.step)).toFixed(6)));
      } else {
        plan = setP(param, value);
      }
      const cons = pickCons(plan, i, split, CONS.filter((c) => ['keepLow', 'keepHigh', 'onlyThis', 'undoable'].includes(c.key)));
      addCell({
        pkg, split, family: isEnum ? '枚举与开关设值' : useOffset ? '相对增减' : '绝对设值',
        plan, scenario: pickScenario(i + fi, split), cons,
        state_ref: i % 5 === 0 ? STATE_NAMES[1 + (i % 5)] : '出厂',
        protect: protectFor(plan, cons),
        note: `字段 ${param}｜${spec.unit || '无量纲'}｜${spec.min}~${spec.max}｜步进 ${spec.step}`,
      });
      n++;
    }
  }
}

function genT04({ pkg, split, rows }) {
  // 契约事实：eq 的增益/Q/频点增量规则只覆盖 band3..band7（band1/2 是高通/低通，增益恒 0）
  const slots = [];
  for (let band = 3; band <= 7; band++) {
    for (const field of ['q', 'freq', 'gain']) {
      for (const d of DIRS) for (const s of STRENGTHS) slots.push({ band, field, direction: d, strength: s });
    }
  }
  for (const hz of [100, 250, 1000, 3000, 6000, 12000]) {
    for (const field of ['gain', 'q']) slots.push({ centerHz: hz, field, direction: 'less', strength: 'slight' });
  }
  const need = Math.round(rows / 4);
  const per = Math.ceil(need / slots.length);
  let n = 0;
  for (let i = 0; i < per && n < need; i++) {
    for (const slot of slots) {
      if (n >= need) break;
      const plan = eqP(slot);
      const cons = pickCons(plan, i, split);
      addCell({
        pkg, split, family: `EQ 第 ${slot.band} 段 ${slot.field}`, plan,
        scenario: pickScenario(i + (slot.band ?? 3), split), cons,
        state_ref: i % 4 === 0 ? STATE_NAMES[1 + (i % 5)] : '出厂',
        protect: protectFor(plan, cons),
      });
      n++;
    }
  }
}

function genT05({ pkg, split, rows }) {
  const offsets = [
    ['comp.Threshold', -3], ['comp.Release', 0.02], ['comp.Rate', 0.5], ['limit.Threshold', -1],
    ['noisegate.threshold_db', -4], ['noisegate.release_ms', 15], ['enc.Level', 1],
    ['drc3.low.threshold', -2], ['drc3.mid.ratio', 0.3], ['eq.band4.gain', 2],
    ['eq.band7.gain', -1.5], ['eq.band6.q', 0.2],
  ];
  const slots = [];
  for (const [param, base] of offsets) {
    for (const k of [1, 2, 3]) slots.push(offP(param, Number((base * k).toFixed(6))));
  }
  const need = Math.round(rows / 4);
  const per = Math.ceil(need / slots.length);
  let n = 0;
  for (let i = 0; i < per && n < need; i++) {
    for (const plan of slots) {
      if (n >= need) break;
      const cons = pickCons(plan, i, split, CONS.filter((c) => ['keepLoud', 'keepLow', 'keepHigh', 'onlyThis', 'undoable'].includes(c.key)));
      addCell({
        pkg, split, family: '相对增减', plan, cons,
        scenario: pickScenario(i + n, split),
        state_ref: i % 6 === 0 ? STATE_NAMES[1 + (i % 5)] : '出厂',
        protect: protectFor(plan, cons),
      });
      n++;
    }
  }
}

function genT06({ pkg, split, rows }) {
  const slots = [];
  for (const t of ['gate', 'compression', 'limiter', 'noiseFloor']) {
    for (const d of DIRS) for (const s of STRENGTHS) slots.push(T(t, d, s));
  }
  for (const p of ['noisegate.release_ms', 'noisegate.hp_freq', 'comp.Attack', 'comp.KneeWidth', 'limit.Release', 'drc3.fc1', 'drc3.fc2', 'drc3.low.preGain', 'drc3.high.ratio', 'drc3.mid.threshold']) {
    slots.push(setP(p, 0));
  }
  const need = Math.round(rows / 4);
  const per = Math.ceil(need / slots.length);
  let n = 0;
  for (let i = 0; i < per && n < need; i++) {
    for (const slot of slots) {
      if (n >= need) break;
      let plan = slot;
      if (plan.ops[0].kind === 'set') {
        const spec = specOf(plan.ops[0].param);
        const vals = legalValues(spec, 3, i);
        plan = setP(plan.ops[0].param, vals[i % vals.length]);
      }
      const cons = pickCons(plan, i, split);
      addCell({
        pkg, split, family: '动态与噪声', plan, cons,
        scenario: pickScenario(i + n, split),
        state_ref: i % 5 === 0 ? STATE_NAMES[1 + (i % 5)] : '出厂',
        protect: protectFor(plan, cons),
      });
      n++;
    }
  }
}

function genT07({ pkg, split, rows }) {
  const recipes = TARGETS.recipes;
  const slots = [];
  for (const r of recipes) slots.push(recipeP(r));
  for (const r of recipes) slots.push(recipeP(r));
  const need = Math.round(rows / 4);
  const per = Math.ceil(need / slots.length);
  let n = 0;
  for (let i = 0; i < per && n < need; i++) {
    for (const [si, plan] of slots.entries()) {
      if (n >= need) break;
      const cons = pickCons(plan, i, split, CONS.filter((c) => ['keepLow', 'keepHigh', 'onlyThis', 'undoable', 'keepLoud'].includes(c.key)));
      addCell({
        pkg, split, family: i % 2 === 0 ? '点名配方' : '配方内单项', plan, cons,
        scenario: pickScenario(i + si, split),
        state_ref: i % 4 === 0 ? STATE_NAMES[1 + (i % 5)] : '出厂',
        protect: protectFor(plan, cons),
        note: i % 2 === 1 ? '同一配方但只要求动其中一项（口令里点名单项）' : '',
      });
      n++;
    }
  }
}

function genT08({ pkg, split, rows }) {
  const slots = [];
  for (const s of TARGETS.scenes) slots.push(sceneP(s));
  for (const t of TARGETS.tones) slots.push(toneP(t));
  for (const t of TARGETS.toggleTargets) { slots.push(toggleP(t, true)); slots.push(toggleP(t, false)); }
  slots.push(undoP());
  const need = Math.round(rows / 4);
  const per = Math.ceil(need / slots.length);
  let n = 0;
  for (let i = 0; i < per && n < need; i++) {
    for (const [si, plan] of slots.entries()) {
      if (n >= need) break;
      const cons = pickCons(plan, i, split, CONS.filter((c) => ['keepLow', 'keepHigh', 'onlyThis', 'undoable'].includes(c.key)));
      addCell({
        pkg, split, family: plan.ops[0].kind === 'scene' ? '场景' : plan.ops[0].kind === 'tone' ? '音色' : plan.ops[0].kind === 'undo' ? '撤销' : '开关',
        plan, cons, scenario: pickScenario(i + si, split),
        state_ref: i % 4 === 0 ? STATE_NAMES[1 + (i % 5)] : '出厂',
        protect: protectFor(plan, cons),
      });
      n++;
    }
  }
}

function genT09({ pkg, split, rows }) {
  const slots = [];
  const unsup = ['移调', '回音', '喷麦', '电流声', '串音', '纯咨询', '暂不执行', '改硬件增益'];
  for (const u of unsup) slots.push({ kind: 'unsupported', tag: u, plan: unsupP() });
  const clar = ['目标未定', '方向冲突', '缺当前值', '两种解释'];
  for (const c of clar) slots.push({ kind: 'clarify', tag: c, plan: clarP() });
  const need = Math.round(rows / 4);
  const per = Math.ceil(need / slots.length);
  let n = 0;
  for (let i = 0; i < per && n < need; i++) {
    for (const [si, slot] of slots.entries()) {
      if (n >= need) break;
      addCell({
        pkg, split, family: slot.kind === 'clarify' ? '能力边界-追问' : '能力边界-拒绝',
        plan: slot.plan, cons: CONS.find((c) => c.key === 'onlyThis'),
        scenario: pickScenario(i + si, split),
        state_ref: i % 3 === 0 ? STATE_NAMES[1 + (i % 5)] : '出厂',
        note: slot.tag,
      });
      n++;
    }
  }
}

function genT10({ pkg, split, rows }) {
  const base = [];
  for (const t of ['brightness', 'warmth', 'muddiness', 'clarity', 'lowEnd', 'sibilance']) {
    for (const d of DIRS) for (const s of ['slight', 'medium']) base.push(T(t, d, s));
  }
  const noises = ['自我纠正', '同音误听', '数字单位误听', '语气词与停顿', '重复词'];
  const slots = [];
  for (const plan of base) for (const noise of noises) slots.push({ plan, noise });
  const need = Math.round(rows / 4);
  const per = Math.ceil(need / slots.length);
  let n = 0;
  for (let i = 0; i < per && n < need; i++) {
    for (const [si, slot] of slots.entries()) {
      if (n >= need) break;
      const cons = pickCons(slot.plan, i, split);
      addCell({
        pkg, split, family: `口语-${slot.noise}`, plan: slot.plan, cons,
        scenario: pickScenario(i + si, split),
        state_ref: '出厂',
        protect: protectFor(slot.plan, cons),
        note: `转写噪声：${slot.noise}`,
      });
      n++;
    }
  }
}

const GEN = {
  T01: (o) => genTune({ ...o, targets: TIMBRE, familyFor: (p) => `音色-${p.ops[0].target}`, pool: CONS }),
  T02: (o) => genTune({
    ...o, targets: TIMBRE, familyFor: (p) => `方向-${p.ops[0].target}`,
    pool: CONS.filter((c) => ['complaint', 'negation', 'doubleNeg', 'keepLow', 'keepHigh', 'keepLoud', 'onlyThis'].includes(c.key)),
  }),
  T03: genT03, T04: genT04, T05: genT05, T06: genT06, T07: genT07, T08: genT08, T09: genT09, T10: genT10,
};

// ---------------------------------------------------------------- 主流程
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const only = arg('packages', '') ? arg('packages').split(',') : Object.keys(QUOTA);
const force = argv.includes('--force');

// 补量模式：--topup=T01:600,T09:1600 → 用独立 ID 前缀与 9xx 分片号再生成一批单元
const TOPUP = (() => {
  const raw = arg('topup', '');
  if (!raw) return null;
  const map = {};
  for (const item of raw.split(',')) {
    const [pkg, count] = item.split(':');
    if (pkg && count) map[pkg.trim()] = Number(count);
  }
  return map;
})();

const SHARD_CELLS = Number(arg('shard', '100'));
const manifest = { generatedAt: new Date().toISOString(), shardCells: SHARD_CELLS, packages: {} };

if (TOPUP) {
  ID_PREFIX = '9';
  SHARD_BASE = 900;
  SHIFT = 7;
}

for (const pkg of TOPUP ? Object.keys(TOPUP) : only) {
  const dirs = TOPUP ? ['train'] : ['train', 'dev', 'test'];
  for (const split of dirs) {
    // 补量按缺口 ×1.2 备料，抵掉去重与拒收
    const rows = TOPUP ? Math.ceil(TOPUP[pkg] * 1.2) : QUOTA[pkg][split];
    const before = cells.length;
    GEN[pkg]({ pkg, split, rows });
    const made = cells.length - before;
    manifest.packages[`${pkg}-${split}`] = { rows, cells: made, shardCells: SHARD_CELLS };
  }
}

// 复核：每条 cell 至少能展开（用出厂快照试跑，形态错误的立即报错）
const problems = [];
for (const cell of cells) {
  const base = STATES[cell.state_ref];
  const params = { ...base, ...cell.state_patch };
  for (const key of cell.missing) delete params[key];
  const bands = Array.from({ length: 7 }, (_, n) => params[`eq.band${n + 1}.gain`]);
  try {
    planToCommand(cell.plan, { params, bands }, { turnId: cell.cell_id, utterance: '' });
  } catch (error) {
    problems.push(`${cell.cell_id} ${error.message}`);
  }
}
if (problems.length) {
  console.error('单元展开失败：\n' + problems.slice(0, 20).join('\n'));
  process.exitCode = 1;
}

// 落盘：按包/分区分片（已写种子的分片保持原单元不动）
mkdirSync(path.join(OUT, 'cells'), { recursive: true });
const shardIndex = [];
for (const pkg of TOPUP ? Object.keys(TOPUP) : only) {
  for (const split of TOPUP ? ['train'] : ['train', 'dev', 'test']) {
    const group = cells.filter((c) => c.package === pkg && c.split === split);
    const dir = path.join(OUT, 'cells', `${pkg}-${split}`);
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < group.length; i += SHARD_CELLS) {
      const chunk = group.slice(i, i + SHARD_CELLS);
      const index = String(SHARD_BASE + i / SHARD_CELLS).padStart(3, '0');
      const file = path.join(dir, `${index}.jsonl`);
      // 已经有种子文件的分片不再改写：写手是照着当时的单元写的，换了内容会造出标签与口令不符的行
      const seeded = existsSync(path.join(OUT, 'seeds', `${pkg}-${split}`, `${index}.jsonl`));
      if (!seeded) writeFileSync(file, chunk.map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf8');
      shardIndex.push({
        shard: `${pkg}-${split}/${index}`,
        package: pkg, split, cells: chunk.length, rows: chunk.length * 4,
        cells_file: path.relative(OUT, file).replaceAll('\\', '/'),
        seeds_file: `seeds/${pkg}-${split}/${index}.jsonl`,
        rows_file: `shards/${pkg}-${split}/${index}.jsonl`,
        status: 'todo',
      });
    }
  }
}

writeFileSync(path.join(OUT, '清单/单元清单.json'), JSON.stringify(manifest, null, 1), 'utf8');
// 工单要合并而不是覆盖：已有分片的完成状态与问题记录必须保留，否则进度会倒退
{
  const workPath = path.join(OUT, '清单/工单.json');
  const previous = existsSync(workPath) ? JSON.parse(readFileSync(workPath, 'utf8')) : { shards: [] };
  const merged = new Map(previous.shards.map((s) => [s.shard, s]));
  for (const entry of shardIndex) merged.set(entry.shard, { ...merged.get(entry.shard), ...entry, status: merged.get(entry.shard)?.status ?? entry.status });
  const order = (a, b) => (a.shard < b.shard ? -1 : a.shard > b.shard ? 1 : 0);
  writeFileSync(
    workPath,
    JSON.stringify({ generatedAt: manifest.generatedAt, shards: [...merged.values()].sort(order) }, null, 1),
    'utf8',
  );
}
console.log(`单元：${cells.length} 条（预期 ${cells.length * 4} 行）；分片 ${shardIndex.length} 个。`);
for (const pkg of only) {
  const line = ['train', 'dev', 'test'].map((s) => {
    const n = cells.filter((c) => c.package === pkg && c.split === s).length;
    return `${s}=${n}单元/${n * 4}行`;
  });
  console.log(`  ${pkg}: ${line.join('  ')}`);
}
