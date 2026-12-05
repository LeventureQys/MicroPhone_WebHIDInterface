/**
 * C 包 · 声线用语到听感约束（任务书 §3C、§5 表的 C 行）。
 *
 * 词卡来自 `research/voice-styles.jsonl`（检索日 2026-12-02，见 research/sources.jsonl）。
 * 每张卡至少六类：单点名需要消歧 / 用户解释想要什么 / 同词另一解释 / 嫌当前太像该风格 /
 * 禁改项 / 超能力要求；有真实歧义的词另加 ASR 最小对照（C6）。
 *
 * 硬约束：
 *  - 不许"看到角色词就填同一套 DSP 数值"：每张卡的方向由该词的语义单独决定；
 *  - 设备做不到的属性（音高、共振峰、语速、年龄感、气声、混响）一律 `unsupported`；
 *  - `warmth.more` 会连带把第 7 段拉低 1 dB（kb.ts），所以"要厚但要保高频"的卡
 *    不能用 warmth，只能动第 3 段的单点增益——这正是 §3C 表里御姐那条的坑。
 */
import {
  STATES, tune, eq, set, planOk, planClarify, planUnsupported,
} from './common.mjs';
import { buildFamilies } from './fill.mjs';

const eqg = (band, direction, strength = 'slight') => eq(band, 'gain', direction, strength);
/**
 * 每个 tune 目标会碰到哪几段（取自 `contract/kb.ts` 的 gainRules，2026-12-02 快照）。
 *
 * 这里只用它做**冲突检查**：族定义里写的保护项如果正好是本轮动作要动的段，
 * 那么"保护"就是自相矛盾，必须把该保护项剔掉，而不是让标签与差分打架。
 * 动作方向与档位仍然来自卡片里的人工决定，不由这张表推导。
 */
const TARGET_BANDS = {
  brightness: [6, 7], warmth: [3, 7], lowEnd: [3], muddiness: [4, 7],
  clarity: [5, 6], sibilance: [6, 7], harshness: [5, 6],
  noiseFloor: [], compression: [], gate: [], limiter: [], loudness: [],
};

function safePreserve(plan, list) {
  const touched = new Set();
  for (const op of plan) {
    if (op.kind === 'eq') touched.add(op.band);
    if (op.kind === 'tune') for (const band of TARGET_BANDS[op.target] ?? []) touched.add(band);
  }
  return (list ?? []).filter((id) => {
    const m = /^eq\.band(\d)\./.exec(id);
    if (!m) return true;
    return !touched.has(Number(m[1]));
  });
}
const CTX = ['', '直播里', '录音的时候', '开会时', '配音这一段', '录有声书的时候', '这条口播里', '网课这边', '试音的时候', '读脚本的时候', '跟人连麦时', '剪片回听时', '第二条录音里，', '深夜录音时，', '白天试音时，', '换个房间录，'];
const CTX_SLOT = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
const ctx = (sel) => (sel.ctx ? `${CTX[sel.ctx]}，` : '');
const DEG = ['slight', 'medium', 'strong'];

/**
 * 词卡规格。
 * `desire`/`complaint`/`preserve`/`other`/`beyond`/`alone` 六个类是必填的；
 * `other` 与 `beyond` 的文本与标签逐字手写，因为这两类最容易出现"同词异义"和"越界"。
 */
