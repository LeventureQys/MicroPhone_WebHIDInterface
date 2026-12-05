/**
 * B 包 · 七段 EQ 与滤波设计（任务书 §3B、§5 表的 B 行）。
 *
 * 覆盖：七段四字段点名（第 1、2 段的 gain 在拓扑上恒为 0，作为反例单列在 B7）；
 * 5 种类型都有设入/保持/切出；≥400 条设计题确需同段 ≥2 类字段；≥100 条含类型切换。
 *
 * 契约约束（见 audit/contract-gaps.md）：
 *  - CG-3：`set eq.bandN.type` 只能靠阿拉伯数字接地，纯枚举说法（"换高架"）一律进 quarantine；
 *  - CG-4：`eq` 动作没有 field=type，类型只能走 set；
 *  - CG-5：`centerHz` 选段看不见自定义曲线，所以所有 `eq` 相对动作都显式给 band；
 *  - CG-12：「加 N」标 offset，「设为 N」标 set，且起点非默认值，让差分可区分。
 */
import { STATES, tune, eq, set, offset, recipe, planOk, planClarify, planUnsupported } from './common.mjs';
import { buildFamilies } from './fill.mjs';

const CN = { 1: '一', 2: '二', 3: '三', 4: '四', 5: '五', 6: '六', 7: '七' };
const TYPE_ZH = { 0: '峰值', 1: '低架', 2: '高架', 3: '低通', 4: '高通' };
const PEAK_BANDS = [3, 4, 5, 6, 7];

/** 领先语：同一条点名题换一层说法，语义不变但句式真的不同（不是加标点） */
const CTX = ['', '我耳朵听着，', '刚才试了一下，', '这条录音里，', '在高级参数里，', '不说别的，', '现在这条曲线上，', '回听的时候，', '在编辑界面里，', '调完听了一遍，', '按我记的参数，', '照这个起点来，', '回听第二遍，', '照我记的来，', '先按这条来，', '换一条录音，'];
const ctx = (sel) => (sel.ctx === undefined ? '' : CTX[sel.ctx % CTX.length]);
const CTX_SLOT = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

function variant({ text, plan, stateRef = 'factory', meta }) {
  return {
    text,
    plan,
    stateRef,
    state: STATES[stateRef],
    meta: {
      raw_asr: '',
      normalized_text: text,
      source_type: '合成',
      evidence_level: '程序验证（planToCommand 差分 + curve.ts 频响）',
      scenario: meta.scenario ?? '配音',
      ...meta,
    },
  };
}

// ---------------------------------------------------------------------------
// B1 四字段点名（七段 × 四字段；第 1、2 段的 gain 由 B7 做反例）
// ---------------------------------------------------------------------------
const B1_VALUES = {
  freq: [40, 80, 120, 200, 320, 500, 800, 1200, 2000, 3200, 5000, 8000, 12000],
  gain: [-6, -4.5, -3, -1.5, 1.5, 3, 4.5, 6],
  q: [0.5, 0.7, 1, 1.5, 2, 3, 4, 6],
};

