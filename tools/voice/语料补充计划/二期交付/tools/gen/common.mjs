/**
 * 二期生成器公共层：设备状态、组合枚举、去重、动作构造。
 *
 * 设计原则（任务书 §4 / §6）：
 * - 标签**不从规则层来**。每一行的人工决策（要动哪些模块、方向、强度、保护项）
 *   在族定义里显式写死，物理差分由 `planToCommand` 现算，绝不手写数字。
 * - 一个种子（atom）最多派生 4 条有实质差异的口令；只换开头/称呼/标点的不算。
 * - `state` 是完整工程量快照（44 标量 + 28 EQ 字段 = 72 项），缺信息时显式缺键。
 */
import { makePicker, textKey, groupsOf } from '../lib/repo.mjs';

/** 参数表 V0.4 的出厂状态（44 标量 + 28 EQ 字段） */
export const FACTORY = Object.freeze({
  'mic.mute': 0, 'mic.sigMute': 0, 'hp.OnOff': 1,
  'enc.OnOff': 0, 'enc.Level': 0, 'eq.mode': 5,
  'comp.Enable': 0, 'comp.MakeUpGain': 0, 'comp.Threshold': -2,
  'comp.Attack': 0.0005, 'comp.Release': 0.1, 'comp.Rate': 6, 'comp.KneeWidth': 1,
  'limit.Enable': 0, 'limit.Threshold': -2, 'limit.Attack': 0.0005, 'limit.Release': 0.05,
  'noisegate.Enable': 1, 'noisegate.threshold_db': -91, 'noisegate.ratio': 0.05,
  'noisegate.attack_ms': 5, 'noisegate.release_ms': 5, 'noisegate.knee_width_db': 6,
  'noisegate.hp_freq': 60,
  'drc3.Enable': 0, 'drc3.fc1': 1000, 'drc3.fc2': 3000,
  'drc3.low.preGain': 1.28, 'drc3.low.threshold': -80, 'drc3.low.attackTime': 1,
  'drc3.low.releaseTime': 5, 'drc3.low.ratio': 1,
  'drc3.high.preGain': 1.28, 'drc3.high.threshold': -80, 'drc3.high.attackTime': 1,
  'drc3.high.releaseTime': 5, 'drc3.high.ratio': 1,
  'drc3.mid.preGain': 1.28, 'drc3.mid.threshold': -80, 'drc3.mid.attackTime': 1,
  'drc3.mid.releaseTime': 5, 'drc3.mid.ratio': 1,
  'rgb.OnOff': 1, 'rgb.Mode': 0,
  'eq.band1.type': 4, 'eq.band1.freq': 50, 'eq.band1.gain': 0, 'eq.band1.q': 0.7,
  'eq.band2.type': 3, 'eq.band2.freq': 20000, 'eq.band2.gain': 0, 'eq.band2.q': 0.7,
  'eq.band3.type': 0, 'eq.band3.freq': 63, 'eq.band3.gain': -3.5, 'eq.band3.q': 0.7,
  'eq.band4.type': 0, 'eq.band4.freq': 250, 'eq.band4.gain': 0, 'eq.band4.q': 0.7,
  'eq.band5.type': 0, 'eq.band5.freq': 1000, 'eq.band5.gain': 0, 'eq.band5.q': 0.7,
  'eq.band6.type': 0, 'eq.band6.freq': 4000, 'eq.band6.gain': 0, 'eq.band6.q': 0.7,
  'eq.band7.type': 0, 'eq.band7.freq': 12500, 'eq.band7.gain': 0, 'eq.band7.q': 0.7,
});

const P = (patch, drop = []) => {
  const out = { ...FACTORY, ...patch };
  for (const key of drop) delete out[key];
  return out;
};