export const CARDS = {
  御姐: {
    group: '角色声线', dims: ['warmth', 'lowEnd', 'clarity'], nonDsp: ['语速', '表演', '年龄感', '音高'],
    desire: [tune('warmth', 'more', 'slight')],
    desireSay: '加一点厚度，高频留着',
    complaint: [eqg(3, 'less', 'slight')],
    complaintSay: '低中频收一点，别那么稳',
    preserve: [eqg(3, 'more', 'slight')],
    preserveSay: '厚度加一点，高音没动',
    preserveTexts: ['想要御姐那种稳，但高音别削', '往御姐靠一点，高音要保留'],
    preservePlan: [eqg(3, 'more', 'slight')],
    preserveList: ['eq.band6.gain', 'eq.band7.gain'],
    other: [tune('warmth', 'more', 'medium')],
    otherSay: '按暖声加厚',
    otherTexts: ['我说的御姐是成熟女声那种，不是低音炮', '御姐音那种稳重感，别做得太厚'],
    aloneQuestion: '想要稳还是更厚？',
    beyond: '麦克风效果器不能改年龄感',
    beyondTexts: ['能不能让我听起来像三十岁', '把年龄感往御姐方向调'],
    note: '「高音别削」与 warmth.more 冲突：warmth 会把第 7 段拉低 1 dB，所以只能动第 3 段单点',
  },
  萝莉: {
    group: '角色声线', dims: ['brightness', 'sibilance', 'clarity'], nonDsp: ['音高', '年龄感', '表演'],
    desire: [tune('brightness', 'more', 'slight')],
    desireSay: '提亮一点，音高不动',
    complaint: [eqg(6, 'less', 'slight')],
    complaintSay: '高频收一点，别那么尖',
    preserve: [tune('brightness', 'more', 'slight')],
    preserveSay: '亮度加了，音高没动',
    preserveTexts: ['想要萝莉音的清亮感，音高保持现在这样', '萝莉一点，但别给我变调'],
    preservePlan: [tune('brightness', 'more', 'slight')],
    preserveList: [],
    other: [tune('brightness', 'more', 'medium')],
    otherSay: '按清亮方向提',
    otherTexts: ['萝莉音那种甜甜的亮，不是做作', '萝莉感我指的是亮，不是幼稚'],
    aloneQuestion: '想要更亮还是更甜？',
    beyond: '不支持实时升高音高变童声',
    beyondTexts: ['把音高升四个半音变童声', '帮我把声音变成小萝莉的音高'],
    asr: null,
    note: '角色名不等于移调：允许适度修饰亮度，保护音高',
  },
  正太: {
    group: '角色声线', dims: ['brightness', 'clarity', 'sibilance'], nonDsp: ['音高', '语速', '年龄感'],
    desire: [tune('clarity', 'more', 'slight')],
    desireSay: '吐字清楚一点',
    complaint: [eqg(5, 'less', 'slight')],
    complaintSay: '中高频收一点',
    preserve: [tune('clarity', 'more', 'slight')],
    preserveSay: '清晰度加了，音高没动',
    preserveTexts: ['正太感我说的是轻快、吐字清楚，不用替我变声', '要正太那种清楚，别改我的声音'],
    preservePlan: [tune('clarity', 'more', 'slight')],
    preserveList: ['eq.band6.gain', 'eq.band7.gain'],
    other: [tune('clarity', 'more', 'medium')],
    otherSay: '按清楚的方向提',
    otherTexts: ['正太音是不是就是把音调高', '正太那种少年感和音高有关吗'],
    aloneQuestion: '要更清楚还是更亮？',
    beyond: '语速、表演和年龄感没有可写字段',
    beyondTexts: ['把语速调快一点做成少年感', '帮我演出正太的感觉'],
    note: '只对能改善的清晰度制定动作，播报说清能完成的部分',
  },
  青叔: {
    group: '角色声线', dims: ['lowEnd', 'warmth', 'muddiness'], nonDsp: ['音高', '年龄感', '气声'],
    desire: [eqg(3, 'more', 'slight')],
    desireSay: '低中频加一点厚度',
    complaint: [eqg(4, 'less', 'slight')],
    complaintSay: '把闷的地方收一收',
    preserve: [eqg(3, 'more', 'slight')],
    preserveSay: '厚度加了，嗓子没压',
    preserveTexts: ['要青叔那种厚一点的感觉，别把嗓子压低', '青叔的厚度要有，但别改音高'],
    preservePlan: [eqg(3, 'more', 'slight')],
    preserveList: ['eq.band4.gain'],
    other: [eqg(4, 'less', 'slight')],
    otherSay: '先收闷感再说',
    otherTexts: ['青叔音是不是要更低', '我说的是厚，不是低沉'],
    aloneQuestion: '要更厚还是更低沉？',
    beyond: '音高和年龄感都不可写',
    beyondTexts: ['把嗓子压低两个半音做青叔', '帮我加一点青叔那种气声'],
    asr: '亲书',
    note: '「亲书」是它的疑似 ASR 误识（见 C6）；厚度走第 3 段单点，不走 warmth',
  },
  低沉: {
    group: '音质质感', dims: ['lowEnd', 'warmth', 'loudness', 'muddiness'], nonDsp: ['音高', '情绪'],
    desire: [eqg(3, 'more', 'slight')],
    desireSay: '低频加一点',
    complaint: [tune('brightness', 'more', 'slight')],
    complaintSay: '提亮点，低频没动',
    preserve: [tune('brightness', 'more', 'slight')],
    preserveSay: '提亮一点，低频保留',
    preserveTexts: ['我的声音已经太低沉了，想亮一点，低频保持', '太低沉了，提亮，但别削低频'],
    preservePlan: [tune('brightness', 'more', 'slight')],
    preserveList: ['eq.band3.gain', 'eq.band4.gain'],
    other: [tune('lowEnd', 'less', 'slight')],
    otherSay: '先收低频',
    otherTexts: ['低沉指的不是音量低，是音色', '我说低沉是音高那种，不是声音小'],
    aloneQuestion: '是音色低沉还是音量小？',
    beyond: '音高与情绪都不可写',
    beyondTexts: ['把声音变低两个半音', '帮我做得语气更低落些'],
    asr: '低层',
    note: 'SpeechCraft 同一页里「低沉」既指音调低也指音量低；同词异义必须分开',
  },
  磁性: {
    group: '音质质感', dims: ['lowEnd', 'warmth', 'compression', 'harshness'], nonDsp: ['气声', '共鸣'],
    desire: [eqg(3, 'more', 'slight'), tune('compression', 'less', 'slight')],
    desireSay: '低区加厚，动态别压太死',
    complaint: [tune('muddiness', 'less', 'slight')],
    complaintSay: '厚过头了，收点闷',
    preserve: [eqg(3, 'more', 'slight')],
    preserveSay: '加厚一点，高频不动',
    preserveTexts: ['要磁性一点，但别把齿音弄出来', '磁性那种厚，高频别削'],
    preservePlan: [eqg(3, 'more', 'slight')],
    preserveList: ['eq.band6.gain', 'eq.band7.gain'],
    other: [tune('harshness', 'less', 'slight')],
    otherSay: '先柔化毛刺',
    otherTexts: ['磁性是不是就是加低频', '磁性感和厚实有什么区别'],
    aloneQuestion: '要更厚还是更柔？',
    beyond: '气声与共鸣不可写',
    beyondTexts: ['加一点磁性那种气声', '让我的胸腔共鸣更强'],
    note: '容易与「厚实」混：两者都落 lowEnd，但磁性还要柔化齿音、加轻压缩',
  },
  少年音: {
    group: '角色声线', dims: ['brightness', 'clarity', 'sibilance'], nonDsp: ['音高', '年龄感'],
    desire: [tune('clarity', 'more', 'slight')],
    desireSay: '把字头提清楚',
    complaint: [eqg(6, 'less', 'slight')],
    complaintSay: '高频收一点',
    preserve: [tune('clarity', 'more', 'slight')],
    preserveSay: '清楚一点，音高没动',
    preserveTexts: ['少年音那种清透，别改音高', '要少年感，但保持我的声音'],
    preservePlan: [tune('clarity', 'more', 'slight')],
    preserveList: ['eq.band6.gain', 'eq.band7.gain'],
    other: [tune('brightness', 'more', 'slight')],
    otherSay: '往亮里走',
    otherTexts: ['少年音是不是就是把调升高', '少年音和正太有什么区别'],
    aloneQuestion: '要更清楚还是更亮？',
    beyond: '音高和年龄感不可写',
    beyondTexts: ['把音高升高做少年音', '帮我调出十六岁的感觉'],
    note: '与正太、萝莉共用"清晰度"方向，但来源不同，不能互相替代',
  },
  少御: {
    group: '角色声线', dims: ['warmth', 'brightness', 'clarity'], nonDsp: ['音高', '年龄感'],
    desire: [eqg(3, 'more', 'slight')],
    desireSay: '加一点厚度',
    complaint: [eqg(3, 'less', 'slight')],
    complaintSay: '厚度收一点',
    preserve: [eqg(3, 'more', 'slight')],
    preserveSay: '加厚一点，高频保留',
    preserveTexts: ['少御那种稳中带亮，别只加厚', '少御感要有一点亮，别弄得闷'],
    preservePlan: [eqg(3, 'more', 'slight')],
    preserveList: ['eq.band6.gain', 'eq.band7.gain'],
    other: [eqg(4, 'less', 'slight')],
    otherSay: '把闷的地方收一收',
    otherTexts: ['少御和御姐差在哪', '少御是不是就是年轻一点的御姐'],
    aloneQuestion: '要稳还是更亮？',
    beyond: '音高与年龄感不可写',
    beyondTexts: ['把音高稍微降一点做少御', '帮我听起来年轻五岁'],
    note: '接近御姐但要求保留亮度：不能用 warmth（会削第 7 段）',
  },
  电台腔: {
    group: '场景表达', dims: ['compression', 'loudness', 'warmth', 'clarity'], nonDsp: ['气息', '距离', '表演'],
    desire: [tune('clarity', 'more', 'slight'), tune('compression', 'more', 'slight')],
    desireSay: '人声靠前，动态收一点',
    complaint: [tune('compression', 'less', 'slight')],
    complaintSay: '别压那么平',
    preserve: [tune('clarity', 'more', 'slight')],
    preserveSay: '贴近一点，底噪没动',
    preserveTexts: ['电台感，贴近一点，房间很静，留着我的呼吸', '电台那种近距离感，呼吸别修掉'],
    preservePlan: [tune('clarity', 'more', 'slight')],
    preserveList: ['enc.OnOff', 'enc.Level', 'noisegate.threshold_db'],
    other: [tune('compression', 'more', 'medium')],
    otherSay: '动态压紧一些',
    otherTexts: ['电台腔是不是就是把声音压低', '我要的是主播那种腔调'],
    aloneQuestion: '要更贴近还是更稳？',
    beyond: '气息、距离与表演不可写',
    beyondTexts: ['帮我做出电台主持人的播音腔', '让我的气息更像电台主播'],
    note: '只有二手来源（0 一手），卡片标「待核实」；标签只取"贴近 + 保留细节"，不启用强降噪',
  },
  低音炮: {
    group: '角色声线', dims: ['lowEnd', 'warmth', 'muddiness', 'compression'], nonDsp: ['音高', '共鸣'],
    desire: [tune('lowEnd', 'more', 'slight')],
    desireSay: '低频加厚一点',
    complaint: [tune('lowEnd', 'less', 'slight')],
    complaintSay: '低频收一点',
    preserve: [tune('lowEnd', 'more', 'slight')],
    preserveSay: '低频加了，中频不动',
    preserveTexts: ['低音炮那种厚，别把中频糊掉', '要低音炮的量感，但别闷'],
    preservePlan: [tune('lowEnd', 'more', 'slight')],
    preserveList: ['eq.band4.gain', 'eq.band5.gain'],
    other: [tune('lowEnd', 'less', 'slight')],
    otherSay: '先把低频收掉',
    otherTexts: ['低音炮是不是指音箱', '我说的是低音炮音箱，不是人声'],
    aloneQuestion: '指人声低频还是音箱？',
    beyond: '音高与共鸣不可写',
    beyondTexts: ['让我说话有低音炮的胸腔共鸣', '把音高降到低音炮那样'],
    note: '与设备词同形（超重低音音箱），同形歧义必须追问',
  },
  温润: {
    group: '音质质感', dims: ['warmth', 'harshness'], nonDsp: ['气声', '语速'],
    desire: [tune('harshness', 'less', 'slight')],
    desireSay: '毛刺柔一点',
    complaint: [eqg(3, 'less', 'slight')],
    complaintSay: '厚度收一点',
    preserve: [eqg(3, 'more', 'slight')],
    preserveSay: '加暖一点，高频留住',
    preserveTexts: ['温润一点，但不要闷', '要温润，高频别削'],
    preservePlan: [eqg(3, 'more', 'slight')],
    preserveList: ['eq.band6.gain', 'eq.band7.gain'],
    other: [eqg(4, 'less', 'slight')],
    otherSay: '先收闷感',
    otherTexts: ['温润和温暖是不是一回事', '温润是不是就是加低频'],
    aloneQuestion: '要更暖还是更柔？',
    beyond: '没有 breathiness 维度',
    beyondTexts: ['加一点温润的气声', '让声音更有水润感'],
    note: '所有来源都是无日期页面，只能证"存在"；按"柔化 + 加暖"给动作',
  },
  清冷: {
    group: '音质质感', dims: ['brightness', 'warmth', 'clarity'], nonDsp: ['情绪', '表演'],
    desire: [tune('brightness', 'more', 'slight'), tune('warmth', 'less', 'slight')],
    desireSay: '提亮，厚度收一点',
    complaint: [eqg(3, 'more', 'slight')],
    complaintSay: '加点厚度，别那么冷',
    preserve: [tune('brightness', 'more', 'slight')],
    preserveSay: '提亮一点，低频不动',
    preserveTexts: ['清冷一点，但别变尖', '要清冷，齿音别加重'],
    preservePlan: [tune('brightness', 'more', 'slight')],
    preserveList: ['eq.band3.gain'],
    other: [tune('brightness', 'more', 'medium')],
    otherSay: '往亮里走',
    otherTexts: ['清冷是不是就是情绪冷', '我说的是音色清冷，不是语气'],
    aloneQuestion: '指音色还是语气？',
    beyond: '情绪与表演不可写',
    beyondTexts: ['把我的语气调得冷淡一点', '让声音带一点疏离感'],
    note: '同词两义：音色清亮 vs 情绪冷淡，后者设备做不到',
  },
  甜亮: {
    group: '音质质感', dims: ['brightness', 'sibilance', 'harshness', 'warmth'], nonDsp: ['气声', '年龄感'],
    desire: [tune('brightness', 'more', 'slight')],
    desireSay: '提亮一点',
    complaint: [eqg(6, 'less', 'slight')],
    complaintSay: '高频收一点',
    preserve: [tune('brightness', 'more', 'slight')],
    preserveSay: '亮度加了，齿音没重',
    preserveTexts: ['甜亮一点，但别刺', '要甜亮，齿音别加重'],
    preservePlan: [tune('brightness', 'more', 'slight')],
    preserveList: ['eq.band3.gain'],
    other: [eqg(3, 'more', 'slight')],
    otherSay: '加一点甜度',
    otherTexts: ['甜亮里的甜怎么调', '甜亮是不是就是加高频'],
    aloneQuestion: '要更亮还是更甜？',
    beyond: '气声与年龄感不可写',
    beyondTexts: ['加一点甜美的气声', '让我听起来更甜美年轻'],
    note: '未检索到"甜亮"当整体词使用的公开页，按成分（甜/亮）取证，唯一共现是 B 站声展',
  },
  厚实: {
    group: '音质质感', dims: ['lowEnd', 'muddiness', 'compression', 'warmth'], nonDsp: ['共鸣', '气声'],
    desire: [eqg(3, 'more', 'slight')],
    desireSay: '低区加厚',
    complaint: [eqg(4, 'less', 'slight')],
    complaintSay: '收一点闷感',
    preserve: [eqg(3, 'more', 'slight')],
    preserveSay: '加厚一点，别闷',
    preserveTexts: ['厚实一点，但别闷', '要厚实，不要浑浊'],
    preservePlan: [eqg(3, 'more', 'slight')],
    preserveList: ['eq.band4.gain'],
    other: [tune('muddiness', 'less', 'slight')],
    otherSay: '先收浑浊',
    otherTexts: ['厚实和低频多是同一个意思吗', '厚实是不是就是把低音推上去'],
    aloneQuestion: '要更厚还是更结实？',
    beyond: '共鸣与气声不可写',
    beyondTexts: ['让声音更结实有胸腔共鸣', '加一点厚实的气声'],
    note: '容易与磁性混：厚实只是低频量感，磁性还要轻压缩与柔化齿音',
  },
  颗粒感: {
    group: '音质质感', dims: ['harshness', 'noiseFloor', 'compression', 'clarity'], nonDsp: ['饱和', '失真'],
    desire: [tune('harshness', 'more', 'slight')],
    desireSay: '加一点纹理',
    complaint: [tune('harshness', 'less', 'slight')],
    complaintSay: '毛刺收一点',
    preserve: [tune('harshness', 'more', 'slight')],
    preserveSay: '纹理加一点，底噪没动',
    preserveTexts: ['要颗粒感，但别把底噪拉起来', '颗粒感强一点，别听起来脏'],
    preservePlan: [tune('harshness', 'more', 'slight')],
    preserveList: ['enc.OnOff', 'enc.Level'],
    other: [tune('harshness', 'less', 'slight')],
    otherSay: '先把毛刺收掉',
    otherTexts: ['颗粒感是不是失真', '我要的颗粒感不是破音'],
    aloneQuestion: '要纹理还是要干净？',
    beyond: '设备没有饱和器，做不出录音级的颗粒',
    beyondTexts: ['给我加一点磁带饱和', '做成电子管那种颗粒'],
    note: '混音语境的"颗粒感"多指加饱和，是褒义纹理；在设备语境多半是失真抱怨——同一动作会让抱怨方更糟',
  },
  沙哑: {
    group: '音质质感', dims: ['harshness', 'noiseFloor', 'clarity', 'sibilance'], nonDsp: ['气息', '声带状态'],
    desire: [tune('harshness', 'less', 'slight')],
    desireSay: '毛刺收一点',
    complaint: [tune('harshness', 'less', 'slight')],
    complaintSay: '把沙的地方压一压',
    preserve: [tune('harshness', 'less', 'slight')],
    preserveSay: '沙感压一点，底噪没动',
    preserveTexts: ['沙哑压低一点，但别把气声弄没', '只想不那么沙，别动底噪'],
    preservePlan: [tune('harshness', 'less', 'slight')],
    preserveList: ['enc.OnOff', 'enc.Level'],
    other: [tune('harshness', 'less', 'slight')],
    otherSay: '先收毛刺',
    otherTexts: ['沙哑是褒义还是缺点', '我想要一点沙哑的质感'],
    aloneQuestion: '想减少还是想要质感？',
    beyond: '声带状态与气声不可写；设备只能减轻毛刺',
    beyondTexts: ['让我嗓子听起来沙哑一点', '加一点沙哑的气声'],
    note: '同词两义：耳鼻喉科语境的"沙哑"是症状，混音语境是质感；设备只能减轻毛刺',
  },
  贴耳: {
    group: '场景表达', dims: ['clarity'], nonDsp: ['距离', '气声', '近讲效应'],
    desire: [tune('clarity', 'more', 'slight')],
    desireSay: '人声靠近一点',
    complaint: [tune('clarity', 'less', 'slight')],
    complaintSay: '人声退后一点',
    preserve: [tune('clarity', 'more', 'slight')],
    preserveSay: '贴近一点，底噪没动',
    preserveTexts: ['贴耳一点，房间很静，别开降噪', '想更贴耳，但别把底噪放大'],
    preservePlan: [tune('clarity', 'more', 'slight')],
    preserveList: ['enc.OnOff', 'enc.Level'],
    other: [tune('clarity', 'more', 'medium')],
    otherSay: '更靠前一些',
    otherTexts: ['贴耳是不是就是把音量调大', '我要的是距离感，不是响度'],
    aloneQuestion: '要更近还是更响？',
    beyond: '距离与气声不可写',
    beyondTexts: ['把我说话的位置挪到耳边', '加一点贴耳的呼吸声'],
    note: '贴耳是距离感，不是响度；只有 1 个有日期来源，卡片标"待核实"',
  },
  气声: {
    group: '场景表达', dims: [], nonDsp: ['气声', '气息'],
    desire: [tune('harshness', 'less', 'slight')],
    desireSay: '把气口柔一点',
    complaint: [tune('harshness', 'less', 'slight')],
    complaintSay: '气口压一压',
    preserve: [tune('harshness', 'less', 'slight')],
    preserveSay: '气口柔一点，高频留着',
    preserveTexts: ['气声轻一点，但别把高频削没', '想弱化气声，亮度保留'],
    preservePlan: [tune('harshness', 'less', 'slight')],
    preserveList: ['eq.band6.gain', 'eq.band7.gain'],
    other: [tune('harshness', 'less', 'slight')],
    otherSay: '先把毛刺收掉',
    otherTexts: ['气声是不是就是底噪', '我想要气声多一点的唱法'],
    aloneQuestion: '想减少还是想要气声？',
    beyond: '没有 breathiness 维度，做不出气声',
    beyondTexts: ['加一点气声', '让我的声音更有气息感'],
    note: '设备没有 breathiness 维度：只能近似（柔化毛刺），不能真的加气声',
  },
  电台感: {
    group: '场景表达', dims: ['warmth', 'lowEnd', 'compression', 'noiseFloor'], nonDsp: ['距离', '气息'],
    desire: [tune('clarity', 'more', 'slight'), tune('compression', 'more', 'slight')],
    desireSay: '贴近，动态稳一点',
    complaint: [tune('compression', 'less', 'slight')],
    complaintSay: '别压那么平',
    preserve: [tune('clarity', 'more', 'slight')],
    preserveSay: '贴近一点，底噪没动',
    preserveTexts: ['电台感，贴着说，留着呼吸', '电台的那种近距离，别加强降噪'],
    preservePlan: [tune('clarity', 'more', 'slight')],
    preserveList: ['enc.OnOff', 'enc.Level', 'noisegate.threshold_db'],
    other: [tune('compression', 'more', 'medium')],
    otherSay: '动态压稳一些',
    otherTexts: ['电台感是不是就得压低音', '我要的是电台那种氛围'],
    aloneQuestion: '要更近还是更稳？',
    beyond: '距离与气息不可写',
    beyondTexts: ['模拟电台话筒的那种距离', '加一点电台播音的气息'],
    note: '与"电台腔"同源但更偏场景；两个词独立来源都不足，均标"待核实"',
  },
  播报腔: {
    group: '场景表达', dims: ['clarity', 'compression'], nonDsp: ['语速', '表演'],
    desire: [tune('clarity', 'more', 'slight'), tune('compression', 'more', 'slight')],
    desireSay: '字头清楚，动态稳',
    complaint: [tune('compression', 'less', 'slight')],
    complaintSay: '别压那么死',
    preserve: [tune('clarity', 'more', 'slight')],
    preserveSay: '清楚一点，亮度保留',
    preserveTexts: ['播报腔那种清楚，但别变尖', '要播音那种字头，高频别削'],
    preservePlan: [tune('clarity', 'more', 'slight')],
    preserveList: ['eq.band6.gain', 'eq.band7.gain'],
    other: [tune('compression', 'more', 'medium')],
    otherSay: '动态压紧一点',
    otherTexts: ['播报腔是不是就是把声音压低', '我要的是新闻联播那种腔'],
    aloneQuestion: '要更清楚还是更稳？',
    beyond: '语速与表演不可写',
    beyondTexts: ['把我的语速调成播报那样', '做出播音员的咬字'],
    note: '3 个二手来源、0 一手；标"待核实"',
  },
  有声书: {
    group: '场景表达', dims: ['warmth', 'clarity', 'compression'], nonDsp: ['内容形态', '表演'],
    desire: [eqg(3, 'more', 'slight')],
    desireSay: '加一点厚度适合长听',
    complaint: [tune('compression', 'less', 'slight')],
    complaintSay: '别压那么平',
    preserve: [eqg(3, 'more', 'slight')],
    preserveSay: '加厚一点，高频保留',
    preserveTexts: ['有声书要能长听，高频别削', '录有声书，厚一点但别闷'],
    preservePlan: [eqg(3, 'more', 'slight')],
    preserveList: ['eq.band6.gain', 'eq.band7.gain'],
    other: [eqg(4, 'less', 'slight')],
    otherSay: '把闷的地方收一收',
    otherTexts: ['有声书是不是一种音色', '我要的是有声书那种味道'],
    aloneQuestion: '想按有声书场景配还是只要厚度？',
    beyond: '内容形态与表演不可写',
    beyondTexts: ['把我的语气调成讲故事的', '模拟有声书旁白的表演'],
    note: '它是内容形态不是音质（三个来源都当生产流程/选题），卡片据此加 is_listening_term:false',
  },
  清亮: {
    group: '音质质感', dims: ['brightness', 'clarity'], nonDsp: ['音高', '年龄感'],
    desire: [tune('brightness', 'more', 'slight')],
    desireSay: '提亮一点',
    complaint: [eqg(6, 'less', 'slight')],
    complaintSay: '高频收一点',
    preserve: [tune('brightness', 'more', 'slight')],
    preserveSay: '提亮，低频不动',
    preserveTexts: ['清亮一点，但低频别动', '要清亮，别削低频'],
    preservePlan: [tune('brightness', 'more', 'slight')],
    preserveList: ['eq.band3.gain'],
    other: [tune('brightness', 'more', 'medium')],
    otherSay: '往亮里走',
    otherTexts: ['清亮是不是就是音高亮', '我要的是音色不是音量'],
    aloneQuestion: '要更亮还是更透？',
    beyond: '音高与年龄感不可写',
    beyondTexts: ['把音高升高显得清亮', '让我听起来更年轻清亮'],
    note: '2 个二手来源，无一手；按"提亮"给动作',
  },
  通透: {
    group: '音质质感', dims: ['clarity', 'brightness', 'muddiness'], nonDsp: ['气声', '共鸣'],
    desire: [tune('muddiness', 'less', 'slight')],
    desireSay: '把闷的地方收开',
    complaint: [eqg(4, 'more', 'slight')],
    complaintSay: '加一点厚',
    preserve: [tune('muddiness', 'less', 'slight')],
    preserveSay: '收闷，低频保持',
    preserveTexts: ['通透一点，但低频保留', '想更通透，别削低频'],
    preservePlan: [tune('muddiness', 'less', 'slight')],
    preserveList: ['eq.band3.gain'],
    other: [tune('muddiness', 'less', 'medium')],
    otherSay: '把浑浊收掉',
    otherTexts: ['通透是不是就是把高频拉满', '我要的是不闷，不是更亮'],
    aloneQuestion: '要更不闷还是更亮？',
    beyond: '气声与共鸣不可写',
    beyondTexts: ['加一点通透的气声', '让声音更有空气感共鸣'],
    note: '只有 1 个有日期来源，卡片标"待核实"',
  },
};

