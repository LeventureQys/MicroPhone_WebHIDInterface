/**
 * 知识库：从 V0.4 参数表索引 + `device/registers.ts` + 能力契约生成
 *   knowledge/registers.jsonl   194 个地址逐项索引
 *   knowledge/cards.jsonl       72 张参数卡 + 非语音地址卡 + 44 张能力卡
 *   knowledge/capabilities.jsonl 13 听感目标 / 9 开关 / 5 场景 / 5 音色 / 12 配方
 *
 * 数值一律从代码读，不在此二次抄写；文字说明按字段逐条给出。
 */
import path from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..');
const REPO = path.resolve(OUT, '../../../..');

const R = await import(pathToFileURL(path.join(REPO, 'src/renderer/src/device/registers.ts')).href);
const { REGISTERS, findRegister, eqBandAddr, fromRaw, toRaw } = R;
const { planToCommand, specOfParamId } = await import(
  pathToFileURL(path.join(REPO, 'tools/voice/contract/canonicalize.ts')).href
);
const TARGETS = JSON.parse(readFileSync(path.join(REPO, 'tools/voice/schema/targets.json'), 'utf8'));
const RECIPES = JSON.parse(readFileSync(path.join(REPO, 'tools/voice/contract/tuning-recipes.json'), 'utf8'));
const INDEX = JSON.parse(readFileSync(path.join(OUT, '清单/参数索引.json'), 'utf8'));
const STATES = JSON.parse(readFileSync(path.join(OUT, '清单/states.json'), 'utf8'));
const DICT = JSON.parse(readFileSync(path.join(OUT, '工具/词典.json'), 'utf8'));

const hex = (n) => '0x' + n.toString(16).toUpperCase().padStart(4, '0');
const XLS = (row) => (row ? `Document/Update/Alpha/v1.4.0/M001参数表V0.4.xlsx#${row}` : null);

const ROW_BY_ADDR = new Map();
for (const row of INDEX) {
  const addr = String(row['地址'] ?? '');
  if (addr.startsWith('0x')) ROW_BY_ADDR.set(addr.toLowerCase(), row['V0.4 工作表与行'] ?? null);
}

// ---------------------------------------------------------------- 标定式
function scaleText(spec) {
  if (spec.scale.kind === 'raw') return '原始值即工程量，无换算';
  const { mul, add } = spec.scale;
  if (add === 0) {
    const inv = Math.round(1 / mul);
    return mul < 1 ? `工程量 = 原始值 ÷ ${inv}` : `工程量 = 原始值 × ${mul}`;
  }
  const inv = Math.round(1 / mul);
  return `工程量 = (原始值 − ${Math.round(-add / mul)}) ÷ ${inv}`;
}

function exampleOf(spec) {
  const raw = spec.defaultRaw;
  const eng = fromRaw(spec, raw);
  const round = toRaw(spec, eng);
  return `原始 ${raw} → ${eng}${spec.unit ? ' ' + spec.unit : ''}；回写 ${eng} → 原始 ${round}`;
}

// ---------------------------------------------------------------- 参数文案
const BAND_HZ = [50, 20000, 63, 250, 1000, 4000, 12500];
const BAND_CN = ['一', '二', '三', '四', '五', '六', '七'];

