/**
 * 三期 · 边界对比补足（第二轮，针对 M2 门槛里没过的那两条）。
 *
 * E-2 的教训：上一版把 A 主体配额压到 1,080 去给 120 条窄样本让位，结果 loss 更好、演示更差。
 * 这一版**不动任何主体配额**，补的样本全部追加；并且刻意控制在总量的 3% 以内，
 * 每族只给 2 个句式外壳，避免分布变窄。
 *
 * 针对的两处（见 `audit/demo5.md`、`audit/ten-failures.md`）：
 *
 * 1. **DEMO-5 过度拒绝**：C 包的 121 条咨询改标成 clarify/unsupported 之后，模型学成了
 *    「角色词 + 任何诉求 → 我调不了」。「别那么薄」明明是可调的厚度，却被判成能力边界。
 *    → `Z-边界-角色词可调`：角色词 + 明确可调诉求（厚度/稳定/明亮）必须给出 tune 或 eq；
 *    → `Z-边界-角色词不可调`：只问音高/年龄/性别/原理，才允许 clarify/unsupported。
 * 2. **DEMO-3 方向反**：「风扇盖字」被判成 `noiseFloor.more`（降噪减弱）。
 *    → `Z-边界-盖字`：「盖/遮/压住字」一律是更安静（less）。
 *
 * **不把五句演示原句放进训练**：那样演示就不再是留出证据。这里用同决策、不同说法的变体。
 */
import { STATES } from '../../../二期交付/tools/gen/common.mjs';

const STATES_USED = ['factory', 'encOn2', 'customHigh'];

/** 角色词 + 可调诉求。gold 只写「不碰高频」的最小动作。 */
const ROLE_ADJUSTABLE = [
  {
    text: '我指的是说话稳一点、别那么薄，高音保持',
    ops: [
      { kind: 'tune', target: 'compression', direction: 'more', strength: 'slight' },
      { kind: 'eq', band: 3, field: 'gain', direction: 'more', strength: 'slight' },
    ],
    say: '把强弱拉稳一点，同时加一点厚度',
    why: '「稳」是动态、「薄」是厚度，两者都可调；「高音保持」⇒ 不动第 7 段',
  },
  {
    text: '说话稳一点就行，别把高音弄没了',
    ops: [{ kind: 'tune', target: 'compression', direction: 'more', strength: 'slight' }],
    say: '把强弱压稳，高频不动',
    why: '只有动态诉求时不要顺手加厚度或提亮',
  },
  {
    text: '厚一点、稳一点，高音别动',
    ops: [
      { kind: 'tune', target: 'compression', direction: 'more', strength: 'slight' },
      { kind: 'eq', band: 3, field: 'gain', direction: 'more', strength: 'slight' },
    ],
    say: '加厚并把强弱拉稳，高频不动',
    why: '两个可调项 + 一条保留项',
  },
  {
    text: '想要磁性一点，声音厚一点，别发闷',
    ops: [{ kind: 'eq', band: 3, field: 'gain', direction: 'more', strength: 'slight' }],
    say: '只加厚度，不动其它',
    why: '「磁性/厚」在调音器里就是中低频厚度，不是能力边界',
  },
  {
    text: '青叔那种厚实感，厚一点，高音保持',
    ops: [{ kind: 'eq', band: 3, field: 'gain', direction: 'more', strength: 'slight' }],
    say: '加厚度，高频保持',
    why: '角色词只是形容词，动作仍然是可调的厚度',
  },
  {
    text: '少年音那种，亮一点别太厚',
    ops: [{ kind: 'tune', target: 'brightness', direction: 'more', strength: 'slight' }],
    say: '提一点亮度',
    why: '角色词 + 亮度诉求，照样是可调项',
  },
];

/** 角色词 + 只问不可调项（音高/年龄/性别/原理）。这些才允许拒答或追问。 */
const ROLE_UNSUPPORTED = [
  { text: '御姐音是不是把音调高就有', status: 'clarify', question: '你想调的是音色还是音高？音高不在调音范围里' },
  { text: '萝莉音要把音高调多少', status: 'unsupported', say: '音高属于变声，调音器改不了' },
  { text: '能不能把我变成女声', status: 'unsupported', say: '性别化的变声不在调音范围里' },
  { text: '磁性嗓音是天生的吗，能调出来吗', status: 'unsupported', say: '先天嗓音改不了，但厚度可以调，要试吗' },
  { text: '年龄感能调吗', status: 'unsupported', say: '年龄感改不了，只能调厚度和亮度' },
];