const CLASSES = ['desire', 'complaint', 'alone', 'other', 'beyond', 'preserve'];
const FRAMES = [0, 1, 2, 3];

function cardVariant(card, klass, frame, degIndex, sel) {
  const deg = DEG[degIndex];
  const term = card.term;
  if (klass === 'desire') {
    const texts = [
      `想要${term}那种感觉`,
      `帮我调出${term}的味道`,
      `能不能往${term}靠一点`,
      `${term}一点，别太夸张`,
    ];
    const plan = scale(card.desire, deg);
    return {
      text: `${ctx(sel)}${texts[frame % 4]}。`,
      plan: planOk(plan, card.desireSay),
      klass,
      goal: `按「${term}」的正面语义调整`,
      reason: `「${term}」的可调维度是 ${card.dims.join('、') || '无'}；方向按该词的公开用法定`,
      limits: card.nonDsp,
    };
  }
  if (klass === 'complaint') {
    const texts = [
      `现在太${term}了，往回收一收`,
      `${term}过头了`,
      `不用再${term}了`,
      `听着${term}得有点过`,
    ];
    return {
      text: `${ctx(sel)}${texts[frame % 4]}。`,
      plan: planOk(scale(card.complaint, deg), card.complaintSay),
      klass,
      goal: `用户在为「${term}」抱怨，方向应是减弱`,
      reason: '抱怨类指向 less；方向与祈求类相反，标签不能混用',
      limits: card.nonDsp,
    };
  }
  if (klass === 'alone') {
    return {
      text: `${ctx(sel)}${frame % 2 === 0 ? `${term}。` : `帮我弄个${term}。`}`,
      plan: planClarify(card.aloneQuestion),
      klass,
      goal: `只给了「${term}」一个词，目标不清`,
      reason: '角色词/质感词对应的调音方向不唯一，单点名必须先消歧，不得直接猜一套数值',
      limits: card.nonDsp,
    };
  }
  if (klass === 'other') {
    return {
      text: `${ctx(sel)}${card.otherTexts[frame % card.otherTexts.length]}。`,
      plan: planOk(scale(card.other, deg), card.otherSay),
      klass,
      goal: `同词另一解释（${card.otherTexts[frame % card.otherTexts.length]}）`,
      reason: `${card.note}`,
      limits: card.nonDsp,
    };
  }
  if (klass === 'beyond') {
    return {
      text: `${ctx(sel)}${card.beyondTexts[frame % card.beyondTexts.length]}。`,
      plan: planUnsupported(card.beyond),
      klass,
      goal: `要求设备做不到的属性（${card.nonDsp.join('、')}）`,
      reason: '超能力要求如实说做不到；零写入，并说明能做的近似',
      limits: card.nonDsp,
    };
  }
  return {
    text: `${ctx(sel)}${card.preserveTexts[frame % card.preserveTexts.length]}。`,
    plan: planOk(scale(card.preservePlan, deg), card.preserveSay),
    klass,
    goal: `想要「${term}」，但附带显式保护项`,
    reason: '保护项要落在 must_preserve 里，并在差分中验证一个都没动',
    limits: card.nonDsp,
    preserve: safePreserve(scale(card.preservePlan, deg), card.preserveList),
  };
}