/** 命名状态：二期每一行都指向其中一个，`state_ref` 直接写名字 */
export const STATES = Object.freeze({
  /** 出厂 */
  factory: P({}),
  /** 用户自定义过低频段：band4 挪到 120 Hz、band3 加厚 */
  customLow: P({ 'eq.band3.freq': 50, 'eq.band4.freq': 120, 'eq.band3.gain': 3 }),
  /** 用户自定义过高频段：band6 提到 6000、band7 到 10000，且已经提亮 */
  customHigh: P({ 'eq.band6.freq': 6000, 'eq.band7.freq': 10000, 'eq.band6.gain': 2.5, 'eq.band7.gain': 3 }),
  /** 频点已被用户交换：band5=3200、band6=6000（用来验"选段看不看得见自定义曲线"） */
  swapped: P({ 'eq.band5.freq': 3200, 'eq.band6.freq': 6000 }),
  /** 降噪已开 2 档 */
  encOn2: P({ 'enc.OnOff': 1, 'enc.Level': 2 }),
  /** 降噪已满档 */
  encMax: P({ 'enc.OnOff': 1, 'enc.Level': 3 }),
  /** 降噪关着但档位停在 2 */
  encOffLevel2: P({ 'enc.OnOff': 0, 'enc.Level': 2 }),
  /** 噪声门被关掉 */
  gateOff: P({ 'noisegate.Enable': 0 }),
  /** 噪声门已收紧（门限 −40） */
  gateTight: P({ 'noisegate.Enable': 1, 'noisegate.threshold_db': -40, 'noisegate.release_ms': 100 }),
  /** 噪声门门限很松（−60） */
  gateLoose: P({ 'noisegate.Enable': 1, 'noisegate.threshold_db': -60 }),
  /** 压缩已开 */
  compOn: P({ 'comp.Enable': 1, 'comp.Threshold': -18, 'comp.Rate': 2.5 }),
  /** 压缩阈值已接近上限 0 */
  compAtTop: P({ 'comp.Enable': 1, 'comp.Threshold': -1, 'comp.Rate': 8 }),
  /** 限幅已开 */
  limitOn: P({ 'limit.Enable': 1, 'limit.Threshold': -3 }),
  /** 三分频已开 */
  drcOn: P({ 'drc3.Enable': 1, 'drc3.low.threshold': -30, 'drc3.low.ratio': 2 }),
  /** 第 3 段增益已压到接近下限 */
  band3Low: P({ 'eq.band3.gain': -30 }),
  /** 第 3 段增益已经是负值但还有空间 */
  band3Neg: P({ 'eq.band3.gain': -1 }),
  /** 第 3 段已加厚 */
  band3Up: P({ 'eq.band3.gain': 4 }),
  /** 第 6 段增益已到上限 */
  band6Top: P({ 'eq.band6.gain': 11 }),
  /** 第 5 段已提过 */
  band5Up: P({ 'eq.band5.gain': 5 }),
  /** 第 7 段已到上限 */
  band7Top: P({ 'eq.band7.gain': 11 }),
  /** 第 4 段是高架（类型 2），增益 +2 */
  band4Shelf: P({ 'eq.band4.type': 2, 'eq.band4.gain': 2 }),
  /** 第 1 段是峰值（用户把高通改坏了），第 2 段是低通 */
  band1Peak: P({ 'eq.band1.type': 0, 'eq.band1.freq': 80, 'eq.band1.gain': 0 }),
  /** 麦克风静音开着（用户不知道） */
  muted: P({ 'mic.mute': 1 }),
  /** 监听关着 */
  monitorOff: P({ 'hp.OnOff': 0 }),
  /** 缺键：没有回读到降噪开关（状态未知） */
  missingEncSwitch: P({}, ['enc.OnOff']),
  /** 缺键：没有回读到第 5 段频点 */
  missingBand5Freq: P({}, ['eq.band5.freq']),
});

/** state_patch：相对出厂的真实差异（只记非出厂值；缺键记进 missing） */
export function patchOf(state) {
  const patch = {};
  for (const [key, value] of Object.entries(state)) {
    if (FACTORY[key] !== value) patch[key] = value;
  }
  return patch;
}

export function missingOf(state) {
  return Object.keys(FACTORY).filter((key) => !(key in state));
}

// ---------------------------------------------------------------------------
// 组合枚举与去重
// ---------------------------------------------------------------------------

/** 笛卡尔积（键 → 值数组） */
export function cartesian(slots) {
  const keys = Object.keys(slots);
  let acc = [{}];
  for (const key of keys) {
    const next = [];
    for (const base of acc) {
      for (const value of slots[key]) next.push({ ...base, [key]: value });
    }
    acc = next;
  }
  return acc;
}

/** 确定性洗牌（Fisher–Yates + 传入的 rand） */
export function shuffle(list, rand) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * 用族定义造 atom。
 *
 * `render(sel, p)` 必须返回 `{ text, plan, stateRef, state, meta, key? }`；
 * `p` 是**每一变体独享**的选择器，所以同一槽位组合能派生出 4 条措辞不同的口令，
 * 而不是复制同一句。返回 `null` 表示该组合不成立（跳过，不占名额）。
 */
