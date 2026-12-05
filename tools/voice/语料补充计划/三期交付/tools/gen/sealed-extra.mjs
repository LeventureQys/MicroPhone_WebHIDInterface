/**
 * 三期 · 封存集补足（把 D-exact 的 10 条缺口补到每包 48）。
 *
 * 为什么单独写：封存集**不能**来自训练池，也不能和开发集撞文本（`build3.mjs` 的
 * `takeSplit(48)` 在 D-exact 上只凑到 38 条）。这里按族补 10 条**新命制**的精确编辑题：
 * 数字都在原话里（接地）、动的是单字段、含撤销这类"编辑"语义。
 *
 * 全部走三期执行器现算差分，不手写数值；构建时若出现数值不接地或零差分，会被 build3 丢掉。
 */
import { STATES } from '../../../二期交付/tools/gen/common.mjs';

/** 每条：原话（数字必须能接地）+ 期望的 L1。 */
const CASES = [
  { text: '第 5 段增益设成 3 分贝。', ops: [{ kind: 'set', param: 'eq.band5.gain', value: 3 }] },
  { text: '第 6 段 Q 值加 0.5。', ops: [{ kind: 'offset', param: 'eq.band6.q', value: 0.5 }] },
  { text: '第 3 段频点提到 250 赫兹。', ops: [{ kind: 'set', param: 'eq.band3.freq', value: 250 }] },
  { text: '压缩阈值放到 -18 分贝。', ops: [{ kind: 'set', param: 'comp.Threshold', value: -18 }] },
  { text: '噪声门阈值设成 -45 分贝。', ops: [{ kind: 'set', param: 'noisegate.threshold_db', value: -45 }] },
  { text: '降噪等级调到 3。', ops: [{ kind: 'set', param: 'enc.Level', value: 3 }] },
  { text: '第 7 段增益加 1.5 分贝。', ops: [{ kind: 'offset', param: 'eq.band7.gain', value: 1.5 }] },
  { text: '限幅阈值设成 -3 分贝。', ops: [{ kind: 'set', param: 'limit.Threshold', value: -3 }] },
  { text: '第 4 段 Q 设成 2。', ops: [{ kind: 'set', param: 'eq.band4.q', value: 2 }] },
  { text: '第 6 段增益设成 2 分贝。', ops: [{ kind: 'set', param: 'eq.band6.gain', value: 2 }] },
  { text: '第 5 段频点设成 800 赫兹。', ops: [{ kind: 'set', param: 'eq.band5.freq', value: 800 }] },
];

const STATES_USED = ['factory', 'encOn2', 'customHigh'];

export function sealedExtraRows() {
  return CASES.map((item, index) => {
    const stateRef = STATES_USED[index % STATES_USED.length];
    return {
      id: `S3-${String(index + 1).padStart(3, '0')}`,
      text: item.text,
      state_ref: stateRef,
      state: STATES[stateRef],
      plan: { v: 1, status: 'ok', ops: item.ops, say: '按你给的数值改好了', confidence: 1 },
      family: 'D-精确编辑',
      why: '精确编辑：数值在原话里（接地），只动一个字段',
    };
  });
}

export const SEALED_EXTRA_META = {
  rows: CASES.length,
  note: '只进封存集，不进训练；用于把 D-exact 的 38 条补到 48。',
};