const PARAM_TEXT = {
  'mic.mute': {
    meaning: '麦克风静音位。写 1 后麦克风信号不再送出，界面与语音都会把声音当静音处理。',
    raise: '写 1（开）：完全静音，用户会听不到自己。',
    lower: '写 0（关）：恢复收音。',
    confusion: '与「电平信号静音」不同：静音切断人声，电平信号静音只作用于电平指示。属于需二次确认的项。',
  },
  'mic.sigMute': {
    meaning: '电平信号静音：把回传给上位机的电平指示按静音处理，界面电平条落到最低。',
    raise: '写 1：电平条不再跳动，麦克风实际收音是否受影响 V0.4 表未写明，标待真机确认。',
    lower: '写 0：电平指示恢复。',
    confusion: '容易被当成「麦克风静音」；两者寄存器不同、后果不同，不能互相替代。',
  },
  'hp.OnOff': {
    meaning: '耳机监听开关，控制麦克风直通到耳机输出的监听路径。',
    raise: '写 1：打开监听，用户能在耳机里听到自己。',
    lower: '写 0：关闭监听。',
    confusion: '不是「监听音量」，音量由硬件控制；打开监听容易出现啸叫，属需确认项。',
  },
  'enc.OnOff': {
    meaning: '环境降噪（ENC）总开关。关闭时降噪强度不生效。',
    raise: '写 1：启用降噪，按 enc.Level 的档位处理。',
    lower: '写 0：旁通降噪，环境声原样进入。',
    confusion: '与噪声门不同：降噪是持续抑制，噪声门只在静音时关门。',
  },
  'enc.Level': {
    meaning: '环境降噪强度档位，0–3 档，越大抑制越强、副作用（水声、闷）越明显。',
    raise: '档位变大：底噪更小，但擦音和尾音更容易被吃掉，声音可能发闷。',
    lower: '档位变小：环境声回来，人声更自然但底噪更明显。',
    confusion: '与「噪声门」和「三分频动态」都不同；降到 0 时规则会同时关闭 enc.OnOff。',
  },
  'eq.mode': {
    meaning: '均衡器模式，0–5 六种整机 EQ 方案；切换会改变整条曲线的取用方式。',
    raise: '模式编号变大：换到另一套整机 EQ 方案。',
    lower: '模式编号变小：回到前一套方案。',
    confusion: '不是「第几段」，也不等于音色预设；改单段增益前先确认当前模式。',
  },
  'comp.Enable': {
    meaning: '压缩器总开关。关闭时阈值、比率、时间参数都不产生效果。',
    raise: '写 1：启用压缩。',
    lower: '写 0：旁通压缩，动态恢复原始。',
    confusion: '与限幅、三分频动态是三个独立模块，开一个不会自动开另一个。',
  },
  'comp.MakeUpGain': {
    meaning: '压缩后的补偿增益，压多少补多少，让整体响度回到压缩前。',
    raise: '补偿变大：整体更响，可能推高后级限幅的介入量。',
    lower: '补偿变小：整体变轻，压缩过的段落会更安静。',
    confusion: '不是麦克风输入增益（那是只读的 gain.Mic）；也不要拿它当响度调节的万能项。',
  },
  'comp.Threshold': {
    meaning: '压缩器阈值：超过该电平的部分按压缩比压下去，负得越多压得越深。',
    raise: '阈值往上（接近 0）：压得更少，动态保留更多。',
    lower: '阈值往下（更负）：压得更多、更稳，但可能压平起伏。',
    confusion: '与限幅阈值都叫「阈值」，压缩管稳态、限幅管峰值，调错模块不会有预期效果。',
  },
  'comp.Attack': {
    meaning: '压缩启动时间（秒）：超过阈值后多久开始压。',
    raise: '启动更慢：字头（p、t、k）保留更多，但峰值更容易漏过去。',
    lower: '启动更快：峰值压得住，但字头可能变钝。',
    confusion: '单位是**秒**，12 ms 要写 0.012；与噪声门启动（毫秒）不是同一标度。',
  },
  'comp.Release': {
    meaning: '压缩释放时间（秒）：电平回落后多久松开压缩。',
    raise: '释放更长：句子之间更平滑，但下一句开头可能仍被压低。',
    lower: '释放更短：恢复快，但可能出现抽吸感。',
    confusion: '单位是秒；与噪声门释放（毫秒）容易混。',
  },
  'comp.Rate': {
    meaning: '压缩比：超过阈值的部分被压掉的倍数，2 表示超出 2 dB 只多出 1 dB。',
    raise: '比率更大：压得更狠、更平。',
    lower: '比率更小：压得更轻、更接近原动态。',
    confusion: '不是「压缩强度」的百分比滑块；与三分频各区的 ratio 是不同参数。',
  },
  'comp.KneeWidth': {
    meaning: '软膝宽度：阈值附近由不压到全压的过渡区间，越大越平滑。',
    raise: '软膝更宽：过渡更柔，阈值附近不容易听出挤压感。',
    lower: '软膝更窄：接近硬膝，阈值附近变化更突然。',
    confusion: '与阈值不同：软膝只改变过渡形状，不改变压缩量。',
  },
  'limit.Enable': {
    meaning: '限幅器总开关，负责把超过阈值的峰值直接按住，防爆音。',
    raise: '写 1：启用限幅。',
    lower: '写 0：旁通限幅，喊声容易破。',
    confusion: '压缩器压不住突发峰值，需要限幅；两者常配合但必须分别开。',
  },
  'limit.Threshold': {
    meaning: '限幅阈值：输出电平的天花板，越接近 0 越容易触发。',
    raise: '阈值往上：限幅介入更早、更频繁，声音更保守。',
    lower: '阈值往下：只有更大的峰值才触发。',
    confusion: '与压缩阈值同名不同义；调低限幅阈值不会让声音更响。',
  },
  'limit.Attack': {
    meaning: '限幅启动时间（秒），通常要极短才抓得住瞬态。',
    raise: '启动更慢：瞬态容易漏过去一点点，听感更自然但保护变弱。',
    lower: '启动更快：抓得更死，处理痕迹更明显。',
    confusion: '单位是秒；限幅启动通常比压缩启动更短。',
  },
  'limit.Release': {
    meaning: '限幅释放时间（秒）：峰值过后多久恢复。',
    raise: '释放更长：峰值后的第一个字可能被压住。',
    lower: '释放更短：恢复快，但可能产生泵感。',
    confusion: '单位是秒；与压缩释放分开设置。',
  },
  'noisegate.Enable': {
    meaning: '噪声门总开关。关闭后门限、比率、时间全部不生效。',
    raise: '写 1：启开门控，低于门限的信号被压掉。',
    lower: '写 0：旁通门控，气口与底噪都保留。',
    confusion: '与环境降噪不同；门控处理「停顿」，降噪处理「持续底噪」。',
  },
  'noisegate.threshold_db': {
    meaning: '噪声门门限，低于该电平的信号被按比率压低。',
    raise: '门限往上（接近 0）：更容易关门，停顿更干净，但弱声容易被吃掉。',
    lower: '门限往下（更负）：更宽松，气口保留更多，但底噪可能漏进来。',
    confusion: '与压缩阈值同名不同义；降到 −91 时规则会同时关闭噪声门。',
  },
  'noisegate.ratio': {
    meaning: '噪声门的压低比率（设备标度 0.05–0.999），不是「多少比 1」。',
    raise: '数值更大：低于门限的部分压得更狠。',
    lower: '数值更小：压得更轻，门更软。',
    confusion: '与压缩比不同标度：这里的 0.05 不是 1:20，按设备标度读。',
  },
  'noisegate.attack_ms': {
    meaning: '噪声门启动时间（毫秒）：超过门限后多久开门。',
    raise: '启动更慢：第一个字可能被切掉。',
    lower: '启动更快：字头更完整，但可能被短暂噪声误触发。',
    confusion: '单位是毫秒，与压缩启动（秒）不是同一标度。',
  },
  'noisegate.release_ms': {
    meaning: '噪声门释放时间（毫秒）：低于门限后多久关门。',
    raise: '释放更长：尾音和气口保留更多，但停顿处的底噪停留更久。',
    lower: '释放更短：关门更快，尾音容易被截断。',
    confusion: '单位是毫秒；「尾音被切」通常先看释放而不是门限。',
  },
  'noisegate.knee_width_db': {
    meaning: '噪声门软膝宽度（6–12 dB），门限附近由全开到全关的过渡区间。',
    raise: '软膝更宽：开合更平滑，不容易听见门在动。',
    lower: '软膝更窄：开合更干脆，但可能露出「一顿一顿」。',
    confusion: '只改过渡形状，不改门限高低。',
  },
  'noisegate.hp_freq': {
    meaning: '门控检测通路的高通频率，用来避免桌面低频震动触发开门。',
    raise: '高通更高：敲门、桌面震动更不容易开门，但低沉人声也可能更难触发。',
    lower: '高通更低：检测更灵敏，低频噪声容易误开。',
    confusion: '这是门控的检测滤波，不是 EQ 的高通段（第 1 段）。',
  },
  'drc3.Enable': {
    meaning: '三分频动态总开关，把低/中/高三个频段分别做动态处理。',
    raise: '写 1：启用三分频动态。',
    lower: '写 0：旁通，三个区的参数都不生效。',
    confusion: '与压缩、限幅是并列模块；旁路三分频不影响压缩器。',
  },
  'drc3.fc1': {
    meaning: '低区与中区的分频点（Hz）。',
    raise: '分频点变高：低区覆盖更宽，中区起点更高。',
    lower: '分频点变低：低区只处理更低的频率。',
    confusion: '与 fc2 有先后关系，fc1 应低于 fc2；改错会得到反直觉的分区。',
  },
  'drc3.fc2': {
    meaning: '中区与高区的分频点（Hz）。',
    raise: '分频点变高：中区覆盖更宽，高区起点更高。',
    lower: '分频点变低：高区更早介入。',
    confusion: '与 fc1 需保持 fc1 < fc2。',
  },
  'rgb.OnOff': {
    meaning: '灯效总开关。',
    raise: '写 1：灯亮并显示当前模式。',
    lower: '写 0：灯灭，模式值保留。',
    confusion: '与 rgb.Mode 分开：关灯不改变模式编号。',
  },
  'rgb.Mode': {
    meaning: '灯效模式 0–6。相对调节越过首尾会循环。',
    raise: '模式编号 +1：切到下一个灯效。',
    lower: '模式编号 −1：切回上一个灯效。',
    confusion: '「灯效换一个」是相对调节；「把灯效模式设为 6」才是绝对值。',
  },
};
for (const zone of ['low', 'mid', 'high']) {
  const zh = { low: '低区', mid: '中区', high: '高区' }[zone];
  PARAM_TEXT[`drc3.${zone}.preGain`] = {
    meaning: `${zh}在进入动态处理之前的线性预增益（倍率），用来给该区补电平。`,
    raise: '倍率提高：更多该区信号进入动态处理，压缩介入更早。',
    lower: '倍率降低：该区信号变少，动态处理更少介入。',
    confusion: '是**线性倍率**不是 dB；1.28 不是 1.28 dB。',
  };
  PARAM_TEXT[`drc3.${zone}.threshold`] = {
    meaning: `${zh}动态处理的阈值，只有该区电平超过它才被压。`,
    raise: '阈值往上（接近 0）：该区压得更少。',
    lower: '阈值往下（更负）：该区压得更多。',
    confusion: '三区各有一个阈值，调错区不会有预期效果。',
  };
  PARAM_TEXT[`drc3.${zone}.attackTime`] = {
    meaning: `${zh}的启动时间（毫秒）。`,
    raise: '启动更慢：该区瞬态保留更多。',
    lower: '启动更快：该区峰值压得更紧。',
    confusion: '单位是**毫秒**，与压缩器启动（秒）不同。',
  };
  PARAM_TEXT[`drc3.${zone}.releaseTime`] = {
    meaning: `${zh}的释放时间（毫秒）。`,
    raise: '释放更长：该区恢复更慢。',
    lower: '释放更短：该区恢复更快，可能有泵感。',
    confusion: '单位是毫秒；与噪声门释放容易混。',
  };
  PARAM_TEXT[`drc3.${zone}.ratio`] = {
    meaning: `${zh}的压缩比。`,
    raise: '比率更大：该区压得更平。',
    lower: '比率更小：该区动态保留更多。',
    confusion: '与整机压缩比 comp.Rate 是不同参数。',
  };
}
for (let n = 1; n <= 7; n++) {
  const hz = BAND_HZ[n - 1];
  const isFilter = n === 1 || n === 2;
  PARAM_TEXT[`eq.band${n}.gain`] = {
    meaning: `第${BAND_CN[n - 1]}段（约 ${hz} Hz）的增益，峰值段直接抬降该频段。`,
    raise: isFilter ? '该段是高通/低通，增益由软件恒置 0，写入不产生听感。' : `调高：${hz} Hz 附近更突出。`,
    lower: isFilter ? '该段是高通/低通，增益由软件恒置 0。' : `调低：${hz} Hz 附近更收敛。`,
    confusion: isFilter ? '高通/低通段的「增益」没有意义，限制在斜率与 Q。' : '与相邻段容易重叠：63/250/1k/4k/12.5k 各管一摊。',
  };
  PARAM_TEXT[`eq.band${n}.freq`] = {
    meaning: `第${BAND_CN[n - 1]}段的中心频率（截止频率），单位 Hz。`,
    raise: '中心频率上移：处理点往高频走。',
    lower: '中心频率下移：处理点往低频走。',
    confusion: '改频点后，“第几段”对应的听感位置变了，审校要按当前频点复核。',
  };
  PARAM_TEXT[`eq.band${n}.q`] = {
    meaning: `第${BAND_CN[n - 1]}段的 Q 值，决定影响范围的宽窄。`,
    raise: 'Q 更大：影响范围收窄，更集中。',
    lower: 'Q 更小：影响范围变宽，更平缓。',
    confusion: '高通/低通段的 Q 影响过渡陡度，不等于带宽。',
  };
  PARAM_TEXT[`eq.band${n}.type`] = {
    meaning: `第${BAND_CN[n - 1]}段滤波器类型：0 峰值 / 1 低架 / 2 高架 / 3 低通 / 4 高通。`,
    raise: '类型编号变大：换成另一种滤波器形状。',
    lower: '类型编号变小：换成另一种滤波器形状。',
    confusion: '改类型会改变该段是否“有增益”（低通/高通的增益恒为 0）。',
  };
}

