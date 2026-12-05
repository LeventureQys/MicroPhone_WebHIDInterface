/**
 * 四期组句器：单元 + 词库 → 4 条中文口令 + 播报 + 追问 + 标注理由。
 *
 * 三条硬规矩：
 *   1. **句式必须真的不同**：4 条走 4 个不同句框（愿望 / 抱怨 / 叙述 / 条件 / 转述 / 工程），
 *      不是换一个形容词；
 *   2. **保护项只有台账里有的才说**：说出口的保留短语必须与 `cell.protect` 一致，
 *      否则执行器 `guardOpsByPreserves()` 会删动作，标签与效果分叉（全量交付的老毛病）；
 *   3. **带数值的计划必须把数值说出来**：`set` 要过数字接地，单位换算由 `paramSpeech()` 负责。
 *
 * 随机源只用 `cell.compose_seed`，不用 `cell_id`——反事实对的两条单元因此能生成
 * 「同句换初态」（文本完全相同）或「同初态只换一条证据」（只有症状槽不同）。
 */
import { preservesOf } from './契约.mjs';

// ---------------------------------------------------------------- 通用短语
/** 中性请求语：不点方向、不点模块，只表示「请帮我弄一下」 */
const REQUEST = [
  '帮我处理一下', '能不能想想办法', '搭把手', '帮个忙', '给我收拾一下',
  '你看着调', '看看怎么弄', '给我看看', '给我救一下', '顺手处理下',
  '别让它这样', '有点受不了', '实在听不下去', '这样下去不行', '帮我把把关',
  '调一调吧', '给我拿个主意', '能不能改善下', '处理一下好吗', '看你的了',
  '替我拿捏一下', '帮着弄弄', '调顺一点', '让它好受点', '通融一下',
];

/** 纯咨询：不要求改设备 */
const CONSULT = [
  '压缩到底是干什么的', '这个阈值一般设多少合适', '噪声门的门限越高越严吗',
  '防爆音开了会不会伤声音', '降噪开太大会不会把人声也吃掉', '三段动态和压缩是一回事吗',
  '我该先调均衡还是先开降噪', '房间有点回音是设备的问题吗', '麦克风增益在哪看',
  '灯效那个模式是干嘛的', '监听是给自己听还是给别人听', '静音和电平信号静音差在哪',
  '这套参数能存下来吗', '换台电脑还得重调吗', '采样率要不要改',
  '这个曲线的带宽该怎么理解', '为什么高音一多就容易刺', '低切一般切到多少',
  '我说话小声是不是应该先提增益', '压缩的启动和释放分别管什么',
  '有没有必要开限幅', '均衡器七个段都该用吗', '齿音是设备的问题还是我的问题',
  '房间里的空调要不要关', '开会时这个预设合适吗', '唱歌录音该用哪个场景',
  '为什么我录出来的声音发闷', '底噪大一般是什么原因', '这套设备能录乐器吗',
  '主播一般怎么设置', '有声书用什么音色', '旁白要不要压一点',
  '三段动态需要手动开吗', '降噪档位越高越好吗', '监听耳机听着偏小声正常吗',
  '我能不能自己存一个预设', '场景切换会覆盖我改过的参数吗', '这两个音色区别在哪',
  '不说话的时候沙沙声是正常的吗', '一次能改几个参数',
];

/** 移调/变声类：设备做不到 */
const PITCH_ASK = [
  '能把我声音降两个半音吗', '能不能把原声升高三个半音', '能不能给我换成男声',
  '能不能做女声效果', '能把音调降下来一点吗', '帮我变声成大叔',
  '能不能调成小孩的声音', '我想要更低的基频', '把音高整体压两个调',
  '能不能做戏腔那种调', '帮我抬一个八度', '能不能把声音调薄成少女',
];

/** 句尾补充语，用来打散「同一结尾」 */
const TAIL = [
  '', '', '', '', '先试试看', '别太狠', '不行再说', '你看看', '就差这一点',
  '凑合能用就行', '别改太多', '我心里没底', '顺手弄弄', '赶时间',
];

const PUNCT_END = ['。', '。', '。', '。', '……', '！', '，先这样。'];
/** 一定会返回非空值的句尾补充语 */
const TAIL_TEXT = ['先试试看', '别太狠', '不行再说', '你看看', '就差这一点', '凑合能用就行', '别改太多', '我心里没底', '赶时间', '拜托了', '这次一定', '先这样'];
const MAX_LEN = 52;

/**
 * 句首开场语：必须是**能独立成句**的短句，后面接「，」。
 *
 * 词库里的 `tone` 混着两类东西——「帮我瞅瞅」这类能起句的，和「稍微」「干脆」「大概」
 * 这类只能贴着动词走的副词。直接当句首用会拼出「稍微，字缩在后面」这种病句，
 * 所以这里按词面分派：能起句的用词库的，其余换成下面的固定开场语。
 */
const OPENER = [
  '帮我看看', '能不能帮我弄一下', '你帮我瞅瞅', '麻烦你件事', '我这边有个情况',
  '有件事想问问', '给我看看', '麻烦帮我听一下', '你给判断判断', '帮我掌掌眼',
  '我遇到个问题', '想请你帮个忙', '这儿有点状况', '我不知道该怎么办',
];
/** 能起句的判定：要有动词/名词落脚，且不是光秃秃的情态词 */
const OPENER_RE = /(帮|看|瞅|瞧|问|听|说|弄|调|判断|掌眼|情况|事|啥)/;
const OPENER_BAD = /^(能不能|你看|要不|干脆|先|大概|差不多|尽量|稍微|一点点|就一点点|最好|其实|说实话|说真的|拜托了|辛苦你|麻烦你)$/;
const bothWords = ['这两件都想弄', '两个都得管', '都想要', '一起收拾一下', '两样都烦', '都得解决', '一块儿弄'];
const TIMING_BARE = /^(一直|每次|全程|一整天|这两天)$/;

/** 副词类开场：只能贴着动词走，用固定搭配，不许单独成句 */
const OPENERS_ALL = OPENER;
const HEDGE_REQUEST = [
  '稍微处理一下', '尽量调一调', '最好修一下', '先弄一下', '稍微收拾一下',
  '尽量改善一下', '稍微动一动', '最好顺一下', '稍微改一点', '尽量弄舒服点',
];

// ---------------------------------------------------------------- 小工具
const len = (s) => [...s].length;

