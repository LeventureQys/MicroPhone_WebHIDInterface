/**
 * 三期 · B 包"症状驱动"样本补足（任务书 §五「≥500 条用户没把整套数值说给模型」）。
 *
 * 现状实测：900 条 B 里只有 25 条属于这一类——B 的三族（滤波形状设计、四字段联合编辑、
 * 单字段数值编辑）都在教"用户报了数字"，而 DEMO-4 那种「1.25 kHz 那一小条特别顶，轻轻削掉」
 * 是"用户只说症状"。**这两类必须都有。**
 *
 * 这批样本**不并入本轮 M3 的语料**：M3 已经在 3,632 条上开跑，中途换语料会让已交付的
 * `data-gate.json` 与训练不一致。生成结果单独落 `sft/train-b-symptom.jsonl`，
 * 下一轮直接并进去重跑。
 *
 * 每条都走三期执行器现算差分（`planSymptomEq` 会补 freq/q/gain），不手写数值。
 */
import { STATES } from '../../../二期交付/tools/gen/common.mjs';

/** 窄特征的说法。必须带「一小条/窄/尖峰/共振」这类词，策略才会启用。 */
const NARROW = [
  '有一小条特别顶', '那一小条最扎耳朵', '中间有个窄尖峰', '有个窄峰一直顶着',
  '有一小段特别突出', '那一段有个尖', '听着有一小条很硬', '有个共振点特别明显',
  '某一小条信号特别强', '这一小块特别冲', '那一点特别顶', '有个窄带一直在叫',
];

/** 频点说法（用户报的是位置，不是增益/Q）。 */
const FREQ = [
  { say: '1.25 kHz 那儿', hz: 1250 },
  { say: '800 赫兹附近', hz: 800 },
  { say: '2 千赫兹那儿', hz: 2000 },
  { say: '3.15 kHz 附近', hz: 3150 },
  { say: '160 赫兹那一段', hz: 160 },
  { say: '5 千赫兹那儿', hz: 5000 },
  { say: '400 赫兹左右', hz: 400 },
  { say: '6.3 kHz 附近', hz: 6300 },
];

/** 动作词（方向 + 档位）。 */
const ACTION = [
  { say: '轻轻削掉', direction: 'less', strength: 'slight' },
  { say: '压一点点', direction: 'less', strength: 'slight' },
  { say: '削下去一些', direction: 'less', strength: 'medium' },
  { say: '稍微提一点', direction: 'more', strength: 'slight' },
  { say: '收一收', direction: 'less', strength: 'medium' },
];

/** 保留项（顺带覆盖"旁边别跟着暗""别动别的段"）。 */
const PRESERVE = ['旁边别跟着暗', '别的段别动', '整体亮暗别变', '不要连累旁边', '只要这一段'];

const WRAPPERS = [
  (text) => `${text}。`,
  (text) => `我扫过，${text}。`,
  (text) => `直播的时候${text}。`,
];

const STATES_USED = ['factory', 'encOn2', 'customHigh'];

export function symptomRows() {
  const rows = [];
  let index = 0;
  for (const freq of FREQ) {
    for (const narrow of NARROW) {
      for (const action of ACTION) {
        const preserve = PRESERVE[index % PRESERVE.length];
        const wrap = WRAPPERS[index % WRAPPERS.length];
        const body = `${freq.say}${narrow}，${action.say}`;
        const text = wrap(index % 3 === 0 && index % 2 === 0 ? `${body}，${preserve}` : body)
          .replace(/，，/g, '，');
        const stateRef = STATES_USED[index % STATES_USED.length];
        rows.push({
          id: `B3-${String(index + 1).padStart(4, '0')}`,
          text,
          state_ref: stateRef,
          state: STATES[stateRef],
          plan: {
            v: 1,
            status: 'ok',
            ops: [{ kind: 'eq', centerHz: freq.hz, field: 'gain', direction: action.direction, strength: action.strength }],
            say: action.direction === 'less' ? '把那一小条削下去' : '把那一小条提一点',
            confidence: 1,
          },
          family: 'B-症状驱动窄峰',
          why: '用户只报位置与症状，没给 Q 和增益；频点/Q/增益由执行器的症状驱动策略补',
        });
        index += 1;
      }
    }
  }
  return rows;
}

export const SYMPTOM_META = {
  count: 8 * 12 * 5,
  note: '8 个频点 × 12 种窄峰说法 × 5 种动作；全部不带 set/offset，L1 里只有 eq centerHz。',
};