function paramCard(paramId) {
  const spec = specOfParamId(paramId);
  const text = PARAM_TEXT[paramId] ?? {
    meaning: `参数 ${paramId}。`, raise: '调高：数值变大。', lower: '调低：数值变小。', confusion: '见同模块其它字段。',
  };
  const addr = hex(spec.addr);
  const row = ROW_BY_ADDR.get(addr.toLowerCase());
  const unit = spec.unit || '无量纲';
  return {
    card_id: `P-${paramId}`,
    kind: 'param',
    addresses: [addr],
    param_id: paramId,
    name_zh: DICT.params[paramId]?.zh ?? spec.name,
    meaning: text.meaning,
    raw_and_scale: `原始值范围按寄存器表；${scaleText(spec)}`,
    engineering: `范围 ${spec.min}~${spec.max} ${unit}，步进 ${spec.step}，默认 ${DICT.params[paramId]?.default ?? '—'}；算例：${exampleOf(spec)}`,
    entry: `语音可设（targets.json#paramIds）；界面在${
      paramId.startsWith('eq.band') ? '主界面曲线或高级参数抽屉的 7 段表' : '高级参数抽屉'
    }；写入前需确认模块使能（${
      paramId.startsWith('comp.') ? 'comp.Enable' :
      paramId.startsWith('limit.') ? 'limit.Enable' :
      paramId.startsWith('noisegate.') ? 'noisegate.Enable' :
      paramId.startsWith('drc3.') ? 'drc3.Enable' :
      paramId.startsWith('enc.') ? 'enc.OnOff' :
      paramId.startsWith('rgb.') ? 'rgb.OnOff' : '无独立使能'
    }）`,
    raise: text.raise,
    lower: text.lower,
    confusion: text.confusion,
    verification: '同一段干声、同一麦距、同一响度下 A/B；改前记下当前值，回退用同一数值写回。试听未做时标“待试听”。',
    evidence: [
      `src/renderer/src/device/registers.ts#${addr}`,
      XLS(row),
      'tools/voice/schema/targets.json#paramSpecs',
    ].filter(Boolean),
    evidence_kind: '协议事实 + 产品规则；听感为条件性推测（待试听）',
    voice_callable: true,
  };
}