function hashStr(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const at = (arr, n) => (arr && arr.length ? arr[((n % arr.length) + arr.length) % arr.length] : '');

/**
 * 拼句：丢空片段、用「，」连接；超长时**从头丢可省片段**（场景/语气词先走），
 * 而不是硬截断——截断出来的半句会把数字接地弄丢。
 */
function phrase(parts, end = '。') {
  let kept = parts.map((p) => (p ?? '').trim().replace(/^[，。；、]+/, '')).filter(Boolean);
  const render = () => kept.join('，').replace(/，{2,}/g, '，').replace(/，([。！？…])/g, '$1');
  while (len(render()) > MAX_LEN && kept.length > 1) kept = kept.slice(1);
  return render().replace(/[，。；]+$/, '') + end;
}

/** 参数的中文说法与口语单位换算 */
const PARAM_ZH = {
  'comp.Threshold': ['压缩阈值', 'dB', 1],
  'comp.Attack': ['压缩启动', 'ms', 1000],
  'comp.Release': ['压缩释放', 'ms', 1000],
  'comp.Rate': ['压缩比', '', 1],
  'comp.KneeWidth': ['压缩拐点', 'dB', 1],
  'comp.MakeUpGain': ['补偿增益', 'dB', 1],
  'limit.Threshold': ['限幅阈值', 'dB', 1],
  'limit.Release': ['限幅释放', 'ms', 1000],
  'limit.Attack': ['限幅启动', 'ms', 1000],
  'noisegate.threshold_db': ['噪声门阈值', 'dB', 1],
  'noisegate.release_ms': ['门的释放时间', 'ms', 1],
  'noisegate.attack_ms': ['门的启动时间', 'ms', 1],
  'noisegate.hp_freq': ['门的高通', 'Hz', 1],
  'noisegate.ratio': ['门的压缩比', '', 1],
  'drc3.fc1': ['第一分频点', 'Hz', 1],
  'drc3.fc2': ['第二分频点', 'Hz', 1],
  'enc.Level': ['降噪档位', '', 1],
};

const UNIT_ZH = { dB: '分贝', ms: '毫秒', Hz: '赫兹', '': '' };
const EQ_TYPE_ZH = { 0: '峰值', 1: '低架', 2: '高架', 3: '高通', 4: '低通' };

const numText = (value, scale) => String(Number((value * scale).toFixed(4)));

/** `set` 一个参数时的中文说法 */
function paramSpeech(param, value) {
  const entry = PARAM_ZH[param];
  if (!entry) {
    const m = /^eq\.band([1-7])\.(type|freq|q|gain)$/.exec(param);
    if (!m) return null;
    const band = Number(m[1]);
    const field = m[2];
    if (field === 'gain') return { zh: `第 ${band} 段增益`, value: numText(value, 1), unit: '分贝' };
    if (field === 'freq') return { zh: `第 ${band} 段频点`, value: numText(value, 1), unit: '赫兹' };
    if (field === 'q') return { zh: `第 ${band} 段的 Q 值`, value: numText(value, 1), unit: '' };
    return { zh: `第 ${band} 段类型`, value: EQ_TYPE_ZH[value] ?? String(value), unit: '' };
  }
  const [zh, unit, scale] = entry;
  return { zh, value: numText(value, scale), unit: UNIT_ZH[unit] };
}

/** 频率说法：1250 → 「1250 赫兹」；3150 → 「3.15 千赫兹」 */
function hzSpeech(hz) {
  if (hz >= 1000) return `${Number((hz / 1000).toFixed(3))} 千赫兹`;
  return `${hz} 赫兹`;
}

// ---------------------------------------------------------------- 句框素材
/**
 * 执行器 `preservesOf()` 真正认得的保留短语。
 *
 * 为什么要有这张兜底表：词库里的保护短语是写手按「降噪别动」这种词序写的，而
 * `canonicalize.ts#preservesOf` 对模块类保留项要求的是「别动降噪」——
 * 词序反了就不会被识别，保护项在展开阶段会「说了但不算」。
 * 组句时逐条验一遍，不认的就换这里的说法，保证「说出口的保护项」= 「执行器认的保留项」。
 */
const PROTECT_RECOGNIZED = {
  high: ['高频别动', '高音不动', '高频保持原样', '高区维持现状', '高频不要动', '高频就先保持'],
  low: ['低音别动', '低频不动', '低频保持原样', '低区维持', '低音不要动', '低频就先保持'],
  brightness: ['亮度够了', '已经够亮了', '亮度足够了', '够亮了就别再提', '亮度已经够'],
  enc: ['别动降噪', '不要再加降噪', '不用改降噪', '别开降噪', '降噪不用再动'],
  gate: ['别动噪声门', '不用改门控', '别再动门控', '别动门控', '不用改噪声门'],
  comp: ['别动压缩', '不要再加压缩', '不用改压缩', '别开压缩', '压缩不用再动'],
  limiter: ['别动限幅', '别动防爆音', '不用开防爆音', '别再动限幅'],
  loudness: ['音量够了', '响度保持', '音量没问题', '响度别动', '音量合适'],
};

const PRESERVE_KEYS = Object.keys(PROTECT_RECOGNIZED);
const PRESERVE_PROBE = preservesOf('');

/**
 * `onlyThis` / `undo` 在执行器里没有对应的 PreserveKey（它们不是"别动某模块"，
 * 而是"别乱动/能撤回"），所以直接扩一批固定说法，避免同一个结尾占比过高。
 */
const ONLY_THIS_EXTRA = [
  '就改这一处', '别的别乱动', '只动我说的这块', '其他保持现状', '别的先别管',
  '不要顺手改别的', '除了这个别动', '就这一个要求', '只管这一处', '其他照旧',
  '别的都留原样', '只调这一项', '其余一概不动', '旁的地方不用碰', '别处都别折腾',
  '就按这个来', '别的维持不动', '只修这里', '不要连带动别的', '别的保持',
  '就动一下这儿', '其余都原样', '别再改其它地方', '只这一处需要处理',
];
const UNDO_EXTRA = [
  '改完能撤回', '要能一步退回去', '给我留个后悔的余地', '能还原到刚才',
  '不行就撤销', '得能退回去', '随时能撤', '保留上一版',
];

/** 取一条**执行器认得的**保护短语；词库那条不被识别就换兜底 */
function recognizedProtect(lex, key, nonce) {
  const bank = lex.protect[key] ?? [];
  if (key === 'onlyThis') return at([...bank, ...ONLY_THIS_EXTRA], nonce);
  if (key === 'undo') return at([...bank, ...UNDO_EXTRA], nonce);
  const probe = at(bank, nonce);
  if (probe && PRESERVE_PROBE[key] !== undefined && preservesOf(probe)[key]) return probe;
  const fallback = PROTECT_RECOGNIZED[key];
  if (fallback) return at(fallback, nonce);
  return probe;
}

/** 位置无关的窄峰说法（词库 `narrow` 里带具体频点，不能借给别的频点） */
const NARROW_PEAK = [
  '就那一小条顶', '那一小撮扎得慌', '有个小点凸起来', '窄窄的一溜特别冲',
  '一个小尖挑出来', '那一线特别硬', '很窄的一块往外顶', '细细一条顶着',
  '就一个小鼓包', '一个窄峰挑着耳朵', '就一个点往外顶', '很窄的一段冲出来',
];
const NARROW_DIP = [
  '就一个点凹下去', '一小段塌了个坑', '只有很窄的一段空着', '窄窄的一条陷进去',
  '有个小坑', '就一个小洼', '那一线特别虚', '很窄的一块被挖掉了',
  '就中间一小截空的', '一个窄谷把字吃了', '细细一条陷下去', '就一个点不够',
];

const POSITION_WORDS = /(?:\d|[一二三四五六七八九十百千两])\s*(?:赫兹|千赫|k|段|点)/;

function positionFree(bank) {
  return (bank ?? []).filter((s) => !POSITION_WORDS.test(s) && !/赫兹|千赫/.test(s));
}

/** 把「症状键」翻译成句框里能用的一个槽 */
function symptomOf(lex, key, nonce) {
  const bank = (key && lex.symptom[key]) || lex.symptom[Object.keys(lex.symptom)[0]];
  return at(bank, nonce);
}

// ---------------------------------------------------------------- 主流程
export function compose(cell, lex, options = {}) {
  const variant = options.variant ? `#${options.variant}` : '';
  const seed = hashStr(String(cell.compose_seed) + variant);
  const rng = mulberry(seed);
  const nonce = Math.floor(rng() * 100003);

  const tooLong = (s) => len(s) > 26;
  const protectOrder = [...(cell.protect ?? [])].sort((a, b) => (b in PRESERVE_PROBE ? 1 : 0) - (a in PRESERVE_PROBE ? 1 : 0));

  const ctx = {
    nonce,
    pkg: cell.package,
    scene: () => at(lex.scene, nonce + Math.floor(rng() * 997)),
    timing: () => {
      const bank = (lex.timing ?? []).filter((t) => !TIMING_BARE.test(t));
      return at(bank.length ? bank : lex.timing, nonce + Math.floor(rng() * 89));
    },
    cause: () => {
      // 「我已经把机箱风扇关掉了」这类**完成态**不能当「因为…」的原因用：
      // 它和「机箱风扇一直在响」摆在一句里会自相矛盾。
      const bank = (lex.cause ?? []).filter((c) => !/已经|关掉|换到|搬到|拔了|拆了|挪到/.test(c));
      const c = at(bank.length >= 8 ? bank : lex.cause, nonce + Math.floor(rng() * 131));
      return /^(因为|由于|谁让)/.test(c) ? c : `因为${c}`;
    },
    /** 句首开场语：只从「能独立成句」的那一批里挑 */
    open: () => {
      const bank = (lex.tone ?? []).filter((t) => len(t) >= 4 && OPENER_RE.test(t) && !OPENER_BAD.test(t));
      return bank.length >= 4 ? at(bank, nonce + Math.floor(rng() * 37)) : at(OPENER, nonce + Math.floor(rng() * 53));
    },
    /** 副词类请求：贴着动词，独立成句也读得通 */
    hedge: () => (planStrength(cell) === 'slight'
      ? at(HEDGE_REQUEST, nonce + Math.floor(rng() * 41))
      : at(REQUEST, nonce + Math.floor(rng() * 47))),
    req: () => at(REQUEST, nonce + Math.floor(rng() * 53)),
    tail: () => at(TAIL, nonce + Math.floor(rng() * 31)),
    tailText: () => at(TAIL_TEXT, nonce + Math.floor(rng() * 41)),
    both: () => at(bothWords, nonce + Math.floor(rng() * 29)),
    /** 时间副词直接贴在症状前面，不单独成句：「一开口字缩在后面」 */
    symptom: (i = 0) => symptomOf(lex, cell.symptom_keys[i], nonce + i * 17),
    // 有执行器语义的保留项（低音/高频/压缩…）优先说出口：只有它会进 `preservesOf`，
    // 说成「就改这一处」虽然也对，但审校核对时会与台账里的模块级保护项对不上。
    protect: () => (protectOrder.length ? recognizedProtect(lex, protectOrder[0], nonce) : ''),
    protect2: () => (protectOrder.length > 1 ? recognizedProtect(lex, protectOrder[1], nonce + 5) : ''),
    tooLong,
  };

  const built = [];   // [{frame, text}]
  const numeric = cell.numeric === true;
  const isClarify = cell.plan.status === 'clarify';
  const isUnsupported = cell.plan.status === 'unsupported';

  // 窄峰题要按「频点 + 带宽 + 增益」三槽说，不能走通用数值句框
  if (cell.tags.includes('narrow')) buildNarrow(ctx, cell, lex, built);
  else if (numeric) buildNumeric(ctx, cell, built);
  else if (isClarify) buildClarify(ctx, cell, lex, built);
  else if (isUnsupported) buildUnsupported(ctx, cell, lex, built);
  else if (needsActionFrame(cell)) buildAction(ctx, cell, lex, built);
  else if (cell.style) buildStyle(ctx, cell, lex, built);
  else if (cell.symptom_keys.length > 1) buildDual(ctx, cell, lex, built);
  else buildSingle(ctx, cell, lex, built);

  return finish({ cell, lex, built, options, nonce });
}

// ---------------------------------------------------------------- 单症状
function buildSingle(ctx, cell, lex, built) {
  const sy = () => ctx.symptom(0);
  const pr = () => ctx.protect();
  const tiSy = () => `${ctx.timing()}${sy()}`;
  const list = [
    ['单-开场加症状', () => phrase([ctx.open(), sy(), pr()])],
    ['单-场景叙述', () => phrase([ctx.scene(), sy(), pr()])],
    ['单-时机贴症状', () => phrase([tiSy(), ctx.hedge(), pr()])],
    ['单-原因交代', () => phrase([ctx.cause(), sy(), pr()])],
    ['单-条件句', () => phrase([`要是${sy()}`, ctx.req(), pr()])],
    ['单-场景加时机', () => phrase([ctx.scene(), tiSy(), pr()])],
    ['单-纯症状', () => phrase([sy(), pr()])],
    ['单-请求在前', () => phrase([ctx.req(), sy(), pr()])],
    ['单-症状加请求', () => phrase([sy(), ctx.hedge(), pr()])],
    ['单-症状加尾', () => phrase([sy(), pr() || ctx.tail()])],
  ];
  rotate(list, ctx.nonce).forEach(([name, fn], i) => built.push({ frame: name, text: fn(), end: PUNCT_END[i % PUNCT_END.length] }));
}

// ---------------------------------------------------------------- 双症状
function buildDual(ctx, cell, lex, built) {
  const syA = () => ctx.symptom(0);
  const syB = () => ctx.symptom(1);
  const pr = () => ctx.protect();
  const list = [
    ['双-场景并列', () => phrase([ctx.scene(), syA(), syB(), pr()])],
    ['双-请求夹中间', () => phrase([syA(), ctx.hedge(), syB(), pr()])],
    ['双-原因并列', () => phrase([ctx.cause(), syA(), syB(), pr()])],
    ['双-两件事', () => phrase([`${syA()}，${syB()}`, ctx.both(), pr()])],
    ['双-先急后缓', () => phrase([`${syA()}这个最要命`, syB(), ctx.req(), pr()])],
    ['双-纯并列', () => phrase([syA(), syB(), pr()])],
    ['双-时机并列', () => phrase([`${ctx.timing()}${syA()}`, syB(), pr()])],
    ['双-开场并列', () => phrase([ctx.open(), syA(), syB(), pr()])],
  ];
  rotate(list, ctx.nonce).forEach(([name, fn], i) => built.push({ frame: name, text: fn(), end: PUNCT_END[i % PUNCT_END.length] }));
}

// ---------------------------------------------------------------- 窄峰（D 包）
function buildNarrow(ctx, cell, lex, built) {
  const [hzRaw, , qRaw] = String(cell.note ?? '').split('|');
  const hz = Number(hzRaw) || 1250;
  const q = Number(qRaw) || 3;
  const pos = hzSpeech(hz);
  const qText = `带宽收到 ${q}`;
  const bandKey = cell.symptom_keys[0];
  const bandPhrase = () => symptomOf(lex, bandKey, ctx.nonce);
  const freeBank = positionFree(lex.symptom.narrow);
  // 方向必须与说法一致：削顶说「顶/扎」，补坑说「凹/空」
  const dip = cell.plan.ops.some((op) => op.kind === 'eq' && op.direction === 'more');
  const narrowPhrase = (i) => at(dip ? NARROW_DIP : (freeBank.length >= 6 ? freeBank : NARROW_PEAK), ctx.nonce + i * 7);
  const pr = () => ctx.protect();
  // 频点与带宽必须说出口：计划里是 `set freq` 与 `set q`，数值不在话里就会被判未接地
  const list = [
    ['窄-点频点', () => phrase([`${pos}${narrowPhrase(0)}`, qText, ctx.req(), pr()])],
    ['窄-场景点频', () => phrase([ctx.scene(), `${pos}那里${narrowPhrase(1)}`, qText, pr()])],
    ['窄-频段加频点', () => phrase([bandPhrase(), `${pos}这段${narrowPhrase(2)}`, qText, ctx.req()])],
    ['窄-先定位再要求', () => phrase([`我测了一下，${pos}${narrowPhrase(3)}`, qText, pr()])],
    ['窄-保护邻频', () => phrase([`${pos}${narrowPhrase(4)}`, qText, pr() || ctx.req()])],
    ['窄-条件', () => phrase([`如果${pos}那里${narrowPhrase(5)}`, qText, ctx.req()])],
    ['窄-原因', () => phrase([ctx.cause(), `${pos}${narrowPhrase(6)}`, qText, pr()])],
    ['窄-转述', () => phrase([`${ctx.scene()}，${pos}${narrowPhrase(7)}`, qText, ctx.req()])],
  ];
  rotate(list, ctx.nonce).forEach(([name, fn], i) => built.push({ frame: name, text: fn(), end: PUNCT_END[i % PUNCT_END.length] }));
}

// ---------------------------------------------------------------- 数值（set/offset）
/**
 * 数值句**不能**走 `phrase()` 的「超长就从头丢片段」——丢掉的往往正是带数值的那句，
 * 展开时会被判「数值未落地」。所以这里自己控制：只有保护短句可以牺牲。
 */
function numericSentence(optionalHead, coreClauses, pr) {
  const core = coreClauses.filter(Boolean).join('，');
  const withHead = optionalHead ? `${optionalHead}，${core}` : core;
  const candidates = [];
  if (pr) candidates.push(`${withHead}，${pr}`);
  candidates.push(withHead);
  for (const c of candidates) if (len(c) <= 56) return c + '。';
  return core + '。';
}

function buildNumeric(ctx, cell, built) {
  const pr = ctx.protect();
  const four = cell.bucket === 'fourFields';
  const list = [];
  if (four) {
    const [band, type, freq, q, gain] = String(cell.note ?? '').split('|');
    const tzh = EQ_TYPE_ZH[Number(type)];
    const head = `第 ${band} 段换${tzh}`;
    const c2 = `频点 ${hzSpeech(Number(freq))}`;
    const c3 = `Q 值 ${Number(q)}`;
    const c4 = `增益 ${Number(gain)} 分贝`;
    list.push(['四-逐项点名', () => numericSentence('', [head, c2, c3, c4], pr)]);
    list.push(['四-场景加四项', () => numericSentence(ctx.scene(), [head, c2, c3, c4], pr)]);
    list.push(['四-请求加四项', () => numericSentence(ctx.open(), [head, c2, c3, c4], '')]);
    list.push(['四-工程口吻', () => numericSentence('', [`第 ${band} 段：${tzh}`, c2, c3, c4], pr)]);
    list.push(['四-分号四项', () => {
      const core = [head, c2, c3, c4].join('；');
      return (len(core) <= 52 ? core : core.slice(0, 50)) + '。';
    }]);
  } else {
    const sets = cell.plan.ops.filter((op) => op.kind === 'set' || op.kind === 'offset');
    const speech = sets.map((op) => paramSpeech(op.param, op.value)).filter(Boolean);
    if (speech.length === 1) {
      const { zh, value, unit } = speech[0];
      const v = `${value}${unit ? ' ' + unit : ''}`;
      list.push(['值-点名设成', () => numericSentence(ctx.open(), [`${zh}设成 ${v}`], pr)]);
      list.push(['值-场景给值', () => numericSentence(ctx.scene(), [`${zh}给我放到 ${v}`], pr)]);
      list.push(['值-定在', () => numericSentence('', [`${zh}定在 ${v} 就行`], pr)]);
      list.push(['值-改成', () => numericSentence('', [`帮我把${zh}改成 ${v}`], pr)]);
      list.push(['值-工程', () => numericSentence('', [`${zh}：${v}`], pr || ctx.req())]);
      list.push(['值-带用途', () => numericSentence(ctx.scene(), [`${zh}按 ${v} 来`], pr)]);
    } else {
      const clauses = speech.map((s) => `${s.zh} ${s.value}${s.unit ? ' ' + s.unit : ''}`);
      list.push(['多值-并列', () => numericSentence('', clauses, pr)]);
      list.push(['多值-场景', () => numericSentence(ctx.scene(), clauses, pr)]);
      list.push(['多值-请求', () => numericSentence('', [`这几个值帮我设一下：${clauses.join('，')}`], pr)]);
      list.push(['多值-工程', () => numericSentence('', clauses, ctx.req())]);
    }
  }
  rotate(list, ctx.nonce).forEach(([name, fn], i) => built.push({ frame: name, text: fn(), end: '。' }));
}

// ---------------------------------------------------------------- 动作类（场景 / 音色 / 配方 / 撤销 / 确认层开关）
/**
 * 这些计划的答案**不是**「根据症状调参数」，而是「执行一个点名动作」。
 * 口令里必须真的出现场景名 / 音色名 / 配方名 / 撤销意图 / 开关名，否则标签与话术就分叉
 * （任务书 §六 的反例就是把「关机箱」换成麦克风静音）。
 */
const DICT = {
  scenes: { quiet: '安静房间', game: '游戏开黑', podcast: '播客', sing: '唱歌', custom: '自定义' },
  tones: { flat: '原声', vocal: '人声增强', warm: '温暖', bright: '明亮', custom: '自定义' },
  recipes: {
    speechLevel: '口播稳音', singDynamics: '歌声保留起伏', peakGuard: '防爆音保护',
    quietTail: '尾音保护', keyboardGap: '键盘空档', fanNoise: '风扇降噪',
    lowBoom: '低频轰鸣收敛', midForward: '中频靠前', highEss: '齿音收束',
    gentleGate: '轻手门控', meeting: '会议', liveGuard: '直播守护',
  },
  toggles: {
    noiseFloor: { zh: '环境降噪', on: ['把环境降噪打开', '环境降噪开起来'], off: ['把环境降噪关掉', '环境降噪先关'] },
    gate: { zh: '噪声门', on: ['把噪声门打开', '噪声门开一下'], off: ['把噪声门关掉', '噪声门先关'] },
    limiter: { zh: '防爆音', on: ['把防爆音打开', '防爆音开一下'], off: ['把防爆音关掉', '防爆音先关'] },
    compression: { zh: '压缩', on: ['把压缩打开', '压缩开一下'], off: ['把压缩关掉', '压缩先关'] },
    rgbMode: { zh: '灯效', on: ['把灯效打开', '灯亮起来'], off: ['把灯效关掉', '灯先关掉'] },
    mute: { zh: '麦克风静音', on: ['把我这路静音', '帮我静音', '先闭一下麦', '麦先关一下', '现在别收我声音'], off: ['取消静音', '把静音解开', '麦开回来'] },
    monitor: { zh: '监听', on: ['开监听', '我想听听自己', '把监听开来'], off: ['把监听关掉', '监听先关'] },
    multiband: { zh: '三分频动态', on: ['把三分频动态打开', '三分频开一下'], off: ['把三分频动态关掉', '三分频先关'] },
    signalMute: { zh: '电平信号静音', on: ['把电平信号静音打开', '电平信号别再送'], off: ['把电平信号静音关掉', '电平信号放开'] },
  },
};

const MUTE_SAY = '已静音，请用界面上的开关恢复';

function actionName(cell) {
  const op = cell.plan.ops?.[0];
  if (!op) return null;
  if (op.kind === 'scene') return { kind: 'scene', zh: DICT.scenes[op.scene] ?? op.scene };
  if (op.kind === 'tone') return { kind: 'tone', zh: DICT.tones[op.tone] ?? op.tone };
  if (op.kind === 'recipe') return { kind: 'recipe', zh: DICT.recipes[op.recipe] ?? op.recipe };
  if (op.kind === 'undo') return { kind: 'undo', zh: '撤销' };
  if (op.kind === 'toggle') {
    const entry = DICT.toggles[op.target] ?? { zh: op.target, on: [op.target], off: [op.target] };
    return { kind: 'toggle', zh: entry.zh, on: op.on, asks: op.on ? entry.on : entry.off };
  }
  return null;
}

function needsActionFrame(cell) {
  const opsList = cell.plan.ops ?? [];
  if (opsList.some((op) => op.kind === 'scene' || op.kind === 'tone' || op.kind === 'recipe' || op.kind === 'undo')) return true;
  return opsList.length === 1 && opsList[0].kind === 'toggle';
}

function buildAction(ctx, cell, lex, built) {
  const a = actionName(cell);
  const sy = cell.symptom_keys?.length ? ctx.symptom(0) : '';
  const pr = () => ctx.protect();
  let body;
  if (a.kind === 'scene') {
    body = [
      [`把场景切到${a.zh}`, [sy]],
      [`${ctx.scene()}，直接上${a.zh}那套`, []],
      [`用${a.zh}的场景`, []],
      [`帮我切到${a.zh}`, [sy]],
      [`${a.zh}那个模式套一下就好`, []],
      [`${ctx.req()}，换成${a.zh}`, []],
    ];
  } else if (a.kind === 'tone') {
    body = [
      [`音色换成${a.zh}`, [sy]],
      [`用${a.zh}那个音色`, []],
      [`${a.zh}最合适，切那个`, []],
      [`给我切到${a.zh}`, [sy]],
      [`换成${a.zh}试试`, []],
      [`${ctx.scene()}，音色调成${a.zh}`, []],
    ];
  } else if (a.kind === 'recipe') {
    body = [
      [`上${a.zh}那套`, [sy]],
      [`用${a.zh}的配方`, []],
      [`帮我套${a.zh}`, []],
      [`${a.zh}那个方案来一下`, []],
      [`直接加载${a.zh}`, [sy]],
      [`${ctx.scene()}，${a.zh}这套给我套上`, []],
    ];
  } else if (a.kind === 'undo') {
    // 撤销没有症状槽，四条必须靠场景/开场语/句尾拉开差别，否则不同单元会拼出同一句
    body = [
      [`${ctx.scene()}，刚才那步撤了`, []],
      [`退回上一步，${ctx.tailText()}`, []],
      [`把上一轮改动撤掉，${ctx.tailText()}`, []],
      [`${ctx.open()}，这一步不算，撤销`, []],
      [`回退一下，${ctx.tailText()}`, []],
      [`刚才调的不算数，${ctx.tailText()}`, []],
      [`${ctx.scene()}，上一步别算`, []],
      [`${ctx.open()}，这一步重来，先撤销`, []],
      [`${ctx.scene()}，撤回到调之前`, []],
      [`${ctx.open()}，刚才那下不算`, []],
    ];
  } else {
    const ask = at(a.asks, ctx.nonce);
    body = [
      [ask, []],
      [`${ask}，谢谢`, []],
      [`${ctx.scene()}，${ask}`, []],
      [`帮我${ask}`, [sy]],
      [`${ask}一下吧`, []],
      [`${ctx.req()}，${ask}`, [sy]],
      [`${ctx.open()}，${ask}`, []],
      [`${ask}，${ctx.tail()}`, []],
      [`${ctx.timing()}${ask}`, []],
      [`${ask}，别的不动`, []],
    ];
  }
  rotate(body, ctx.nonce).forEach(([head, extra], i) => {
    const parts = [head, ...extra.filter(Boolean), pr()];
    built.push({ frame: `动作-${a.kind}-${i % 3}`, text: phrase(parts, PUNCT_END[i % PUNCT_END.length]) });
  });
}

/** 数值类单元的执行播报：说的是**设成了多少** */
function numericSay(cell) {
  if (cell.bucket === 'fourFields') {
    const band = String(cell.note ?? '').split('|')[0];
    return `第 ${band} 段四项按你说的设好`;
  }
  const op = (cell.plan.ops ?? []).find((o) => o.kind === 'set' || o.kind === 'offset');
  if (!op) return null;
  const speech = paramSpeech(op.param, op.value);
  if (!speech) return null;
  return `${speech.zh}已设为 ${speech.value}${speech.unit ? ' ' + speech.unit : ''}`;
}

// ---------------------------------------------------------------- 播报与理由：从计划反推
const TARGET_SAY = {
  brightness: { more: '顶上提亮了', less: '收了点亮度' },
  warmth: { more: '中低垫厚了', less: '减了点厚' },
  lowEnd: { more: '低频垫了点', less: '低频收了' },
  muddiness: { more: '闷感加了点', less: '闷感化开了' },
  clarity: { more: '人声靠前了', less: '人声退后了' },
  sibilance: { more: '齿音多了点', less: '齿音压了' },
  harshness: { more: '毛刺多了点', less: '刺感柔化了' },
  noiseFloor: { more: '留了环境声', less: '底声压下档' },
  compression: { more: '强弱稳了', less: '起伏放开了' },
  loudness: { more: '整体响了些', less: '整体轻了些' },
  gate: { more: '门收紧了', less: '门放宽了' },
  limiter: { more: '爆音兜住了', less: '保护放松了' },
  rgbMode: { more: '灯效换了', less: '灯效换回来了' },
};

const TARGET_ZH = {
  brightness: '明亮度', warmth: '厚度', lowEnd: '低频量感', muddiness: '闷感', clarity: '人声清晰度',
  sibilance: '齿音', harshness: '毛刺', noiseFloor: '持续底声', compression: '强弱起伏',
  loudness: '响度', gate: '停顿噪声', limiter: '瞬态爆音', rgbMode: '灯效',
};

/** 理由里的方向词：compression.more 是「压得更紧」，不能写成「起伏加强」 */
const RATIONALE_DIR = {
  compression: { more: '压缩加强（动态更稳）', less: '压缩放松（起伏回来）' },
  gate: { more: '门限收紧（更早关门）', less: '门限放宽（更晚关门）' },
  limiter: { more: '限幅收紧（更早兜住）', less: '限幅放松（少介入）' },
  noiseFloor: { more: '降噪减弱（多留环境声）', less: '降噪加强（底声更小）' },
};

const CONFIRM_TARGETS = new Set(['mute', 'monitor', 'signalMute']);

const TOGGLE_ZH = {
  noiseFloor: '环境降噪', gate: '噪声门', limiter: '防爆音', compression: '压缩',
  multiband: '三分频动态', rgbMode: '灯效', mute: '麦克风静音', monitor: '监听', signalMute: '电平信号静音',
};

const PROTECT_ZH = {
  high: '高频', low: '低频', brightness: '亮度', enc: '环境降噪', gate: '噪声门',
  comp: '压缩', limiter: '限幅', loudness: '响度', onlyThis: '其余字段', undo: '可撤销',
};

/** 追问句里出现这些词，才算「问到了本题」 */
const QUESTION_HINTS = {
  warmth: ['厚', '薄', '暖', '冷', '闷'],
  brightness: ['亮', '暗', '清', '透'],
  clarity: ['清', '靠前', '靠后', '字'],
  lowEnd: ['低', '沉', '轰'],
  muddiness: ['闷', '糊', '浑'],
  sibilance: ['齿', '刺', '尖'],
  noiseFloor: ['噪', '底', '沙', '环境'],
  compression: ['稳', '起伏', '大小', '压'],
  gate: ['门', '停顿', '尾音'],
  limiter: ['爆', '破', '限'],
};

/**
 * 追问句按本题关键词挑。
 * 之前是从池子里随机抽，审校发现「整句都糊还是字尾粘」被挂到冷暖题上。
 */
function pickQuestion(lex, cell) {
  const bank = lex.question ?? [];
  if (!bank.length) return '';
  const hints = new Set();
  for (const key of cell.symptom_keys ?? []) {
    for (const h of QUESTION_HINTS[key.split('.')[0]] ?? []) hints.add(h);
  }
  if (cell.style) for (const h of ['厚', '稳', '亮', '低', '音高', '沙']) hints.add(h);
  const scored = bank.map((q, i) => ({ q, i, score: [...q].filter((ch) => hints.has(ch)).length }));
  scored.sort((a, b) => b.score - a.score || (a.i - b.i));
  const best = scored.filter((s) => s.score === scored[0].score);
  return best[hashStr(cell.compose_seed) % best.length].q;
}

/** 计划里第一条 tune/eq 的力度，用于决定句子里能不能说「稍微」 */
function planStrength(cell) {
  const op = (cell.plan.ops ?? []).find((o) => o.kind === 'tune' || o.kind === 'eq');
  return op?.strength ?? 'medium';
}

/**
 * 执行播报：**按计划逐条说做了什么**。
 *
 * 之前是从词库 `say` 里抽一句，双动作行只播报了一个动作（人工审校 15 行），
 * 而任务书 §三 要求「话术与回读一致」。改成从 ops 直接生成，保证一致。
 */
function sayForPlan(cell) {
  const clauses = [];
  for (const op of cell.plan.ops ?? []) {
    if (op.kind === 'tune') {
      clauses.push(TARGET_SAY[op.target]?.[op.direction] ?? `${TARGET_ZH[op.target] ?? op.target}动了`);
    } else if (op.kind === 'eq') {
      if (typeof op.band === 'number') {
        const field = op.field ?? 'gain';
        clauses.push(field === 'gain'
          ? `第 ${op.band} 段${op.direction === 'more' ? '抬了一点' : '削了一点'}`
          : `第 ${op.band} 段${field === 'q' ? '带宽' : '频点'}调了`);
      } else {
        clauses.push(`${Math.round(op.centerHz)} 赫兹那点${op.direction === 'more' ? '抬起来了' : '压下去了'}`);
      }
    } else if (op.kind === 'set' || op.kind === 'offset') {
      const speech = paramSpeech(op.param, op.value);
      if (speech) clauses.push(`${speech.zh}设为 ${speech.value}${speech.unit ? ' ' + speech.unit : ''}`);
    } else if (op.kind === 'toggle') {
      clauses.push(`${op.on ? '打开' : '关闭'}了${TOGGLE_ZH[op.target] ?? op.target}`);
    } else if (op.kind === 'scene') {
      clauses.push(`场景切到${DICT.scenes[op.scene] ?? op.scene}`);
    } else if (op.kind === 'tone') {
      clauses.push(`音色换成${DICT.tones[op.tone] ?? op.tone}`);
    } else if (op.kind === 'recipe') {
      clauses.push(`套上${DICT.recipes[op.recipe] ?? op.recipe}`);
    } else if (op.kind === 'undo') {
      clauses.push('已退回上一轮');
    }
  }
  // 30 字是契约上限（llm.MAX_SAY_CHARS）：按顺序装，装不下的整条舍弃，绝不截半句
  const kept = [];
  for (const clause of clauses) {
    const next = [...kept, clause].join('，');
    if ([...next].length > 24) break;
    kept.push(clause);
  }
  let text = (kept.length ? kept : clauses.slice(0, 1)).join('，');
  if ((cell.protect ?? []).length && !/未动|别处/.test(text) && [...text].length <= 21) text += '，别处未动';
  return text;
}

/**
 * 标注理由：从计划与保护项反推，确保与本行话术/动作不矛盾。
 *
 * 之前是从词库理由池随机抽一句，人工审校 72 行里约 48 行与动作矛盾，
 * 那样的审校记录没法用来裁决。
 */
function rationaleFor(cell) {
  const protect = cell.protect ?? [];
  const targetText = (cell.plan.ops ?? []).map((op) => {
    if (op.kind === 'tune') return `${TARGET_ZH[op.target] ?? op.target}${op.direction === 'more' ? '加强' : '减弱'}（${op.strength}）`;
    if (op.kind === 'eq') {
      const field = op.field ?? 'gain';
      const fieldZh = { gain: '增益', q: '带宽', freq: '频点' }[field] ?? field;
      return typeof op.band === 'number'
        ? `第 ${op.band} 段${fieldZh}${op.direction === 'more' ? '上调' : '下调'}（${op.strength}）`
        : `${Math.round(op.centerHz)} 赫兹窄峰${op.direction === 'more' ? '轻抬' : '轻削'}（${op.strength}）`;
    }
    if (op.kind === 'set' || op.kind === 'offset') {
      const speech = paramSpeech(op.param, op.value);
      return speech ? `${speech.zh} ${speech.value}${speech.unit ? ' ' + speech.unit : ''}` : op.param;
    }
    if (op.kind === 'toggle') return `${op.on ? '打开' : '关闭'}${TOGGLE_ZH[op.target] ?? op.target}`;
    if (op.kind === 'scene') return `切场景 ${DICT.scenes[op.scene] ?? op.scene}`;
    if (op.kind === 'tone') return `换音色 ${DICT.tones[op.tone] ?? op.tone}`;
    if (op.kind === 'recipe') return `套配方 ${DICT.recipes[op.recipe] ?? op.recipe}`;
    if (op.kind === 'undo') return '撤销上一轮';
    return op.kind;
  }).filter(Boolean);

  if (cell.plan.status === 'clarify') {
    const what = cell.style ? `风格词「${cell.style}」` : (cell.symptom_keys ?? []).join(' / ') || '诉求';
    return `${what} 有两种合理解释、原话没给优先级，按仓库规则先追问、本轮零写入；初态 ${cell.state_label}`;
  }
  if (cell.plan.status === 'unsupported') {
    const tag = (cell.tags ?? []).filter((t) => ['pitch', 'consult', 'object', 'unsupported'].includes(t)).join('/') || '能力边界';
    return `诉求落在设备能力之外（${tag}），本轮不写参数，只给替代做法；初态 ${cell.state_label}`;
  }
  let text = `按原话取 ${targetText.join('、')}`;
  text += protect.length
    ? `；原话要求保留 ${protect.map((k) => PROTECT_ZH[k] ?? k).join('、')}，动作刻意避开这些字段`
    : '；原话没有额外保留项';
  text += `；初态 ${cell.state_label}`;
  return text;
}

/** 动作类单元的执行播报：说的是**做了什么动作**，不是听感 */function actionSay(cell) {
  const a = actionName(cell);
  if (!a) return null;
  if (a.kind === 'scene') return `场景切到${a.zh}`;
  if (a.kind === 'tone') return `音色换成${a.zh}`;
  if (a.kind === 'recipe') return `已套上${a.zh}`;
  if (a.kind === 'undo') return '已退回上一轮';
  if (a.kind === 'toggle') {
    if (a.zh === '麦克风静音' && a.on) return MUTE_SAY;
    return a.on ? `已打开${a.zh}` : `已关闭${a.zh}`;
  }
  return null;
}

// ---------------------------------------------------------------- 追问
function buildClarify(ctx, cell, lex, built) {
  const AMBIGUOUS = ['我也说不好要哪种', '就想要那个感觉', '描述不上来', '说不清差在哪', '反正就是不太对'];
  const styleTxt = cell.style ? at(lex.style?.[cell.style] ?? [], ctx.nonce) : '';
  const sy = cell.symptom_keys.length ? ctx.symptom(0) : '';
  const sy2 = cell.symptom_keys.length > 1 ? ctx.symptom(1) : '';
  const core = styleTxt || sy || at(AMBIGUOUS, ctx.nonce);
  const list = [
    ['问-场景加风格', () => phrase([ctx.scene(), core, sy2], '。')],
    ['问-拿不准', () => phrase([ctx.open(), core, at(AMBIGUOUS, ctx.nonce + 3)], '。')],
    ['问-两件事', () => phrase([ctx.scene(), sy, sy2, ctx.req()], '。')],
    ['问-只说一个词', () => phrase([core], '。')],
    ['问-听不出区别', () => phrase([core, '可我分辨不出差别'], '。')],
    ['问-先别动', () => phrase([ctx.open(), core, '你先别动', ctx.tail()], '。')],
  ];
  rotate(list, ctx.nonce).forEach(([name, fn], i) => built.push({ frame: name, text: fn(), end: PUNCT_END[i % PUNCT_END.length] }));
}

// ---------------------------------------------------------------- 做不到
function buildUnsupported(ctx, cell, lex, built) {
  const pool = pickUnsupported(cell, lex);
  const bank = (lex.unsupported ?? []).filter((u) => u && typeof u.text === 'string');
  for (let i = 0; i < 8; i++) {
    const base = pool[i % pool.length];
    const slot = ctx.nonce + i * 37;
    const prefix = slot % 3 === 0 ? ctx.scene() : slot % 3 === 1 ? (ctx.open() || '') : '';
    const suffix = slot % 4 === 0 ? ctx.tail() : slot % 4 === 1 ? ctx.timing() : '';
    // 播报跟着**这一条**走：按整句相等找，找不到再按包含找
    const entry = bank.find((u) => base === u.text) ?? bank.find((u) => base.includes(u.text)) ?? bank.find((u) => u.text.includes(base));
    built.push({
      frame: `做不到-${i % 4}`,
      text: phrase([prefix, base, suffix], PUNCT_END[i % PUNCT_END.length]),
      say: entry?.say,
    });
  }
}

function pickUnsupported(cell, lex) {
  const bank = (lex.unsupported ?? []).filter((u) => u && typeof u.text === 'string');
  const texts = bank.map((u) => u.text);
  const pitch = texts.filter((t) => /半音|音高|男声|女声|变声|基频|八度|调薄|调低/.test(t));
  const consult = texts.filter((t) => /干什|怎么|多少|吗|哪|要不要|需不需要/.test(t));
  if (cell.tags.includes('pitch') && pitch.length >= 4) return rotateList(pitch, cell.compose_seed);
  if (cell.tags.includes('consult') && consult.length >= 4) return rotateList(consult, cell.compose_seed);
  if (cell.tags.includes('object')) {
    const obj = texts.filter((t) => /装修|楼上|窗外|邻居|风扇|空调|蝉/.test(t));
    if (obj.length >= 4) return rotateList(obj, cell.compose_seed);
  }
  if (texts.length >= 4) return rotateList(texts, cell.compose_seed);
  return cell.tags.includes('pitch') ? PITCH_ASK : CONSULT;
}

function rotateList(list, seedText) {
  const start = hashStr(String(seedText)) % list.length;
  return Array.from({ length: list.length }, (_, i) => list[(start + i) % list.length]);
}

function rotate(list, nonce) {
  const start = nonce % list.length;
  return Array.from({ length: list.length }, (_, i) => list[(start + i) % list.length]);
}

// ---------------------------------------------------------------- 风格词（E 包）
function buildStyle(ctx, cell, lex, built) {
  const word = cell.style;
  const styleBank = lex.style?.[word] ?? [];
  const pickStyle = (i) => at(styleBank.length ? styleBank : [word], ctx.nonce + i * 13);
  const pr = () => ctx.protect();
  const list = [
    ['风格-场景带目标', () => phrase([ctx.scene(), pickStyle(0), pr()])],
    ['风格-直接诉求', () => phrase([ctx.open(), pickStyle(1), pr()])],
    ['风格-保护优先', () => phrase([pickStyle(2), pr() || ctx.req()])],
    ['风格-转述用途', () => phrase([`${ctx.scene()}想要${pickStyle(3)}`, pr()])],
    ['风格-加限定', () => phrase([pickStyle(4), ctx.tail() || pr()])],
    ['风格-不要这个', () => phrase([`别弄得${at(lex.symptom['warmth.less'] ?? ['太厚'], ctx.nonce)}，${pickStyle(5)}`])],
    ['风格-场景', () => phrase([ctx.scene(), pickStyle(6), pr()])],
    ['风格-尾补', () => phrase([ctx.open(), pickStyle(7), ctx.req()])],
  ];
  rotate(list, ctx.nonce).forEach(([name, fn], i) => built.push({ frame: name, text: fn(), end: PUNCT_END[i % PUNCT_END.length] }));
}

// ---------------------------------------------------------------- 收尾与自检
const BAD_TEXT = /(?:eq\.band[1-7]|comp\.|noisegate\.|limit\.|drc3\.|enc\.|rgb\.|mic\.)/i;
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/u;

/**
 * 计划里必须出现的数值（set/offset）。
 *
 * 不能用「子串相等」判断：频点 1250 在口语里可以写成「1.25 千赫兹」，
 * 执行器的 `groundedParamValue()` 会按单位换算判定通过，而朴素的 `includes('1250')` 会误杀。
 * 所以每个参数给一组可接受写法。
 */
function requiredNumbers(plan) {
  const out = [];
  for (const op of plan.ops) {
    if (op.kind !== 'set' && op.kind !== 'offset') continue;
    const speech = paramSpeech(op.param, op.value);
    if (!speech) continue;
    const forms = new Set([speech.value]);
    const raw = Number(op.value);
    if (speech.unit === '赫兹' && Math.abs(raw) >= 1000) forms.add(String(Number((raw / 1000).toFixed(3))));
    if (speech.unit === '毫秒') forms.add(String(Number(raw.toFixed(3))));
    if (!speech.unit) forms.add(String(raw));
    out.push({ param: op.param, forms: [...forms] });
  }
  return out;
}

function finish({ cell, lex, built, options, nonce = 0 }) {
  const problems = [];
  const out = [];
  const usedFrames = [];
  let sayFromFrame = '';
  const local = new Set();
  const required = requiredNumbers(cell.plan);
  const preserveAll = preservesOf('');
  // 台账里只承诺「有声学语义」的那一项：其它（onlyThis / undo）没有 PreserveKey，
  // 说了也不会进 preservesOf，不能拿去做一致性断言
  const intended = cell.protect.filter((k) => k in preserveAll).slice(0, 1);
  const allowsDigits = cell.numeric === true || cell.tags.includes('narrow');

  /**
   * 一句话能不能进成品。补齐句与句框句走**同一套**判据——
   * 之前补齐路径不验保留项，结果台账里写了「低音别动」的行却没有这句话。
   */
  const accept = (text, where) => {
    if (!text) return false;
    if (len(text) < 6) { problems.push(`${where} 过短：${text}`); return false; }
    if (!/[\u4e00-\u9fff]/.test(text)) { problems.push(`${where} 无中文：${text}`); return false; }
    if (BAD_TEXT.test(text)) { problems.push(`${where} 含参数 ID：${text}`); return false; }
    if (EMOJI.test(text)) { problems.push(`${where} 含 emoji：${text}`); return false; }
    if (!allowsDigits && /\d/.test(text)) { problems.push(`${where} 非数值单元含阿拉伯数字：${text}`); return false; }
    if (local.has(text)) return false;
    for (const need of required) {
      if (!need.forms.some((f) => text.includes(f))) { problems.push(`${where} 数值未落地：${text}`); return false; }
    }
    const detected = preservesOf(text);
    const spoken = Object.keys(detected).filter((k) => detected[k]);
    if (intended.length && !intended.every((k) => spoken.includes(k))) {
      problems.push(`${where} 保留项没说出口 ${intended.join(',')}：${text}`);
      return false;
    }
    const extra = spoken.filter((k) => !intended.includes(k));
    if (extra.length) { problems.push(`${where} 多出未登记的保留项 ${extra.join(',')}：${text}`); return false; }
    local.add(text);
    return true;
  };

  for (const item of built) {
    if (out.length >= 4) break;
    const text = (item.text ?? '').trim();
    if (!accept(text, item.frame ?? '句框')) continue;
    out.push(text);
    usedFrames.push(item.frame);
    if (item.say) sayFromFrame = item.say;
  }

  if (out.length < 4) {
    // 不足 4 条：用纯症状句 / 通用请求句补齐。补齐句也要带保留项与数值，
    // 否则这一行的口令就兑现不了它的标签。
    const filler = cell.symptom_keys.map((k) => symptomOf(lex, k, 1)).filter(Boolean).join('，');
    const base = filler || (cell.style ? cell.style : '帮我看看这个声音');
    const numberClause = required
      .map((need) => `${PARAM_ZH[need.param]?.[0] ?? need.param} ${need.forms[0]}`)
      .join('，');
    for (let i = 0; out.length < 4 && i < 60; i++) {
      const head = i % 3 === 0 ? at(lex.scene, nonce + i * 13) : i % 3 === 1 ? at(OPENERS_ALL, nonce + i * 17) : '';
      const keepClause = intended.length ? recognizedProtect(lex, intended[0], nonce + i * 19) : at(TAIL, nonce + i * 7);
      const t = phrase([head, numberClause, base, keepClause, at(REQUEST, nonce + i * 11)], '。');
      if (!accept(t, '补齐')) continue;
      out.push(t);
      usedFrames.push('补齐');
    }
  }
  if (out.length < 4) throw new Error(`${cell.cell_id} 组句不足 4 条：${problems.slice(0, 4).join(' | ')}`);
  if (problems.length && options.strict) {
    throw new Error(`${cell.cell_id} 组句问题：\n  ${problems.slice(0, 6).join('\n  ')}`);
  }

  // 播报 / 追问 / 理由
  let question = '';
  let say = '';
  if (cell.plan.status === 'clarify') {
    question = pickQuestion(lex, cell);
    say = '';
  } else if (cell.plan.status === 'unsupported') {
    say = sayFromFrame || '这条设备做不到，我给你替代办法';
  } else if ((cell.plan.ops ?? []).some((op) => op.kind === 'toggle' && CONFIRM_TARGETS.has(op.target))) {
    // 确认层：本轮零写入，播报必须说「等你确认」，不能说「已静音」
    const op = (cell.plan.ops ?? []).find((o) => o.kind === 'toggle' && CONFIRM_TARGETS.has(o.target));
    say = `${TOGGLE_ZH[op.target]}需要你确认后才执行`;
  } else if (cell.numeric && numericSay(cell)) {
    say = numericSay(cell);
  } else if (actionSay(cell)) {
    say = actionSay(cell);
  } else {
    // 按计划逐条播报，保证双动作行不会只播报一个
    say = sayForPlan(cell);
  }
  const rationale = rationaleFor(cell);

  return {
    cell_id: cell.cell_id,
    utterances: out,
    say,
    ...(cell.plan.status === 'clarify' ? { question } : {}),
    rationale: rationale || '按原话取方向与力度，保护项来自用户原话',
    frames: usedFrames,
    problems,
  };
}

export { paramSpeech, hzSpeech, positionFree, NARROW_PEAK, NARROW_DIP, REQUEST, CONSULT, PITCH_ASK, REQUEST as REQUESTS };
