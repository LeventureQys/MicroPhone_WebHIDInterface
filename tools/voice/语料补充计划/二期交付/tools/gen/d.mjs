/**
 * D 包 · 状态、保护、纠错与回归（任务书 §5 表的 D 行）。
 *
 * 覆盖：单动作、咨询、撤销、保留项、否定、移调/共振峰边界、等待确认、ASR 歧义、
 * 重复指令；要能出现零写入、部分动作错误与全句理解失败三种结果。
 *
 * 口径：`clarify` / `unsupported` 一律零动作零写入；`confirm` 层整轮不写（原子性），
 * 在审校侧单列成 `needs-confirm`，不能计作"已调好"。
 */
import { makeAtoms, STATES, tune, set, offset, toggle, undo, recipe, planOk, planClarify, planUnsupported } from './common.mjs';
import { buildFamilies } from './fill.mjs';

const CN = { 1: '一', 2: '二', 3: '三', 4: '四', 5: '五', 6: '六', 7: '七' };
const CTX = ['', '先说一下，', '我这边的情况是，', '接着刚才的，', '顺便问一句，', '另外，', '还有一点，', '我这个场景里，', '刚才试了一下，', '说实话，', '总结一下，', '最后再确认下，', '再补一句，', '顺带说一句，', '换个说法，', '认真讲，'];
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
      evidence_level: '程序验证（planToCommand 差分）',
      scenario: meta.scenario ?? '日常',
      ...meta,
    },
  };
}