// ---------------------------------------------------------------- 非语音地址卡
const INFO_GROUPS = [
  { id: 'CARD-info-model-code', fields: ['mc1', 'mc2', 'mc3'], zh: '设备型号代码', purpose: '3 个 ASCII 字，读回设备型号（如 JYM）。' },
  { id: 'CARD-info-device-name', fields: ['dn1', 'dn2', 'dn3', 'dn4', 'dn5', 'dn6', 'dn7', 'dn8'], zh: '设备名称', purpose: '8 个 ASCII 字的产品名（如 M001）。' },
  { id: 'CARD-info-firmware', fields: ['fwX', 'fwY', 'fwZ', 'fwBuild', 'fwType'], zh: '固件版本', purpose: '固件主/次/修订号与构建号，界面“固件 0.0.4.0”即由它拼出。' },
  { id: 'CARD-info-dsp1', fields: ['dsp1X', 'dsp1Y', 'dsp1Z'], zh: 'DSP1 版本', purpose: 'DSP 固件版本号，只读。' },
  { id: 'CARD-info-dsp2', fields: ['dsp2X', 'dsp2Y', 'dsp2Z'], zh: 'DSP2 版本', purpose: '第二颗 DSP 版本号，只读。' },
  { id: 'CARD-info-usb-id', fields: ['vid', 'pid'], zh: 'USB 标识', purpose: 'VID/PID，用于真机识别；本机 M001 为 0x0A67/0x0010。' },
  { id: 'CARD-info-build-time', fields: ['dateY', 'dateM', 'dateD', 'timeH', 'timeM', 'timeS'], zh: '编译时间', purpose: '固件编译日期与时间，只读。' },
  { id: 'CARD-info-serial', fields: ['sn1', 'sn2', 'sn3', 'sn4', 'sn5', 'sn6', 'sn7', 'sn8', 'sn9', 'sn10', 'sn11', 'sn12', 'sn13', 'sn14', 'sn15', 'sn16', 'sn17', 'sn18', 'sn19', 'sn20', 'sn21', 'sn22', 'sn23', 'sn24', 'sn25', 'sn26', 'sn27', 'sn28', 'sn29', 'sn30', 'sn31', 'sn32'], zh: '序列号', purpose: '32 个 ASCII 字的 SN；出厂未写时为 0xFFFF，界面显示“—”。' },
];
const CONFIG_TEXT = {
  heartbeat: ['设备心跳字', '周期递增，用来判断固件主循环是否在跑；V0.0.4 实测恒 0。'],
  unitAddr: ['Modbus 从站地址', '请求里 UnitID 字段的取值来源，默认 1。'],
  presetCount: ['预设总数', '固件声明的预设条数，V0.0.4 实测与参数表 118 项存在偏移，见联调报告。'],
  startupNo: ['开机载入的预设号', '上电时载入哪一条预设，系统用。'],
  saveNo: ['保存目标预设号', '写 Flash 时保存到哪一条预设，系统用。'],
  loadNo: ['载入预设号', '触发载入操作，系统用。'],
  deleteNo: ['删除预设号', '触发删除操作，系统用。'],
  comErrAck: ['通信错误应答', '设备层通信错误计数/标志，只读。'],
  enterDfu: ['进入 DFU 命令', '写 1 后设备复位进 Bootloader，属刷机链路，语音不可用；误写会打断当前会话。'],
  reinit: ['重新初始化', '写 1 触发设备重新初始化参数，系统用。'],
  factoryReset: ['恢复出厂设置', '写 0x100A=1 后设备按预设默认值重置，需二次确认。'],
  syncFlag: ['同步标志', '主机与设备的同步状态位，系统用。'],
  sysErr1: ['系统错误字 1', '设备自检状态位，只读。'],
  sysErr2: ['系统错误字 2', '设备自检状态位，只读。'],
};