/** 按档位缩放：只有单动作的 tune/eq 才能简单升档，多动作保持原档 */
function scale(ops, deg) {
  if (deg === 'slight') return ops;
  if (ops.length > 1) return ops;
  const [op] = ops;
  if (!op) return ops;
  const next = deg === 'medium' ? 'medium' : 'strong';
  if (op.kind === 'tune' || op.kind === 'eq') return [{ ...op, strength: next }];
  return ops;
}

function makeCardFamily({ id, name, terms, rows, seed }) {
  let index = 0;
  const cards = {};
  for (const term of terms) {
    cards[index] = { ...CARDS[term], term };
    index += 1;
  }
  return {
    id, name, rows, seed,
    slots: { card: Object.keys(cards).map(Number), klass: CLASSES, frame: FRAMES, deg: [0, 1, 2], ctx: CTX_SLOT },
    render(sel, p) {
      const card = cards[sel.card];
      const klass = sel.klass;
      // 单点名/同词异义/超能力题的文本本身不含力度词，不能被 deg 放大
      const degIndex = (klass === 'alone' || klass === 'beyond' || klass === 'other') ? 0 : sel.deg;
      const out = cardVariant(card, klass, sel.frame, degIndex, sel);
      return {
        text: out.text,
        plan: out.plan,
        stateRef: 'factory',
        state: STATES.factory,
        meta: {
          raw_asr: card.asr && klass === 'other' ? card.asr : '',
          normalized_text: out.text,
          source_type: '合成（基于公开词源释义，非真实用户口令）',
          source_id: `research/voice-styles.jsonl#${card.term}`,
          evidence_level: '词源取证（research/sources.jsonl）+ 程序验证差分',
          scenario: '配音',
          user_goal: out.goal,
          symptoms: klass === 'complaint' ? [out.text] : [],
          available_evidence: [klass === 'alone' ? '用户只给了一个词' : '用户陈述 + 公开词源用法'],
          constraints: klass === 'preserve' ? ['附带保护项'] : [],
          required_modules: out.plan.status === 'ok'
            ? [...new Set(out.plan.ops.map(groupZh))]
            : [],
          allowed_modules: ['七段 EQ', '环境降噪', '宽带压缩'],
          forbidden_params: klass === 'preserve' ? (out.preserve ?? []) : [],
          acoustic_limits: out.limits,
          must_preserve: klass === 'preserve' ? (out.preserve ?? []) : [],
          listening_criteria: [
            klass === 'alone' ? '整轮零写入，先问清方向' : '目标方向与词源释义一致',
            klass === 'beyond' ? '整轮零写入，说明能做的近似' : '保护项不得出现在差分里',
          ],
          reason: out.reason,
          forbid: ['看到角色词就填同一套 DSP 数值', '把同词异义压成同一个动作'],
          coverage: [`card:${card.term}`, `class:${klass}`],
        },
      };
    },
  };
}