export function makeAtoms({ familyId, familyName, count, slots, render, seed, seenTexts, variantsPerAtom = 4, strict = true, globalTexts = null }) {
  const seedRng = makePicker(seed).rand;
  const combos = shuffle(cartesian(slots), seedRng);
  const atoms = [];
  for (const combo of combos) {
    if (atoms.length >= count) break;
    const variants = [];
    let lastText = null;
    for (let v = 0; v < variantsPerAtom; v += 1) {
      const p = makePicker((seed ^ Math.imul(atoms.length + 1, 0x85ebca6b) ^ Math.imul(v + 1, 0xc2b2ae35)) >>> 0);
      const out = render({ ...combo, variant: v }, p);
      if (!out) continue;
      // 默认去重键带 stateRef：同一句话在不同初态下是**不同样本**（差分不同），不应被合并；
      // 但同句同初态重复出现就是泄漏，必须挡掉。
      const key = out.key ?? `${textKey(out.text)}@@${out.stateRef ?? 'factory'}`;
      if (!key || seenTexts?.has(key)) continue;
      // 跨包/跨分区：只要原话出现过就拒绝。唯一例外是**同一原子内连续重复同一句**
      // （A8「同一句不同初态」就是要这种重复），所以比较 lastText 而不是全局放行。
      const plain = textKey(out.text);
      const repetition = plain === lastText;
      if (!repetition && globalTexts?.has(plain)) continue;
      seenTexts?.add(key);
      globalTexts?.add(plain);
      lastText = plain;
      variants.push(out);
    }
    if (variants.length === 0) continue;
    atoms.push({ groupId: `${familyId}-${String(atoms.length + 1).padStart(4, '0')}`, familyId, family: familyName, variants });
  }
  if (atoms.length < count && strict) {
    throw new Error(`[${familyId}] 只能生成 ${atoms.length}/${count} 个种子：槽位空间或去重过严`);
  }
  return atoms;
}

// ---------------------------------------------------------------------------
// L1 构造小工具（只拼结构，不产生数值）
// ---------------------------------------------------------------------------

export const tune = (target, direction, strength = 'slight') => ({ kind: 'tune', target, direction, strength });
export const eq = (band, field, direction, strength = 'slight') => ({ kind: 'eq', band, field, direction, strength });
export const eqHz = (centerHz, field, direction, strength = 'slight') => ({ kind: 'eq', centerHz, field, direction, strength });
export const toggle = (target, on) => ({ kind: 'toggle', target, on });
export const set = (param, value) => ({ kind: 'set', param, value });
export const offset = (param, value) => ({ kind: 'offset', param, value });
export const recipe = (id) => ({ kind: 'recipe', recipe: id });
export const scene = (id) => ({ kind: 'scene', scene: id });
export const tone = (id) => ({ kind: 'tone', tone: id });
export const undo = () => ({ kind: 'undo' });

export function planOk(ops, say, confidence = 1) {
  return { v: 1, status: 'ok', ops, say, confidence };
}
export function planClarify(question, confidence = 0.5) {
  return { v: 1, status: 'clarify', ops: [], question, say: '', confidence };
}
export function planUnsupported(say, confidence = 1) {
  return { v: 1, status: 'unsupported', ops: [], say, confidence };
}

/** 播报词表：按模块给一句短话（≤30 字） */
export const SAY = Object.freeze({
  enc: '底噪压下去了，人声更靠前',
  encOnly: '降噪开起来，底噪先收住',
  presence: '人声往前挪了一点',
  gate: '停顿收干净，尾音还留着',
  gateOnly: '门控收紧，只收停顿的杂声',
  comp: '强弱拉匀，字头没动',
  compOnly: '轻压缩走起，像在眼前说话',
  limiter: '峰值兜住了，平常说话不受影响',
  limiterOnly: '防爆音开了，喊也不会破',
  drc: '低区动态收住，厚度还在',
  drcOnly: '三分频低区压好了',
  eq: '高频收一点，亮点保住',
  mute: '已静音，请用界面开关恢复',
});

/** 把"模块集合"映射成人话（审校侧 required_modules 用） */
export const GROUP_NAME = Object.freeze({
  mic: '输入静音', hp: '监听', enc: '环境降噪', eq: '七段 EQ',
  comp: '宽带压缩', limit: '限幅', noisegate: '噪声门', drc3: '三分频动态', rgb: '灯效',
});

/** 从实际差分里读出模块集合（只用于审校侧校验，不用于生成标签） */
export function modulesOf(delta) {
  return groupsOf(delta).map((g) => GROUP_NAME[g] ?? g);
}