function nonVoiceCard(reg, group) {
  const addr = hex(reg.addr);
  const row = ROW_BY_ADDR.get(addr.toLowerCase());
  const isInfo = reg.region === 'info';
  const isConfig = reg.region === 'config';
  let meaning;
  let purpose;
  if (group) {
    meaning = group.zh;
    purpose = group.purpose;
  } else if (isConfig && CONFIG_TEXT[reg.field]) {
    [meaning, purpose] = CONFIG_TEXT[reg.field];
  } else if (reg.field.startsWith('band') && reg.field.endsWith('.enable')) {
    meaning = `第 ${reg.field.split('.')[0].replace('band', '')} 段 EQ 使能位`;
    purpose = '写 1 启用该段，写 0 旁通该段；语音未开放，只能界面或协议写。';
  } else if (reg.field.startsWith('presetName')) {
    meaning = '预设名称字符';
    purpose = '预设名的逐字存放（实测按小端存放），只用于显示，语音不可写。';
  } else if (reg.kind === 'checksum') {
    meaning = '预设区校验和';
    purpose = '设备维护的 CRC/校验字，主机只读。';
  } else if (reg.kind === 'reserved') {
    meaning = '保留地址';
    purpose = '未定义的保留项，写入无效，读回值无意义。';
  } else if (reg.kind === 'live') {
    meaning = '实时电平';
    purpose = '设备上报的输入电平；固件当前恒 0，上位机改采系统音频输入。';
  } else if (reg.kind === 'string') {
    meaning = '连续字符串字段';
    purpose = '按 ASCII 存放，只读或系统专用；语音不可设。';
  } else {
    meaning = '系统专用标量';
    purpose = '由固件或上位机内部使用，语音不可设。';
  }
  return {
    card_id: group?.id ?? `A-${addr}`,
    kind: group ? 'address-group' : 'address',
    addresses: [addr],
    param_id: null,
    name_zh: reg.name || meaning,
    meaning: `${meaning}。${purpose}`,
    raw_and_scale: reg.kind === 'string' ? 'ASCII 字节，无标定' : scaleText(reg),
    engineering: reg.access === 'none'
      ? '不可读写（保留/系统专用）'
      : `范围 ${reg.min}~${reg.max}，步进 ${reg.step}，单位 ${reg.unit || '无量纲'}；默认原始 ${reg.defaultRaw}`,
    entry: `语音不可设；协议 ${{ r: '只读', rw: '可读写', none: '不可访问' }[reg.access]}，区段 ${reg.region}`,
    raise: '—（语音不可设，不提供调高/调低建议）',
    lower: '—（语音不可设，不提供调高/调低建议）',
    confusion: isConfig
      ? '系统专用字段，误写会改变设备行为；语音白名单不含此类地址。'
      : '只读或保留，语音与界面都不产生写入。',
    verification: '协议读回比对；真机取证见 artifacts/real*/。',
    evidence: [`src/renderer/src/device/registers.ts#${addr}`, XLS(row)].filter(Boolean),
    evidence_kind: '协议事实',
    voice_callable: false,
  };
}