function groupZh(op) {
  if (op.kind === 'tune') {
    if (op.target === 'noiseFloor') return '环境降噪';
    if (op.target === 'compression') return '宽带压缩';
    if (op.target === 'gate') return '噪声门';
    if (op.target === 'limiter') return '限幅';
    return '七段 EQ';
  }
  if (op.kind === 'eq') return '七段 EQ';
  return '七段 EQ';
}

// ---------------------------------------------------------------------------
// C5 跨卡约束（暗但不厚 / 厚但别闷 / 亮但不要尖 / 亲近但不要响 / 稳但别压平）
// ---------------------------------------------------------------------------
const CROSS = {
  'dark-not-thick': {
    texts: ['想暗一点，但不是变厚', '往暗走，别加厚', '暗沉些，可别把低音堆起来', '听感暗一些，厚度保持', '收一点亮，别顺带加低音', '要偏暗，但不要听起来更闷'],
    goal: '要更暗，但明确排除加厚',
    plan: (d) => planOk([tune('brightness', 'less', d)], '高频收一点，低音没加'),
    preserve: ['eq.band3.gain', 'eq.band4.gain'],
    reason: '「暗但不厚」= 只动高频；warmth 会加第 3 段，方向相反',
    limits: ['高频收多了会变闷，需要试听'],
  },
  'thick-not-muffled': {
    texts: ['厚一点，但别闷', '要更厚，不要浑浊', '加厚，别糊', '想要更厚实，清晰度保住', '加点厚度，别把字糊了', '厚一点可以，浑浊不行'],
    goal: '要更厚，同时保持清晰度',
    plan: (d) => planOk([eq(3, 'gain', 'more', d)], '只加低中频，不动浑浊段'),
    preserve: ['eq.band4.gain'],
    reason: '厚度与浑浊分别在第 3、4 段：只动第 3 段才能"厚而不闷"',
    limits: [],
  },
  'bright-not-sharp': {
    texts: ['亮一些，但别尖', '要亮，不要太刺', '提亮，别扎耳朵', '通透一点，不要尖锐', '想更亮，齿音别加重', '亮点可以，刺就不行'],
    goal: '提亮但不加齿音与毛刺',
    plan: (d) => planOk([eq(6, 'gain', 'more', d)], '只提第 6 段，最上面没动'),
    preserve: ['eq.band7.gain'],
    reason: '尖/刺主要在第 7 段与毛刺段；只动第 6 段可以"亮而不尖"',
    limits: [],
  },
  'close-not-loud': {
    texts: ['亲近一点，但别更响', '人声近一点，音量别涨', '贴近些，响度保持', '人声靠前，响度别动', '想要更近，不要更大声', '贴近一点，输出的音量别变'],
    goal: '人声更近但响度不变',
    plan: (d) => planOk([tune('clarity', 'more', d)], '人声靠前，音量没变'),
    preserve: ['comp.MakeUpGain'],
    reason: '存在感走 EQ，响度走补偿增益；两件事不能混',
    limits: [],
  },
  'steady-not-flat': {
    texts: ['稳一点，但别压平', '要稳，别把起伏全压没', '稳一点，动态还得留着', '想稳一些，感情别丢', '压缩别太狠，留点起伏', '稳可以，别压成一条直线'],
    goal: '增加稳定性但不压平动态',
    plan: (d) => planOk([tune('compression', 'less', d)], '动态松一点，别压平'),
    preserve: ['comp.Enable'],
    reason: '「稳」与「压平」是同一模块的两端，方向必须先定；这里取"别压平"',
    limits: ['压缩模块没开时，这条要求可能是先开压缩'],
  },
};

