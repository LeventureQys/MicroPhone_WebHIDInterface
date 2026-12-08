/**
 * L1 `VoicePlan` → L2 `VoiceCommand` 的写入集（Alpha v1.3.0 / SubStage 4.1）。
 *
 * 本文件是**唯一产生 dB / Hz / 档位数值的地方**（设计文档 §3.4 的 R-2：模型与 ASR 都不产出数值）：
 * 规则表（`gen/rules.json`）给相对增量，这里负责
 *
 *   1. 校验 L1（不合法抛 `Error('E_PLAN_INVALID: …')`，由执行器映射成 400）；
 *   2. 把 `tune` / `eq` / `toggle` / `set` / `scene` / `tone` / `undo` 解析成 `RuleAction[]`；
 *   3. 套在当前状态上（delta 累加、绝对值覆盖）、按单轮上限截断（`TURN_CAPS`）、
 *      按 `registers.ts` 夹紧并量化（`toRaw` → `fromRaw` 往返，设计文档 §3.5）；
 *   4. 套条件动作（`conditionals`：降噪到 0 关降噪、噪声门到 −91 关门）；
 *   5. 按 tier 表（设计文档 §3.3）分层：`excluded` 丢弃、`confirm` 整轮不写（原子性）；
 *   6. 只保留真正变化的项，并生成 `preview`（人类可读）与 `say` 覆盖（静音话术）。
 *
 * `rgb.Mode` 在固件预置的灯效档位间循环（设计文档 §3.1 表）。
 *
 * `turnId` 只用于 4.2 的日志关联，本 SubStage 不外显（L2 的 `undoTurn` / `confirmToken` 恒为 `null`）。
 */

import {
  eqBandAddr,
  findRegister,
  fromRaw,
  toRaw,
  type RegisterSpec,
} from '../../../src/renderer/src/device/registers';
import { DEFAULT_BANDS, DEFAULT_PARAMS } from '../../../src/renderer/src/domain/defaults';
import preservation from './eq-preservation.json' with { type: 'json' };
import { findParam } from '../../../src/renderer/src/domain/params';
import { EQ_PRESETS } from '../../../src/renderer/src/domain/quick-controls';
import { SCENES, scenePatch } from '../../../src/renderer/src/domain/scenes';
import {
  BANDS,
  CONDITIONALS,
  EQ_DELTA_BAND_PLACEHOLDER,
  SCENARIOS,
  TARGET_NAME_ZH,
  TONE_IDS,
  TURN_CAPS,
  bandForCenterHz,
  centerHzOfBand,
  nearestBandOf,
  resolveEqDelta,
  resolveToggle,
  resolveTune,
  withRealBand,
  type Direction,
  type EqField,
  type RuleAction,
  type Strength,
} from './rules';
import { MAX_VOICE_OPS, MAX_VOICE_QUESTION, PARAM_SPECS, RECIPES, TOGGLE_TARGETS, TUNE_TARGETS, isParamId } from './targets';

// ---------------------------------------------------------------------------
// 三期：症状驱动 EQ 的有界策略
// ---------------------------------------------------------------------------
/**
 * 「用户报了问题频点，但没说 Q 和衰减量」时的确定性策略。
 *
 * 为什么需要它：一期的 `eq centerHz` 只是把频点映射到**静态**的最近段，然后套一个固定段增量
 * （±1/2/3 dB）。于是「1.25 kHz 那一小条特别顶，轻轻削掉」只会把第 5 段（1000 Hz）降 1 dB，
 * 1.25 kHz 处几乎没变化，而用户以为自己在说 1.25 kHz。
 *
 * 策略的每一条都是**有界**的，且只动**一个段**（用户说「旁边别跟着暗」）：
 *
 * 1. 选段看**当前曲线**（`state` 里的 `eq.bandN.freq`），不看静态表——CG-5；
 *    跳过类型为 3/4（通滤波）的段，它们不是均衡段。
 * 2. 频点已落在目标 ±15% 内 → 视为「已经定位」，不动 freq；
 *    否则把该段中心移到目标频点（设备步进 1 Hz，由 `quantizeValue` 兜）。
 * 3. Q：已 ≥1.5 视为「够窄」不动；否则收到 3.0（窄峰定位）。
 * 4. 增益：按档位取 2/3/4 dB，**方向由 direction 决定**，且绝对值封顶 4 dB。
 * 5. 当前类型不是峰值（0）时先切回峰值——架式无法做「一小条」。
 *
 * 返回的 actions 交给 `applyActions` 走原有的夹紧、上限与分层逻辑。
 * 曲线守卫（目标频点降 1–3 dB、两侧 ≤0.5 dB）不在这里强制，由评测层用 `eq/curve.ts` 复核；
 * 达不到就应当改成追问，这一轮先如实报告实测值。
 */
export const EQ_STRATEGY = Object.freeze({
  /** 当前段中心与目标频点相差在这个比例内就算「已经定位」 */
  locatedRatio: 0.15,
  /** 已经够窄的 Q 门限 */
  reuseMinQ: 1.5,
  /** 定位用的窄峰 Q */
  narrowQ: 3.0,
  /** 增益档位（dB），绝对值封顶 */
  gainDb: Object.freeze({ slight: 2, medium: 3, strong: 4 }) as Readonly<Record<Strength, number>>,
  maxAbsGainDb: 4,
  /** 峰值滤波的类型编号 */
  peakType: 0,
});

function currentEq(state: VoiceState, band: number, field: 'type' | 'freq' | 'q'): number {
  return currentValueOf(`eq.band${band}.${field}`, state);
}