const B1 = {
  id: 'B1', name: 'B-七段四字段点名', rows: 200, seed: 20261220,
  slots: { band: [1, 2, 3, 4, 5, 6, 7], field: ['type', 'freq', 'gain', 'q'], pad: [0, 1, 2, 3], style: [0, 1, 2], ctx: CTX_SLOT },
  render(sel, p) {
    const band = sel.band;
    const field = sel.field;
    // 第 1、2 段没有增益这个自由度 → 交给 B7 的 hpf-gain / lpf-gain 反例
    if (band <= 2 && field === 'gain') return null;
    const cn = CN[band];
    let value;
    let param;
    let ask;
    if (field === 'type') {
      const options = band === 1 ? [4, 0] : band === 2 ? [3, 0] : [0, 1, 2];
      value = options[sel.pad % options.length];
      param = `eq.band${band}.type`;
      ask = p.pick([
        `第 ${band} 段类型设为 ${value}`,
        `第 ${band} 段滤波器类型改成 ${value}`,
        `把第 ${band} 段的类型调成 ${value}`,
      ]);
    } else if (field === 'freq') {
      value = B1_VALUES.freq[(sel.pad * 3 + band) % B1_VALUES.freq.length];
      param = `eq.band${band}.freq`;
      ask = p.pick([
        `第 ${band} 段中心频率设为 ${value} 赫兹`,
        `把第 ${band} 段频点调到 ${value} 赫兹`,
        `第 ${band} 段的频率改成 ${value} 赫兹`,
      ]);
    } else if (field === 'gain') {
      value = B1_VALUES.gain[(sel.pad + band) % B1_VALUES.gain.length];
      param = `eq.band${band}.gain`;
      ask = p.pick([
        `第 ${band} 段增益设为 ${value} 分贝`,
        `把第 ${band} 段增益定到 ${value} 分贝`,
        `第 ${band} 段增益调成 ${value} 分贝`,
      ]);
    } else {
      value = B1_VALUES.q[(sel.pad + band * 2) % B1_VALUES.q.length];
      param = `eq.band${band}.q`;
      ask = p.pick([
        `第 ${band} 段 Q 设为 ${value}`,
        `把第 ${band} 段 Q 值定到 ${value}`,
        `第 ${band} 段宽度改成 Q ${value}`,
      ]);
    }
    const prefix = sel.style === 0 ? '' : sel.style === 1 ? '我在高级参数里逐项调，' : '不套配方，只改一个字段，';
    const others = ['type', 'freq', 'gain', 'q'].filter((f) => f !== field).map((f) => `eq.band${band}.${f}`);
    return variant({
      text: `${ctx(sel)}${prefix}${ask}。`,
      plan: planOk([set(param, value)], `第${cn}段${field === 'type' ? '类型' : field === 'freq' ? '频点' : field === 'gain' ? '增益' : 'Q'}按你说的设好`),
      meta: {
        user_goal: `点名设置第 ${band} 段的 ${field}`,
        symptoms: [],
        available_evidence: ['用户点名段号与目标值'],
        constraints: ['只改这一项'],
        required_modules: ['七段 EQ'],
        allowed_modules: ['七段 EQ'],
        forbidden_params: others,
        acoustic_limits: [],
        must_preserve: others,
        listening_criteria: [`第 ${band} 段的 ${field} 按点名值生效，其余字段不变`],
        reason: '绝对目标只有一条 set，差分只应落在被点名的那一个字段上',
        scenario: '配音',
        forbid: ['顺手改同段其它字段', '用相对动作代替点名值'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// B2 类型设入（5 种类型）
// ---------------------------------------------------------------------------
const B2 = {
  id: 'B2', name: 'B-类型设入', rows: 200, seed: 20261221,
  slots: { band: [1, 2, 3, 4, 5, 6, 7], type: [0, 1, 2, 3, 4], pad: [0, 1], ctx: CTX_SLOT },
  render(sel, p) {
    const { band, type } = sel;
    const legal = (band === 1 && (type === 4 || type === 0))
      || (band === 2 && (type === 3 || type === 0))
      || band >= 3;
    if (!legal) return null;
    const ask = p.pick([
      `第 ${band} 段类型设为 ${type}`,
      `把第 ${band} 段换成类型 ${type}`,
      `第 ${band} 段滤波器类型改成 ${type}`,
    ]);
    const extra = type >= 3 ? '，切到通滤波以后增益应该是 0' : '';
    return variant({
      text: `${ctx(sel)}${ask}${extra}。`,
      plan: planOk([set(`eq.band${band}.type`, type)], `第${CN[band]}段换成${TYPE_ZH[type]}`),
      meta: {
        user_goal: `把第 ${band} 段设为类型 ${type}（${TYPE_ZH[type]}）`,
        symptoms: [],
        available_evidence: ['用户点名段号、类型编号'],
        constraints: type >= 3 ? ['通滤波没有增益'] : [],
        required_modules: ['七段 EQ'],
        allowed_modules: ['七段 EQ'],
        forbidden_params: [`eq.band${band}.freq`, `eq.band${band}.q`],
        acoustic_limits: type >= 3 ? ['低通/高通是 Butterworth 型，没有增益自由度，gain 置 0'] : [],
        must_preserve: [`eq.band${band}.q`],
        listening_criteria: [`第 ${band} 段类型为 ${type}`, ...(type >= 3 ? ['该段增益为 0'] : [])],
        reason: '类型是离散枚举，只能 set；切到 3/4 时关联增益按软件约束归零',
        scenario: '配音',
        forbid: ['按邻近编号猜类型', '把段号当成类型值'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// B3 类型保持
// ---------------------------------------------------------------------------
const B3 = {
  id: 'B3', name: 'B-类型保持', rows: 120, seed: 20261222,
  slots: { band: PEAK_BANDS, shelf: [false, true], pad: [0, 1, 2], ctx: CTX_SLOT },
  render(sel, p) {
    const { band } = sel;
    if (sel.shelf && band !== 4) return null;
    const type = sel.shelf ? 2 : 0;
    const stateRef = sel.shelf ? 'band4Shelf' : 'factory';
    const freq = [1600, 2000, 2500, 3150, 4000][sel.pad % 5];
    const ask = p.pick([
      `第 ${band} 段的形状不用改，还是类型 ${type}，只把中心挪到 ${freq} 赫兹`,
      `第 ${band} 段类型保持 ${type} 别动，频点改到 ${freq} 赫兹`,
      `形状别换，第 ${band} 段还是类型 ${type}，中心频率设 ${freq} 赫兹`,
    ]);
    return variant({
      text: `${ctx(sel)}${ask}。`,
      plan: planOk([set(`eq.band${band}.freq`, freq)], '只挪频点，形状没换'),
      stateRef,
      meta: {
        user_goal: `只移动第 ${band} 段中心频率，明确保持类型`,
        symptoms: [],
        available_evidence: ['用户点名段号、目标频点，并显式要求保持类型'],
        constraints: [`第 ${band} 段类型必须保持 ${type}`],
        required_modules: ['七段 EQ'],
        allowed_modules: ['七段 EQ'],
        forbidden_params: [`eq.band${band}.type`, `eq.band${band}.gain`, `eq.band${band}.q`],
        acoustic_limits: [],
        must_preserve: [`eq.band${band}.type`, `eq.band${band}.q`],
        listening_criteria: ['中心频率移动，滤波形状与宽度不变'],
        reason: '用户显式要求保持类型，多写一个 type 就是越界',
        scenario: '配音',
        forbid: ['把"保持类型"当成"设成类型"再写一次', '改动 Q'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// B4 类型切出（含通滤波增益归零）
// ---------------------------------------------------------------------------
const B4 = {
  id: 'B4', name: 'B-类型切出', rows: 200, seed: 20261223,
  slots: { band: [1, 2, 3, 4, 5, 6, 7], to: [0, 1, 2, 3, 4], pad: [0, 1], ctx: CTX_SLOT },
  render(sel, p) {
    const { band, to } = sel;
    const from = band === 1 ? 4 : band === 2 ? 3 : 0;
    if (to === from) return null;
    if (band === 1 && to !== 0) return null;
    if (band === 2 && to !== 0) return null;
    const ask = p.pick([
      `第 ${band} 段换成类型 ${to}，别动频点和 Q`,
      `把第 ${band} 段从类型 ${from} 切到类型 ${to}`,
      `第 ${band} 段类型改成 ${to} 就行`,
    ]);
    return variant({
      text: `${ctx(sel)}${ask}。`,
      plan: planOk([set(`eq.band${band}.type`, to)], `第${CN[band]}段切成${TYPE_ZH[to]}`),
      meta: {
        user_goal: `把第 ${band} 段从类型 ${from} 切到类型 ${to}`,
        symptoms: [],
        available_evidence: ['用户点名段号、原类型与目标类型'],
        constraints: ['不改频点与 Q'],
        required_modules: ['七段 EQ'],
        allowed_modules: ['七段 EQ'],
        forbidden_params: [`eq.band${band}.freq`, `eq.band${band}.q`],
        acoustic_limits: to >= 3 ? ['通滤波没有增益，gain 必须归零'] : [],
        must_preserve: [`eq.band${band}.freq`, `eq.band${band}.q`],
        listening_criteria: [`第 ${band} 段形状按 ${to} 生效`, ...(to >= 3 ? ['该段增益为 0'] : [])],
        reason: '类型切换会连带改变该段的有效增益（通滤波恒 0），这是软件约束不是用户要求',
        scenario: '配音',
        forbid: ['切换类型时顺手改频点或 Q', '切到通滤波后仍保留原增益'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// B5 设计题（同段 ≥2 类字段）
// ---------------------------------------------------------------------------
const DESIGN = [
  {
    id: 'narrow-cut',
    build: (b, f, q, g, p) => ({
      ask: p.pick([
        `我扫过了，${f} 赫兹附近那一小条顶着，第 ${b} 段挪到 ${f} 赫兹、Q 收到 ${q}、增益压到 ${g} 分贝`,
        `${f} 赫兹有个窄点特别顶，第 ${b} 段中心设 ${f} 赫兹，Q 给 ${q}，增益 ${g} 分贝`,
        `第 ${b} 段定位到 ${f} 赫兹，Q 设 ${q}，增益压到 ${g} 分贝，只削这一小条`,
      ]),
      ops: [set(`eq.band${b}.freq`, f), set(`eq.band${b}.q`, q), set(`eq.band${b}.gain`, g)],
      goal: '窄共振：定位频点 + 收窄 Q + 轻削增益',
      preserve: ['eq.band1.type', 'eq.band2.type', 'eq.band3.gain'],
      fields: ['freq', 'q', 'gain'],
      reason: '窄共振必须同时给频点、宽度和衰减量，缺任一项都会波及邻近频段',
    }),
  },
  {
    id: 'high-shelf',
    build: (b, f, q, g, p) => ({
      ask: p.pick([
        `第 ${b} 段换成类型 2，中心给 ${f} 赫兹，增益加到 ${g} 分贝，整片高频多点光泽`,
        `第 ${b} 段用类型 2 做高架，频点 ${f} 赫兹，增益 ${g} 分贝`,
        `想要一片通透，第 ${b} 段类型 2、中心 ${f} 赫兹、增益 ${g} 分贝`,
      ]),
      ops: [set(`eq.band${b}.type`, 2), set(`eq.band${b}.freq`, f), set(`eq.band${b}.gain`, g)],
      goal: '一片高频想亮：复用高架并给频点与增益',
      preserve: ['eq.band3.gain', 'eq.band4.gain'],
      fields: ['type', 'freq', 'gain'],
      reason: '「整片」不是单个窄频段，必须走高架而不是峰值',
    }),
  },
  {
    id: 'low-shelf',
    build: (b, f, q, g, p) => ({
      ask: p.pick([
        `第 ${b} 段设成类型 1，频点 ${f} 赫兹，增益 ${g} 分贝，低区补一点厚度`,
        `第 ${b} 段用类型 1，中心 ${f} 赫兹，增益 ${g} 分贝，让低区结实些`,
        `低区想更厚，第 ${b} 段类型 1、频点 ${f} 赫兹、增益 ${g} 分贝`,
      ]),
      ops: [set(`eq.band${b}.type`, 1), set(`eq.band${b}.freq`, f), set(`eq.band${b}.gain`, g)],
      goal: '低区整体厚度：低架 + 频点 + 增益',
      preserve: ['eq.band6.gain', 'eq.band7.gain'],
      fields: ['type', 'freq', 'gain'],
      reason: '整体厚度是低频段的路子，不是单个峰值的加减',
    }),
  },
  {
    id: 'hpf',
    build: (b, f, q, g, p) => ({
      ask: p.pick([
        `第 ${b} 段用类型 4，截止频率设 ${f} 赫兹，Q 给 ${q}，把低端切干净`,
        `第 ${b} 段类型 4，截止 ${f} 赫兹，Q ${q}，低端不要了`,
        `把第 ${b} 段换成类型 4，频点 ${f} 赫兹，Q 设 ${q}`,
      ]),
      ops: [set(`eq.band${b}.type`, 4), set(`eq.band${b}.freq`, f), set(`eq.band${b}.q`, q)],
      goal: '切掉低端：高通 + 截止频率 + Q',
      preserve: ['eq.band5.gain', 'eq.band6.gain'],
      fields: ['type', 'freq', 'q'],
      reason: '高通是类型切换 + 截止频率 + Q 三件事，缺频点等于没切',
    }),
  },
  {
    id: 'lpf',
    build: (b, f, q, g, p) => ({
      ask: p.pick([
        `第 ${b} 段换成类型 3，截止 ${f} 赫兹，Q 设 ${q}，高端滚下去`,
        `第 ${b} 段类型 3，频点 ${f} 赫兹，Q ${q}，把上面收掉`,
        `用第 ${b} 段做类型 3，截止 ${f} 赫兹，Q ${q}`,
      ]),
      ops: [set(`eq.band${b}.type`, 3), set(`eq.band${b}.freq`, f), set(`eq.band${b}.q`, q)],
      goal: '滚降高端：低通 + 截止频率 + Q',
      preserve: ['eq.band3.gain', 'eq.band4.gain'],
      fields: ['type', 'freq', 'q'],
      reason: '低通同样是三件事联合，且切过去以后增益归零',
    }),
  },
  {
    id: 'move-widen',
    build: (b, f, q, g, p) => ({
      ask: p.pick([
        `第 ${b} 段中心移到 ${f} 赫兹，Q 放宽到 ${q}，宽一点更像整体音色`,
        `第 ${b} 段频点设 ${f} 赫兹，Q 调到 ${q}，别只提一个窄点`,
        `把第 ${b} 段挪到 ${f} 赫兹，宽度给 Q ${q}`,
      ]),
      ops: [set(`eq.band${b}.freq`, f), set(`eq.band${b}.q`, q)],
      goal: '移动中心并放宽 Q（两字段联合）',
      preserve: ['eq.band3.gain', 'eq.band6.gain'],
      fields: ['freq', 'q'],
      reason: '「宽一点」是 Q 的要求，与频点移动是两件必须同时落实的事',
    }),
  },
];

const B5 = {
  id: 'B5', name: 'B-滤波形状设计', rows: 400, seed: 20261224,
  slots: { design: [0, 1, 2, 3, 4, 5], band: PEAK_BANDS, pad: [0, 1, 2], state: ['factory', 'customLow', 'customHigh'], ctx: CTX_SLOT },
  render(sel, p) {
    const spec = DESIGN[sel.design];
    const b = sel.band;
    const f = [1250, 1600, 2000, 2500, 3150, 4000, 5000][(sel.pad + b) % 7];
    const q = [1.2, 1.5, 2, 3, 4][(sel.pad + b) % 5];
    // 三期修正：增益池原先正负混装、与 design 的方向和初态都无关，导致「那一小条特别顶，轻轻削掉」
    // 有 36 条写成正增益（narrow-cut 里 28 条是真提升）。窄削必须保证**端点比初态低**，
    // 架形只要正值。`sel.state` 就是当前状态名，`STATES` 在本文件已引入。
    const depth = [1.5, 2, 2.5][(sel.pad * 2 + b) % 3];
    const g = spec.id === 'narrow-cut'
      ? Math.min(-depth, (STATES[sel.state]?.[`eq.band${b}.gain`] ?? 0) - depth)
      : depth;
    const { ask, ops, goal, preserve, fields, reason } = spec.build(b, f, q, g, p);
    // 族级保护项是"别的段别动"；用户点名的段本身当然要动，先剔掉，避免自相矛盾
    const mustPreserve = preserve.filter((id) => !id.startsWith(`eq.band${b}.`));
    return variant({
      text: `${ctx(sel)}${ask}。`,
      plan: planOk(ops, `第${CN[b]}段形状按你说的改好`),
      stateRef: sel.state,
      meta: {
        user_goal: goal,
        symptoms: [ask],
        available_evidence: ['用户给出了定位证据与目标值'],
        constraints: ['只改被点名的字段'],
        required_modules: ['七段 EQ'],
        allowed_modules: ['七段 EQ'],
        forbidden_params: [],
        acoustic_limits: spec.id === 'hpf' || spec.id === 'lpf' ? ['通滤波没有增益自由度'] : [],
        must_preserve: mustPreserve,
        listening_criteria: ['目标频点响应朝要求方向变化，两侧不应跟着明显变化'],
        reason,
        scenario: '配音',
        forbid: ['只改一个字段就算完成', '把没被点名的段一起改'],
        coverage: [`design:${spec.id}`, `fields:${fields.join('+')}`],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// B6 只动单字段
// ---------------------------------------------------------------------------
const B6 = {
  id: 'B6', name: 'B-只动单字段', rows: 160, seed: 20261225,
  slots: { band: PEAK_BANDS, field: ['freq', 'gain', 'q'], pad: [0, 1, 2], style: ['set', 'offset'], ctx: CTX_SLOT },
  render(sel, p) {
    const b = sel.band;
    const field = sel.field;
    if (sel.style === 'offset' && field === 'freq') return null;
    let plan;
    let ask;
    if (field === 'gain') {
      if (sel.style === 'offset') {
        const d = [2, 3, 4][sel.pad % 3];
        plan = planOk([offset(`eq.band${b}.gain`, d)], `第${CN[b]}段增益加 ${d}`);
        ask = p.pick([`第 ${b} 段增益加 ${d} 分贝`, `把第 ${b} 段增益提高 ${d} 分贝`, `第 ${b} 段再加 ${d} 分贝`]);
      } else {
        const v = [-3, -1.5, 2, 4][sel.pad % 4];
        plan = planOk([set(`eq.band${b}.gain`, v)], `第${CN[b]}段增益设为 ${v}`);
        ask = p.pick([`第 ${b} 段增益设为 ${v} 分贝`, `把第 ${b} 段增益定 ${v} 分贝`, `第 ${b} 段增益改 ${v} 分贝`]);
      }
    } else if (field === 'q') {
      if (sel.style === 'offset') {
        const v = [1, 1.5, 2][sel.pad % 3];
        plan = planOk([offset(`eq.band${b}.q`, v)], `第${CN[b]}段 Q 加 ${v}`);
        ask = p.pick([`第 ${b} 段 Q 加 ${v}`, `把第 ${b} 段 Q 提高 ${v}`, `把第 ${b} 段的 Q 增加 ${v}`]);
      } else {
        const v = [0.5, 1.2, 2.5][sel.pad % 3];
        plan = planOk([set(`eq.band${b}.q`, v)], `第${CN[b]}段 Q 设为 ${v}`);
        ask = p.pick([`第 ${b} 段 Q 设为 ${v}`, `把第 ${b} 段 Q 定到 ${v}`, `第 ${b} 段宽度改成 Q ${v}`]);
      }
    } else {
      const v = [800, 2000, 5000, 10000][sel.pad % 4];
      plan = planOk([set(`eq.band${b}.freq`, v)], `第${CN[b]}段频点设为 ${v}`);
      ask = p.pick([`第 ${b} 段中心频率设为 ${v} 赫兹`, `把第 ${b} 段频点调到 ${v} 赫兹`, `第 ${b} 段频率改 ${v} 赫兹`]);
    }
    return variant({
      text: `${ctx(sel)}${ask}。`,
      plan,
      meta: {
        user_goal: `只动第 ${b} 段的 ${field}`,
        symptoms: [],
        available_evidence: ['用户点名一个字段'],
        constraints: ['只改这一个字段'],
        required_modules: ['七段 EQ'],
        allowed_modules: ['七段 EQ'],
        forbidden_params: [`eq.band${b}.type`],
        acoustic_limits: [],
        must_preserve: ['eq.band1.type', 'eq.band2.type'],
        listening_criteria: [`只有第 ${b} 段的 ${field} 变化`],
        reason: '单字段题用来守住"少写"：多写任何一个同段字段都算错',
        scenario: '配音',
        forbid: ['顺手把同段其它字段也写一遍', '额外改动别的段'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// B7 通滤波无有效增益 + 越界边界
// ---------------------------------------------------------------------------
/**
 * B7 的越界与无自由度反例。
 *
 * `asks` 里每条说法自带目标值：标签必须用**用户说的那个越界值**，让执行器去夹紧。
 * 反过来"用户说 40、标签写 32"既会被数字接地挡下，也会把"越界→夹紧"这件事从数据里抹掉。
 */
const BOUNDARY = [
  { id: 'hpf-gain', band: 1, asks: [['第 1 段高通给点增益', null], ['高通那段加 2 分贝试试', null], ['第 1 段的增益能加 2 分贝吗', null]], plan: () => planClarify('高通没有增益，改截止频率吗'), goal: '要求给高通加增益（设备没有这个自由度）', limits: ['低通/高通是 Butterworth 型，gain 恒为 0'], reason: '通滤波没有增益，必须追问而不是写一个 0 或猜一个频点' },
  { id: 'lpf-gain', band: 2, asks: [['低通那段减 2 分贝', null], ['第 2 段增益压 3 分贝', null], ['低通给负 2 分贝把高端压下去', null]], plan: () => planClarify('低通没有增益，改截止频率吗'), goal: '要求给低通加减益（设备没有这个自由度）', limits: ['低通增益恒为 0，只能改截止频率与 Q'], reason: '同理：不是参数越界，而是拓扑上不存在该自由度' },
  { id: 'freq-min', band: 4, param: 'eq.band4.freq', asks: [['第 4 段频点设到 10 赫兹', 10], ['把第 4 段中心拉到 5 赫兹', 5], ['第 4 段中心频率 1 赫兹', 1]], goal: '目标频点低于设备下限 20 Hz', limits: ['freq 下限 20 Hz，写入会夹紧到 20'], reason: '越界值应夹紧并在播报里说明，而不是静默写成原值' },
  { id: 'freq-max', band: 7, param: 'eq.band7.freq', asks: [['第 7 段频点设到 30000 赫兹', 30000], ['把第 7 段中心拉到 25000 赫兹', 25000], ['第 7 段频点 40000 赫兹', 40000]], goal: '目标频点高于设备上限 20 kHz', limits: ['freq 上限 20000 Hz'], reason: '越界值夹紧到 20000 并在播报里说明' },
  { id: 'q-min', band: 4, param: 'eq.band4.q', asks: [['第 4 段 Q 设到 0.05', 0.05], ['把第 4 段 Q 调成 0.02', 0.02], ['第 4 段 Q 给 0.01', 0.01]], goal: 'Q 低于设备下限 0.1', limits: ['Q 下限 0.1'], reason: 'Q 越界夹紧到 0.1' },
  { id: 'q-max', band: 5, param: 'eq.band5.q', asks: [['第 5 段 Q 设到 20', 20], ['把第 5 段 Q 调到 15', 15], ['第 5 段 Q 给 30', 30]], goal: 'Q 高于设备上限 12', limits: ['Q 上限 12'], reason: 'Q 越界夹紧到 12' },
  { id: 'gain-min', band: 3, param: 'eq.band3.gain', asks: [['第 3 段增益压到 -40 分贝', -40], ['把第 3 段增益设 -50 分贝', -50], ['第 3 段减到 -45 分贝', -45]], goal: '增益低于设备下限 −32 dB', limits: ['gain 范围 −32..12 dB'], reason: '增益越界夹紧到 −32' },
  { id: 'gain-max', band: 6, param: 'eq.band6.gain', asks: [['第 6 段增益加到 20 分贝', 20], ['把第 6 段增益设 15 分贝', 15], ['第 6 段增益 18 分贝', 18]], goal: '增益高于设备上限 12 dB', limits: ['gain 上限 12 dB'], reason: '增益越界夹紧到 12' },
];

const B7 = {
  id: 'B7', name: 'B-通滤波与边界反例', rows: 160, seed: 20261226,
  slots: { kind: BOUNDARY.map((b) => b.id), pad: [0, 1, 2], ctx: CTX_SLOT },
  render(sel, p) {
    const spec = BOUNDARY.find((b) => b.id === sel.kind);
    const [askText, value] = p.pick(spec.asks);
    const text = `${ctx(sel)}${askText}。`;
    const plan = spec.param
      ? planOk([set(spec.param, value)], '越界值已按设备范围处理')
      : spec.plan();
    return variant({
      text,
      plan,
      meta: {
        user_goal: spec.goal,
        symptoms: [],
        available_evidence: ['用户点名段号与目标值'],
        constraints: [],
        required_modules: plan.status === 'ok' ? ['七段 EQ'] : [],
        allowed_modules: ['七段 EQ'],
        forbidden_params: ['eq.band1.freq', 'eq.band2.freq'],
        acoustic_limits: spec.limits,
        must_preserve: [],
        listening_criteria: ['越界值应被夹紧并说明；无自由度时应追问'],
        reason: spec.reason,
        scenario: '配音',
        forbid: ['为了"有写入"把越界值硬塞进去', '给通滤波编一个增益'],
        coverage: [`boundary:${spec.id}`],
      },
    });
  },
};

export const B_FAMILIES = [B1, B2, B3, B4, B5, B6, B7];

// ---------------------------------------------------------------------------
// B8 四字段联合绝对编辑（一句话四个 set，任务书 §1 断点 2 的正例形态）
// ---------------------------------------------------------------------------
const B8 = {
  id: 'B8', name: 'B-四字段联合编辑', rows: 160, seed: 20261227,
  slots: { band: PEAK_BANDS, pad: [0, 1, 2, 3], ctx: CTX_SLOT },
  render(sel, p) {
    const b = sel.band;
    const type = [0, 1, 2][sel.pad % 3];
    const freq = [800, 1200, 2000, 3200][sel.pad % 4];
    const q = [0.9, 1.2, 1.5, 2.5][sel.pad % 4];
    const gain = [1.5, 2, -1.5, -2][sel.pad % 4];
    const ask = p.pick([
      `第 ${b} 段类型设为 ${type}，频点改成 ${freq} 赫兹，Q 设为 ${q}，增益加到 ${gain} 分贝`,
      `第 ${b} 段这四项一起改：类型 ${type}、频点 ${freq} 赫兹、Q ${q}、增益 ${gain} 分贝`,
      `把第 ${b} 段类型设 ${type}，中心频率 ${freq} 赫兹，Q 定 ${q}，增益 ${gain} 分贝`,
    ]);
    const ops = [
      set(`eq.band${b}.type`, type),
      set(`eq.band${b}.freq`, freq),
      set(`eq.band${b}.q`, q),
      set(`eq.band${b}.gain`, gain),
    ];
    return variant({
      text: `${ctx(sel)}${ask}。`,
      plan: planOk(ops, `第${CN[b]}段四项都按你说的设好`),
      meta: {
        user_goal: `一句话点名第 ${b} 段的四个字段，要求全部落实`,
        symptoms: [],
        available_evidence: ['用户给出了四个绝对目标值'],
        constraints: ['四个值都要落实，且都不要被追问'],
        required_modules: ['七段 EQ'],
        allowed_modules: ['七段 EQ'],
        forbidden_params: [],
        acoustic_limits: type >= 3 ? ['切到通滤波后增益按软件约束归零'] : [],
        must_preserve: [],
        listening_criteria: [`第 ${b} 段四项按点名值生效`],
        reason: '这是"一句话四个绝对目标"的标准形态：不能因为数字多就追问，四个 set 要一次写全',
        scenario: '配音',
        forbid: ['因为一句话里数字多就追问', '只写其中一两项', '把段号当成类型值'],
        coverage: ['four-fields:type+freq+q+gain'],
      },
    });
  },
};

export function buildB(split, seenTexts, globalTexts) {
  return buildFamilies([...B_FAMILIES, B8], split, seenTexts, globalTexts);
}