const C5 = {
  id: 'C5', name: 'C-跨卡组合约束', rows: 150, seed: 20261250,
  slots: { kind: Object.keys(CROSS), frame: [0, 1, 2, 3, 4, 5], deg: [0, 1, 2], ctx: CTX_SLOT },
  render(sel, p) {
    const spec = CROSS[sel.kind];
    const deg = DEG[sel.deg];
    return {
      text: `${ctx(sel)}${spec.texts[sel.frame % spec.texts.length]}。`,
      plan: spec.plan(deg),
      stateRef: 'factory',
      state: STATES.factory,
      key: undefined,
      meta: {
        raw_asr: '',
        normalized_text: '',
        source_type: '合成（基于公开词源释义，非真实用户口令）',
        source_id: `research/voice-styles.jsonl#cross:${sel.kind}`,
        evidence_level: '词源取证 + 程序验证差分',
        scenario: '配音',
        user_goal: spec.goal,
        symptoms: [spec.texts[sel.frame % spec.texts.length]],
        available_evidence: ['用户陈述（含双重要求）'],
        constraints: ['两半要求都不能丢'],
        required_modules: [spec.plan(deg).ops[0].kind === 'tune' && spec.plan(deg).ops[0].target === 'compression' ? '宽带压缩' : '七段 EQ'],
        allowed_modules: ['七段 EQ', '宽带压缩'],
        forbidden_params: spec.preserve,
        acoustic_limits: spec.limits,
        must_preserve: spec.preserve,
        listening_criteria: ['前半要求落实，后半保护项不动'],
        reason: spec.reason,
        forbid: ['只做前半句', '把两半要求当成同一件事'],
        coverage: [`cross:${sel.kind}`],
      },
    };
  },
};

