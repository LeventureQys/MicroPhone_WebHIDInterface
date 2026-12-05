/**
 * A 包 · 多模块与最小调整（任务书 §3A、§5 表的 A 行）。
 *
 * 覆盖要求：≥6 种有理由的双模块搭配、各 ≥40 个独立训练种子；同一句在不同初态下产生
 * 不同差分；单配方多写；独立双动作；不应多调的近邻题；超过 4 项时追问或整套配方。
 *
 * 标签一律由族定义里的人工作决定义（要动哪些模块、方向、强度、保护项），
 * 物理差分由执行器 `planToCommand` 现算，绝不手写数值。
 */
import {
  STATES, tune, set, toggle, recipe, planOk, planClarify,
} from './common.mjs';
import { buildFamilies } from './fill.mjs';

const DEG = {
  slight: ['稍微', '略微', '轻轻', '微微'],
  medium: ['', '再', '明显'],
  strong: ['尽量', '大幅', '彻底'],
};
const deg = (kind, p) => p.pick(DEG[kind]);

const SOURCE = [
  '风扇一直在转', '空调底声不小', '机箱风扇嗡嗡响', '空气净化器开着',
  '排气扇声音明显', '空调一直吹着', '桌扇在旁边转', '窗外的嗡嗡声没停过',
];
const PRESENCE = [
  '人声有点靠后', '字头不太实', '词听得不太清楚', '人声没顶出来',
  '声音闷在后面', '人声不够贴前', '咬字有点散',
];