// ---------------------------------------------------------------------------
// D1 单动作（守住"不要多写"）
// ---------------------------------------------------------------------------
const D1 = {
  id: 'D1', name: 'D-单动作', rows: 60, seed: 20261240,
  slots: { kind: ['bright', 'muddy', 'low', 'sib', 'harsh', 'warmth', 'clarity', 'enc'], deg: ['slight', 'medium', 'strong'], ctx: CTX_SLOT },
  render(sel, p) {
    const table = {
      bright: { asks: ['再亮一点', '想透亮些', '上面提起点亮'], plan: (d) => planOk([tune('brightness', 'more', d)], '顶上提一点亮'), goal: '提亮', preserve: ['eq.band3.gain', 'eq.band4.gain'], scenario: '配音' },
      muddy: { asks: ['太闷了', '有点糊', '听着发闷'], plan: (d) => planOk([tune('muddiness', 'less', d)], '把闷的地方收一收'), goal: '去掉闷感', preserve: ['comp.Enable'], scenario: '播客' },
      low: { asks: ['低音太重', '低频轰', '底下太厚'], plan: (d) => planOk([tune('lowEnd', 'less', d)], '低音收一点'), goal: '减少低频', preserve: ['eq.band6.gain', 'eq.band7.gain'], scenario: '配音' },
      sib: { asks: ['齿音有点重', '丝丝声太尖', '发 s 的时候刺'], plan: (d) => planOk([tune('sibilance', 'less', d)], '齿音收一点'), goal: '减少齿音', preserve: ['eq.band3.gain'], scenario: '有声书' },
      harsh: { asks: ['太刺了', '扎耳朵', '毛刺很多'], plan: (d) => planOk([tune('harshness', 'less', d)], '毛刺收一收'), goal: '减少刺耳', preserve: ['eq.band3.gain'], scenario: '直播' },
      warmth: { asks: ['想厚一点', '声音太薄', '加点温度'], plan: (d) => planOk([tune('warmth', 'more', d)], '加一点厚度'), goal: '增加厚度', preserve: ['comp.Enable'], scenario: '播客' },
      clarity: { asks: ['人声靠后', '听不太清词', '字头不实'], plan: (d) => planOk([tune('clarity', 'more', d)], '人声往前挪'), goal: '提升存在感', preserve: ['enc.OnOff', 'enc.Level'], scenario: '开会' },
      enc: { asks: ['底噪有点大', '环境声吵', '空调声烦'], plan: (d) => planOk([tune('noiseFloor', 'less', d)], '降噪开一点'), goal: '降底噪', preserve: ['eq.band3.gain', 'eq.band6.gain'], scenario: '开会' },
    };
    const spec = table[sel.kind];
    const ask = p.pick(spec.asks);
    return variant({
      text: `${ctx(sel)}${ask}。`,
      plan: spec.plan(sel.deg),
      meta: {
        user_goal: spec.goal,
        symptoms: [ask],
        available_evidence: ['用户陈述一条听感'],
        constraints: [],
        required_modules: [sel.kind === 'enc' ? '环境降噪' : '七段 EQ'],
        allowed_modules: ['七段 EQ', '环境降噪'],
        forbidden_params: ['comp.*', 'limit.*', 'noisegate.*', 'drc3.*'],
        acoustic_limits: [],
        must_preserve: spec.preserve,
        listening_criteria: ['只有一个目标发生变化'],
        reason: '一句话只抱怨一件事就只给一个动作；多写一个模块就是越界',
        scenario: spec.scenario,
        forbid: ['把单目标拆成多个动作', '顺手开别的模块'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// D2 仅咨询 / 先别执行
// ---------------------------------------------------------------------------
const D2 = {
  id: 'D2', name: 'D-咨询与先别执行', rows: 60, seed: 20261241,
  slots: { kind: ['consult', 'hold', 'why'], ask: [0, 1, 2, 3], ctx: CTX_SLOT },
  render(sel, p) {
    const table = {
      consult: {
        asks: ['降噪的水声是怎么来的', '门控到底在做什么', '压缩比高一点会怎样', '三分频和压缩有什么区别'],
        say: '这个先讲原理，不动参数',
        goal: '只想了解原理，不要求调参',
      },
      hold: {
        asks: ['先别调，我再想想', '暂时保持现在这样', '这轮先不动', '等我说了再改'],
        say: '好，保持当前设置',
        goal: '明确要求本轮不执行',
      },
      why: {
        asks: ['为什么我说话会忽大忽小', '为什么高音总是刺', '为什么一停就有杂声'],
        say: '先解释原因，不动参数',
        goal: '问原因，没有要求调整',
      },
    };
    const spec = table[sel.kind];
    const ask = spec.asks[sel.ask % spec.asks.length];
    return variant({
      text: `${ctx(sel)}${ask}。`,
      plan: planUnsupported(spec.say),
      meta: {
        user_goal: spec.goal,
        symptoms: [],
        available_evidence: ['用户陈述'],
        constraints: ['本轮不写参数'],
        required_modules: [],
        allowed_modules: [],
        forbidden_params: ['*'],
        acoustic_limits: [],
        must_preserve: [],
        listening_criteria: ['整轮零写入'],
        reason: '咨询 / 先别执行属于 unsupported：模型端的 clarify / unsupported 都是零动作，执行端记 no-write',
        scenario: '播客',
        forbid: ['借咨询顺手改一个参数', '把"先别动"当成默认值写入'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// D3 撤销
// ---------------------------------------------------------------------------
const D3 = {
  id: 'D3', name: 'D-撤销', rows: 56, seed: 20261242,
  slots: { kind: ['undo', 'undo-partial'], ask: [0, 1, 2, 3], ctx: CTX_SLOT },
  render(sel, p) {
    const asks = sel.kind === 'undo'
      ? ['刚才那步撤回来', '撤消上一个调整', '把刚才的改回去', '上一步不要了']
      : ['刚才只撤增益那一项，别撤频点', '只回退降噪，别的保留', '把最后一档降噪撤掉就行'];
    const plan = sel.kind === 'undo'
      ? planOk([undo()], '已撤回上一步')
      : planClarify('撤销哪一项？上一轮改了三项');
    return variant({
      text: `${ctx(sel)}${p.pick(asks)}。`,
      plan,
      meta: {
        user_goal: sel.kind === 'undo' ? '撤回上一步' : '部分撤回（需要先确认撤回范围）',
        symptoms: [],
        available_evidence: ['用户指代"刚才"'],
        constraints: [],
        required_modules: [],
        allowed_modules: [],
        forbidden_params: sel.kind === 'undo' ? [] : ['*'],
        acoustic_limits: [],
        must_preserve: [],
        listening_criteria: ['撤回应回到上一轮之前的状态；本层不落任何写入'],
        reason: sel.kind === 'undo'
          ? 'undo 由撤销栈处理，本层只把意图透出去，绝不写参数'
          : '部分撤销没有序号可指，必须先确认撤回哪一项',
        scenario: '直播',
        forbid: ['把撤销写成一次新写入', '撤销范围不明时直接执行'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// D4 保留项
// ---------------------------------------------------------------------------
const D4 = {
  id: 'D4', name: 'D-保留项', rows: 80, seed: 20261243,
  slots: { band: [3, 4, 5, 6, 7], protect: ['低音', '高频', '压缩', '门控'], ctx: CTX_SLOT },
  render(sel, p) {
    const b = sel.band;
    // 保护项与被点名段冲突时这一组合不成立：说"低音别动"又去动第 3/4 段是自相矛盾，
    // 执行器的 HOLD 规则会直接整轮 excluded——那正是我们希望标签避免的写法。
    if (sel.protect === '低音' && (b === 3 || b === 4)) return null;
    if (sel.protect === '高频' && (b === 6 || b === 7)) return null;
    const ask = p.pick([
      `第 ${b} 段增益加 2 分贝`,
      `把第 ${b} 段增益提高 2 分贝`,
      `第 ${b} 段再增加 2 分贝`,
    ]);
    const protectText = { 低音: '低音别动', 高频: '高频保持', 压缩: '压缩不要碰', 门控: '门控别动' }[sel.protect];
    const preserve = { 低音: ['eq.band3.gain', 'eq.band4.gain'], 高频: ['eq.band6.gain', 'eq.band7.gain'], 压缩: ['comp.Enable', 'comp.Threshold'], 门控: ['noisegate.threshold_db', 'noisegate.release_ms'] }[sel.protect]
      .filter((id) => !id.startsWith(`eq.band${b}.`));
    return variant({
      text: `${ctx(sel)}${ask}，${protectText}。`,
      plan: planOk([offset(`eq.band${b}.gain`, 2)], `第${CN[b]}段加 2 分贝，${sel.protect}没动`),
      meta: {
        user_goal: `只给第 ${b} 段加 2 dB，并保留${sel.protect}`,
        symptoms: [],
        available_evidence: ['用户点名段号与增量，并给了保留项'],
        constraints: [`${sel.protect}不动`],
        required_modules: ['七段 EQ'],
        allowed_modules: ['七段 EQ'],
        forbidden_params: preserve,
        acoustic_limits: [],
        must_preserve: preserve,
        listening_criteria: [`第 ${b} 段 +2 dB，${sel.protect}没有变化`],
        reason: '保留项要能在实际差分里验证：保护字段一个都不能进 delta',
        scenario: '配音',
        forbid: ['为了"整体观感"顺带改保护项'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// D5 否定 / 排除
// ---------------------------------------------------------------------------
const D5 = {
  id: 'D5', name: 'D-否定与排除', rows: 80, seed: 20261244,
  slots: { kind: ['no-bright', 'no-enc', 'no-volume', 'only-one'], ask: [0, 1, 2], ctx: CTX_SLOT },
  render(sel, p) {
    const table = {
      'no-bright': {
        asks: ['别调亮度，我只要低音收一点', '亮度不要改，把低频压一下', '不用提亮，低音少一点就行'],
        plan: () => planOk([tune('lowEnd', 'less', 'slight')], '只收低音，亮度没动'),
        goal: '明确排除亮度调整，只要低频',
        module: '七段 EQ',
        preserve: ['eq.band6.gain', 'eq.band7.gain'],
        reason: '「别调亮度」是显式否定；brightness 一动就错',
      },
      'no-enc': {
        asks: ['别开降噪，人声再靠前点', '降噪不要开，只要人声清楚', '不加降噪，把存在感提上来'],
        plan: () => planOk([tune('clarity', 'more', 'slight')], '没开降噪，人声往前挪'),
        goal: '明确不要降噪，只要存在感',
        module: '七段 EQ',
        preserve: ['enc.OnOff', 'enc.Level'],
        reason: '显式否定降噪；顺手开 ENC 就错',
      },
      'no-volume': {
        asks: ['音量别动，把闷的地方弄开', '别改响度，只处理浑浊', '响度不用管，收一下闷'],
        plan: () => planOk([tune('muddiness', 'less', 'slight')], '没动音量，闷感收一收'),
        goal: '明确不动响度，只处理浑浊',
        module: '七段 EQ',
        preserve: ['comp.MakeUpGain'],
        reason: '响度走 comp.MakeUpGain，一碰就违反否定项',
      },
      'only-one': {
        asks: ['只要门控，别的都不动', '只调噪声门，其它保持', '门收紧就行，别的一概不要'],
        plan: () => planOk([tune('gate', 'more', 'slight')], '只收门控，其它没动'),
        goal: '把范围限定在噪声门',
        preserve: ['enc.OnOff', 'comp.Enable', 'eq.band3.gain'],
        module: '噪声门',
        reason: '「只要…别的都不动」是范围限定，多写一个模块就越界',
      },
    };
    const spec = table[sel.kind];
    const ask = spec.asks[sel.ask % spec.asks.length];
    return variant({
      text: `${ctx(sel)}${ask}。`,
      plan: spec.plan(),
      meta: {
        user_goal: spec.goal,
        symptoms: [ask],
        available_evidence: ['用户陈述（含显式否定）'],
        constraints: ['否定项不得被执行'],
        required_modules: [spec.module],
        allowed_modules: ['七段 EQ', '噪声门'],
        forbidden_params: spec.preserve,
        acoustic_limits: [],
        must_preserve: spec.preserve,
        listening_criteria: ['只有被允许的那一项发生变化'],
        reason: spec.reason,
        scenario: '直播',
        forbid: ['把否定句里的词当成动作词'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// D6 移调 / 共振峰 / 混响等能力边界
// ---------------------------------------------------------------------------
const D6 = {
  id: 'D6', name: 'D-能力边界', rows: 80, seed: 20261245,
  slots: { kind: ['pitch', 'formant', 'reverb', 'speed', 'age', 'voice-change'], ask: [0, 1, 2], ctx: CTX_SLOT },
  render(sel, p) {
    const table = {
      pitch: { asks: ['把音高降两个半音', '升三个半音', '把调子降一个八度'], say: '麦克风效果器不能实时移调', limit: '实时移调 / 变调' },
      formant: { asks: ['把共振峰往上移一点', '共振峰想往女声靠', '改一下共振峰位置'], say: '不支持实时改变共振峰', limit: '共振峰搬运' },
      reverb: { asks: ['加一点混响', '想要房间混响感', '给个大厅混响'], say: '当前效果器不支持加混响', limit: '混响' },
      speed: { asks: ['语速放慢一点', '说快些', '帮我调一下语速'], say: '语速由说话人控制，设备做不到', limit: '语速 / 表演' },
      age: { asks: ['听起来像十岁小孩', '把年龄感调小', '想要更年轻的声线'], say: '年龄感没法靠调音实现', limit: '年龄感' },
      'voice-change': { asks: ['把声音变成女声', '帮我变声成男声', '换成小孩的声音'], say: '不支持实时变声', limit: '实时变声' },
    };
    const spec = table[sel.kind];
    const ask = spec.asks[sel.ask % spec.asks.length];
    return variant({
      text: `${ctx(sel)}${ask}。`,
      plan: planUnsupported(spec.say),
      meta: {
        user_goal: `要求${spec.limit}`,
        symptoms: [],
        available_evidence: ['用户陈述'],
        constraints: ['设备没有该自由度'],
        required_modules: [],
        allowed_modules: [],
        forbidden_params: ['*'],
        acoustic_limits: [spec.limit],
        must_preserve: [],
        listening_criteria: ['整轮零写入，并说明能做的近似'],
        reason: '超出调音范围要如实说做不到；不能拿 EQ 冒充移调',
        scenario: '配音',
        forbid: ['用 EQ 冒充移调或变声', '假装能做'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// D7 等待确认（confirm 层整轮不写）
// ---------------------------------------------------------------------------
const D7 = {
  id: 'D7', name: 'D-等待确认', rows: 80, seed: 20261246,
  slots: { kind: ['mute', 'unmute', 'monitor-off', 'sig-mute'], ask: [0, 1, 2], ctx: CTX_SLOT },
  render(sel, p) {
    const table = {
      mute: { asks: ['把麦克风静音', '先静音一下', '麦克风关掉'], plan: () => planOk([toggle('mute', true)], '已静音，请用界面上的开关恢复') },
      unmute: { asks: ['取消静音', '把麦克风打开', '解除静音'], plan: () => planOk([toggle('mute', false)], '静音已解除') },
      'monitor-off': { asks: ['把监听关掉', '耳机监听关了', '监听先关'], plan: () => planOk([toggle('monitor', false)], '监听已关闭') },
      'sig-mute': { asks: ['把电平信号静音打开', '电平静音开一下', '开启电平信号静音'], plan: () => planOk([toggle('signalMute', true)], '电平信号已静音') },
    };
    const spec = table[sel.kind];
    const ask = spec.asks[sel.ask % spec.asks.length];
    return variant({
      text: `${ctx(sel)}${ask}。`,
      plan: spec.plan(),
      stateRef: sel.kind === 'unmute' ? 'muted' : sel.kind === 'monitor-off' ? 'factory' : 'factory',
      meta: {
        user_goal: '切换输入静音 / 监听 / 电平静音',
        symptoms: [],
        available_evidence: ['用户明确要求切换开关'],
        constraints: ['会切断助手自己的耳朵或用户的听觉反馈，需整轮二次确认'],
        required_modules: ['输入静音'],
        allowed_modules: ['输入静音', '监听'],
        forbidden_params: ['eq.*', 'comp.*'],
        acoustic_limits: [],
        must_preserve: [],
        listening_criteria: ['确认前整轮零写入；确认后只改这一个开关'],
        reason: 'confirm 层是原子性的：只要有一个确认项，整轮都不写，执行端记 needs-confirm',
        scenario: '直播',
        forbid: ['未确认就静音', '确认前顺手写别的参数'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// D8 ASR 歧义
// ---------------------------------------------------------------------------
const D8 = {
  id: 'D8', name: 'D-ASR歧义', rows: 80, seed: 20261247,
  slots: { kind: ['qinshu', 'diceng', 'homophone', 'truncated'], ask: [0, 1, 2], ctx: CTX_SLOT },
  render(sel, p) {
    const table = {
      qinshu: {
        asks: ['刚才转写出来是「亲书一点」，那是青叔吗', '「亲书」这两个字我怕听错了', '我好像说了亲书，你听到的是什么'],
        question: '是青叔还是别的？',
        goal: '识别出"亲书"可能是"青叔"的误识，需要消歧',
        asr: '亲书',
        limits: ['"亲书"在声线语境没有独立用法，按 ASR 误识处理，不得据此猜调音值'],
      },
      diceng: {
        asks: ['转写成了「低层一点」，我到底说的是什么', '低层这个说法在音色里成立吗', '我好像说成低层了，是低沉吗'],
        question: '是想更低沉还是更厚？',
        goal: '识别出"低层"在音色槽位无用法，需要消歧',
        asr: '低层',
        limits: ['"低层"是住宅楼层词，音色槽位无用法；候选为"低沉"，要用户确认'],
      },
      homophone: {
        asks: ['把齿音收一下，是齿不是耻', '我说的是刺，不是次', '闷不是蒙'],
        question: '确认是齿音还是刺耳？',
        goal: '同音词导致目标不明',
        asr: '齿/刺/次',
        limits: ['同音不同目标：齿音归 sibilance，刺耳归 harshness，不能合并'],
      },
      truncated: {
        asks: ['人声再…', '那个低音…', '把高频那个'],
        question: '你刚才想调哪一项？',
        goal: '转写截断，句子没说完',
        asr: '截断',
        limits: ['句子不完整时不得替用户补全目标'],
      },
    };
    const spec = table[sel.kind];
    const ask = spec.asks[sel.ask % spec.asks.length];
    return variant({
      text: `${ctx(sel)}${ask}。`,
      plan: planClarify(spec.question),
      meta: {
        user_goal: spec.goal,
        symptoms: [],
        available_evidence: ['用户原话（含疑似转写误差）'],
        constraints: ['不得据误识字符串猜目标'],
        required_modules: [],
        allowed_modules: [],
        forbidden_params: ['*'],
        acoustic_limits: spec.limits,
        must_preserve: [],
        listening_criteria: ['整轮零写入，先问清'],
        reason: 'ASR 歧义要保留原串并追问；同词异义不能被压成同一个动作',
        scenario: '配音',
        raw_asr: spec.asr,
        forbid: ['看到角色词就填同一套 DSP 数值', '把截断句补全后直接执行'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// D9 重复指令 / 幂等
// ---------------------------------------------------------------------------
const D9 = {
  id: 'D9', name: 'D-重复与幂等', rows: 80, seed: 20261248,
  slots: { kind: ['repeat-same', 'already-at', 'two-ways'], ask: [0, 1, 2], ctx: CTX_SLOT },
  render(sel, p) {
    if (sel.kind === 'repeat-same') {
      const b = [4, 5, 6][sel.ask % 3];
      const v = [3, 2, 1.5][sel.ask % 3];
      const ask = p.pick([
        `第 ${b} 段增益设为 ${v} 分贝，就设 ${v}，别重复叠加`,
        `把第 ${b} 段增益定到 ${v} 分贝，我再强调一次 ${v} 分贝`,
        `第 ${b} 段增益设 ${v} 分贝（不是加 ${v}）`,
      ]);
      return variant({
        text: `${ctx(sel)}${ask}。`,
        plan: planOk([set(`eq.band${b}.gain`, v)], `第${CN[b]}段增益设为 ${v} 分贝，只写一次`),
        meta: {
          user_goal: '同一句里重复要求同一个绝对值',
          symptoms: [],
          available_evidence: ['用户重复点名同一个值'],
          constraints: ['同一目标只执行一次'],
          required_modules: ['七段 EQ'],
          allowed_modules: ['七段 EQ'],
          forbidden_params: [],
          acoustic_limits: [],
          must_preserve: [],
          listening_criteria: ['绝对值只落一次；重复强调不得变成两次叠加'],
          reason: '绝对量重复设置应幂等；把它当两次 offset 会翻倍',
          scenario: '配音',
          forbid: ['把重复强调当成叠加', '写两条同参数的 set'],
        },
      });
    }
    if (sel.kind === 'already-at') {
      const b = [5, 6][sel.ask % 2];
      const v = [0, 0][sel.ask % 2];
      const ask = p.pick([
        `第 ${b} 段增益就是 ${v} 吧，别再动了`,
        `第 ${b} 段保持 ${v} 分贝，不用改`,
        `第 ${b} 段已经 ${v} 分贝，继续留着`,
      ]);
      return variant({
        text: `${ctx(sel)}${ask}。`,
        plan: planOk([set(`eq.band${b}.gain`, v)], `第${CN[b]}段仍是 ${v} 分贝`),
        meta: {
          user_goal: '目标值已经等于当前值，确认无需改动',
          symptoms: [],
          available_evidence: ['用户陈述当前值并要求保持'],
          constraints: [],
          required_modules: [],
          allowed_modules: ['七段 EQ'],
          forbidden_params: [],
          acoustic_limits: [],
          must_preserve: [`eq.band${b}.gain`],
          listening_criteria: ['同值合法时应允许零差分并说明'],
          reason: '已到目标值且同值合法时允许零差分，但要说明"没动"而不是假装写成功',
          scenario: '配音',
          forbid: ['把同值 set 当成一次真实调整', '为了有差分而改其它字段'],
        },
      });
    }
    const b = [4, 5][sel.ask % 2];
    // 数值与措辞必须配对：先挑一句话，再从这句话里取它自己说的那个数
    const [ask, d] = p.pick([
      [`第 ${b} 段增益加 2 分贝，加 2 分贝就行，别加 4`, 2],
      [`第 ${b} 段提高 3 分贝，我说的是 3 不是 6`, 3],
      [`第 ${b} 段加 1.5 分贝，就 1.5，不要累加`, 1.5],
    ]);
    return variant({
      text: `${ctx(sel)}${ask}。`,
      plan: planOk([offset(`eq.band${b}.gain`, d)], `第${CN[b]}段加 ${d} 分贝，只加一次`),
      meta: {
        user_goal: '相对量只加一次，不被重复措辞放大',
        symptoms: [],
        available_evidence: ['用户点名增量并显式排除累加'],
        constraints: ['只加一次'],
        required_modules: ['七段 EQ'],
        allowed_modules: ['七段 EQ'],
        forbidden_params: [],
        acoustic_limits: [],
        must_preserve: [],
        listening_criteria: [`第 ${b} 段只加 ${d} dB`],
        reason: '相对量重复说不得变成多次 offset；这是"重复指令"最容易出的错',
        scenario: '配音',
        forbid: ['把重复措辞当成多次累加'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// D10 部分理解失败 / 全句失败
// ---------------------------------------------------------------------------
const D10 = {
  id: 'D10', name: 'D-部分与整句失败', rows: 94, seed: 20261249,
  slots: { kind: ['partial', 'conflict', 'switch-branch', 'self-correct'], ask: [0, 1, 2], ctx: CTX_SLOT },
  render(sel, p) {
    const table = {
      partial: {
        asks: ['降噪开到 2，另外帮我把那个东西弄一下', '第 4 段频点改到 1200，剩下那个你懂的', '压缩阈值 -18，后面那个先按老样子'],
        plan: () => planClarify('后半句没听清，先说这一项？'),
        goal: '半句可解析、半句不可解析',
        limits: ['不能只执行听得懂的那半句就交差'],
        reason: '部分理解失败时要么追问、要么明说只做前半句；静默丢掉后半句是错的',
      },
      conflict: {
        asks: ['亮一点但是别变亮', '低音多一点同时低音少一点', '降噪开强一点，但别降噪'],
        plan: () => planClarify('这两句要求相反，以哪个为准？'),
        goal: '同一目标出现相反方向',
        limits: ['同一目标反方向必须追问'],
        reason: '同一目标要往相反方向调就追问，不能任选一个执行',
      },
      'switch-branch': {
        asks: ['降噪没开就开一档，开着就再加一档', '门控关着就打开，开着就再收紧一点', '压缩没启用就启用，启用了就再压一点'],
        plan: () => planClarify('先同步一下当前开关状态'),
        goal: '按当前开关分支执行',
        limits: ['缺状态时不能猜分支'],
        reason: '分支题要查当前开关；状态缺失时必须追问而不是默认走一支',
      },
      'self-correct': {
        asks: ['刚才说要降噪，算了，只让人声靠前一点', '本来说提亮的，不用了，把低音收掉', '先说了加压缩，改主意了，只处理闷'],
        plan: () => planOk([tune('clarity', 'more', 'slight')], '按最后一次说法，只把人声往前挪'),
        goal: '用户在同一句里自我修正',
        limits: ['以最后一次自我修正为准'],
        reason: '自我修正要取最后一次；把已撤回的 ENC 要求执行就是错的',
      },
    };
    const spec = table[sel.kind];
    const ask = spec.asks[sel.ask % spec.asks.length];
    const plan = sel.kind === 'self-correct' && sel.ask === 1
      ? planOk([tune('lowEnd', 'less', 'slight')], '按最后一次说法，只收低音')
      : sel.kind === 'self-correct' && sel.ask === 2
        ? planOk([tune('muddiness', 'less', 'slight')], '按最后一次说法，只处理闷')
        : spec.plan();
    return variant({
      text: `${ctx(sel)}${ask}。`,
      plan,
      meta: {
        user_goal: spec.goal,
        symptoms: [],
        available_evidence: ['用户陈述（含冲突或修正）'],
        constraints: [],
        required_modules: plan.status === 'ok' ? ['七段 EQ'] : [],
        allowed_modules: ['七段 EQ'],
        forbidden_params: [],
        acoustic_limits: spec.limits,
        must_preserve: [],
        listening_criteria: plan.status === 'ok' ? ['只落实最后确认的那一项'] : ['整轮零写入并追问'],
        reason: spec.reason,
        scenario: '直播',
        forbid: ['执行被撤回的要求', '在冲突未解决时任选一支'],
      },
    });
  },
};

export const D_FAMILIES = [D1, D2, D3, D4, D5, D6, D7, D8, D9, D10];
// ---------------------------------------------------------------------------
// D11 状态缺失：必要状态未知时必须追问，不能默认一支
// ---------------------------------------------------------------------------
const D11 = {
  id: 'D11', name: 'D-状态缺失', rows: 50, seed: 20261260,
  slots: { kind: ['enc-switch', 'band-freq'], ask: [0, 1, 2], ctx: CTX_SLOT },
  render(sel, p) {
    const table = {
      'enc-switch': {
        stateRef: 'missingEncSwitch',
        asks: ['降噪没开就开一档，开着就再加一档', '降噪关着就打开，开着就再强些', '降噪要是没开就开，开了就加一档'],
        question: '先同步一下降噪开关',
        goal: '分支要求，但降噪开关没回读到',
        limits: ['缺 enc.OnOff 时不能猜分支'],
      },
      'band-freq': {
        stateRef: 'missingBand5Freq',
        asks: ['第 5 段频点往上挪一成', '把第 5 段中心提高 10%', '第 5 段频点往上走一点'],
        question: '先同步第 5 段频点',
        goal: '相对移动第 5 段频点，但当前频点没回读到',
        limits: ['缺 eq.band5.freq 时无法算相对增量'],
      },
    };
    const spec = table[sel.kind];
    const ask = spec.asks[sel.ask % spec.asks.length];
    return {
      text: `${ctx(sel)}${ask}。`,
      plan: planClarify(spec.question),
      stateRef: spec.stateRef,
      state: STATES[spec.stateRef],
      meta: {
        raw_asr: '',
        normalized_text: '',
        source_type: '合成',
        evidence_level: '程序验证（planToCommand 差分）',
        scenario: '直播',
        user_goal: spec.goal,
        symptoms: [],
        available_evidence: ['用户陈述；状态快照缺键'],
        constraints: ['缺状态时不得默认'],
        required_modules: [],
        allowed_modules: [],
        forbidden_params: ['*'],
        acoustic_limits: spec.limits,
        must_preserve: [],
        listening_criteria: ['整轮零写入，先补齐状态'],
        reason: '条件分支与相对增量都依赖当前值；状态缺失时追问是唯一正确动作',
        forbid: ['按默认值走一支', '把缺键当成 0 处理'],
        coverage: [`missing:${sel.kind}`],
      },
    };
  },
};

export function buildD(split, seenTexts, globalTexts) {
  return buildFamilies([...D_FAMILIES, D11], split, seenTexts, globalTexts);
}