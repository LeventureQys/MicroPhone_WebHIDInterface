/**
 * 生成写手要读的词典：目标/开关/场景/音色/配方的中文名，以及 72 个字段的中文名与单位。
 * 数值范围直接取 `schema/targets.json`，不在这里二次抄写。
 */
import path from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..');
const REPO = path.resolve(OUT, '../../../..');
const TARGETS = JSON.parse(readFileSync(path.join(REPO, 'tools/voice/schema/targets.json'), 'utf8'));

const targets = {
  brightness: '明亮度（暗/亮、光泽）', warmth: '温暖度（厚/薄、暖/冷）',
  lowEnd: '低频量感（低音多少、轰）', muddiness: '浑浊感（闷、糊、箱音、鼻音）',
  clarity: '清晰度（人声靠前/靠后、清楚）', sibilance: '齿音（嘶、尖）',
  harshness: '刺耳感（毛刺、扎耳、硬）', noiseFloor: '环境降噪（底噪、降噪强弱）',
  compression: '压缩（忽大忽小、动态）', loudness: '响度（音量大小）',
  gate: '噪声门（气口、吞字、尾音）', limiter: '防爆音（喊破、削顶）',
  rgbMode: '灯效（颜色、灯光模式）',
};
const toggles = {
  noiseFloor: '环境降噪开关', gate: '噪声门开关', limiter: '防爆音开关',
  compression: '压缩器开关', rgbMode: '灯效开关', mute: '麦克风静音',
  monitor: '耳机监听', multiband: '三分频动态开关', signalMute: '电平信号静音',
};
const scenes = { quiet: '安静房间', game: '游戏开黑', podcast: '播客直播', sing: '唱歌', custom: '自定义' };
const tones = { flat: '原声', vocal: '人声增强', warm: '温暖', bright: '明亮', custom: '自定义' };
const recipes = {
  speechLevel: '口播稳音', singDynamics: '歌声保留起伏', peakGuard: '喊声护峰',
  quietTail: '轻声留尾', keyboardGap: '停顿收键盘', fanNoise: '风扇轻降噪',
  lowBoom: '低频动态收轰', midForward: '中频动态稳声', highEss: '高频动态收齿音',
  gentleGate: '自然停顿', meeting: '会议稳声降噪', liveGuard: '直播双级动态',
};

const bandName = (n) => ['一', '二', '三', '四', '五', '六', '七'][n - 1];
const paramZh = {
  'mic.mute': '麦克风静音', 'mic.sigMute': '电平信号静音', 'hp.OnOff': '耳机监听开关',
  'enc.OnOff': '环境降噪开关', 'enc.Level': '环境降噪强度', 'eq.mode': '均衡器模式',
  'comp.Enable': '压缩器开关', 'comp.MakeUpGain': '压缩补偿增益', 'comp.Threshold': '压缩器阈值',
  'comp.Attack': '压缩器启动时间', 'comp.Release': '压缩器释放时间', 'comp.Rate': '压缩比',
  'comp.KneeWidth': '压缩器软膝宽度',
  'limit.Enable': '防爆音开关', 'limit.Threshold': '限幅器阈值', 'limit.Attack': '限幅器启动时间',
  'limit.Release': '限幅器释放时间',
  'noisegate.Enable': '噪声门开关', 'noisegate.threshold_db': '噪声门阈值',
  'noisegate.ratio': '噪声门比率', 'noisegate.attack_ms': '噪声门启动时间',
  'noisegate.release_ms': '噪声门释放时间', 'noisegate.knee_width_db': '噪声门软膝宽度',
  'noisegate.hp_freq': '噪声门高通频率',
  'drc3.Enable': '三分频动态开关', 'drc3.fc1': '低中分频点', 'drc3.fc2': '中高分频点',
  'drc3.low.preGain': '低区预增益', 'drc3.low.threshold': '低区阈值',
  'drc3.low.attackTime': '低区启动时间', 'drc3.low.releaseTime': '低区释放时间',
  'drc3.low.ratio': '低区压缩比',
  'drc3.mid.preGain': '中区预增益', 'drc3.mid.threshold': '中区阈值',
  'drc3.mid.attackTime': '中区启动时间', 'drc3.mid.releaseTime': '中区释放时间',
  'drc3.mid.ratio': '中区压缩比',
  'drc3.high.preGain': '高区预增益', 'drc3.high.threshold': '高区阈值',
  'drc3.high.attackTime': '高区启动时间', 'drc3.high.releaseTime': '高区释放时间',
  'drc3.high.ratio': '高区压缩比',
  'rgb.OnOff': '灯效开关', 'rgb.Mode': '灯效模式',
};
for (let n = 1; n <= 7; n++) {
  paramZh[`eq.band${n}.type`] = `第${bandName(n)}段滤波器类型`;
  paramZh[`eq.band${n}.freq`] = `第${bandName(n)}段中心频率`;
  paramZh[`eq.band${n}.gain`] = `第${bandName(n)}段增益`;
  paramZh[`eq.band${n}.q`] = `第${bandName(n)}段 Q 值`;
}

const params = {};
for (const id of TARGETS.paramIds) {
  const spec = TARGETS.paramSpecs[id];
  params[id] = {
    zh: paramZh[id] ?? id,
    unit: spec.unit || '无量纲',
    min: spec.min, max: spec.max, step: spec.step, default: spec.default,
  };
}

const dict = {
  note: '字段数值取自 schema/targets.json（设备派生参数目录），中文名仅用于写口令时称呼，不得当作协议字段名。',
  targets, toggles, scenes, tones, recipes, params,
  units: {
    's': '秒（压缩/限幅的时间单位是秒，12 毫秒要写 0.012）',
    'ms': '毫秒（噪声门与三分频的时间单位是毫秒）',
    'dB': '分贝', 'Hz': '赫兹', '': '无量纲（倍率或枚举）',
  },
};
writeFileSync(path.join(OUT, '工具/词典.json'), JSON.stringify(dict, null, 1), 'utf8');
console.log('词典已写入', Object.keys(params).length, '个字段');