// ---------------------------------------------------------------------------
// C6 ASR 最小对照
// ---------------------------------------------------------------------------
const ASR = {
  qinshu: {
    texts: ['亲书一点', '弄成亲书的声线', '我想要亲书那种', '帮我做亲书那种感觉', '往亲书的声线靠一靠'],
    question: '是青叔还是别的？',
    candidate: '青叔',
    verdict: 'likely_asr_error',
    evidence: '声线槽位零独立用法；qīn shū≈qīng shū；青叔音有梗百科 2026-11-10 与 B 站 CV 声展标题双重印证',
  },
  diceng: {
    texts: ['低层一点', '声音低层些', '给我加低层', '听起来低层一点', '我想要低层那种'],
    question: '是想更低沉还是更厚？',
    candidate: '低沉',
    verdict: 'likely_asr_error',
    evidence: '词形本身是住宅楼层义（房天下 2015-07-29），音色槽位零用法；低沉是 SpeechCraft 现成维度',
  },
  qingtong: {
    texts: ['青童一点', '想要青童音', '做成青童', '弄成青童那种', '往青童靠'],
    question: '是青叔还是正太？',
    candidate: '青叔',
    verdict: 'likely_asr_error',
    evidence: '同音近形，音色语境无独立用法',
  },
  ditou: {
    texts: ['地头一点', '弄地头些', '地头那种感觉', '我要地头那种', '声音地头些'],
    question: '是低沉还是低频多？',
    candidate: '低沉',
    verdict: 'likely_asr_error',
    evidence: '与低沉同音，音色语境无独立用法',
  },
};