// ---------------------------------------------------------------- 生成
const registers = [];
const cards = [];
const cardByAddr = new Map();

const infoGroupByField = new Map();
for (const group of INFO_GROUPS) for (const f of group.fields) infoGroupByField.set(f, group);

for (const reg of REGISTERS) {
  const addr = hex(reg.addr);
  const paramId = INDEX.find((r) => String(r['地址'] ?? '').toLowerCase() === addr.toLowerCase())?.['应用参数 ID'] || null;
  const isVoice = paramId && TARGETS.paramIds.includes(paramId);
  let cardId;
  if (isVoice) {
    cardId = `P-${paramId}`;
    if (!cards.some((c) => c.card_id === cardId)) cards.push(paramCard(paramId));
  } else {
    const group = reg.region === 'info' ? infoGroupByField.get(reg.field) : null;
    const card = nonVoiceCard(reg, group);
    cardId = card.card_id;
    const existing = cards.find((c) => c.card_id === cardId);
    if (existing) existing.addresses.push(addr);
    else cards.push(card);
  }
  cardByAddr.set(addr, cardId);
  registers.push({
    addr,
    addr_dec: reg.addr,
    region: reg.region,
    kind: reg.kind,
    field: reg.field,
    name_zh: reg.name,
    param_id: isVoice ? paramId : null,
    voice_callable: Boolean(isVoice),
    access: reg.access,
    min: reg.min, max: reg.max, step: reg.step, unit: reg.unit || '',
    default_raw: reg.defaultRaw,
    default_eng: reg.kind === 'scalar' ? fromRaw(reg, reg.defaultRaw) : null,
    scale: scaleText(reg),
    workbook: ROW_BY_ADDR.get(addr.toLowerCase()) ?? null,
    card_id: cardId,
    evidence: [`src/renderer/src/device/registers.ts#${addr}`, XLS(ROW_BY_ADDR.get(addr.toLowerCase()))].filter(Boolean),
  });
}