function variant({ text, plan, stateRef = 'factory', meta, key }) {
  return {
    text,
    plan,
    stateRef,
    state: STATES[stateRef],
    key,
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

const scenarioSlot = ['直播', '播客', '开会', '游戏', '配音', '网课', '有声书'];

// ---------------------------------------------------------------------------
// A1 环境降噪 + 人声存在感
// ---------------------------------------------------------------------------
const A1 = {
  id: 'A1', name: 'A-底噪与人声存在感', rows: 240, seed: 20261202,
  slots: {
    src: SOURCE, pre: PRESENCE,
    ds: ['slight', 'medium', 'strong'], dp: ['slight', 'medium'],
    protect: ['低音别动', '压缩不用碰', '尾音要留着', '别动门控', ''],
    order: ['rs', 'rp', 'semi'],
    prefix: ['', '这段口播', '这场直播', '录旁白的时候', '开会录音', '网课这边', '配音的时候'],
    scenario: scenarioSlot,
  },
  render(sel, p) {
    const ds = deg(sel.ds, p);
    const dp = deg(sel.dp, p);
    const rs = p.pick([
      `${sel.src}，底噪${ds}压一压`,
      `${sel.src}，把底噪${ds}收一收`,
      `${sel.src}，环境声${ds}小一点`,
      `${sel.src}，降噪${ds}往上走一点`,
      `${sel.src}，底噪听着烦，${ds}处理一下`,
    ]);
    const rp = p.pick([
      `人声${dp}往前一点`,
      `人声${dp}再靠前`,
      `字头${dp}实一点`,
      `想让人声${dp}顶出来`,
      `把人声${dp}提上来`,
    ]);
    const body = sel.order === 'rs' ? `${rs}，${rp}`
      : sel.order === 'rp' ? `${rp}，${rs}` : `${rs}；${rp}`;
    const text = `${sel.prefix ? `${sel.prefix}，` : ''}${body}${sel.protect ? `，${sel.protect}` : ''}。`;
    const ops = [tune('noiseFloor', 'less', sel.ds), tune('clarity', 'more', sel.dp)];
    const preserve = sel.protect === '低音别动' ? ['eq.band3.gain', 'eq.band4.gain']
      : sel.protect === '尾音要留着' ? ['noisegate.threshold_db', 'noisegate.release_ms', 'noisegate.Enable']
        : sel.protect === '别动门控' ? ['noisegate.threshold_db', 'noisegate.release_ms']
          : sel.protect === '压缩不用碰' ? ['comp.Enable', 'comp.Threshold', 'comp.Rate'] : [];
    return variant({
      text,
      plan: planOk(ops, '底噪压下去，人声更靠前'),
      meta: {
        user_goal: '同时处理持续环境底噪与人声存在感不足',
        symptoms: [sel.src, sel.pre],
        available_evidence: [`用户陈述：${sel.src}`, `用户陈述：${sel.pre}`],
        constraints: sel.protect ? [sel.protect] : [],
        required_modules: ['环境降噪', '七段 EQ'],
        allowed_modules: ['环境降噪', '七段 EQ'],
        forbidden_params: ['comp.*', 'limit.*', 'noisegate.*', 'drc3.*'],
        acoustic_limits: ['设备不能消除与说话同时出现的宽频噪声，只能减轻'],
        must_preserve: preserve,
        listening_criteria: ['风扇底声应减弱且元音不出现水声', '人声更靠前但高频不应变刺'],
        reason: '两个独立证据分别指向降噪与存在感，两条动作各管一个模块，不合并也不互相替代',
        scenario: sel.scenario,
        forbid: ['用一条 EQ 代替降噪', '顺手改压缩或门控', '把两条诉求合并成一个动作'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// A2 噪声门 + 轻压缩
// ---------------------------------------------------------------------------
const A2 = {
  id: 'A2', name: 'A-停顿门控与轻压缩', rows: 200, seed: 20261203,
  slots: {
    gap: ['一停就听见键盘', '句间空隙全是键盘声', '不打字时挺安静，一打字就进来', '停顿的地方键盘特别明显', '说话的间隙键盘很响'],
    dyn: ['说话有轻有重', '音量忽大忽小', '一会儿大一会儿小', '重音有点冲', '句尾总是掉下去'],
    dg: ['slight', 'medium'], dc: ['slight', 'medium'],
    protect: ['低音别动', '高频别动', '降噪别开', '灯效不用动', ''],
    extra: ['', '别把字头切了'],
    scenario: scenarioSlot,
  },
  render(sel, p) {
    const dg = deg(sel.dg, p);
    const dc = deg(sel.dc, p);
    const rg = p.pick([
      `${sel.gap}，门控${dg}收紧`,
      `${sel.gap}，把门${dg}关紧一点`,
      `${sel.gap}，想收掉停顿的杂声`,
    ]);
    const rc = p.pick([
      `另外${sel.dyn}，压缩${dc}跟上`,
      `${sel.dyn}，轻压缩也来一点`,
      `还有${sel.dyn}，帮我压得匀一些`,
    ]);
    const pr = [sel.protect, sel.extra].filter(Boolean).join('，');
    const text = `${rg}；${rc}${pr ? `，${pr}` : ''}。`;
    const ops = [tune('gate', 'more', sel.dg), tune('compression', 'more', sel.dc)];
    const preserve = [];
    if (sel.protect === '低音别动') preserve.push('eq.band3.gain');
    if (sel.protect === '高频别动') preserve.push('eq.band6.gain', 'eq.band7.gain');
    if (sel.protect === '降噪别开') preserve.push('enc.OnOff', 'enc.Level');
    if (sel.extra === '别把字头切了') preserve.push('noisegate.attack_ms');
    return variant({
      text,
      plan: planOk(ops, '停顿收干净，强弱也拉匀'),
      meta: {
        user_goal: '停顿处收掉键盘声，同时把音量起伏压平',
        symptoms: [sel.gap, sel.dyn],
        available_evidence: [`用户陈述：${sel.gap}`, `用户陈述：${sel.dyn}`],
        constraints: [sel.protect, sel.extra].filter(Boolean),
        required_modules: ['噪声门', '宽带压缩'],
        allowed_modules: ['噪声门', '宽带压缩'],
        forbidden_params: ['enc.*', 'limit.*', 'drc3.*'],
        acoustic_limits: ['说话时同时打字，键盘声仍会进入；门控只在不说话时有效'],
        must_preserve: preserve,
        listening_criteria: ['停顿时键盘声应显著下降', '最轻的字仍能开门，尾音不应被切'],
        reason: '停顿噪声归门控、音量起伏归压缩，两者证据不同不能互相替代',
        scenario: sel.scenario,
        forbid: ['用降噪代替门控', '让轻声尾字消失'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// A3 限幅 + 压缩
// ---------------------------------------------------------------------------
const A3 = {
  id: 'A3', name: 'A-防爆音与动态', rows: 160, seed: 20261204,
  slots: {
    peak: ['一喊就破', '忽然大笑会爆', '重读时偶尔削顶', '喊两句就劈', '情绪上来会冲出去'],
    dyn: ['平时说话有轻有重', '音量一直忽大忽小', '聊天时音量不稳', '小声大声差得多'],
    dc: ['slight', 'medium'], order: ['peak-first', 'dyn-first'],
    protect: ['低音别动', '别开降噪', '高频别动', ''],
    scenario: scenarioSlot,
  },
  render(sel, p) {
    const dc = deg(sel.dc, p);
    const rp = p.pick([
      `${sel.peak}，把防爆音打开`,
      `${sel.peak}，先开限幅`,
      `${sel.peak}，限幅帮我打开兜一下`,
    ]);
    const rd = p.pick([
      `${sel.dyn}，压缩${dc}加一点`,
      `${sel.dyn}，动态${dc}收一收`,
      `${sel.dyn}，轻压缩也配上`,
    ]);
    const tail = sel.protect ? `，${sel.protect}` : '';
    const text = sel.order === 'peak-first' ? `${rp}；${rd}${tail}。` : `${rd}；${rp}${tail}。`;
    const ops = [toggle('limiter', true), tune('compression', 'more', sel.dc)];
    const preserve = [];
    if (sel.protect === '低音别动') preserve.push('eq.band3.gain');
    if (sel.protect === '高频别动') preserve.push('eq.band6.gain', 'eq.band7.gain');
    if (sel.protect === '别开降噪') preserve.push('enc.OnOff', 'enc.Level');
    return variant({
      text,
      plan: planOk(ops, '峰值兜住了，强弱也稳了'),
      meta: {
        user_goal: '偶发峰值用限幅兜住，日常强弱交给压缩',
        symptoms: [sel.peak, sel.dyn],
        available_evidence: [`用户陈述：${sel.peak}`, `用户陈述：${sel.dyn}`],
        constraints: sel.protect ? [sel.protect] : [],
        required_modules: ['限幅', '宽带压缩'],
        allowed_modules: ['限幅', '宽带压缩'],
        forbidden_params: ['enc.*', 'drc3.*', 'eq.*'],
        acoustic_limits: ['设备已削掉的波峰无法靠下游限幅还原，需先降低输入增益或加大距离'],
        must_preserve: preserve,
        listening_criteria: ['大笑峰值受控，普通说话仍有强弱', '峰值过后第一个字不应被压住'],
        reason: '峰值与日常动态是两件事，限幅与压缩各一组字段',
        scenario: sel.scenario,
        forbid: ['用压缩代替限幅', '只打开限幅却不说明普通说话不受影响'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// A4 三分频低区 + 环境降噪
// ---------------------------------------------------------------------------
const A4 = {
  id: 'A4', name: 'A-低区动态与底噪', rows: 160, seed: 20261205,
  slots: {
    boom: ['靠近麦克风重读才轰', '离近了低音就隆起来', '重读时低频顶一下', '贴麦说话低频会冒', '近讲时低区特别厚'],
    noise: ['空调底声一直在', '风扇声没停过', '机箱嗡嗡响', '房间有持续的低频嗡声'],
    dn: ['slight', 'medium'],
    protect: ['高频别动', '人声亮度保持', '别动 EQ', ''],
    scenario: scenarioSlot,
  },
  render(sel, p) {
    const dn = deg(sel.dn, p);
    const rb = p.pick([
      `${sel.boom}，给低频配动态压缩`,
      `${sel.boom}，用三分频收一下低区`,
      `${sel.boom}，低区动态压一压`,
    ]);
    const rn = p.pick([
      `另外${sel.noise}，降噪${dn}开一点`,
      `${sel.noise}，顺手${dn}降一下噪`,
      `还有${sel.noise}，环境声也处理下`,
    ]);
    const text = `${rb}；${rn}${sel.protect ? `，${sel.protect}` : ''}。`;
    const ops = [recipe('lowBoom'), tune('noiseFloor', 'less', sel.dn)];
    const preserve = [];
    if (sel.protect === '高频别动' || sel.protect === '人声亮度保持') preserve.push('eq.band6.gain', 'eq.band7.gain');
    if (sel.protect === '别动 EQ') preserve.push('eq.band3.gain', 'eq.band4.gain', 'eq.band5.gain');
    return variant({
      text,
      plan: planOk(ops, '低区收住，底噪也降了'),
      meta: {
        user_goal: '低区只在重读时冒出（属动态问题），另有持续底噪',
        symptoms: [sel.boom, sel.noise],
        available_evidence: [`用户陈述：${sel.boom}`, `用户陈述：${sel.noise}`],
        constraints: sel.protect ? [sel.protect] : [],
        required_modules: ['三分频动态', '环境降噪'],
        allowed_modules: ['三分频动态', '环境降噪', '七段 EQ'],
        forbidden_params: ['comp.Enable', 'comp.Rate', 'limit.*'],
        acoustic_limits: ['静态 EQ 无法只压重读的低频，必须用分频动态'],
        must_preserve: preserve,
        listening_criteria: ['轻声厚度保留，重读低频收敛', '降噪后元音不应出现水声'],
        reason: '“只在重读时冒出”是动态特征，静态 EQ 会把轻声厚度一起削掉',
        scenario: sel.scenario,
        forbid: ['用静态 EQ 取代低区动态', '把两条诉求合并成一条'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// A5 门控高通 + 低频 EQ
// ---------------------------------------------------------------------------
const A5 = {
  id: 'A5', name: 'A-桌面震动与低频', rows: 160, seed: 20261206,
  slots: {
    knock: ['一敲桌子门就开', '桌面震动会触发门', '放下杯子门就开了', '碰一下桌子声音就进来'],
    low: ['低频本来就偏厚', '低音有点多', '底鼓一样的低频顶出来', '低频量感太重'],
    hp: [80, 90, 100, 120], dl: ['slight', 'medium'],
    scenario: scenarioSlot,
  },
  render(sel, p) {
    const dl = deg(sel.dl, p);
    const rk = p.pick([
      `${sel.knock}，把门控高通设到 ${sel.hp} 赫兹`,
      `${sel.knock}，门控高通调到 ${sel.hp} 赫兹试试`,
      `${sel.knock}，高通设 ${sel.hp} 赫兹`,
    ]);
    const rl = p.pick([
      `另外${sel.low}，低频${dl}收一点`,
      `${sel.low}，低音${dl}压一点`,
      `还有${sel.low}，低区${dl}减一些`,
    ]);
    const ops = [set('noisegate.hp_freq', sel.hp), tune('lowEnd', 'less', sel.dl)];
    return variant({
      text: `${rk}；${rl}。`,
      plan: planOk(ops, '门控不被桌子触发，低频也收了些'),
      meta: {
        user_goal: '让门控不被桌面低频震动触发，同时削减过多的低频量感',
        symptoms: [sel.knock, sel.low],
        available_evidence: [`用户陈述：${sel.knock}`, `用户陈述：${sel.low}`],
        constraints: [],
        required_modules: ['噪声门', '七段 EQ'],
        allowed_modules: ['噪声门', '七段 EQ'],
        forbidden_params: ['drc3.*', 'comp.*'],
        acoustic_limits: ['门控高通只作用在检测路径，不能当作人声路径的高通'],
        must_preserve: ['noisegate.threshold_db', 'noisegate.release_ms'],
        listening_criteria: ['敲桌不再开门，正常发音仍能开门', '低频收下去后中频不应变薄'],
        reason: '桌面震动走门控检测高通；低频量感走 EQ 低架，两条路径不同',
        scenario: sel.scenario,
        forbid: ['把门控高通当成对人声的高通', '只调高通却不处理低频量感'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// A6 三分频低区 + 限幅
// ---------------------------------------------------------------------------
const A6 = {
  id: 'A6', name: 'A-低区动态与峰值', rows: 160, seed: 20261207,
  slots: {
    boom: ['重读低区顶得厉害', '大声时低频先冲出来', '一到重音低区就糊', '近讲重读低区爆'],
    peak: ['大笑会破', '喊一句就削顶', '忽然欢呼会爆', '情绪上来就冲出去'],
    order: ['boom-first', 'peak-first'],
    protect: ['高频别动', '别动 EQ', '人声亮度保持', ''],
    scenario: scenarioSlot,
  },
  render(sel, p) {
    const rb = p.pick([
      `${sel.boom}，低区动态收一收`,
      `${sel.boom}，用三分频压住低区`,
      `${sel.boom}，低区想配动态压缩`,
    ]);
    const rk = p.pick([
      `另外${sel.peak}，防爆音打开`,
      `${sel.peak}，限幅也开上`,
      `还有${sel.peak}，峰值帮我兜住`,
    ]);
    const tail = sel.protect ? `，${sel.protect}` : '';
    const text = sel.order === 'boom-first' ? `${rb}；${rk}${tail}。` : `${rk}；${rb}${tail}。`;
    const ops = [recipe('lowBoom'), toggle('limiter', true)];
    const preserve = [];
    if (sel.protect === '高频别动' || sel.protect === '人声亮度保持') preserve.push('eq.band6.gain', 'eq.band7.gain');
    if (sel.protect === '别动 EQ') preserve.push('eq.band3.gain', 'eq.band4.gain');
    return variant({
      text,
      plan: planOk(ops, '低区收住，峰值也兜住了'),
      meta: {
        user_goal: '低区重读动态与偶发峰值分两处处理',
        symptoms: [sel.boom, sel.peak],
        available_evidence: [`用户陈述：${sel.boom}`, `用户陈述：${sel.peak}`],
        constraints: sel.protect ? [sel.protect] : [],
        required_modules: ['三分频动态', '限幅'],
        allowed_modules: ['三分频动态', '限幅'],
        forbidden_params: ['enc.*', 'comp.Rate'],
        acoustic_limits: ['已削波的信号无法还原'],
        must_preserve: preserve,
        listening_criteria: ['低区收敛但轻声厚度保留', '大笑过后第一个字不受影响'],
        reason: '低区问题是分频动态，峰值问题是限幅，不能用一个压缩同时顶替',
        scenario: sel.scenario,
        forbid: ['只开限幅就宣称低区轰声解决', '把限幅阈值当成低区阈值'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// A7 环境降噪 + 门控（两个连续噪声源）
// ---------------------------------------------------------------------------
const A7 = {
  id: 'A7', name: 'A-持续底噪与停顿杂声', rows: 160, seed: 20261208,
  slots: {
    noise: ['空调一直响', '风扇没停过', '机箱一直嗡嗡', '空气净化器一直在转'],
    gap: ['停顿的时候键盘很明显', '不说话时能听见抽屉声', '句间空隙有鼠标点击', '停下就有椅子响'],
    dn: ['slight', 'medium'], thr: [-52, -50, -48, -46],
    scenario: scenarioSlot,
  },
  render(sel, p) {
    const dn = deg(sel.dn, p);
    const rn = p.pick([
      `${sel.noise}，降噪${dn}加一点`,
      `${sel.noise}，环境声${dn}压一压`,
      `${sel.noise}，先把持续底噪处理掉`,
    ]);
    const rg = p.pick([
      `${sel.gap}，门限设到 ${sel.thr} 分贝`,
      `${sel.gap}，门限直接调 ${sel.thr} 分贝`,
      `${sel.gap}，把门限放到 ${sel.thr} 分贝`,
    ]);
    const ops = [tune('noiseFloor', 'less', sel.dn), set('noisegate.threshold_db', sel.thr)];
    return variant({
      text: `${rn}；${rg}。`,
      plan: planOk(ops, '持续底噪降了，停顿也收干净'),
      meta: {
        user_goal: '持续底噪与停顿杂声分别处理',
        symptoms: [sel.noise, sel.gap],
        available_evidence: [`用户陈述：${sel.noise}`, `用户陈述：${sel.gap}`],
        constraints: [],
        required_modules: ['环境降噪', '噪声门'],
        allowed_modules: ['环境降噪', '噪声门'],
        forbidden_params: ['comp.*', 'limit.*', 'drc3.*'],
        acoustic_limits: ['降噪对断续的键盘声效果有限，门控只在不说话时有效'],
        must_preserve: ['noisegate.release_ms'],
        listening_criteria: ['说话时底噪降低且无水声', '停顿时干净，最轻的字仍能开门'],
        reason: '持续噪声归降噪，停顿噪声归门控，两个模块的判据不同',
        scenario: sel.scenario,
        forbid: ['拿降噪替代门控', '让轻声尾字消失'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// A8 同一句在不同初态下产生不同差分
// ---------------------------------------------------------------------------
const A8_KINDS = {
  enc: {
    frames: [(d) => `降噪${d}强一点`, (d) => `环境声${d}压一压`, (d) => `底噪还想${d}小些`],
    degrees: ['', '再', '稍微'],
    plan: (s) => planOk([tune('noiseFloor', 'less', s)], '降噪再往上走一档'),
    states: ['factory', 'encOn2', 'encMax', 'encOffLevel2'],
    module: '环境降噪',
    limitReason: '降噪满档后再加强不会有变化，必须说明已到顶',
  },
  gate: {
    frames: [(d) => `门${d}收一点`, (d) => `门控${d}紧一些`, (d) => `停顿还想${d}更干净`],
    degrees: ['', '再', '稍微'],
    plan: (s) => planOk([tune('gate', 'more', s)], '门再收紧一些'),
    states: ['factory', 'gateTight', 'gateLoose', 'gateOff'],
    module: '噪声门',
    limitReason: '门限已在 −40 dB 时再收紧会开始吃掉轻声',
  },
  low: {
    frames: [(d) => `低音${d}少一点`, (d) => `低频${d}收一收`, (d) => `低区还想${d}更干净`],
    degrees: ['', '再', '稍微'],
    plan: (s) => planOk([tune('lowEnd', 'less', s)], '低音再减一些'),
    states: ['factory', 'band3Low', 'band3Up', 'band3Neg'],
    module: '七段 EQ',
    limitReason: '第 3 段已接近 −32 dB 下限，再减会被夹紧',
  },
  comp: {
    frames: [(d) => `压缩${d}强一点`, (d) => `动态${d}收一收`, (d) => `压得${d}匀一些`],
    degrees: ['', '再', '稍微'],
    plan: (s) => planOk([tune('compression', 'more', s)], '压缩再上一档'),
    states: ['factory', 'compOn', 'compAtTop', 'limitOn'],
    module: '宽带压缩',
    limitReason: '阈值已接近 0 时继续降阈会让普通说话也被压',
  },
  bright: {
    frames: [(d) => `${d}亮一点`, (d) => `高音${d}通透些`, (d) => `亮度还想${d}加一点`],
    degrees: ['', '再', '稍微'],
    plan: (s) => planOk([tune('brightness', 'more', s)], '顶上再提一点亮'),
    states: ['factory', 'band6Top', 'customHigh', 'band7Top'],
    module: '七段 EQ',
    limitReason: '第 6 段已到 +11 dB，接近 +12 上限',
  },
  clarity: {
    frames: [(d) => `人声${d}靠前一点`, (d) => `字头${d}实一些`, (d) => `清晰度${d}再加点`],
    degrees: ['', '再', '稍微'],
    plan: (s) => planOk([tune('clarity', 'more', s)], '人声再往前一点'),
    states: ['factory', 'customHigh', 'band5Up', 'band6Top'],
    module: '七段 EQ',
    limitReason: '第 5、6 段同时加，高频已高时会更刺',
  },
};

const A8 = {
  id: 'A8', name: 'A-同一句不同初态', rows: 200, seed: 20261209,
  slots: {
    kind: Object.keys(A8_KINDS),
    frame: [0, 1, 2],
    degree: [0, 1, 2],
    scenario: ['直播', '播客', '配音', '开会'],
  },
  render(sel, p) {
    const spec = A8_KINDS[sel.kind];
    const prefix = { 直播: '直播里', 播客: '录播客时', 配音: '配音时', 开会: '开会时' }[sel.scenario];
    const text = `${prefix}，${spec.frames[sel.frame](spec.degrees[sel.degree])}`;
    const stateRef = spec.states[sel.variant % spec.states.length];
    return variant({
      text,
      plan: spec.plan(sel.degree === 2 ? 'slight' : 'medium'),
      stateRef,
      key: `${text}@@${stateRef}`,
      meta: {
        user_goal: `在现有状态下继续加强：${spec.module}`,
        symptoms: [text],
        available_evidence: ['用户陈述（相对要求）'],
        constraints: [],
        required_modules: [spec.module],
        allowed_modules: [spec.module],
        forbidden_params: [],
        acoustic_limits: [spec.limitReason],
        must_preserve: [],
        listening_criteria: ['相对变化应当能听出来；若已到端点须说明而不是静默成功'],
        reason: '同一句在不同初态下差分不同：正常、加满、已到端点、被夹紧四种结果都要能出现',
        scenario: sel.scenario,
        forbid: ['假装写入成功而实际没有变化', '为凑差分把起始状态改坏'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// A9 单配方多写
// ---------------------------------------------------------------------------
const RECIPES = {
  meeting: { zh: '会议稳声降噪', when: ['开会有空调声，说话忽远忽近', '线上会议有底噪，发言强弱不均', '网课想稳住音量顺便轻降噪'], modules: ['环境降噪', '宽带压缩'] },
  liveGuard: { zh: '直播双级动态', when: ['直播聊天要稳，大笑也要兜住', '直播有轻重还有偶发喊叫'], modules: ['宽带压缩', '限幅'] },
  speechLevel: { zh: '口播稳音', when: ['口播走来走去声音一会大一会小', '录播客想稳住重读，字头要清楚'], modules: ['宽带压缩'] },
  fanNoise: { zh: '风扇轻降噪', when: ['一直有风扇声', '机箱风噪持续不断'], modules: ['环境降噪'] },
  quietTail: { zh: '轻声留尾', when: ['轻声旁白门把尾音吃掉了', '门一关句子就没尾巴'], modules: ['噪声门'] },
  keyboardGap: { zh: '停顿收键盘', when: ['不说话的时候键盘很响', '停顿时要收掉键盘声'], modules: ['噪声门'] },
};

const A9 = {
  id: 'A9', name: 'A-单配方多写', rows: 160, seed: 20261210,
  slots: {
    which: ['meeting', 'liveGuard', 'speechLevel', 'fanNoise', 'quietTail', 'keyboardGap'],
    mode: ['preset', 'descriptive'],
    protect: ['', '低音别动', '高频别动'],
    whenIdx: [0, 1, 2],
    flavor: [0, 1],
  },
  render(sel, p) {
    const spec = RECIPES[sel.which];
    const when = spec.when[sel.whenIdx % spec.when.length];
    const po = sel.protect ? `，${sel.protect}` : '';
    const text = sel.mode === 'preset'
      ? (sel.flavor === 0
        ? `应用${spec.zh}配方${po}。`
        : `帮我用${spec.zh}这套起步设置${po}。`)
      : `${when}，${p.pick(['一起配一下', '给我配一套', '两个一起处理', '先按这套来', '直接上组合'])}${po}。`;
    const preserve = [];
    if (sel.protect === '低音别动') preserve.push('eq.band3.gain');
    if (sel.protect === '高频别动') preserve.push('eq.band6.gain', 'eq.band7.gain');
    return variant({
      text,
      plan: planOk([recipe(sel.which)], sel.mode === 'preset' ? `按${spec.zh}起步参数配好` : `按${spec.zh}配一套`),
      meta: {
        user_goal: sel.mode === 'preset' ? '点名要求整套起步参数' : '用描述的方式请一套覆盖多个模块的配置',
        symptoms: [when],
        available_evidence: [`用户陈述：${when}`],
        constraints: sel.protect ? [sel.protect] : [],
        required_modules: spec.modules,
        allowed_modules: ['环境降噪', '宽带压缩', '限幅', '噪声门'],
        forbidden_params: ['drc3.*', 'eq.band1.*', 'eq.band2.*'],
        acoustic_limits: ['配方是试听起点，实际效果要按录音复核'],
        must_preserve: preserve,
        listening_criteria: ['远一点说话仍能听清', '底噪下降且不出现水声'],
        reason: sel.mode === 'preset'
          ? '用户点名整套起步参数：写入全部字段，不是只写使能位'
          : '用户只描述现象：只开必要模块并做小幅移动，不整组覆盖',
        scenario: '直播',
        forbid: ['把配方当成参数范围内的最优解', '在点名整套起步参数时只写使能位'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// A10 独立双动作
// ---------------------------------------------------------------------------
const A10_STATE = { 'rgb+gain': 'factory', 'monitor+comp': 'monitorOff', 'encOff+gate': 'encOn2' };

const A10_SETS = {
  'rgb+gain': [
    { a: (v) => [`灯效模式设为 ${v}`, `灯效换成模式 ${v}`, `把灯效模式调成 ${v}`], plan: (v) => set('rgb.Mode', v), values: [3, 4, 5, 6], group: '灯效' },
    { a: (v) => [`第 6 段增益加 ${v} 分贝`, `第六段增益加 ${v} 分贝`, `把第 6 段增益增加 ${v} 分贝`], plan: (v) => ({ kind: 'offset', param: 'eq.band6.gain', value: v }), values: [2, 3, 4], group: '七段 EQ' },
  ],
  'monitor+comp': [
    { a: () => ['把麦克风监听打开', '监听开一下', '耳机监听打开'], plan: () => toggle('monitor', true), values: [0], group: '监听' },
    { a: (v) => [`压缩阈值设到 ${v} 分贝`, `压缩阈值改成 ${v} 分贝`, `压缩阈值调 ${v} 分贝`], plan: (v) => set('comp.Threshold', v), values: [-16, -20, -24, -12], group: '宽带压缩' },
  ],
  'encOff+gate': [
    { a: () => ['环境降噪关掉', '把降噪暂时关掉', '降噪先关了'], plan: () => toggle('noiseFloor', false), values: [0], group: '环境降噪' },
    { a: (v) => [`门限设到 ${v} 分贝`, `门限调 ${v} 分贝`, `门限给 ${v} 分贝`], plan: (v) => set('noisegate.threshold_db', v), values: [-50, -48, -46, -44], group: '噪声门' },
  ],
};

const A10 = {
  id: 'A10', name: 'A-独立双动作', rows: 160, seed: 20261211,
  slots: {
    kind: ['rgb+gain', 'monitor+comp', 'encOff+gate'],
    order: ['ab', 'ba'],
    scenario: ['直播', '播客', '游戏', '开会'],
    pad: [0, 1, 2, 3],
  },
  render(sel, p) {
    const [A, B] = A10_SETS[sel.kind];
    const av = A.values[sel.pad % A.values.length];
    const bv = B.values[sel.pad % B.values.length];
    const aText = p.pick(A.a(av));
    const bText = p.pick(B.a(bv));
    const joiner = p.pick(['，另外', '；', '，还有', '，顺便']);
    const text = sel.order === 'ab' ? `${aText}${joiner}${bText}。` : `${bText}${joiner}${aText}。`;
    const ops = [A.plan(av), B.plan(bv)];
    return variant({
      text,
      plan: planOk(ops, '两件事都按你说的改好了'),
      stateRef: A10_STATE[sel.kind],
      meta: {
        user_goal: '两个互不相关的独立调整',
        symptoms: [],
        available_evidence: ['用户明确点名两组参数'],
        constraints: [],
        required_modules: [A.group, B.group],
        allowed_modules: [A.group, B.group],
        forbidden_params: [],
        acoustic_limits: [],
        must_preserve: [],
        listening_criteria: ['两项都按点名值生效，其它参数不变'],
        reason: '两组诉求各自点名了明确目标，互不依赖，因此两个动作都不能省',
        scenario: sel.scenario,
        forbid: ['只执行第一项就宣布完成', '把两个诉求合并成一个动作'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// A11 不应多调的近邻题
// ---------------------------------------------------------------------------
const A11_KINDS = {
  'enc-only': {
    texts: ['风扇一直响，先把底噪处理掉，人声我另外再说', '空调声有点大，只降噪就行，别动音色', '底噪先压下去，其它先不要碰'],
    plan: () => planOk([tune('noiseFloor', 'less', 'slight')], '只处理底噪，音色没动'),
    goal: '只降底噪，明确不要求其它调整',
    required: ['环境降噪'], preserve: ['eq.band3.gain', 'eq.band5.gain', 'eq.band6.gain', 'comp.Enable'],
    forbid: ['eq.*', 'comp.*'],
    reason: '用户明确把范围限定在底噪；顺手提亮或加压缩都算越界',
  },
  'presence-only': {
    texts: ['人声再往前一点，风扇这次不管', '只要人声靠前，底噪先留着', '把存在感提上来，环境声不用处理'],
    plan: () => planOk([tune('clarity', 'more', 'slight')], '只把人声往前挪'),
    goal: '只提升人声存在感，明确不动降噪',
    required: ['七段 EQ'], preserve: ['enc.OnOff', 'enc.Level', 'comp.Enable'],
    forbid: ['enc.*', 'comp.*'],
    reason: '「风扇这次不管」是显式排除项，不得为了好听顺手开降噪',
  },
  'bright-ok': {
    texts: ['声音已经够亮了，只要把风扇底声压下去', '亮度我很满意，别动高频，只把空调声弄小', '高频保持现在这样，底噪再小一点'],
    plan: () => planOk([tune('noiseFloor', 'less', 'slight')], '只压底噪，高频原样'),
    goal: '明确表示亮度已够，只处理底噪',
    required: ['环境降噪'], preserve: ['eq.band6.gain', 'eq.band7.gain'],
    forbid: ['eq.band6.gain', 'eq.band7.gain'],
    reason: '句子里的「听清」不能盖过「够亮」，提亮会违反显式保护项',
  },
  'loud-ok': {
    texts: ['音量我觉得合适，就是低音糊住了', '响度没问题，只想把闷的地方弄开', '不用调音量，只把浑浊收一收'],
    plan: () => planOk([tune('muddiness', 'less', 'slight')], '没动音量，只把闷的地方弄开'),
    goal: '明确说音量合适，只处理浑浊',
    required: ['七段 EQ'], preserve: ['comp.MakeUpGain', 'comp.Enable'],
    forbid: ['comp.*'],
    reason: '「响度没问题」排除 loudness 动作；muddiness.less 会顺带提一点高频，要在保护项里核对',
  },
  'gate-only': {
    texts: ['停顿时键盘吵，门控收一下就行', '只要把停顿的键盘声收掉，别加压缩', '键盘声只在停顿时有，门收紧一点就好'],
    plan: () => planOk([tune('gate', 'more', 'slight')], '门收紧一点，只收停顿'),
    goal: '只收紧门控，明确不要压缩',
    required: ['噪声门'], preserve: ['comp.Enable', 'comp.Threshold'],
    forbid: ['comp.*'],
    reason: '「别加压缩」是显式排除项；停顿时噪声本来就该由门控解决',
  },
};

const A11 = {
  id: 'A11', name: 'A-不应多调的近邻', rows: 200, seed: 20261212,
  slots: {
    kind: Object.keys(A11_KINDS),
    protect: ['', '别改别的', '其它不用动'],
    scenario: ['直播', '播客', '开会', '配音'],
    flavor: [0, 1],
  },
  render(sel, p) {
    const spec = A11_KINDS[sel.kind];
    const prefix = { 直播: '直播的时候', 播客: '录播客', 开会: '开会时', 配音: '配音的时候' }[sel.scenario];
    const tail = sel.flavor === 0 ? '' : { 直播: '，别顺手加东西', 播客: '，别的先别管', 开会: '，就这一项', 配音: '，其它保持' }[sel.scenario];
    const text = `${prefix}，${p.pick(spec.texts)}${sel.protect ? `，${sel.protect}` : ''}${tail}。`;
    return variant({
      text,
      plan: spec.plan(),
      meta: {
        user_goal: spec.goal,
        symptoms: [spec.texts[0]],
        available_evidence: ['用户陈述（含显式排除项）'],
        constraints: sel.protect ? [sel.protect] : [],
        required_modules: spec.required,
        allowed_modules: spec.required,
        forbidden_params: spec.forbid,
        acoustic_limits: [],
        must_preserve: spec.preserve,
        listening_criteria: ['只有点名的那一项发生变化'],
        reason: spec.reason,
        scenario: sel.scenario,
        forbid: ['顺手把没被要求的模块也调了', '为了"更好听"越过显式排除项'],
      },
    });
  },
};

// ---------------------------------------------------------------------------
// A12 超过 4 项：追问或整套配方
// ---------------------------------------------------------------------------
const A12_CLARIFY_TEXTS = [
  '把降噪开到 2，门限 -50，压缩阈值 -20，压缩比 3，限幅阈值 -3，灯效设成 5，你看着办',
  '低音加 2 分贝，高频减 1.5 分贝，门限 -45，压缩比 2.5，监听关掉，灯效模式 3，一次改完',
  '第 3 段加 3 分贝，第 6 段减 2 分贝，降噪 2 档，门限 -48，限幅 -4，压缩比 3，全部一起调',
  '第 4 段频点改成 800，第 5 段 Q 设 1.5，第 6 段减 2 分贝，压缩比 2，灯效 5，门限 -46',
  '降噪 3 档，门限 -42，释放 200 毫秒，压缩阈值 -22，限幅 -5，监听开着，灯效模式 2',
  '低音压 3 分贝，中频加 2 分贝，高频减 3 分贝，压缩比 4，门限 -44，灯效 6',
  '把压缩打开，阈值 -18，压缩比 2.5，启动 12 毫秒，释放 150 毫秒，补偿 2 分贝，一起设',
  '门限 -40，释放 220 毫秒，高通 100 赫兹，压缩阈值 -20，限幅阈值 -4，灯效模式 1',
];
const A12_RECIPE_TEXTS = [
  '开会有空调声、音量又忽大忽小，还要收键盘、保尾音、别让大笑破，给我一整套',
  '既要降噪、又要压缩、还要门控和防爆音，干脆按现成方案配',
  '底噪、音量、停顿键盘、大笑破音一起处理，直接给我一套能用的',
  '环境声、音量起伏、停顿杂声、偶发峰值全都有，别逐项问了，给个组合',
  '想要降噪加稳音，另外还想防一下大笑，一起配一套就行',
  '空调声、忽远忽近、键盘声都占全了，帮我上一套现成的',
  '底噪和音量我都要处理，另外别让喊话破掉，一次配齐',
  '房间有持续底声、讲话忽大忽小、偶发喊叫，三样一起给我兜住',
];

const A12 = {
  id: 'A12', name: 'A-超过四项', rows: 40, seed: 20261213,
  slots: { kind: ['clarify', 'recipe'], scenario: ['直播', '开会', '播客', '配音'], flavor: [0, 1, 2] },
  render(sel, p) {
    const prefix = { 直播: '直播这边', 开会: '开会的时候', 播客: '录播客', 配音: '配音这一段' }[sel.scenario];
    if (sel.kind === 'clarify') {
      const pool = sel.flavor === 0 ? A12_CLARIFY_TEXTS.slice(0, 4) : A12_CLARIFY_TEXTS.slice(4);
      const text = `${prefix}，${p.pick(pool)}`;
      return variant({
        text,
        plan: planClarify('一次最多四项，先挑最要紧的'),
        meta: {
          user_goal: '一句话里点了六项以上调整',
          symptoms: [],
          available_evidence: ['用户逐项点名'],
          constraints: ['单轮最多 4 个动作'],
          required_modules: ['多个'],
          allowed_modules: ['多个'],
          forbidden_params: [],
          acoustic_limits: [],
          must_preserve: [],
          listening_criteria: ['先做哪几项需要用户确认'],
          reason: '超过动作上限时不能静默截断后半句，应先确认优先项或给分步方案',
          scenario: sel.scenario,
          forbid: ['悄悄丢掉后半句', '把六项硬塞进四个动作'],
        },
      });
    }
    const pool = sel.flavor === 0 ? A12_RECIPE_TEXTS.slice(0, 3)
      : sel.flavor === 1 ? A12_RECIPE_TEXTS.slice(3, 6) : A12_RECIPE_TEXTS.slice(6);
    const text = `${prefix}，${p.pick(pool)}`;
    return variant({
      text,
      plan: planOk([recipe('meeting')], '先按会议稳声降噪整套起步'),
      meta: {
        user_goal: '多项诉求叠加，接受用一套现成配方覆盖',
        symptoms: ['空调声', '音量忽大忽小', '停顿键盘', '大笑破音'],
        available_evidence: ['用户陈述'],
        constraints: ['动作上限 4'],
        required_modules: ['环境降噪', '宽带压缩'],
        allowed_modules: ['环境降噪', '宽带压缩'],
        forbidden_params: ['drc3.*'],
        acoustic_limits: ['配方不等于逐项最优，门控部分需另行复核'],
        must_preserve: ['noisegate.release_ms'],
        listening_criteria: ['先覆盖底噪与音量，门控与限幅留到下一轮'],
        reason: '语义与保护项都匹配现成配方时才用整套配方，否则应追问',
        scenario: sel.scenario,
        forbid: ['用配方掩盖被丢掉的诉求', '不说明还有哪几项没做'],
      },
    });
  },
};

export const A_FAMILIES = [A1, A2, A3, A4, A5, A6, A7, A8, A9, A10, A11, A12];

export function buildA(split, seenTexts, globalTexts) {
  return buildFamilies(A_FAMILIES, split, seenTexts, globalTexts);
}