/** 按**当前曲线**选最近的可用于均衡的段（跳过通滤波段）。 */
export function bandForCenterHzByState(centerHz: number, state: VoiceState): number | null {
  if (!Number.isFinite(centerHz) || centerHz <= 0) return null;
  let best: number | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const spec of BANDS) {
    const type = currentEq(state, spec.band, 'type');
    if (type >= 3) continue; // 通滤波不是均衡段
    const hz = currentEq(state, spec.band, 'freq');
    const reference = Number.isFinite(hz) && hz > 0 ? hz : spec.centerHz;
    const distance = Math.abs(Math.log(centerHz / reference));
    if (distance < bestDistance) {
      best = spec.band;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * 生成症状驱动 EQ 的动作集。返回空 actions 时由调用方按 danger 处理。
 *
 * `label` / `preview` 只用于人类可读的预览，不参与写入。
 */
export function planSymptomEq(
  op: { centerHz?: number; direction: Direction; strength: Strength },
  state: VoiceState,
  label: string,
  preview: string[],
): { actions: RuleAction[]; danger?: { param: string; reason: DangerReason } } {
  const centerHz = op.centerHz ?? 0;
  const band = bandForCenterHzByState(centerHz, state);
  if (band === null) {
    return {
      actions: [],
      danger: { param: `eq.band1.freq`, reason: 'excluded' },
    };
  }
  const currentHz = currentEq(state, band, 'freq');
  const currentQ = currentEq(state, band, 'q');
  const currentType = currentEq(state, band, 'type');
  const located = Number.isFinite(currentHz) && currentHz > 0
    && Math.abs(Math.log(centerHz / currentHz)) <= Math.log(1 + EQ_STRATEGY.locatedRatio);

  const actions: RuleAction[] = [];
  const notes: string[] = [`选第 ${band} 段（当前 ${Math.round(currentHz)} Hz / Q ${currentQ} / 类型 ${currentType}）`];
  if (currentType !== EQ_STRATEGY.peakType) {
    actions.push({ kind: 'bandSet', band, field: 'type', value: EQ_STRATEGY.peakType });
    notes.push(`先切回峰值（原类型 ${currentType}）`);
  }
  if (!located) {
    actions.push({ kind: 'bandSet', band, field: 'freq', value: centerHz });
    notes.push(`中心移到 ${centerHz} Hz`);
  }
  if (!located || currentQ < EQ_STRATEGY.reuseMinQ) {
    const q = located ? Math.max(currentQ, EQ_STRATEGY.narrowQ) : EQ_STRATEGY.narrowQ;
    if (Math.abs(q - currentQ) > 1e-9) {
      actions.push({ kind: 'bandSet', band, field: 'q', value: q });
      notes.push(`Q ${currentQ} → ${q}`);
    }
  }
  const magnitude = Math.min(EQ_STRATEGY.gainDb[op.strength], EQ_STRATEGY.maxAbsGainDb);
  const signed = op.direction === 'less' ? -magnitude : magnitude;
  // 增益写成**相对当前值**的增量：绝对写法会把用户已有的曲线抹掉
  actions.push({ kind: 'band', band, field: 'gain', delta: signed });
  notes.push(`增益 ${signed >= 0 ? '+' : ''}${signed} dB`);
  preview.push(`${label} 症状驱动 EQ 策略：${notes.join('；')}`);
  return { actions };
}



export type { Direction, EqField, Strength } from './rules';

// ---------------------------------------------------------------------------
// 契约类型（SubStage 4.1 §4.2）
// ---------------------------------------------------------------------------

/** 当前状态：46 项标量工程量 + 7 段增益（dB）。缺失项用 `DEFAULT_PARAMS` / `DEFAULT_BANDS` 兜底 */
export interface VoiceState {
  readonly params: Readonly<Record<string, number>>;
  readonly bands: readonly number[];
}

export interface VoiceWrite {
  readonly param: string;
  readonly value: number;
}

export interface VoiceBandWrite {
  readonly band: number;
  readonly field: EqField;
  readonly value: number;
}

/**
 * 被降级/丢弃的项。
 *
 * `ungrounded-number` 来自设计文档 §3.5 的"数字接地"：`set` 的数值必须在用户原话里出现。
 * 任务书 §4.2 的类型声明只写了前两种原因，但同一节的步骤 2 与 §6 的 1c 都要求这一种，
 * 以 3.1 交付的 `voiceCommandSchema()`（`danger.reason` 的三个枚举值）为准。
 */
export type DangerReason = 'confirm-required' | 'excluded' | 'ungrounded-number';

export interface VoiceDanger {
  readonly param: string;
  readonly reason: DangerReason;
}

export type Tier = 'immediate' | 'confirm' | 'excluded';

export interface CanonResult {
  readonly rejectionMessage?: string;
  readonly writes: VoiceWrite[];
  readonly bandWrites: VoiceBandWrite[];
  readonly scene: string | null;
  readonly tone: string | null;
  readonly danger: VoiceDanger[];
  readonly preview: string[];
  /** 整轮的最高层（见设计文档 §3.3 的 tier 表） */
  readonly tier: Tier;
  /** 播报话术：来自 L1，可能被规则表覆盖（静音话术） */
  readonly say: string;
  /**
   * 本轮是否请求了撤销（`{"kind":"undo"}`）。
   * 撤销栈属 SubStage 4.2，这里只把意图透出去，绝不落盘任何写入。
   */
  readonly undo: boolean;
}

export interface CanonContext {
  readonly turnId: string;
  /** 用户原话（数字接地用）；缺省时退到 `plan.text` / `plan.utterance` */
  readonly utterance?: string;
  readonly confirmed?: boolean;
}

/** 静音那一轮的播报话术（设计文档 §3.7 第 1 条：模型不知道后果，话术由规则表覆盖） */
export const MUTE_SAY = '已静音，请用界面上的开关恢复';

const EPS = 1e-9;
const RGB_MODE_ID = 'rgb.Mode';
/** `confirm` 层：会切断助手自己的耳朵或用户的听觉反馈（设计文档 §3.3） */
const CONFIRM_PARAMS: readonly string[] = Object.freeze(['mic.mute', 'mic.sigMute', 'hp.OnOff']);
/** `excluded` 层里可能被 `set` 点到的只读参数（其余 excluded 项不在 72 个 paramId 内） */
const EXCLUDED_PARAMS: readonly string[] = Object.freeze(['gain.Mic', 'gain.Hp', 'micLevel']);

const BAND_ID_RE = /^eq\.band([1-7])\.(type|freq|gain|q)$/;
function holdPattern(band: string): RegExp {
  return new RegExp(`(?:${preservation.before})(?:${band})|(?:${band})(?:${preservation.after})`);
}
const HOLD_LOW = holdPattern(preservation.low);
const HOLD_HIGH = holdPattern(preservation.high);
const HOLD_MODULES = Object.entries(preservation.modules)
  .map(([key, nouns]) => [key, holdPattern(nouns)] as const);

// ---------------------------------------------------------------------------
// paramId ↔ 寄存器
// ---------------------------------------------------------------------------

/** `paramId` → 寄存器行；`eq.bandN.field`（N 为 1..7）折算成 `eqBandAddr(N-1, field)` */
export function specOfParamId(id: string): RegisterSpec | null {
  const bandMatch = BAND_ID_RE.exec(id);
  if (bandMatch) {
    const band = Number(bandMatch[1]);
    const field = bandMatch[2] as EqField;
    return findRegister(eqBandAddr(band - 1, field)) ?? null;
  }
  const param = findParam(id);
  if (!param) return null;
  return findRegister(param.addr) ?? null;
}

function specOrThrow(id: string): RegisterSpec {
  const spec = specOfParamId(id);
  if (!spec) throw new Error(`E_PARAM_UNKNOWN: 未知 paramId ${id}`);
  return spec;
}

/** 按 `registers.ts` 夹紧 + 量化（`toRaw` → `fromRaw` 往返，设计文档 §3.5） */
export function quantizeValue(spec: RegisterSpec, value: number): number {
  return fromRaw(spec, toRaw(spec, value));
}

/** 工程量 → 寄存器原始值（sink 写设备用） */
export function toRawById(id: string, value: number): number {
  return toRaw(specOrThrow(id), value);
}

/** 寄存器原始值 → 工程量（sink 回读用） */
export function fromRawById(id: string, raw: number): number {
  return fromRaw(specOrThrow(id), raw);
}

/** 逐参数 tier（设计文档 §3.3 的判定表） */
export function tierOfParam(id: string): Tier {
  if (CONFIRM_PARAMS.includes(id)) return 'confirm';
  if (EXCLUDED_PARAMS.includes(id)) return 'excluded';
  if (isParamId(id)) return 'immediate';
  return 'excluded';
}

function currentValueOf(id: string, state: VoiceState): number {
  const bandMatch = BAND_ID_RE.exec(id);
  if (bandMatch) {
    const band = Number(bandMatch[1]);
    const field = bandMatch[2] as EqField;
    // 增益以 `state.bands` 为准（它是 sink 回读的 7 段增益）；其余字段只有 params 里有
    if (field === 'gain') {
      const fromBands = state.bands[band - 1];
      if (typeof fromBands === 'number' && Number.isFinite(fromBands)) return fromBands;
    }
    const fromParams = state.params[id];
    if (typeof fromParams === 'number' && Number.isFinite(fromParams)) return fromParams;
    const fallback = DEFAULT_BANDS[band - 1];
    if (fallback) {
      if (field === 'type') return fallback.type;
      if (field === 'freq') return fallback.freq;
      if (field === 'q') return fallback.q;
      return fallback.gain;
    }
    return 0;
  }
  const fromParams = state.params[id];
  if (typeof fromParams === 'number' && Number.isFinite(fromParams)) return fromParams;
  const spec = specOfParamId(id);
  if (spec) return DEFAULT_PARAMS[id] ?? fromRaw(spec, spec.defaultRaw);
  return DEFAULT_PARAMS[id] ?? 0;
}

function capOfId(id: string): number {
  if (/^eq\.band[1-7]\.gain$/.test(id)) return TURN_CAPS.eqGainDb;
  if (id === 'enc.Level') return TURN_CAPS.encLevel;
  if (id === 'comp.MakeUpGain') return TURN_CAPS.makeUpGainDb;
  return Number.POSITIVE_INFINITY;
}

// ---------------------------------------------------------------------------
// L1 校验（SubStage 3.3 §4.3 的 1–7 条）
// ---------------------------------------------------------------------------

type PlanStatus = 'ok' | 'clarify' | 'unsupported';

interface TuneOp {
  readonly kind: 'tune';
  readonly target: string;
  readonly direction: Direction;
  readonly strength: Strength;
}
interface EqOp {
  readonly kind: 'eq';
  readonly band?: number;
  readonly centerHz?: number;
  readonly field: EqField;
  readonly direction: Direction;
  readonly strength: Strength;
}
interface ToggleOp {
  readonly kind: 'toggle';
  readonly target: string;
  readonly on: boolean;
}
interface SetOp {
  readonly kind: 'set' | 'offset';
  readonly param: string;
  readonly value: number;
}
interface SceneOp {
  readonly kind: 'scene';
  readonly scene?: string;
  readonly scenario?: string;
}
interface ToneOp {
  readonly kind: 'tone';
  readonly tone: string;
}
interface UndoOp {
  readonly kind: 'undo';
}
type RecipeOp = { readonly kind: 'recipe'; readonly recipe: string };
type ValidOp = RecipeOp | TuneOp | EqOp | ToggleOp | SetOp | SceneOp | ToneOp | UndoOp;

interface ValidPlan {
  readonly status: PlanStatus;
  readonly ops: readonly ValidOp[];
  readonly say: string;
  readonly confidence: number;
  readonly text: string;
}

function failPlan(reason: string): never {
  throw new Error(`E_PLAN_INVALID: ${reason}`);
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) failPlan(`${what} 必须是对象`);
  return value as Record<string, unknown>;
}

function asDirection(value: unknown): Direction {
  if (value === 'more' || value === 'less') return value;
  failPlan(`direction 非法：${JSON.stringify(value)}`);
}

function asStrength(value: unknown): Strength {
  if (value === 'slight' || value === 'medium' || value === 'strong') return value;
  failPlan(`strength 非法：${JSON.stringify(value)}`);
}

const CONFIDENCE_VALUES: readonly number[] = Object.freeze([0, 0.25, 0.5, 0.75, 1]);

function validateOp(raw: unknown, index: number): ValidOp {
  const op = asRecord(raw, `ops[${index}]`);
  const kind = op.kind;
  switch (kind) {
    case 'tune': {
      if (typeof op.target !== 'string' || !(TUNE_TARGETS as readonly string[]).includes(op.target)) {
        failPlan(`ops[${index}].target 非法：${JSON.stringify(op.target)}`);
      }
      return {
        kind: 'tune',
        target: op.target as string,
        direction: asDirection(op.direction),
        strength: asStrength(op.strength),
      };
    }
    case 'eq': {
      const hasBand = typeof op.band === 'number';
      const hasHz = typeof op.centerHz === 'number';
      if (!hasBand && !hasHz) failPlan(`ops[${index}] 缺少 band 或 centerHz`);
      if (hasBand && (!Number.isInteger(op.band) || (op.band as number) < 1 || (op.band as number) > 7)) {
        failPlan(`ops[${index}].band 必须是 1..7 的整数，实际 ${JSON.stringify(op.band)}`);
      }
      if (hasHz && !Number.isFinite(op.centerHz)) {
        failPlan(`ops[${index}].centerHz 必须是有限数`);
      }
      const field = op.field ?? 'gain';
      if (field !== 'gain' && field !== 'q' && field !== 'freq') {
        failPlan(`ops[${index}].field 非法：${JSON.stringify(op.field)}`);
      }
      return {
        kind: 'eq',
        band: hasBand ? (op.band as number) : undefined,
        centerHz: hasHz ? (op.centerHz as number) : undefined,
        field: field as EqField,
        direction: asDirection(op.direction),
        strength: asStrength(op.strength),
      };
    }
    case 'toggle': {
      if (typeof op.target !== 'string' || !(TOGGLE_TARGETS as readonly string[]).includes(op.target)) {
        failPlan(`ops[${index}].target 非法：${JSON.stringify(op.target)}`);
      }
      if (typeof op.on !== 'boolean') failPlan(`ops[${index}].on 必须是布尔`);
      return { kind: 'toggle', target: op.target as string, on: op.on };
    }
    case 'offset':
    case 'set': {
      if (typeof op.param !== 'string' || op.param === '') {
        failPlan(`ops[${index}].param 缺失`);
      }
      if (typeof op.value !== 'number') failPlan(`ops[${index}].value 必须是数字`);
      // 非有限数不判非法：按设计文档 §3.5 丢弃该 op 并记 danger（JSON 里其实表达不出来）
      return { kind, param: op.param as string, value: op.value };
    }
    case 'scene': {
      if (typeof op.scene === 'string') return { kind: 'scene', scene: op.scene };
      if (typeof op.scenario === 'string') return { kind: 'scene', scenario: op.scenario };
      return failPlan(`ops[${index}] 缺少 scene 或 scenario`);
    }
    case 'tone': {
      if (typeof op.tone !== 'string' || !TONE_IDS.includes(op.tone)) {
        failPlan(`ops[${index}].tone 非法：${JSON.stringify(op.tone)}`);
      }
      return { kind: 'tone', tone: op.tone as string };
    }
    case 'recipe':
      if (typeof op.recipe !== 'string' || !RECIPES.has(op.recipe)) failPlan('未知调音配方');
      return { kind: 'recipe', recipe: op.recipe };
    case 'undo':
      return { kind: 'undo' };
    default:
      failPlan(`ops[${index}].kind 非法：${JSON.stringify(kind)}`);
  }
}

/** 校验并规整 L1（第一条违规即抛出，消息含定位） */
export function validatePlan(plan: unknown): ValidPlan {
  const record = asRecord(plan, 'plan');
  // 顶层键集合不做"严格等于"校验：`/apply` 允许在 L1 之外再带 `confirmToken`（设计文档 §3.8）
  if (record.v !== 1) failPlan(`v 必须为 1，实际 ${JSON.stringify(record.v)}`);
  const status = record.status;
  if (status !== 'ok' && status !== 'clarify' && status !== 'unsupported') {
    failPlan(`status 非法：${JSON.stringify(status)}`);
  }
  if (typeof record.say !== 'string') failPlan('缺少 say');
  const confidence = record.confidence;
  if (typeof confidence !== 'number' || !CONFIDENCE_VALUES.includes(confidence)) {
    failPlan(`confidence 必须是 ${CONFIDENCE_VALUES.join('/')} 之一，实际 ${JSON.stringify(confidence)}`);
  }
  if (status === 'clarify' && (
    typeof record.question !== 'string' || !record.question.trim()
    || [...record.question].length > MAX_VOICE_QUESTION
  )) {
    failPlan(`clarify 必须带 1 到 ${MAX_VOICE_QUESTION} 字的 question`);
  }
  const rawOps = record.ops === undefined ? (status === 'ok' ? undefined : []) : record.ops;
  if (!Array.isArray(rawOps)) failPlan('ops 必须是数组');
  if (status === 'ok' && rawOps.length === 0) failPlan('status=ok 时 ops 不能为空');
  if (status !== 'ok' && rawOps.length !== 0) failPlan(`status=${status} 时 ops 必须为空`);
  if (rawOps.length > MAX_VOICE_OPS) failPlan(`ops 最多 ${MAX_VOICE_OPS} 项，实际 ${rawOps.length}`);
  const ops = rawOps.map((raw, index) => validateOp(raw, index));
  const text =
    typeof record.text === 'string'
      ? record.text
      : typeof record.utterance === 'string'
        ? record.utterance
        : '';
  return { status, ops, say: record.say, confidence, text };
}

// ---------------------------------------------------------------------------
// 数字接地（设计文档 §3.2 / §3.5：`set` 的数值必须在用户原话里出现）
// ---------------------------------------------------------------------------

function normalizeNumberText(text: string): string {
  return text
    .replace(/[\uff10-\uff19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\uff0e/g, '.')
    .replace(/[\uff0d\u2014\u2013\u2212]/g, '-')
    .replace(/负/g, '-')
    .replace(/两(?=\s*(?:kHz|千赫兹?|Hz|赫兹|ms|毫秒|秒|s|dB|分贝|档|倍))/gi, '2')
    .replace(/([+-])\s+(?=\d)/g, '$1');
}

/**
 * 滤波器类型的中文说法 → 枚举（M001 参数表 V0.4 的 EQ 模式：0 峰值 / 1 低架 / 2 高架 / 3 高通 / 4 低通）。
 *
 * 为什么需要它：`set eq.bandN.type` 的值是**枚举**，用户不会说"把类型设成 2"，
 * 只会说「第 4 段换高架」。只看数字接地就会把这类话整条丢掉（契约缺口 CG-3）。
 */
const EQ_TYPE_WORDS: Readonly<Record<string, number>> = {
  峰值: 0, 峰形: 0, 钟形: 0,
  低架: 1, 低搁架: 1, 低架式: 1, 低频架: 1,
  高架: 2, 高搁架: 2, 高架式: 2, 高频架: 2,
  高通: 3, 高通滤波: 3,
  低通: 4, 低通滤波: 4,
};

/** 原话里是否出现了对应该枚举值的中文说法 */
function typeWordGrounded(utterance: string, value: number): boolean {
  const core = normalizeNumberText(utterance);
  return Object.entries(EQ_TYPE_WORDS).some(([word, code]) => code === value && core.includes(word));
}

/** 原话里能否找到这个数（允许 3 / 3.0 / 3.00；负数允许 `-3` 与「负 3」） */
export function numberGrounded(utterance: string, value: number): boolean {
  if (!Number.isFinite(value)) return false;
  const normalized = normalizeNumberText(utterance)
    .replace(/\b(?:drc3|fc[12]|band[1-7])\b/gi, ' ')
    .replace(/[1-7]\s*(?:分频|段(?:动态|压缩))/g, ' ')
    .replace(/(\d)\s*(?:比|[:：])\s*1(?![\d.])/g, '$1');
  const forms = new Set<string>([String(value)]);
  for (const digits of [1, 2, 3]) {
    const text = value.toFixed(digits);
    // 只收"数值相等"的写法：4.5 不能退化成 5（toFixed(0) 会四舍五入）
    if (Math.abs(Number(text) - value) < 1e-9) forms.add(text);
  }
  for (const form of forms) {
    const escaped = form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // 两侧都不能挨着数字或小数点：「4」不算命中「4.5」，「3」不算命中「13」
    if (new RegExp(`(?<![\\-\\d.])${escaped}(?![\\d.]|\\s*段)`).test(normalized)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 按目标工程单位核对带单位的数字。12 ms 可表达 0.012 s，不能据此写入 12 s。
function groundedParamValue(text: string, id: string, value: number): boolean {
  const unit = specOfParamId(id)?.unit;
  if (!unit) return numberGrounded(text, value);
  const amounts = /([+-]?\d+(?:\.\d+)?)\s*(kHz|千赫兹?|Hz|赫兹|ms|毫秒|秒|s|dB|分贝)(?![a-z])/gi;
  let matched = false;
  const rest = normalizeNumberText(text).replace(amounts, (_, n: string, name: string) => {
    const source = name.toLowerCase();
    let result: number | undefined;
    if (unit === 's' || unit === 'ms') {
      if (['ms', '毫秒', 's', '秒'].includes(source)) {
        const millis = Number(n) * (source === '秒' || source === 's' ? 1000 : 1);
        result = unit === 'ms' ? millis : millis / 1000;
      }
    } else if (unit === 'Hz' && /hz|赫/.test(source)) {
      result = Number(n) * (/^k|^千/.test(source) ? 1000 : 1);
    } else if (unit === 'dB' && (source === 'db' || source === '分贝')) {
      result = Number(n);
    }
    if (result !== undefined && Math.abs(result - value) < EPS) matched = true;
    return ' ';
  });
  return matched || numberGrounded(rest, value);
}

// 动作累积
// ---------------------------------------------------------------------------

interface Entry {
  readonly id: string;
  readonly spec: RegisterSpec;
  readonly current: number;
  /** 顺序套用后的目标值（未截断、未夹紧） */
  value: number;
  /** 本轮相对当前值的累计 delta（只统计 delta 类动作，单轮上限用） */
  deltaSum: number;
  /** 本轮是否出现过绝对值动作（`paramSet` / `bandSet`：场景、音色、开关、点名的 set） */
  absUsed: boolean;
  final: number;
  changed: boolean;
  clamped: boolean;
  capped: boolean;
}

function actionId(action: RuleAction): string {
  if (action.kind === 'param' || action.kind === 'paramSet') return action.id;
  return `eq.band${action.band}.${action.field}`;
}

function entryFor(entries: Map<string, Entry>, id: string, state: VoiceState): Entry | null {
  const cached = entries.get(id);
  if (cached) return cached;
  const spec = specOfParamId(id);
  if (!spec) return null;
  const current = currentValueOf(id, state);
  const entry: Entry = {
    id,
    spec,
    current,
    value: current,
    deltaSum: 0,
    absUsed: false,
    final: current,
    changed: false,
    clamped: false,
    capped: false,
  };
  entries.set(id, entry);
  return entry;
}

function applyActions(entries: Map<string, Entry>, actions: readonly RuleAction[], state: VoiceState): void {
  for (const action of actions) {
    if (action.kind === 'band' || action.kind === 'bandSet') {
      if (action.band === EQ_DELTA_BAND_PLACEHOLDER) {
        throw new Error(`E_RULE_PLACEHOLDER: 占位段号没有替换成真实段号（${actionId(action)}）`);
      }
    }
    const entry = entryFor(entries, actionId(action), state);
    if (!entry) continue;
    if (action.kind === 'param' || action.kind === 'band') {
      entry.value += action.delta;
      entry.deltaSum += action.delta;
    } else {
      entry.value = action.value;
      entry.absUsed = true;
    }
  }
}

/** 单轮上限 → `rgb.Mode` 取模 → 夹紧量化；返回最终工程量（幂等，可重复调用） */
function finalizeEntry(entry: Entry): number {
  const spec = entry.spec;
  let requested = entry.value;
  let capped = false;
  if (!entry.absUsed && entry.deltaSum !== 0) {
    const cap = capOfId(entry.id);
    if (Number.isFinite(cap) && Math.abs(entry.deltaSum) > cap + EPS) {
      requested = entry.current + Math.sign(entry.deltaSum) * cap;
      capped = true;
    }
  }
  if (!entry.absUsed && entry.id === RGB_MODE_ID) {
    // 相对调节越过首尾档时回绕。
    const span = PARAM_SPECS[RGB_MODE_ID].max - spec.min + 1;
    requested = (((requested - spec.min) % span) + span) % span + spec.min;
  }
  const quantized = quantizeValue(spec, entry.id === RGB_MODE_ID
    ? Math.min(requested, PARAM_SPECS[RGB_MODE_ID].max)
    : requested);
  const currentQuantized = quantizeValue(spec, entry.current);
  entry.final = quantized;
  entry.changed = Math.abs(quantized - currentQuantized) > EPS;
  entry.capped = capped;
  entry.clamped = capped || Math.abs(quantized - requested) > spec.step + 1e-6;
  return quantized;
}

function formatValue(value: number, spec: RegisterSpec): string {
  const step = spec.step > 0 ? spec.step : 1;
  const decimals = step >= 1 ? 0 : Math.min(4, Math.max(0, Math.round(-Math.log10(step))));
  return value.toFixed(decimals);
}

function previewLine(entry: Entry, dropped: DangerReason | null): string {
  const unit = entry.spec.unit ? ` ${entry.spec.unit}` : '';
  const notes: string[] = [];
  if (entry.capped) notes.push('clamped: 单轮上限');
  else if (entry.clamped) notes.push('clamped');
  if (dropped === 'excluded') notes.push('excluded');
  if (dropped === 'confirm-required') notes.push('confirm-required');
  if (!entry.changed) notes.push('无变化，不写入');
  const note = notes.length > 0 ? `（${notes.join('；')}）` : '';
  return `${entry.id} ${formatValue(entry.current, entry.spec)} → ${formatValue(entry.final, entry.spec)}${unit}${note}`;
}

const DANGER_TEXT: Readonly<Record<DangerReason, string>> = Object.freeze({
  'confirm-required': '需整轮二次确认（confirm）',
  excluded: '不支持语音调整（excluded）',
  'ungrounded-number': '数值未在用户原话中出现（ungrounded-number）',
});

// ---------------------------------------------------------------------------
// 场景 / 音色
// ---------------------------------------------------------------------------

function sceneAbsActions(sceneId: string, state: VoiceState): RuleAction[] {
  const scene = SCENES.find((item) => item.id === sceneId);
  if (!scene) return [];
  const patch = scenePatch(scene, state.bands);
  const actions: RuleAction[] = [];
  for (const [id, value] of Object.entries(patch.params)) actions.push({ kind: 'paramSet', id, value });
  patch.gains.slice(0, 7).forEach((gain, index) => {
    actions.push({ kind: 'bandSet', band: index + 1, field: 'gain', value: gain });
  });
  return actions;
}

// ---------------------------------------------------------------------------
// 三期：保留项守卫（与 `tools/voice/parser.py` 的 `preserves` 同一套确定性规则）
// ---------------------------------------------------------------------------
/**
 * 从原话里抽出「这一轮不许动」的约束。
 *
 * 只收**有明确模块名或频段**的排除；泛指（「别乱动」）不算，否则会把正常请求全拦掉。
 * 与 Python 版逐条对应，改动时必须两边同改——`tests/unit/voice-preserves.test.ts` 兜底。
 */
export function preservesOf(text: string): Readonly<Record<PreserveKey, boolean>> {
  const core = normalizeNumberText(text);
  const has = (re: RegExp) => re.test(core);
  const enoughBright = has(/(?:声音|音色|高音|高频|亮度)?(?:本身)?(?:已经|很|挺|够)?(?:够亮|够亮了|亮度够了|足够亮|亮够了)/)
    || has(/(?:高音|高频|亮度)(?:已经|就先)?(?:保持|别动|不要动|不动|维持|别削|别削掉)/);
  const preserves: Record<PreserveKey, boolean> = {
    brightness: enoughBright && has(/亮/),
    high: has(HOLD_HIGH) || has(/(?:高音|高频|高区)(?:已经|就)?(?:保持|别动|不要动|不动|维持|别削|别削掉)/),
    low: has(HOLD_LOW) || has(/(?:低音|低频|低区)(?:已经|就)?(?:保持|别动|不要动|不动|维持)/),
    enc: has(/(?:别|不要|不用|不)(?:再)?(?:开|加|动|改)(?:环境降噪|降噪)/),
    encLevel: false,
    gate: has(/(?:别|不要|不用|不)(?:再)?(?:开|动|改|收)(?:噪声门|门控)/),
    comp: has(/(?:别|不要|不用|不)(?:再)?(?:开|加|动|改)(?:压缩)/),
    compRatio: false,
    limiter: has(/(?:别|不要|不用|不)(?:再)?(?:开|动)(?:限幅|防爆音)/),
    loudness: has(/(?:响度|音量)(?:没问题|够了|合适|保持|别动|不要动|不用调)|(?:别|不要|不用|不许)调(?:小|大)(?:麦里的?|说话的?)?人声/),
    lights: false,
    eq: false,
  };
  for (const [key, pattern] of HOLD_MODULES) {
    const module = key as PreserveKey;
    preserves[module] ||= has(pattern);
  }
  return preserves;
}

export type PreserveKey = 'brightness' | 'high' | 'low' | keyof typeof preservation.modules;

/** target 被哪几个保留项直接封死（没有等价方案，只能删） */
const PRESERVE_BLOCKS: Readonly<Record<string, readonly PreserveKey[]>> = {
  brightness: ['brightness'],
  noiseFloor: ['enc'],
  gate: ['gate'],
  compression: ['comp'],
  limiter: ['limiter'],
  loudness: ['loudness'],
  rgbMode: ['lights'],
  lowEnd: ['low'],
};

/** 与某个保留项冲突、但**有已验证等价方案**的改写 */
const PRESERVE_EQUIVALENT: Readonly<Record<string, (direction: Direction, strength: Strength) => ValidOp>> = {
  'warmth|high': (direction, strength) => ({ kind: 'eq', band: 3, field: 'gain', direction, strength }),
  'muddiness|low': (direction, strength) => ({ kind: 'eq', band: 4, field: 'gain', direction, strength }),
  'brightness|high': (direction, strength) => ({ kind: 'eq', band: 6, field: 'gain', direction, strength }),
};

/** 用户是否在**指认一个窄特征**（只有这时才动频点与 Q，见 `planSymptomEq`）。 */
// 语音入口把「那一小条」规范化为「那1小条」，两种输入应选用同一套定位策略。
const NARROW_FEATURE = /(?:一|(?<!\d)1)小[条段块]|窄|尖峰|共振|单个频点|这一小|那一小|特别顶|明显突出/;

/** 整轮被保留项挡掉时，`excluded` 危险项落在哪个参数上（仅用于播报与诊断）。 */
const PRESERVE_PARAM: Readonly<Record<string, string>> = {
  high: 'eq.band7.gain',
  brightness: 'eq.band6.gain',
  low: 'eq.band3.gain',
  enc: 'enc.OnOff',
  encLevel: 'enc.Level',
  gate: 'noisegate.Threshold',
  comp: 'comp.Threshold',
  compRatio: 'comp.Rate',
  limiter: 'limit.Threshold',
  loudness: 'comp.MakeUpGain',
  lights: 'rgb.OnOff',
  eq: 'eq.band6.gain',
};

/** 频段 ↔ 保留项：动到被保护的频段就删。 */
const BAND_PRESERVE: Readonly<Record<number, PreserveKey>> = { 3: 'low', 6: 'brightness', 7: 'high' };

function preservedModule(id: string, preserves: Readonly<Record<PreserveKey, boolean>>): PreserveKey | undefined {
  if (id === 'enc.Level' && preserves.encLevel) return 'encLevel';
  if (id === 'comp.Rate' && preserves.compRatio) return 'compRatio';
  if (id === 'comp.MakeUpGain') return 'loudness';
  if (id.startsWith('comp.')) return 'comp';
  if (id.startsWith('enc.')) return 'enc';
  if (id.startsWith('noisegate.')) return 'gate';
  if (id.startsWith('limit.')) return 'limiter';
  if (id.startsWith('rgb.')) return 'lights';
  if (id.startsWith('eq.')) return 'eq';
  return undefined;
}

/**
 * 过滤与保留项冲突的动作。
 *
 * 三层处置，顺序不能换：
 * 1. 模块被直接封死 → 删；
 * 2. 综合目标（暖/闷/亮）与高频或低频冲突 → 改走单段，别动被保护的频段；
 * 3. 已经指定了频段的 eq → 频段本身被保护就删。
 */
export function guardOpsByPreserves(ops: readonly ValidOp[], utterance: string, preview: string[]): ValidOp[] {
  const pres = preservesOf(utterance);
  const keys = Object.keys(pres) as PreserveKey[];
  if (!keys.some((key) => pres[key])) return [...ops];

  const out: ValidOp[] = [];
  for (const op of ops) {
    if (op.kind === 'toggle') {
      const blocked = (PRESERVE_BLOCKS[op.target] ?? []).filter((key) => pres[key]);
      if (blocked.length > 0) {
        preview.push(`保留${blocked[0]}：删除 toggle ${op.target}`);
        continue;
      }
      out.push(op);
      continue;
    }
    if (op.kind === 'scene') {
      preview.push('有保留项，本轮不整包切换场景');
      continue;
    }
    if (op.kind === 'tone' && pres.eq) {
      preview.push('用户要求保留音色，本轮不切换音色');
      continue;
    }
    if (op.kind === 'eq' && typeof op.band === 'number') {
      const key = BAND_PRESERVE[op.band];
      if (key && pres[key]) {
        preview.push(`保留${key}：删除第 ${op.band} 段的改动`);
        continue;
      }
      out.push(op);
      continue;
    }
    if (op.kind === 'tune') {
      const blocked = (PRESERVE_BLOCKS[op.target] ?? []).filter((key) => pres[key]);
      if (blocked.length > 0) {
        preview.push(`保留${blocked[0]}：删除 ${op.target}`);
        continue;
      }
      const hit = (['high', 'low'] as const).find((key) => pres[key]);
      if (hit === 'high' && op.target === 'brightness') {
        preview.push('保留高频：删除提亮');
        continue;
      }
      const substitute = hit ? PRESERVE_EQUIVALENT[`${op.target}|${hit}`] : undefined;
      if (substitute) {
        out.push(substitute(op.direction, op.strength));
        preview.push(`保留${hit}：${op.target} 改走单段，不动被保护的频段`);
        continue;
      }
      out.push(op);
      continue;
    }
    out.push(op);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

export function planToCommand(plan: object, state: VoiceState, ctx: CanonContext): CanonResult {
  const valid = validatePlan(plan);
  const utterance = (() => {
    if (ctx && typeof ctx.utterance === 'string' && ctx.utterance.trim() !== '') return ctx.utterance;
    return valid.text;
  })();

  const preview: string[] = [];
  const danger: VoiceDanger[] = [];
  const entries = new Map<string, Entry>();
  const seenDirections: { target: string; direction: Direction }[] = [];
  let scene: string | null = null;
  let tone: string | null = null;
  let undo = false;

  const base = {
    writes: [] as VoiceWrite[],
    bandWrites: [] as VoiceBandWrite[],
    scene: null as string | null,
    tone: null as string | null,
    danger,
    preview,
    tier: 'immediate' as Tier,
    say: valid.say,
    undo: false,
  };

  if (valid.status !== 'ok') {
    preview.push(`status=${valid.status}：本轮不产生写入`);
    return base;
  }

  // 三期：保留项检查必须在**执行器**里再做一遍。
  // 规则层已经按 `preserves` 筛过自己的计划，但 L1 没有"保护项"字段，
  // 模型（或任何外部产生的计划）可以写出与「高音保持／别开降噪」直接冲突的动作。
  // 这里按同一份确定性规则过滤，避免"用户说了别动、机器还是动了"。
  const guarded = guardOpsByPreserves(valid.ops, utterance, preview);
  if (guarded.length === 0) {
    // 全部被保留项挡掉时，沿用执行器既有的 `excluded` 口径：
    // 有挡下的理由、有回执文案、零写入，而不是悄悄返回 immediate。
    const say = '这项调整会动到你要求保留的部分，本次保持原值';
    const pres = preservesOf(utterance);
    const blockKey = (Object.keys(pres) as PreserveKey[]).find((key) => pres[key]);
    preview.push(say);
    return {
      ...base,
      tier: 'excluded',
      say,
      rejectionMessage: say,
      preview,
      danger: [{ param: PRESERVE_PARAM[blockKey ?? 'high'] ?? 'eq.band7.gain', reason: 'excluded' }],
    };
  }

  guarded.forEach((op, index) => {
    const label = `op${index + 1} ${op.kind}`;
    switch (op.kind) {
      case 'tune': {
        const target = op.target as (typeof TUNE_TARGETS)[number];
        const singleStepRgb = target === 'rgbMode'
          && /(?:上|下|前|后)[一1]?(?:个|档)|换[一1]?个|换个灯效/.test(utterance);
        const strength = singleStepRgb ? 'slight' : op.strength;
        const actions = resolveTune(target, op.direction, strength);
        applyActions(entries, actions, state);
        seenDirections.push({ target: op.target, direction: op.direction });
        preview.push(
          `${label} ${TARGET_NAME_ZH[target] ?? op.target} ${op.direction}/${strength}：${actions.length} 条动作`,
        );
        break;
      }
      case 'eq': {
        // 三期：用户只给了**问题频点**（没给段号、没给 Q 与增益）时，走确定性调整策略，
        // 而不是套一个固定的 ±1/2/3 dB 段增量。策略见文件末尾 `planSymptomEq`。
        if (typeof op.band !== 'number' && op.field === 'gain' && NARROW_FEATURE.test(utterance)) {
          const outcome = planSymptomEq(op, state, label, preview);
          if (outcome.actions.length === 0) {
            if (outcome.danger) danger.push(outcome.danger);
            break;
          }
          applyActions(entries, outcome.actions, state);
          break;
        }
        let band: number;
        if (typeof op.band === 'number') {
          band = op.band;
        } else {
          const mapped = bandForCenterHz(op.centerHz ?? 0);
          if (mapped === 'unsupported') {
            const near = nearestBandOf(op.centerHz ?? 0);
            const param = `eq.band${near}.${op.field}`;
            danger.push({ param, reason: 'excluded' });
            preview.push(
              `${label} ${op.centerHz} Hz 落在第 ${near} 段（${centerHzOfBand(near)} Hz，滤波器不是均衡段）：已丢弃（excluded）`,
            );
            break;
          }
          band = mapped;
        }
        const delta = resolveEqDelta(op.field, op.direction, op.strength);
        if (op.field === 'freq') {
          // `freqPct` 的 delta 是百分比：按当前频点换算成 Hz 的增量，再交给夹紧（20..20000）
          const percent = delta.kind === 'band' ? delta.delta : 0;
          const currentHz = currentValueOf(`eq.band${band}.freq`, state);
          const deltaHz = Math.round((currentHz * percent) / 100);
          const action: RuleAction = { kind: 'band', band, field: 'freq', delta: deltaHz };
          applyActions(entries, [action], state);
          preview.push(`${label} 第 ${band} 段频点 ${percent >= 0 ? '+' : ''}${percent}%（≈${deltaHz} Hz）`);
          break;
        }
        applyActions(entries, [withRealBand(delta, band)], state);
        preview.push(`${label} 第 ${band} 段 ${op.field} ${op.direction}/${op.strength}`);
        break;
      }
      case 'toggle': {
        const target = op.target as (typeof TOGGLE_TARGETS)[number];
        const actions = resolveToggle(target, op.on);
        applyActions(entries, actions, state);
        preview.push(`${label} ${op.target} ${op.on ? 'on' : 'off'}：${actions.length} 条动作`);
        break;
      }
      case 'offset':
      case 'set': {
        if (!isParamId(op.param)) {
          danger.push({ param: op.param, reason: 'excluded' });
          preview.push(`${label} ${op.param}：不在 72 个可写 paramId 内，已丢弃（excluded）`);
          break;
        }
        if (!Number.isFinite(op.value)) {
          danger.push({ param: op.param, reason: 'excluded' });
          preview.push(`${label} ${op.param}：数值不是有限数，已丢弃（excluded）`);
          break;
        }
        const relative = op.kind === 'offset';
        const normalizedUtterance = normalizeNumberText(utterance);
        const wording = /(?:提高|增加|加上|再加|加|提升|上调|延长|拉长|加长|变长|再长|调高|抬高|调大|增大|放大|加宽|放宽|降低|减少|减去|减掉|减|下调|削减|缩短|变短|再短|缩窄|收窄|调低|压低|拉低|放低|调小|减小|升|降)\s*([+-]?\d+(?:\.\d+)?\s*(?:kHz|千赫兹?|Hz|赫兹|ms|毫秒|秒|dB|分贝|档|倍|s)?)/gi;
        const amounts = [...normalizedUtterance.matchAll(wording)];
        const grounded = relative
          ? amounts.some(([phrase, amount]) =>
            (/^(?:降|减|下调|削减|缩短|变短|再短|缩窄|收窄|调低|压低|拉低|放低|调小)/.test(phrase) ? -1 : 1) === Math.sign(op.value) &&
            groundedParamValue(amount, op.param, Math.abs(op.value)))
          : groundedParamValue(normalizedUtterance.replace(wording, ''), op.param, op.value);
        const spec = specOrThrow(op.param);
        // 三期：`eq.bandN.type` 是枚举，允许用「高架/低通」这类中文说法接地（CG-3）。
        // 其它字段（含 rgb.Mode）仍要求原话里能找到该数值。
        const isEqType = /^eq\.band[1-7]\.type$/.test(op.param);
        const groundedOrWorded = grounded || (!relative && isEqType && typeWordGrounded(utterance, op.value));
        if (!groundedOrWorded || (relative && ((spec.min === 0 && spec.max === 1 && spec.step === 1) || /\.type$|\.mode$/i.test(op.param)))) {
          danger.push({ param: op.param, reason: 'ungrounded-number' });
          preview.push(`${label} ${op.param}=${op.value}：用户原话里找不到这个数值（或该字段不接受中文说法），已丢弃（ungrounded-number）`);
          break;
        }
        applyActions(entries, [relative ? { kind: 'param', id: op.param, delta: op.value }
          : { kind: 'paramSet', id: op.param, value: op.value }], state);
        preview.push(`${label} ${op.param} ${relative ? '+=' : ':='} ${op.value}`);
        break;
      }
      case 'scene': {
        if (op.scenario !== undefined) {
          const scenario = SCENARIOS.find((item) => item.id === op.scenario);
          if (!scenario) {
            danger.push({ param: 'scene', reason: 'excluded' });
            preview.push(`${label} 未知场景说法 ${op.scenario}：已丢弃（excluded）`);
            break;
          }
          applyActions(entries, sceneAbsActions(scenario.baseScene, state), state);
          applyActions(entries, scenario.patch, state);
          scene = scenario.baseScene;
          preview.push(
            `${label} ${scenario.id} → 场景 ${scenario.baseScene}（含 ${scenario.patch.length} 条补丁）`,
          );
          break;
        }
        const sceneId = op.scene ?? '';
        if (!SCENES.some((item) => item.id === sceneId)) {
          danger.push({ param: 'scene', reason: 'excluded' });
          preview.push(`${label} 未知场景 ${sceneId}：已丢弃（excluded）`);
          break;
        }
        applyActions(entries, sceneAbsActions(sceneId, state), state);
        scene = sceneId;
        preview.push(`${label} 场景 ${sceneId}（整包写入参数 + 7 段增益）`);
        break;
      }
      case 'recipe': {
        const recipe = RECIPES.get(op.recipe)!;
        // 只有点名采用起步预设才整组覆盖。听感描述只移动相关控制并启用必要模块。
        const presetRequest = utterance.replace(/[\s，。！、,.!]/g, '');
        const preset = presetRequest.includes(recipe.name) && (
          /(?:配方|预设|起步)/.test(presetRequest)
          || /(?:应用|选用|启用|切到|切换到|使用|用上|用一下|套用|采用|换成|换到)/.test(presetRequest)
        );
        for (const [id, value] of Object.entries(recipe.writes)) {
          if (preset || id.endsWith('.Enable') || id.endsWith('.OnOff')) {
            applyActions(entries, [{ kind: 'paramSet', id, value }], state);
          }
        }
        if (!preset) {
          for (const [id, delta] of Object.entries(recipe.deltas)) {
            applyActions(entries, [{ kind: 'param', id, delta }], state);
          }
        }
        preview.push(recipe.name);
        break;
      }
      case 'tone': {
        tone = op.tone;
        if (op.tone === 'custom') {
          preview.push(`${label} custom：自定义曲线由用户拖拽，不写增益（no-op）`);
          break;
        }
        const gains = EQ_PRESETS[op.tone as keyof typeof EQ_PRESETS];
        if (!gains) {
          danger.push({ param: 'tone', reason: 'excluded' });
          preview.push(`${label} 未知音色 ${op.tone}：已丢弃（excluded）`);
          break;
        }
        gains.forEach((gain, bandIndex) => {
          applyActions(entries, [{ kind: 'bandSet', band: bandIndex + 1, field: 'gain', value: gain }], state);
        });
        preview.push(`${label} ${op.tone}：7 段增益整包写入`);
        break;
      }
      case 'undo': {
        undo = true;
        preview.push(`${label}：撤销由 SubStage 4.2 提供，本层不写`);
        break;
      }
    }
  });

  // 条件动作：主规则套完后，按**本轮目标值**判断是否已到端点（设计文档 §3.4 表内括注）
  for (const conditional of CONDITIONALS) {
    const hit = seenDirections.some(
      (item) => item.target === conditional.target && item.direction === conditional.direction,
    );
    if (!hit) continue;
    const whenId = conditional.when.id;
    const entry = entries.get(whenId);
    const value = entry ? finalizeEntry(entry) : currentValueOf(whenId, state);
    if (!(value <= conditional.when.atOrBelow + EPS)) continue;
    applyActions(entries, conditional.then, state);
    preview.push(
      `条件动作：${conditional.target}.${conditional.direction} 使 ${whenId}=${value}（≤ ${conditional.when.atOrBelow}）→ 追加 ${conditional.then.length} 条`,
    );
  }

  const tiers = new Map<string, Tier>();
  const normalizedText = utterance.replace(/[\s，。、,！!?？]/g, '');
  const preserves = preservesOf(normalizedText);
  const holdLow = HOLD_LOW.test(normalizedText);
  const holdHigh = HOLD_HIGH.test(normalizedText);
  const brightness = seenDirections.some(item => item.target === 'brightness');
  const protectedHz = (freq: number) =>
    (holdLow && freq <= preservation.lowMaxHz) || (holdHigh && freq >= preservation.highMinHz);
  for (const entry of entries.values()) {
    finalizeEntry(entry);
    const module = preservedModule(entry.id, preserves);
    if (entry.changed && module && preserves[module]) {
      entries.delete(entry.id);
      danger.push({ param: entry.id, reason: 'excluded' });
      preview.push(`遵照保留要求，跳过 ${entry.id}`);
      continue;
    }
    const band = BAND_ID_RE.exec(entry.id);
    if (band && entry.changed) {
      const hz = currentValueOf(`eq.band${band[1]}.freq`, state);
      const crossesHold = protectedHz(hz) || (band[2] === 'freq' && protectedHz(entry.final));
      // 亮度配方固定使用第 6/7 段。频点被用户移到中低频时，整轮暂停，避免部分执行。
      const type = currentValueOf(`eq.band${band[1]}.type`, state);
      // 亮度用峰值或高架。高频点上的低架同样会调整低频能量。
      const misplaced = brightness && (band[1] === '6' || band[1] === '7')
        && (hz < preservation.highMinHz || (type !== 0 && type !== 2));
      if (crossesHold || misplaced) {
        const say = crossesHold ? '这项调整会动到你要求保留的频段，本次保持原值'
          : '当前高频均衡段的频点或滤波类型不适合调亮度，请指定频段';
        return { ...base, tier: 'excluded', say, rejectionMessage: say,
          preview: [say], danger: [{ param: entry.id, reason: 'excluded' }] };
      }
    }
    tiers.set(entry.id, tierOfParam(entry.id));
  }
  const fc1Entry = entries.get('drc3.fc1');
  const fc2Entry = entries.get('drc3.fc2');
  if ((fc1Entry && fc1Entry.changed) || (fc2Entry && fc2Entry.changed)) {
    const nextFc1 = fc1Entry ? fc1Entry.final : currentValueOf('drc3.fc1', state);
    const nextFc2 = fc2Entry ? fc2Entry.final : currentValueOf('drc3.fc2', state);
    if (nextFc1 >= nextFc2) {
      const say = '低中分频点必须小于中高分频点，请调整目标值';
      const param = fc1Entry?.changed ? 'drc3.fc1' : 'drc3.fc2';
      return { ...base, tier: 'excluded', say, rejectionMessage: say,
        preview: [say], danger: [{ param, reason: 'excluded' }] };
    }
  }
  const needsConfirm = [...entries.values()].some(
    (entry) => entry.changed && tiers.get(entry.id) === 'confirm',
  );
  const dropped = new Map<string, DangerReason>();
  const kept: Entry[] = [];
  for (const entry of entries.values()) {
    const tier = tiers.get(entry.id) ?? 'immediate';
    if (tier === 'excluded') {
      dropped.set(entry.id, 'excluded');
      danger.push({ param: entry.id, reason: 'excluded' });
      continue;
    }
    if (!entry.changed) continue;
    if (needsConfirm && !ctx.confirmed && tier === 'immediate') {
      // 原子性：只要有一个 confirm 项，整轮都不写（设计文档 §3.3）
      dropped.set(entry.id, 'confirm-required');
      danger.push({ param: entry.id, reason: 'confirm-required' });
      continue;
    }
    kept.push(entry);
  }

  const writes: VoiceWrite[] = [];
  const bandWrites: VoiceBandWrite[] = [];
  for (const entry of kept) {
    const bandMatch = BAND_ID_RE.exec(entry.id);
    if (bandMatch) {
      bandWrites.push({
        band: Number(bandMatch[1]),
        field: bandMatch[2] as EqField,
        value: entry.final,
      });
    } else {
      writes.push({ param: entry.id, value: entry.final });
    }
  }

  for (const entry of entries.values()) {
    const reason = dropped.get(entry.id) ?? null;
    if (!entry.changed && !entry.clamped && reason === null) continue;
    preview.push(previewLine(entry, reason));
  }
  for (const item of danger) {
    if (dropped.has(item.param)) continue;
    preview.push(`${item.param}：${DANGER_TEXT[item.reason]}`);
  }

  let tier: Tier = 'immediate';
  if (needsConfirm) tier = 'confirm';
  else if (kept.length === 0 && danger.some((item) => item.reason === 'excluded')) tier = 'excluded';

  let say = valid.say;
  const mutes = writes.some(
    (write) => (write.param === 'mic.mute' || write.param === 'mic.sigMute') && write.value === 1,
  );
  if (mutes) {
    say = MUTE_SAY;
    preview.push(`静音：播报话术被规则表覆盖为「${MUTE_SAY}」`);
  } else if (ctx.confirmed && /(?:确认|等你|请说)/.test(say)) {
    const labels: Record<string, string> = {
      'mic.mute': '麦克风已取消静音',
      'mic.sigMute': '电平信号已取消静音',
    };
    const confirmWrite = writes.find((w) => w.param === 'hp.OnOff' || w.param in labels);
    if (confirmWrite?.param === 'hp.OnOff') {
      say = confirmWrite.value === 1 ? '已打开耳机监听' : '已关闭耳机监听';
    } else if (confirmWrite) {
      say = labels[confirmWrite.param];
    } else {
      say = '已确认并执行';
    }
  } else if (!needsConfirm && kept.some((entry) => entry.clamped && !entry.capped)
    && valid.ops.some((op) => op.kind === 'offset' || op.kind === 'set')) {
    if (kept.length === 1) {
      const entry = kept[0];
      const unit = entry.spec.unit ? ` ${entry.spec.unit}` : '';
      say = `已触及边界，实际调至 ${formatValue(entry.final, entry.spec)}${unit}`;
    } else {
      say = `${say}（部分参数已触及边界）`;
    }
  }
  if (writes.length === 0 && bandWrites.length === 0 && danger.length === 0) {
    preview.push('无写入（本轮没有可执行动作）');
  }

  return { writes, bandWrites, scene, tone, danger, preview, tier, say, undo };
}