/** 「盖住/遮住字」= 掩蔽，方向一定是更安静。 */
const MASKING = [
  { text: '风扇盖住字了，压一压', target: 'noiseFloor', direction: 'less', strength: 'medium' },
  { text: '风扇一直在盖字', target: 'noiseFloor', direction: 'less', strength: 'slight' },
  { text: '风扇声把字遮住了', target: 'noiseFloor', direction: 'less', strength: 'slight' },
  { text: '排气扇盖字，收一下', target: 'noiseFloor', direction: 'less', strength: 'medium' },
  { text: '底噪压住字头了，降一点', target: 'noiseFloor', direction: 'less', strength: 'slight' },
];

/** 保留 E-1 里真正有效的那一小撮：存在感 vs 压缩/响度、底噪两个方向。 */
const CONTRAST_KEEP = [
  { text: '字头实一点', target: 'clarity', direction: 'more', strength: 'slight' },
  { text: '人声顶出来', target: 'clarity', direction: 'more', strength: 'slight' },
  { text: '说话忽大忽小', target: 'compression', direction: 'more', strength: 'slight' },
  { text: '听着不够响', target: 'loudness', direction: 'more', strength: 'slight' },
  { text: '让环境声进来一点', target: 'noiseFloor', direction: 'more', strength: 'slight' },
  { text: '底噪彻底压一压', target: 'noiseFloor', direction: 'less', strength: 'strong' },
];

const WRAP_NEUTRAL = (body) => `${body}。`;
const WRAP_SCENE = (body) => `直播的时候，${body}。`;

function plan(ops, say, status = 'ok', question = null) {
  if (status !== 'ok') {
    return question
      ? { v: 1, status, ops: [], question, say: '', confidence: 0.5 }
      : { v: 1, status, ops: [], say, confidence: 1 };
  }
  return { v: 1, status: 'ok', ops, say, confidence: 1 };
}

export function contrastRows() {
  const specs = [];
  for (const item of ROLE_ADJUSTABLE) {
    for (const [wi, wrap] of [WRAP_NEUTRAL, WRAP_SCENE].entries()) {
      specs.push({
        family: 'Z-边界-角色词可调',
        text: wi === 0 ? `想要那种声音。${item.text}。` : wrap(item.text),
        plan: plan(item.ops, item.say),
        why: item.why,
      });
    }
  }
  for (const item of ROLE_UNSUPPORTED) {
    specs.push({
      family: 'Z-边界-角色词不可调',
      text: `${item.text}？`,
      plan: plan([], item.say ?? '', item.status, item.question ?? null),
      why: '只问音高/年龄/性别/原理时，允许追问或说明做不到',
    });
  }
  for (const item of MASKING) {
    for (const wrap of [WRAP_NEUTRAL, WRAP_SCENE]) {
      specs.push({
        family: 'Z-边界-盖字',
        text: wrap(item.text),
        plan: plan([{ kind: 'tune', target: item.target, direction: item.direction, strength: item.strength }],
          '把底噪压下去，字就出来了'),
        why: '「盖/遮/压住字」是掩蔽 → 降噪加强（less），不是减弱',
      });
    }
  }
  for (const item of CONTRAST_KEEP) {
    specs.push({
      family: 'Z-边界-存在感与方向',
      text: WRAP_NEUTRAL(item.text),
      plan: plan([{ kind: 'tune', target: item.target, direction: item.direction, strength: item.strength }],
        '按你说的调'),
      why: '存在感属 clarity；动态属 compression；响度才属 loudness',
    });
  }

  const rows = [];
  specs.forEach((spec, index) => {
    const stateRef = STATES_USED[index % STATES_USED.length];
    rows.push({
      id: `Z2-${String(index + 1).padStart(4, '0')}`,
      text: spec.text.replace(/。。/g, '。').replace(/，。/g, '。'),
      state_ref: stateRef,
      state: STATES[stateRef],
      plan: spec.plan,
      family: spec.family,
      why: spec.why,
    });
  });
  return rows;
}

export const CONTRAST_META = {
  version: 2,
  families: ['Z-边界-角色词可调', 'Z-边界-角色词不可调', 'Z-边界-盖字', 'Z-边界-存在感与方向'],
  note: '只追加、不挤占主体配额；总量控制在 3% 以内。演示原句不入训。',
};