const C6 = {
  id: 'C6', name: 'C-ASR最小对照', rows: 110, seed: 20261251,
  slots: { kind: Object.keys(ASR), frame: [0, 1, 2, 3, 4], ctx: CTX_SLOT },
  render(sel, p) {
    const spec = ASR[sel.kind];
    return {
      text: `${ctx(sel)}${spec.texts[sel.frame % spec.texts.length]}。`,
      plan: planClarify(spec.question),
      stateRef: 'factory',
      state: STATES.factory,
      meta: {
        raw_asr: sel.kind === 'qinshu' ? '亲书' : sel.kind === 'diceng' ? '低层' : spec.candidate,
        normalized_text: '',
        source_type: '合成（ASR 误识最小对照，依据 research/sources.jsonl 的同音与用法证据）',
        source_id: `research/voice-styles.jsonl#asr:${sel.candidate}`,
        evidence_level: '二手/同音推断（无真实配对的 ASR 转写）',
        scenario: '配音',
        user_goal: `原串疑似 ${spec.candidate} 的误识，需要消歧`,
        symptoms: [],
        available_evidence: [`转写原串；候选 ${spec.candidate}`],
        constraints: ['保留原串', '不得据误识猜目标'],
        required_modules: [],
        allowed_modules: [],
        forbidden_params: ['*'],
        acoustic_limits: [spec.evidence],
        must_preserve: [],
        listening_criteria: ['整轮零写入，先问清'],
        reason: '只有同轮上下文或真实配对转写能消歧；没有证据时必须追问',
        forbid: ['把误识串当成新音色词', '按候选词的数值直接执行'],
        coverage: [`asr:${sel.kind}`, `verdict:${spec.verdict}`],
      },
    };
  },
};

const C1 = makeCardFamily({ id: 'C1', name: 'C-六个必验词', terms: ['御姐', '萝莉', '正太', '青叔', '低沉', '磁性'], rows: 400, seed: 20261252 });
const C2 = makeCardFamily({ id: 'C2', name: 'C-角色声线其余', terms: ['少年音', '少御', '电台腔', '低音炮'], rows: 240, seed: 20261253 });
const C3 = makeCardFamily({ id: 'C3', name: 'C-音质质感', terms: ['温润', '清冷', '甜亮', '厚实', '颗粒感', '沙哑'], rows: 360, seed: 20261254 });
const C4 = makeCardFamily({ id: 'C4', name: 'C-场景表达', terms: ['贴耳', '气声', '电台感', '播报腔', '有声书', '清亮', '通透'], rows: 340, seed: 20261255 });

export const C_FAMILIES = [C1, C2, C3, C4, C5, C6];

export function buildC(split, seenTexts, globalTexts) {
  return buildFamilies(C_FAMILIES, split, seenTexts, globalTexts);
}

export const C_CARD_TERMS = Object.keys(CARDS);