// 能力卡
const capabilities = [];
const base = STATES['出厂'];
const bands = Array.from({ length: 7 }, (_, n) => base[`eq.band${n + 1}.gain`]);
const expandOf = (plan, text = '') => {
  const out = planToCommand(plan, { params: base, bands }, { turnId: 'cap', utterance: text });
  return {
    writes: out.writes.map((w) => ({ param: w.param, value: w.value })),
    bands: out.bandWrites.map((w) => ({ param: `eq.band${w.band}.${w.field}`, value: w.value })),
  };
};

for (const target of TARGETS.tuneTargets) {
  const byStrength = {};
  for (const dir of ['more', 'less']) {
    for (const strength of ['slight', 'medium', 'strong']) {
      const plan = { v: 1, status: 'ok', ops: [{ kind: 'tune', target, direction: dir, strength }], say: '', confidence: 1 };
      const { writes, bands: bw } = expandOf(plan);
      byStrength[`${dir}.${strength}`] = [...bw, ...writes];
    }
  }
  capabilities.push({
    card_id: `CAP-tune-${target}`,
    kind: 'tune-target',
    id: target,
    name_zh: DICT.targets[target],
    meaning: `听感目标「${DICT.targets[target]}」。direction 表示希望该属性接下来变强（more）还是变弱（less），不是当前状态。`,
    trigger: '用户只描述听感、不点名参数时使用；方向由愿望/抱怨语义决定。',
    writes: byStrength,
    boundary: '同一目标往相反方向调要追问；用户点名参数时改用 set/offset，不要用 tune 兜。',
    evidence: [`tools/voice/contract/kb.ts#${target}`, 'tools/voice/schema/targets.json#tuneTargets'],
    review_status: '草稿',
  });
}
for (const target of TARGETS.toggleTargets) {
  const on = expandOf({ v: 1, status: 'ok', ops: [{ kind: 'toggle', target, on: true }], say: '', confidence: 1 });
  const off = expandOf({ v: 1, status: 'ok', ops: [{ kind: 'toggle', target, on: false }], say: '', confidence: 1 });
  capabilities.push({
    card_id: `CAP-toggle-${target}`,
    kind: 'toggle-target',
    id: target,
    name_zh: DICT.toggles[target],
    meaning: `开关目标「${DICT.toggles[target]}」，on=true 打开、false 关闭，只写一个使能位。`,
    trigger: '用户说「打开/关掉 X」时使用；「X 强一点」不是 toggle，是 tune。',
    writes: { on: on.writes, off: off.writes },
    boundary: '静音、监听、电平信号静音属于会切断听觉反馈的项，执行器要求二次确认。',
    evidence: [`tools/voice/contract/kb.ts#toggle.${target}`, 'tools/voice/schema/targets.json#toggleTargets'],
    review_status: '草稿',
  });
}
for (const scene of TARGETS.scenes) {
  const plan = { v: 1, status: 'ok', ops: [{ kind: 'scene', scene }], say: '', confidence: 1 };
  const { writes, bands: bw } = expandOf(plan);
  capabilities.push({
    card_id: `CAP-scene-${scene}`,
    kind: 'scene',
    id: scene,
    name_zh: DICT.scenes[scene],
    meaning: `一键场景「${DICT.scenes[scene]}」，整包写入参数与 7 段增益。`,
    trigger: '用户明确选场景时使用；只调一项时不要用场景覆盖用户已有设置。',
    writes: { params: writes, bands: bw },
    boundary: '场景会覆盖 7 段曲线，用户已自定义曲线时要先确认。',
    evidence: ['src/renderer/src/domain/scenes.ts#SCENES', 'tools/voice/contract/canonicalize.ts#sceneAbsActions'],
    review_status: '草稿',
  });
}
for (const tone of TARGETS.tones) {
  const plan = { v: 1, status: 'ok', ops: [{ kind: 'tone', tone }], say: '', confidence: 1 };
  const { writes, bands: bw } = expandOf(plan);
  capabilities.push({
    card_id: `CAP-tone-${tone}`,
    kind: 'tone',
    id: tone,
    name_zh: DICT.tones[tone],
    meaning: `音色预设「${DICT.tones[tone]}」，整包写 7 段增益。`,
    trigger: '用户明确说音色名时使用；custom 为自定义曲线，不写增益。',
    writes: tone === 'custom' ? { note: 'custom 是用户自定义曲线，执行器不写增益（no-op）' } : { bands: bw },
    boundary: '音色会覆盖用户已拖动的曲线；「别给我套音色」时不能下发 tone。',
    evidence: ['src/renderer/src/domain/quick-controls.ts#EQ_PRESETS', 'tools/voice/schema/targets.json#tones'],
    review_status: '草稿',
  });
}
for (const recipe of RECIPES.recipes ?? RECIPES) {
  const id = recipe.id ?? recipe;
  capabilities.push({
    card_id: `CAP-recipe-${id}`,
    kind: 'recipe',
    id,
    name_zh: recipe.name ?? DICT.recipes[id] ?? id,
    meaning: `起步配方「${recipe.name ?? DICT.recipes[id] ?? id}」：${recipe.knowledge ?? '一套联动参数'}`,
    trigger: '用户点名配方，或描述该应用并要求“配一套”时使用；只描述症状时只动相关控制并打开必要模块。',
    writes: {
      preset: recipe.writes ?? {},
      relative: recipe.deltas ?? {},
      utteranceExample: recipe.utterances?.[0] ?? null,
    },
    boundary: '点名配方是整组覆盖；只描述症状只做相对微调，两者不能混。',
    evidence: ['tools/voice/contract/tuning-recipes.json#' + id, 'tools/voice/调音先验.md#十二套可直接调用的配方'],
    review_status: '草稿',
  });
}

for (const cap of capabilities) {
  cards.push({
    card_id: cap.card_id,
    kind: cap.kind,
    addresses: [],
    param_id: null,
    name_zh: cap.name_zh,
    meaning: cap.meaning,
    raw_and_scale: '不适用（能力卡，无寄存器地址）',
    engineering: '写入值见 writes 字段（由执行器展开，非手写）',
    entry: cap.trigger,
    raise: '—',
    lower: '—',
    confusion: cap.boundary,
    verification: '虚拟 M001 回读；真机听感待试听',
    evidence: cap.evidence,
    evidence_kind: '产品规则 + 执行器展开',
    voice_callable: true,
  });
}

// ---------------------------------------------------------------- 落盘与自检
const dir = path.join(OUT, 'knowledge');
writeFileSync(path.join(dir, 'registers.jsonl'), registers.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
writeFileSync(path.join(dir, 'cards.jsonl'), cards.map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf8');
writeFileSync(path.join(dir, 'capabilities.jsonl'), capabilities.map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf8');

const problems = [];
const addrSet = new Set(registers.map((r) => r.addr));
if (addrSet.size !== 194) problems.push(`地址数不是 194：${addrSet.size}`);
const cardIds = new Set(cards.map((c) => c.card_id));
for (const reg of registers) if (!cardIds.has(reg.card_id)) problems.push(`${reg.addr} 的卡不存在：${reg.card_id}`);
const paramCards = cards.filter((c) => c.card_id.startsWith('P-'));
if (paramCards.length !== 72) problems.push(`参数卡数不是 72：${paramCards.length}`);
for (const id of TARGETS.paramIds) if (!cardIds.has(`P-${id}`)) problems.push(`缺少参数卡：${id}`);
if (capabilities.filter((c) => c.kind === 'tune-target').length !== 13) problems.push('听感目标数不对');
if (capabilities.filter((c) => c.kind === 'toggle-target').length !== 9) problems.push('开关目标数不对');
if (capabilities.filter((c) => c.kind === 'scene').length !== 5) problems.push('场景数不对');
if (capabilities.filter((c) => c.kind === 'tone').length !== 5) problems.push('音色数不对');
if (capabilities.filter((c) => c.kind === 'recipe').length !== 12) problems.push('配方数不对');
for (const c of cards) {
  if (!c.meaning || c.meaning.length < 6) problems.push(`${c.card_id} meaning 过短`);
  if (!c.evidence?.length) problems.push(`${c.card_id} 缺证据`);
}
console.log(`registers=${registers.length} cards=${cards.length} capabilities=${capabilities.length}`);
console.log(`参数卡 ${paramCards.length} / 地址卡 ${cards.length - paramCards.length - capabilities.length} / 能力卡 ${capabilities.length}`);
console.log(problems.length ? '问题：\n' + problems.slice(0, 20).join('\n') : '自检通过');
