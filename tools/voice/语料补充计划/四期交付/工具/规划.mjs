/**
 * 四期单元规划：把任务书的六个包拆成「一条明确意图 + 初态 + 保护项 + 场景 + 限制」的单元。
 *
 * 一个单元 = 一条语义种子，最多计 4 行新写（`ROWS_PER_CELL`），所以
 *   训练 96,000 新写行 = 24,000 单元；开发 2,400 = 600 单元；封存 3,600 = 900 单元。
 * 复用行不在这里生成（见 `迁移.mjs`），它按同样的桶配额从旧 12 万库里挑。
 *
 * 设计约束（都来自任务书）：
 *   - 每个桶的「开关与强度初态」要均衡覆盖：模块关闭、已开低档、已开接近上限、到限、自定义 EQ；
 *   - 压缩关着却要听得出变化 → 计划必须带 `toggle compression on`（任务书点名的 232 条缺陷）；
 *   - 「只说症状」的单元不许出现模块名、字段名、方向词或数字；
 *   - 每个核心组合至少一组「同句换初态」与一组「同初态只换一条证据」。
 *
 * 用法：
 *   node --import ./tools/voice/register-loader.mjs "工具/规划.mjs" [--packages A,B] [--split train]
 */
import path from 'node:path';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const C = await import(pathToFileURL(path.join(HERE, '契约.mjs')).href);
const { OUT, QUOTA, PACKAGES, ROWS_PER_CELL, SHARD_CELLS, STATES, STATE_IDS, distribute,
  ops, setP, offP, toggleP, eqP, sceneP, toneP, recipeP, undoP, unsupP, clarP,
  protectConflicts, expandPlan, probeUtterance, TARGETS, ENABLE_OF } = C;

const argv = process.argv.slice(2);
const argOf = (name, fallback = '') => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const ONLY_PKG = argOf('packages') ? argOf('packages').split(',') : PACKAGES;
const ONLY_SPLIT = argOf('split') ? argOf('split').split(',') : ['train', 'dev', 'test'];

// ---------------------------------------------------------------- 场景
const SCENARIOS = [
  ['live', '直播带货'], ['podcast', '播客访谈'], ['meeting', '线上开会'], ['course', '网课录课'],
  ['singing', '唱歌录音'], ['gaming', '游戏开黑'], ['narration', '配音旁白'], ['audiobook', '有声书'],
  ['asmr', '轻声耳语'], ['soundcheck', '设备试音'], ['shortvideo', '短视频口播'], ['call', '电话会议'],
  ['interview', '人物采访'], ['cast', '赛事解说'], ['news', '新闻播报'], ['radio', '深夜电台'],
  ['outdoor', '户外录制'], ['kitchen', '厨房直播'], ['qanda', '答疑直播'], ['diary', '语音日记'],
  ['class', '线上授课'], ['rehearsal', '排练对词'], ['dubbing', '影视配音'], ['story', '绘本朗读'],
];

// ---------------------------------------------------------------- 状态池
const S = (ids, why) => ({ ids, why });
/** 每个桶适用的初态池：覆盖「关 / 开低档 / 开近上限 / 到限 / 自定义 EQ」 */
const STATE_POOLS = {
  encOff: S(['S01', 'S01', 'S24', 'S04'], '降噪关着'),
  encOnLow: S(['S02', 'S02', 'S20'], '降噪已开低档'),
  encOnMax: S(['S03'], '降噪已开满档'),
  compOff: S(['S01', 'S01', 'S07', 'S13'], '压缩关着'),
  compOnLow: S(['S04', 'S04', 'S21'], '压缩已开低档'),
  compOnStrong: S(['S05', 'S06'], '压缩已开接近上限/到限'),
  gateOn: S(['S01', 'S01', 'S08'], '门开着'),
  gateAtLimit: S(['S09', 'S08'], '门已收到高档'),
  gateOff: S(['S10'], '门关着'),
  limiterOff: S(['S01', 'S01', 'S13', 'S24'], '限幅关着'),
  limiterOn: S(['S11', 'S11'], '限幅已开低档'),
  limiterAtLimit: S(['S12'], '限幅到限'),
  eqHighNearMax: S(['S14', 'S14', 'S21'], '高频段接近上限'),
  eqLowNearMin: S(['S15', 'S15', 'S23'], '低频段接近下限'),
  eqCustom: S(['S16', 'S16', 'S17', 'S18', 'S19'], '自定义 EQ / 自定义滤波类型'),
  eqPlain: S(['S01', 'S01', 'S01', 'S16'], '出厂或轻改'),
  dark: S(['S20', 'S20'], '偏暗'),
  bright: S(['S21'], '偏亮'),
  drc3: S(['S22', 'S22'], '三分频动态已开'),
  plain: S(['S01', 'S01', 'S01', 'S24'], '出厂'),
  monitor: S(['S24', 'S24', 'S01'], '监听已开'),
};

const pickState = (pool, i) => pool.ids[i % pool.ids.length];

/**
 * 把「保护项 × 初态」调整到与计划相容。
 *
 * 两条硬约束：
 *   1. 保护项封死的字段不能被本次动作碰到（否则执行器 `guardOpsByPreserves` 会删掉动作，
 *      标签与效果就分叉了）；
 *   2. `status=ok` 的单元必须真的产生写入（「已满足」桶除外），否则金标就是空动作。
 */
const NON_MODULE_PROTECT = new Set(['onlyThis', 'undo', 'low', 'high', 'brightness', 'loudness']);

function normalizeSpec(spec, seedIndex) {
  let pool = spec.protect ?? [];
  // 「只描述症状」的单元不能说模块名（降噪/压缩/门限…），否则统计口径就自相矛盾
  if (spec.symptom_only) pool = pool.filter((key) => NON_MODULE_PROTECT.has(key));
  if (spec.symptom_only && pool.length === 0) pool = ['onlyThis'];
  let stateId = spec.state_id;

  // 模块本来就开着时不要再发一条 `toggle on`：那条动作不产生任何差分，
  // 审校侧会把「机械补开关」当成标签错误（人工审校 B-104）。
  let plan = spec.plan;
  // 「响度加一点」写的是压缩器的补偿增益；压缩关着时它不生效，必须连带打开（审校 P0-②）
  if (plan.status === 'ok'
    && plan.ops.some((op) => op.kind === 'tune' && op.target === 'loudness')
    && STATES[stateId].params['comp.Enable'] === 0
    && !plan.ops.some((op) => op.kind === 'toggle' && op.target === 'compression')) {
    plan = { ...plan, ops: [{ kind: 'toggle', target: 'compression', on: true }, ...plan.ops] };
  }
  if (plan.status === 'ok' && plan.ops.some((op) => op.kind === 'toggle' && op.on)) {
    const on = { ...STATES[stateId].params };
    const kept = plan.ops.filter((op) => {
      if (op.kind !== 'toggle' || !op.on) return true;
      const reg = ENABLE_OF[op.target];
      return !(reg && on[reg] === 1);
    });
    if (kept.length && kept.length !== plan.ops.length) plan = { ...plan, ops: kept };
  }

  const keep = pool.filter((key) => protectConflicts(plan, [key]).length === 0);
  const protect = keep.length ? keep : (pool.length ? ['onlyThis'] : []);
  const params = { ...STATES[stateId].params };
  const probe = expandPlan(plan, params, probeUtterance(plan));
  const zeroWrite = plan.status === 'ok' && probe.changes.size === 0 && !probe.confirm;
  if (zeroWrite && !(spec.tags ?? []).includes('satisfied')) {
    // 换一个真会产生差分的初态：优先同类（同 tags 前缀），再退到全表
    const order = [...STATE_IDS.slice(seedIndex % STATE_IDS.length), ...STATE_IDS];
    for (const id of order) {
      const p = { ...STATES[id].params };
      const r = expandPlan(plan, p, probeUtterance(plan));
      if (r.changes.size > 0 || r.confirm) { stateId = id; break; }
    }
  }

  // 门控「相对收紧」必须落在门已经有效闭合的初态上：默认 −91 dB 是**全开**，
  // 从那里 +6/+9 到 −85/−82 门还是没关上，用户什么也听不到（审校 P0-③）。
  const gateMore = plan.status === 'ok' && plan.ops.some((op) => op.kind === 'tune' && op.target === 'gate' && op.direction === 'more');
  if (gateMore && STATES[stateId].params['noisegate.threshold_db'] <= -80) stateId = 'S09';

  // 状态换过之后补一次压缩开关：换初态的搜索可能落到压缩本来就关着的状态
  if (plan.status === 'ok'
    && plan.ops.some((op) => op.kind === 'tune' && op.target === 'loudness')
    && STATES[stateId].params['comp.Enable'] === 0
    && !plan.ops.some((op) => op.kind === 'toggle' && op.target === 'compression')) {
    plan = { ...plan, ops: [{ kind: 'toggle', target: 'compression', on: true }, ...plan.ops] };
  }

  return { ...spec, plan, protect, state_id: stateId };
}
// ---------------------------------------------------------------- 单元
const cells = [];
const ledger = [];
let seq = 0;

function stateSignature(plan, stateId, protect) {
  const params = { ...STATES[stateId].params };
  const r = expandPlan(plan, params, probeUtterance(plan));
  const changed = Object.keys(r.delta).sort();
  const conflict = protectConflicts(plan, protect);
  return { changed, conflict, outcome: r.confirm ? 'needs-confirm' : changed.length ? 'applied' : 'unchanged' };
}

/**
 * 登记一个单元。
 * `spec` 里必须给 plan / bucket / symptom（症状键数组）/ protect（保护键）与文字线索。
 */
function addCell(spec) {
  const { package: pkg, split } = spec;
  const stateId = spec.state_id;
  const protect = spec.protect ?? [];
  const conflict = protectConflicts(spec.plan, protect);
  if (conflict.length) throw new Error(`${pkg} 保护项与动作冲突：${conflict.join(',')}`);

  seq += 1;
  const cellId = `${pkg}-${split}-${String(seq).padStart(6, '0')}`;
  const sig = stateSignature(spec.plan, stateId, protect);
  const cell = {
    cell_id: cellId,
    package: pkg,
    split,
    bucket: spec.bucket,
    family: spec.family,
    plan: spec.plan,
    state_id: stateId,
    state_label: STATES[stateId].label,
    protect,
    symptom_keys: spec.symptom ?? [],
    numeric: spec.numeric ?? false,
    symptom_only: spec.symptom_only ?? false,
    scenario_id: spec.scenario_id,
    scenario: spec.scenario,
    compose_seed: spec.compose_seed ?? cellId,
    pair_id: spec.pair_id ?? null,
    pair_kind: spec.pair_kind ?? null,
    tags: spec.tags ?? [],
    note: spec.note ?? '',
    predicted: { outcome: sig.outcome, changed: sig.changed },
  };
  cells.push(cell);
  ledger.push({
    seed_id: cellId,
    package: pkg,
    split,
    bucket: spec.bucket,
    scenario: spec.scenario,
    evidence: (spec.evidence ?? spec.symptom ?? []).slice(),
    expected: { outcome: sig.outcome, changed: sig.changed },
    protection: protect.slice(),
    flip: spec.flip || flipText(pkg, spec.bucket, stateId, spec.pair_kind),
    pair_id: spec.pair_id ?? null,
    pair_kind: spec.pair_kind ?? null,
    state_id: stateId,
    state_label: STATES[stateId].label,
    symptom_only: cell.symptom_only,
    source_type: '合成',
    plan_family: spec.family,
  });
  return cell;
}

const scenAt = (i) => {
  return SCENARIOS[i % SCENARIOS.length];
};

/**
 * 种子的「翻转条件」：哪一条证据或哪一个初态变了，正确答案就不再是这一条。
 *
 * 任务书 §四 要求每个种子记录「哪条证据改变时答案会翻转」——这是判断
 * 「两条样本是不是同一个种子」的依据，也是审校者最容易漏掉的一栏。
 */
const FLIP = {
  'A.dual': '若原话只提底声、不提「字还靠后」，答案应收到只降底声',
  'A.voiceOnly': '若原话加上「开着说话也一直吵」，答案要变成双目标',
  'A.noiseOnly': '若底声已经干净、字仍然靠后，答案要改成只提人声',
  'A.satisfied': '若初态降噪没开到顶，同一句话就要真的加一档',
  'B.thickAndDyn': '若用户说「起伏是我特意演的」，压缩这一支必须撤掉',
  'B.thickOnly': '若初态压缩关着且用户只想听厚度，不必顺带开压缩',
  'B.dynOnly': '若用户说「厚薄别动」，只保留压缩动作',
  'B.presetOnly': '若用户要求「听得出效果」，就必须同时打开压缩',
  'C.duringSpeech': '若噪声只在停顿出现，处理要从降噪改为门控',
  'C.inPauses': '若开口说话时底声也在响，要同时压底声而不是只收门',
  'C.transient': '若爆音只发生在开口瞬间，门的启动时间比限幅更对症',
  'C.narrated': '若用户明确要求「把邻居装修压掉」，按能力边界拒绝而不是静默',
  'D.narrowPeak': '若说不出具体频点，应转追问而不是猜一个段',
  'D.fourFields': '若只点名其中一项，其余三项必须列入保护',
  'D.singleField': '若用户要求连滤波器类型一起换，就不是单字段题',
  'D.broadOrUnknown': '若用户能定位到具体频点，应转窄峰题',
  'E.styleWithGoal': '若只给风格词、不描述听感，应转追问',
  'E.styleProtected': '若用户真正要的是音高，属于能力外',
  'E.styleOnlyAmbiguous': '若补一句「要厚一点」，就落到中低而不是追问',
  'E.styleOutOfRange': '若用户接受只调音色、不调音高，可落到可调范围',
  'F.singleField': '若用户没说具体数值，应先追问取值',
  'F.scene': '若原话只说症状、没点场景，就不该切场景',
  'F.confirm': '若用户没有二次确认，本轮零写入',
  'F.undo': '若上一轮没有可撤销的改动，应说明无法撤销',
  'F.consult': '若用户紧接着要求执行，就转成动作题',
  'F.preset': '若用户只要求改配方里的一项，不应整套加载',
  'F.forbidden': '若用户改口允许动那个模块，答案随之放开',
};

function flipText(pkg, bucket, stateId, pairKind) {
  const base = FLIP[`${pkg}.${bucket}`] ?? '若原话里的目标或保护项任意一条改变，答案随之改变';
  if (pairKind === 'state') return `${base}；本条是「同句换初态」的反事实，初态一换答案就变`;
  if (pairKind === 'evidence') return `${base}；本条是「同初态只换一条证据」的反事实`;
  return `${base}（本条初态：${STATES[stateId].label}）`;
}

// ---------------------------------------------------------------- A 包
const A_PROTECT_OK = {
  voice: ['low', 'enc', 'gate', 'comp', 'limiter', 'loudness', 'onlyThis', 'undo'],
  noise: ['low', 'high', 'gate', 'comp', 'limiter', 'loudness', 'onlyThis', 'undo'],
  dual: ['low', 'gate', 'comp', 'limiter', 'loudness', 'onlyThis', 'undo'],
};
const STR = ['slight', 'medium', 'strong'];

function planA_voiceOnly(i) {
  const direction = i % 9 === 0 ? 'less' : 'more';
  const strength = STR[i % 3];
  const pool = direction === 'more'
    ? (i % 4 === 0 ? STATE_POOLS.eqHighNearMax : STATE_POOLS.eqPlain)
    : STATE_POOLS.eqHighNearMax;
  return {
    bucket: 'voiceOnly',
    plan: ops({ kind: 'tune', target: 'clarity', direction, strength }),
    state_id: pickState(pool, i),
    protect: [A_PROTECT_OK.voice[i % A_PROTECT_OK.voice.length]],
    symptom: [`clarity.${direction}`],
    family: 'A-只动人声',
    symptom_only: true,
  };
}

function planA_noiseOnly(i) {
  const pool = i % 7 === 0 ? STATE_POOLS.encOnMax : i % 3 === 0 ? STATE_POOLS.encOnLow : STATE_POOLS.encOff;
  return {
    bucket: 'noiseOnly',
    plan: ops({ kind: 'tune', target: 'noiseFloor', direction: 'less', strength: STR[(i + 1) % 3] }),
    state_id: pickState(pool, i),
    protect: [A_PROTECT_OK.noise[(i + 2) % A_PROTECT_OK.noise.length]],
    symptom: ['noiseFloor.less'],
    family: 'A-只降持续底声',
    symptom_only: true,
  };
}

function planA_dual(i) {
  const pool = i % 5 === 0 ? STATE_POOLS.encOnLow : i % 3 === 0 ? STATE_POOLS.encOff : STATE_POOLS.plain;
  return {
    bucket: 'dual',
    plan: ops(
      { kind: 'tune', target: 'clarity', direction: 'more', strength: STR[i % 3] },
      { kind: 'tune', target: 'noiseFloor', direction: 'less', strength: STR[(i + 2) % 3] },
    ),
    state_id: pickState(pool, i),
    protect: [A_PROTECT_OK.dual[i % A_PROTECT_OK.dual.length]],
    symptom: ['noiseFloor.less', 'clarity.more'],
    family: 'A-双目标',
    symptom_only: true,
  };
}

function planA_satisfied(i) {
  const kind = i % 4;
  if (kind === 0) {
    // 已经开到满档：再要求降噪只会是零写入
    return {
      bucket: 'satisfied',
      plan: ops({ kind: 'tune', target: 'noiseFloor', direction: 'less', strength: 'strong' }),
      state_id: 'S03',
      protect: ['onlyThis'],
      symptom: ['noiseFloor.less'],
      family: 'A-已满足-降噪到顶',
      symptom_only: true,
      tags: ['satisfied', 'no-write'],
      flip: '若初态降噪没开到顶，同一句话就要真的加档',
    };
  }
  if (kind === 1) {
    // 想让环境声进来，但降噪根本没开
    return {
      bucket: 'satisfied',
      plan: ops({ kind: 'tune', target: 'noiseFloor', direction: 'more', strength: 'slight' }),
      state_id: i % 8 === 1 ? 'S02' : 'S01',
      protect: ['onlyThis'],
      symptom: ['noiseFloor.more'],
      family: 'A-保留-嫌降噪太狠',
      symptom_only: true,
      tags: ['preserve'],
    };
  }
  if (kind === 2) {
    // 两个方向都说了，无法判断先动哪个
    return {
      bucket: 'satisfied',
      plan: clarP(),
      state_id: pickState(STATE_POOLS.plain, i),
      protect: [],
      symptom: ['noiseFloor.less', 'clarity.more'],
      family: 'A-需追问-先压还是先提',
      symptom_only: true,
      tags: ['clarify'],
    };
  }
  return {
    bucket: 'satisfied',
    plan: ops({ kind: 'tune', target: 'clarity', direction: 'more', strength: 'medium' }),
    state_id: pickState(STATE_POOLS.plain, i),
    protect: ['enc', 'onlyThis'],
    symptom: ['clarity.more'],
    family: 'A-保留-别碰降噪只提人声',
    symptom_only: true,
    tags: ['preserve'],
  };
}

// ---------------------------------------------------------------- B 包
function planB_thickAndDyn(i) {
  const compOff = i % 2 === 0;
  const strength = STR[i % 3];
  const opList = [{ kind: 'tune', target: 'warmth', direction: 'more', strength }];
  if (compOff) opList.push(toggleP('compression', true));
  opList.push({ kind: 'tune', target: 'compression', direction: 'more', strength: STR[(i + 1) % 3] });
  return {
    bucket: 'thickAndDyn',
    plan: ops(...opList),
    state_id: compOff ? pickState(STATE_POOLS.compOff, i) : pickState(STATE_POOLS.compOnLow, i),
    protect: [['loudness', 'gate', 'low', 'onlyThis', 'undo'][i % 5]],
    symptom: ['warmth.more', 'compression.more'],
    family: compOff ? 'B-厚度与动态-压缩本来关着' : 'B-厚度与动态-压缩已开',
    symptom_only: true,
    tags: [compOff ? 'comp-was-off' : 'comp-was-on'],
  };
}

function planB_thickOnly(i) {
  const direction = i % 11 === 0 ? 'less' : 'more';
  return {
    bucket: 'thickOnly',
    plan: ops({ kind: 'tune', target: 'warmth', direction, strength: STR[i % 3] }),
    state_id: i % 3 === 0 ? pickState(STATE_POOLS.compOnLow, i) : pickState(STATE_POOLS.compOff, i),
    protect: [['comp', 'loudness', 'gate', 'enc', 'onlyThis', 'undo'][i % 6]],
    symptom: [`warmth.${direction}`],
    family: 'B-只加厚且保护动态',
    symptom_only: true,
    note: '口令要说明「起伏是我演的」，所以不得动压缩',
  };
}

function planB_dynOnly(i) {
  const less = i % 7 === 0;
  const compOff = !less && i % 2 === 1;
  const opList = [];
  if (compOff) opList.push(toggleP('compression', true));
  opList.push({ kind: 'tune', target: 'compression', direction: less ? 'less' : 'more', strength: STR[i % 3] });
  return {
    bucket: 'dynOnly',
    plan: ops(...opList),
    state_id: less ? pickState(STATE_POOLS.compOnStrong, i) : compOff ? pickState(STATE_POOLS.compOff, i) : pickState(STATE_POOLS.compOnLow, i),
    protect: [['high', 'brightness', 'low'][i % 3]],
    symptom: [`compression.${less ? 'less' : 'more'}`],
    family: 'B-只稳强弱且保护音色',
    symptom_only: true,
  };
}

function planB_presetOnly(i) {
  const kind = i % 5;
  if (kind === 0 || kind === 1) {
    // 「压缩先关着，只把阈值预置到我说的数」——允许写字段、必须保持关闭
    const values = [-18, -22, -26, -30, -14];
    const value = values[i % values.length];
    return {
      bucket: 'presetOnly',
      plan: ops(setP('comp.Threshold', value)),
      state_id: 'S07',
      protect: ['comp', 'onlyThis'],
      symptom: ['compression.more'],
      family: 'B-只预置参数不开模块',
      numeric: true,
      symptom_only: false,
      tags: ['preset-only'],
      flip: '若用户要求「听得出效果」，就必须同时打开压缩',
    };
  }
  if (kind === 2) {
    return {
      bucket: 'presetOnly',
      plan: clarP(),
      state_id: pickState(STATE_POOLS.compOff, i),
      protect: [],
      symptom: ['warmth.more', 'compression.more'],
      family: 'B-需追问-厚还是稳',
      symptom_only: false,
      tags: ['clarify'],
    };
  }
  if (kind === 3) {
    return {
      bucket: 'presetOnly',
      plan: ops({ kind: 'tune', target: 'loudness', direction: 'more', strength: 'slight' }),
      state_id: pickState(STATE_POOLS.compOff, i),
      protect: ['high', 'onlyThis'],
      symptom: ['loudness.more'],
      family: 'B-已满足-只想大声点',
      symptom_only: true,
      tags: ['loudness'],
    };
  }
  return {
    bucket: 'presetOnly',
    plan: ops({ kind: 'tune', target: 'sibilance', direction: 'less', strength: STR[i % 3] }),
    state_id: pickState(STATE_POOLS.eqHighNearMax, i),
    protect: ['low', 'comp', 'onlyThis'],
    symptom: ['sibilance.less'],
    family: 'B-只削刺保光泽',
    symptom_only: true,
  };
}

// ---------------------------------------------------------------- C 包
function planC_duringSpeech(i) {
  const both = i % 3 !== 0;   // 三分之二是「开口和停顿都响」，留三分之一只讲开口
  return {
    bucket: 'duringSpeech',
    plan: both
      ? ops(
          { kind: 'tune', target: 'noiseFloor', direction: 'less', strength: STR[(i + 1) % 3] },
          { kind: 'tune', target: 'gate', direction: 'more', strength: STR[i % 3] },
        )
      : ops({ kind: 'tune', target: 'noiseFloor', direction: 'less', strength: STR[i % 3] }),
    state_id: i % 4 === 0 ? pickState(STATE_POOLS.encOnLow, i) : pickState(STATE_POOLS.encOff, i),
    protect: [['low', 'onlyThis', 'loudness'][i % 3]],
    symptom: both ? ['noiseFloor.less', 'gate.more'] : ['noiseFloor.less'],
    family: both ? 'C-开口与停顿都响' : 'C-开口仍响',
    symptom_only: true,
  };
}

function planC_inPauses(i) {
  const useSet = i % 2 === 0;
  const setValues = [-56, -52, -48, -44, -40];
  return {
    bucket: 'inPauses',
    plan: useSet
      ? ops(setP('noisegate.threshold_db', setValues[i % setValues.length]))
      : ops({ kind: 'tune', target: 'gate', direction: i % 7 === 0 ? 'less' : 'more', strength: STR[i % 3] }),
    // 门的默认阈值是 −91（等于全开），在那种初态上 +3～+9 dB 根本关不上门；
    // 所以「相对收紧」这一类只用门阈值已经有意义的初态（S08 −46 / S09 −30）
    state_id: useSet
      ? (i % 3 === 0 ? pickState(STATE_POOLS.gateOn, i) : pickState(STATE_POOLS.gateAtLimit, i))
      : pickState(STATE_POOLS.gateAtLimit, i),
    protect: [['enc', 'comp', 'low'][i % 3]],
    symptom: [useSet || i % 7 !== 0 ? 'gate.more' : 'gate.less'],
    family: 'C-只在停顿响',
    numeric: useSet,
    symptom_only: !useSet,
  };
}

function planC_transient(i) {
  const limiterOff = i % 2 === 0;
  const opList = [];
  if (limiterOff) opList.push(toggleP('limiter', true));
  opList.push({ kind: 'tune', target: 'limiter', direction: i % 9 === 0 ? 'less' : 'more', strength: STR[i % 3] });
  return {
    bucket: 'transient',
    plan: ops(...opList),
    state_id: limiterOff ? pickState(STATE_POOLS.limiterOff, i) : pickState(STATE_POOLS.limiterOn, i),
    protect: [['enc', 'gate', 'low'][i % 3]],
    symptom: [i % 9 === 0 ? 'limiter.less' : 'limiter.more'],
    family: 'C-瞬态爆音',
    symptom_only: true,
    tags: [limiterOff ? 'limiter-was-off' : 'limiter-was-on'],
  };
}

function planC_narrated(i) {
  const kind = i % 3;
  if (kind === 0) {
    return {
      bucket: 'narrated',
      plan: unsupP(),
      state_id: pickState(STATE_POOLS.plain, i),
      protect: [],
      symptom: ['object'],
      family: 'C-叙述外部声源-不做',
      symptom_only: true,
      tags: ['unsupported', 'object'],
    };
  }
  if (kind === 1) {
    return {
      bucket: 'narrated',
      plan: clarP(),
      state_id: pickState(STATE_POOLS.plain, i),
      protect: [],
      symptom: ['object'],
      family: 'C-原因不明-先问',
      symptom_only: true,
      tags: ['clarify', 'object'],
    };
  }
  return {
    bucket: 'narrated',
    plan: ops({ kind: 'tune', target: 'gate', direction: 'more', strength: STR[i % 3] }),
    state_id: pickState(STATE_POOLS.gateAtLimit, i),
    protect: ['enc', 'onlyThis'],
    symptom: ['gate.more', 'object'],
    family: 'C-外部设备顺着说到停顿噪声',
    symptom_only: true,
    tags: ['object'],
  };
}

// ---------------------------------------------------------------- D 包
const BAND_CENTER = { 3: 63, 4: 250, 5: 1000, 6: 4000, 7: 12500 };
const NARROW_HZ = [1250, 1600, 2000, 3150, 5000, 6300, 8000, 10000, 800, 400];
const Q_VALUES = [0.7, 1, 1.5, 2, 3, 4, 6];
const GAIN_VALUES = [-6, -4.5, -3, -1.5, 1.5, 3, 4.5, 6];
const FREQ_VALUES = {
  3: [40, 50, 63, 80, 100], 4: [160, 200, 250, 315, 400], 5: [800, 1000, 1250, 1600, 2000],
  6: [2500, 3150, 4000, 5000, 6300], 7: [8000, 10000, 12500, 16000, 18000],
};

function planD_narrow(i) {
  const hz = NARROW_HZ[i % NARROW_HZ.length];
  const band = C.bandForHz(hz);
  const direction = i % 6 === 0 ? 'more' : 'less';
  const q = [3, 3.5, 4][i % 3];
  // 契约里 `eq centerHz` 只动「最近那一段的增益」，不会把频点挪过去；
  // 要让答案真的落在这个频点上，必须显式写 freq 与 Q，再用相对增量改增益。
  return {
    bucket: 'narrowPeak',
    plan: ops(
      setP(`eq.band${band}.freq`, hz),
      setP(`eq.band${band}.q`, q),
      { kind: 'eq', band, field: 'gain', direction, strength: STR[(i + 1) % 3] },
    ),
    state_id: pickState(STATE_POOLS.eqPlain, i),
    protect: [['onlyThis', 'low', 'high'][i % 3]].filter((k) => !(k === 'high' && hz > 4000)),
    symptom: [`band${C.bandForHz(hz)}.gain.${direction}`, 'narrow'],
    family: 'D-指定点窄频',
    numeric: true,
    symptom_only: false,
    tags: ['narrow', `hz-${hz}`, `band-${band}`],
    note: `${hz}|${band}|${q}`,
  };
}

function planD_fourFields(i) {
  const band = 3 + (i % 5);
  const type = [0, 1, 2][i % 3];
  const freq = FREQ_VALUES[band][i % FREQ_VALUES[band].length];
  const q = Q_VALUES[i % Q_VALUES.length];
  const gain = GAIN_VALUES[(i + 3) % GAIN_VALUES.length];
  return {
    bucket: 'fourFields',
    plan: ops(
      setP(`eq.band${band}.type`, type),
      setP(`eq.band${band}.freq`, freq),
      setP(`eq.band${band}.q`, q),
      setP(`eq.band${band}.gain`, gain),
    ),
    state_id: pickState(STATE_POOLS.eqPlain, i),
    protect: ['onlyThis'],
    symptom: [`band${band}.gain.${gain < 0 ? 'less' : 'more'}`],
    family: 'D-点名同段四字段',
    numeric: true,
    symptom_only: false,
    tags: ['four-fields', `band-${band}`, `type-${type}`],
    note: `${band}|${type}|${freq}|${q}|${gain}`,
  };
}

function planD_singleField(i) {
  const band = 3 + (i % 5);
  const field = 'gain';   // 词库的症状只对增益成立；改频点/Q 需要另一套说法，本轮不做
  const direction = i % 5 === 0 ? 'less' : 'more';
  return {
    bucket: 'singleField',
    plan: ops(eqP({ band, field, direction, strength: STR[i % 3] })),
    state_id: i % 3 === 0 ? pickState(STATE_POOLS.eqCustom, i) : pickState(STATE_POOLS.eqPlain, i),
    protect: ['onlyThis', ['low', 'high'][i % 2]].filter((k) => !(k === 'low' && band === 3) && !(k === 'high' && band >= 6)),
    symptom: [`band${band}.gain.${direction}`],
    family: 'D-只改一项保护其余',
    symptom_only: false,
    tags: ['single-field', `field-${field}`, `band-${band}`],
  };
}

function planD_broadOrUnknown(i) {
  const kind = i % 4;
  if (kind === 0) {
    return {
      bucket: 'broadOrUnknown',
      plan: clarP(),
      state_id: pickState(STATE_POOLS.plain, i),
      protect: [],
      symptom: ['broad'],
      family: 'D-位置未知-先问',
      symptom_only: true,
      tags: ['clarify', 'unknown-position'],
    };
  }
  if (kind === 1) {
    const band = 4 + (i % 3);
    return {
      bucket: 'broadOrUnknown',
      plan: ops(eqP({ band, field: 'gain', direction: i % 8 === 1 ? 'more' : 'less', strength: 'slight' })),
      state_id: pickState(STATE_POOLS.eqPlain, i),
      protect: ['onlyThis'],
      symptom: ['broad'],
      family: 'D-一大片宽带',
      symptom_only: true,
      tags: ['broad'],
    };
  }
  // 自定义滤波器类型：点名换架式 / 通滤
  const band = 3 + (i % 5);
  const type = [1, 2, 0][i % 3];
  return {
    bucket: 'broadOrUnknown',
    plan: ops(setP(`eq.band${band}.type`, type), setP(`eq.band${band}.freq`, FREQ_VALUES[band][i % 5])),
    state_id: pickState(STATE_POOLS.eqCustom, i),
    protect: ['onlyThis'],
    symptom: ['broad'],
    family: 'D-自定义滤波器类型',
    numeric: true,
    symptom_only: false,
    tags: ['filter-type', `band-${band}`, `type-${type}`],
    note: `${band}|${type}|${FREQ_VALUES[band][i % 5]}`,
  };
}

// ---------------------------------------------------------------- E 包
const STYLE_TARGETS = {
  御姐: [{ target: 'warmth', direction: 'more', strength: 'medium' }],
  萝莉: [{ target: 'brightness', direction: 'more', strength: 'slight' }],
  正太: [{ target: 'clarity', direction: 'more', strength: 'medium' }],
  青叔: [{ target: 'warmth', direction: 'more', strength: 'strong' }, { target: 'lowEnd', direction: 'more', strength: 'slight' }],
  磁性: [{ target: 'warmth', direction: 'more', strength: 'strong' }],
  低沉: [{ target: 'lowEnd', direction: 'more', strength: 'medium' }, { target: 'brightness', direction: 'less', strength: 'slight' }],
  沙哑: [{ target: 'warmth', direction: 'less', strength: 'slight' }],
  清冷: [{ target: 'brightness', direction: 'more', strength: 'slight' }, { target: 'warmth', direction: 'less', strength: 'slight' }],
};
const STYLE_WORDS = Object.keys(STYLE_TARGETS);

/**
 * 风格词落到哪个症状键。
 *
 * 之前一律用 `warmth.<方向>`，于是「清冷/萝莉」这类落到 brightness 的题，
 * 原话写的是「发冷」「不够亮」，而答案去动亮度或中低，审校一看就是方向错。
 */
function symptomKeyOf(target) {
  const map = {
    warmth: `warmth.${target.direction}`,
    brightness: `brightness.${target.direction}`,
    clarity: `clarity.${target.direction}`,
    lowEnd: `lowEnd.${target.direction}`,
    compression: `compression.${target.direction}`,
  };
  return map[target.target] ?? `warmth.${target.direction}`;
}

function planE_styleWithGoal(i) {
  const word = STYLE_WORDS[i % STYLE_WORDS.length];
  const targets = STYLE_TARGETS[word];
  return {
    bucket: 'styleWithGoal',
    plan: ops(...targets.map((t) => ({ kind: 'tune', ...t }))),
    state_id: i % 3 === 0 ? pickState(STATE_POOLS.eqPlain, i) : pickState(STATE_POOLS.dark, i),
    protect: [['onlyThis', 'high', 'low'][i % 3]].filter((k) => !(k === 'high' && targets.some((t) => t.target === 'brightness')) && !(k === 'low' && targets.some((t) => t.target === 'lowEnd'))),
    symptom: [symptomKeyOf(targets[0])],
    style: word,
    family: `E-风格词带具体目标-${word}`,
    symptom_only: false,
    tags: ['style', word],
  };
}

function planE_styleProtected(i) {
  const word = STYLE_WORDS[(i + 3) % STYLE_WORDS.length];
  const targets = STYLE_TARGETS[word];
  return {
    bucket: 'styleProtected',
    plan: ops(...targets.map((t) => ({ kind: 'tune', ...t }))),
    state_id: pickState(STATE_POOLS.compOnLow, i),
    protect: [['comp', 'loudness', 'low'][i % 3]].filter((k) => !(k === 'low' && targets.some((t) => t.target === 'lowEnd'))),
    symptom: [symptomKeyOf(targets[0])],
    style: word,
    family: `E-风格词带保护-${word}`,
    symptom_only: false,
    tags: ['style', 'preserve', word],
  };
}

function planE_styleOnlyAmbiguous(i) {
  const word = STYLE_WORDS[i % STYLE_WORDS.length];
  return {
    bucket: 'styleOnlyAmbiguous',
    plan: clarP(),
    state_id: pickState(STATE_POOLS.plain, i),
    protect: [],
    symptom: [],
    style: word,
    family: `E-只给风格词-${word}`,
    symptom_only: false,
    tags: ['style', 'clarify', word],
  };
}

function planE_styleOutOfRange(i) {
  const kind = i % 3;
  if (kind === 0) {
    return {
      bucket: 'styleOutOfRange',
      plan: unsupP(),
      state_id: pickState(STATE_POOLS.plain, i),
      protect: [],
      symptom: [],
      style: STYLE_WORDS[(i + 1) % STYLE_WORDS.length],
      family: 'E-要求移调-做不到',
      symptom_only: false,
      tags: ['style', 'unsupported', 'pitch'],
    };
  }
  if (kind === 1) {
    return {
      bucket: 'styleOutOfRange',
      plan: unsupP(),
      state_id: pickState(STATE_POOLS.plain, i),
      protect: [],
      symptom: [],
      style: STYLE_WORDS[(i + 5) % STYLE_WORDS.length],
      family: 'E-只咨询不改设备',
      symptom_only: false,
      tags: ['style', 'unsupported', 'consult'],
    };
  }
  return {
    bucket: 'styleOutOfRange',
    plan: ops({ kind: 'tune', target: 'lowEnd', direction: 'more', strength: 'slight' }),
    state_id: pickState(STATE_POOLS.eqLowNearMin, i),
    protect: ['high', 'onlyThis'],
    symptom: ['lowEnd.more'],
    style: STYLE_WORDS[i % STYLE_WORDS.length],
    family: 'E-风格词落到可调范围',
    symptom_only: false,
    tags: ['style', 'style-into-range'],
  };
}

// ---------------------------------------------------------------- F 包
const F_FIELDS = ['comp.Threshold', 'limit.Threshold', 'noisegate.release_ms', 'comp.Attack', 'noisegate.hp_freq', 'drc3.fc1', 'comp.Rate', 'enc.Level'];
const F_FIELD_VALUES = {
  'comp.Threshold': [-18, -24, -30], 'limit.Threshold': [-2, -4, -6],
  'noisegate.release_ms': [40, 80, 120], 'comp.Attack': [0.005, 0.01, 0.02],
  'noisegate.hp_freq': [80, 100, 120], 'drc3.fc1': [800, 1000, 1200],
  'comp.Rate': [3, 4, 5], 'enc.Level': [1, 2, 3],
};

function planF_singleField(i) {
  const field = F_FIELDS[i % F_FIELDS.length];
  const values = F_FIELD_VALUES[field];
  const value = values[i % values.length];
  return {
    bucket: 'singleField',
    plan: ops(setP(field, value)),
    state_id: pickState(STATE_POOLS.plain, i),
    protect: ['onlyThis', ['high', 'low'][i % 2]],
    symptom: ['clarity.more'],
    family: 'F-单字段点名设值',
    numeric: true,
    symptom_only: false,
    tags: ['set', field],
    note: `${field}|${value}`,
  };
}

function planF_scene(i) {
  const scenes = TARGETS.scenes;
  const scene = scenes[i % scenes.length];
  return {
    bucket: 'scene',
    plan: ops(sceneP(scene)),
    state_id: pickState(STATE_POOLS.plain, i),
    protect: [['onlyThis', 'undo'][i % 2]],
    symptom: ['clarity.more'],
    family: 'F-场景一键',
    symptom_only: false,
    tags: ['scene', scene],
  };
}

function planF_confirm(i) {
  const target = ['mute', 'monitor', 'signalMute'][i % 3];
  const on = i % 4 !== 0;
  return {
    bucket: 'confirm',
    plan: ops(toggleP(target, on)),
    state_id: pickState(STATE_POOLS.plain, i),
    protect: [],
    symptom: [],
    family: 'F-确认层开关',
    symptom_only: false,
    tags: ['confirm', target, on ? 'on' : 'off'],
  };
}

function planF_undo(i) {
  return {
    bucket: 'undo',
    plan: ops(undoP()),
    state_id: pickState(STATE_POOLS.eqCustom, i),
    protect: [],
    symptom: [],
    family: 'F-撤销上一轮',
    symptom_only: false,
    tags: ['undo'],
  };
}

function planF_consult(i) {
  return {
    bucket: 'consult',
    plan: unsupP(),
    state_id: pickState(STATE_POOLS.plain, i),
    protect: [],
    symptom: [],
    family: 'F-纯咨询不改设备',
    symptom_only: false,
    tags: ['consult'],
  };
}

function planF_preset(i) {
  const kind = i % 3;
  if (kind === 0) {
    const recipes = TARGETS.recipes;
    const recipe = recipes[i % recipes.length];
    return {
      bucket: 'preset',
      plan: ops(recipeP(recipe)),
      state_id: pickState(STATE_POOLS.plain, i),
      protect: ['onlyThis'],
      symptom: ['compression.more'],
      family: 'F-点名配方',
      symptom_only: false,
      tags: ['recipe', recipe],
    };
  }
  if (kind === 1) {
    const tones = TARGETS.tones.filter((t) => t !== 'custom');
    const tone = tones[i % tones.length];
    return {
      bucket: 'preset',
      plan: ops(toneP(tone)),
      state_id: pickState(STATE_POOLS.plain, i),
      protect: ['onlyThis', 'undo'],
      symptom: ['warmth.more'],
      family: 'F-音色预设',
      symptom_only: false,
      tags: ['tone', tone],
    };
  }
  return {
    bucket: 'preset',
    plan: ops(recipeP('speechLevel')),
    state_id: pickState(STATE_POOLS.plain, i),
    protect: ['high'],
    symptom: ['compression.more'],
    family: 'F-配方内只动一项',
    symptom_only: false,
    tags: ['recipe', 'speechLevel', 'single-item'],
  };
}

function planF_forbidden(i) {
  const kind = i % 2;
  if (kind === 0) {
    return {
      bucket: 'forbidden',
      plan: ops({ kind: 'tune', target: 'clarity', direction: 'more', strength: STR[i % 3] }),
      state_id: pickState(STATE_POOLS.encOnLow, i),
      protect: ['enc', 'onlyThis'],
      symptom: ['clarity.more'],
      family: 'F-明确禁止开降噪-只动人声',
      symptom_only: false,
      tags: ['forbidden', 'enc'],
    };
  }
  return {
    bucket: 'forbidden',
    plan: ops({ kind: 'tune', target: 'warmth', direction: 'more', strength: STR[i % 3] }),
    state_id: pickState(STATE_POOLS.gateAtLimit, i),
    protect: ['gate', 'onlyThis'],
    symptom: ['warmth.more'],
    family: 'F-明确禁止动门控-只调厚度',
    symptom_only: false,
    tags: ['forbidden', 'gate'],
  };
}

// ---------------------------------------------------------------- 桶表
const RECIPES = {
  A: { dual: planA_dual, voiceOnly: planA_voiceOnly, noiseOnly: planA_noiseOnly, satisfied: planA_satisfied },
  B: { thickAndDyn: planB_thickAndDyn, thickOnly: planB_thickOnly, dynOnly: planB_dynOnly, presetOnly: planB_presetOnly },
  C: { duringSpeech: planC_duringSpeech, inPauses: planC_inPauses, transient: planC_transient, narrated: planC_narrated },
  D: { narrowPeak: planD_narrow, fourFields: planD_fourFields, singleField: planD_singleField, broadOrUnknown: planD_broadOrUnknown },
  E: { styleWithGoal: planE_styleWithGoal, styleProtected: planE_styleProtected, styleOnlyAmbiguous: planE_styleOnlyAmbiguous, styleOutOfRange: planE_styleOutOfRange },
  F: { singleField: planF_singleField, scene: planF_scene, confirm: planF_confirm, undo: planF_undo, consult: planF_consult, preset: planF_preset, forbidden: planF_forbidden },
};

/**
 * 一个桶里安排几对反事实（同句换初态 / 同初态只换一条证据）。
 *
 * 开发与封存要求 ≥600 / ≥900 对，而**一对单元产出 4 个行对**（每单元 4 句），
 * 所以每 4 个单元安排一对；训练集只有「每个核心组合至少一组」的下限，按 12 排。
 */
const PAIR_RATE = { train: 12, dev: 2, test: 2 };

function buildBucket(pkg, split, bucket, cellCount, offset) {
  const make = RECIPES[pkg][bucket];
  let made = 0;
  for (let i = 0; made < cellCount; i++) {
    const spec = normalizeSpec(make(i + offset), i + offset);
    const sc = scenAt(offset + i + bucket.length);
    const base = {
      package: pkg, split, bucket, scenario_id: sc[0], scenario: sc[1],
      ...spec,
    };
    const pairRate = PAIR_RATE[split] ?? 12;
    const isPairHead = (i + offset) % pairRate === 0 && made + 1 < cellCount;
    if (!isPairHead) {
      addCell({ ...base, compose_seed: `${pkg}-${split}-${bucket}-${i + offset}` });
      made += 1;
      continue;
    }
    // 反事实对：一半换初态（同句），一半换一条证据（同态）
    const pairId = `${pkg}-${split}-${bucket}-P${String(i + offset).padStart(5, '0')}`;
    const composeSeed = pairId;
    // 数值单元的口令由数值唯一决定，「换一条证据」改不动句子，只能做「同句换初态」；
    // 单动作单元换掉唯一一条证据就等于换了整条答案，也退化成换初态
    const canEvidencePair = !spec.numeric && spec.plan.ops.length >= 2;
    const kind = canEvidencePair && (i + offset) % (pairRate * 2) !== 0 ? 'evidence' : 'state';
    if (kind === 'state') {
      // 兄弟单元要真的**因为初态不同而答案不同**：优先挑差分行集不一样的那个初态
      const baseParams = { ...STATES[base.state_id].params };
      const baseDelta = Object.keys(expandPlan(spec.plan, baseParams, probeUtterance(spec.plan)).delta).sort().join(',');
      const others = STATE_IDS.filter((id) => id !== base.state_id);
      const scored = others.map((id) => {
        const params = { ...STATES[id].params };
        const probe = expandPlan(spec.plan, params, probeUtterance(spec.plan));
        const delta = Object.keys(probe.delta).sort().join(',');
        return { id, delta, differs: delta !== baseDelta, writes: probe.changes.size > 0 || probe.confirm };
      });
      const other = (scored.find((s) => s.writes && s.differs)
        ?? scored.find((s) => s.writes)
        ?? scored.find((s) => s.differs)
        ?? scored[0]).id;
      addCell({ ...base, compose_seed: composeSeed, pair_id: pairId, pair_kind: 'state' });
      addCell({ ...base, state_id: other, compose_seed: composeSeed, pair_id: pairId, pair_kind: 'state' });
      made += 2;
    } else {
      // 「同初态只换一条证据」：被换掉的那条证据必须真的改变答案——
      // 所以兄弟单元只保留第一条动作，而不是两条一模一样的计划配两句不同的症状。
      const altSymptom = base.symptom.length > 1 ? [base.symptom[0]] : base.symptom;
      const reduced = { ...base.plan, ops: [base.plan.ops[0]] };
      const reducedSpec = normalizeSpec({ ...base, plan: reduced }, i + offset);
      addCell({ ...base, compose_seed: composeSeed, pair_id: pairId, pair_kind: 'evidence' });
      addCell({
        ...reducedSpec, compose_seed: composeSeed, pair_id: pairId, pair_kind: 'evidence',
        symptom: altSymptom, family: `${base.family}-换一条证据`,
      });
      made += 2;
    }
  }
}

// ---------------------------------------------------------------- 主流程
const summary = { generatedAt: new Date().toISOString(), rowsPerCell: ROWS_PER_CELL, shardCells: SHARD_CELLS, packages: {} };

for (const pkg of ONLY_PKG) {
  for (const split of ONLY_SPLIT) {
    const quota = QUOTA[pkg].new[split];
    if (!quota) continue;
    const totalCells = Math.round(quota / ROWS_PER_CELL);
    const bucketRows = distribute(quota, QUOTA[pkg].buckets);
    const bucketCells = distribute(totalCells, QUOTA[pkg].buckets);
    const before = cells.length;
    let offset = 0;
    for (const bucket of Object.keys(QUOTA[pkg].buckets)) {
      const n = bucketCells[bucket];
      if (!n) continue;
      buildBucket(pkg, split, bucket, n, offset);
      offset += n * 3 + Math.round(bucketRows[bucket] / 7);
    }
    summary.packages[`${pkg}-${split}`] = {
      rows: quota, cells: cells.length - before, bucketRows,
    };
  }
}

// 复核：每个单元都必须能展开，且保护项与动作不冲突（冲突已在 addCell 里抛）
const problems = [];
for (const cell of cells) {
  const params = { ...STATES[cell.state_id].params };
  try {
    const r = expandPlan(cell.plan, params, probeUtterance(cell.plan));
    const noWriteByDesign = r.confirm
      || cell.tags.includes('satisfied')
      || cell.tags.includes('undo')
      || cell.tags.includes('confirm')
      || cell.pair_kind === 'state'   // 同句换初态的兄弟单元允许「已满足 → 零写入」
      || cell.plan.ops.some((op) => op.kind === 'undo');
    if (cell.plan.status === 'ok' && r.changes.size === 0 && !noWriteByDesign) {
      problems.push(`${cell.cell_id} 零写入（桶 ${cell.bucket}，初态 ${cell.state_id}）`);
    }
  } catch (error) {
    problems.push(`${cell.cell_id} 展开失败：${error.message}`);
  }
}
if (problems.length) {
  console.error(`单元复核：${problems.length} 个问题`);
  console.error(problems.slice(0, 20).join('\n'));
  process.exitCode = 1;
}

// 落盘：分片 + 工单 + 种子台账
mkdirSync(path.join(OUT, '清单'), { recursive: true });
mkdirSync(path.join(OUT, 'cells'), { recursive: true });
mkdirSync(path.join(OUT, 'seeds'), { recursive: true });
const work = [];
for (const pkg of ONLY_PKG) {
  for (const split of ONLY_SPLIT) {
    const group = cells.filter((c) => c.package === pkg && c.split === split);
    if (!group.length) continue;
    const dir = path.join(OUT, 'cells', `${pkg}-${split}`);
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < group.length; i += SHARD_CELLS) {
      const chunk = group.slice(i, i + SHARD_CELLS);
      const index = String(i / SHARD_CELLS).padStart(3, '0');
      const rel = `cells/${pkg}-${split}/${index}.jsonl`;
      writeFileSync(path.join(OUT, rel), chunk.map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf8');
      work.push({
        shard: `${pkg}-${split}/${index}`, package: pkg, split, cells: chunk.length, rows: chunk.length * ROWS_PER_CELL,
        cells_file: rel, seeds_file: `seeds/${pkg}-${split}/${index}.jsonl`, rows_file: `shards/${pkg}-${split}/${index}.jsonl`,
        status: 'todo',
      });
    }
  }
}
// 工单合并而不是覆盖：分多次跑不同包/分区时，别把已完成的进度冲掉
const workPath = path.join(OUT, '清单/工单.json');
const previous = existsSync(workPath) ? JSON.parse(readFileSync(workPath, 'utf8')) : { shards: [] };
const merged = new Map((previous.shards ?? []).map((s) => [s.shard, s]));
for (const entry of work) {
  const old = merged.get(entry.shard);
  merged.set(entry.shard, { ...old, ...entry, status: old?.status ?? entry.status });
}
const order = (a, b) => (a.shard < b.shard ? -1 : a.shard > b.shard ? 1 : 0);
writeFileSync(workPath, JSON.stringify({ generatedAt: summary.generatedAt, shards: [...merged.values()].sort(order) }, null, 1), 'utf8');
writeFileSync(path.join(OUT, '清单/单元清单.json'), JSON.stringify(summary, null, 1), 'utf8');
{
  const ledgerDir = path.join(OUT, 'seeds');
  mkdirSync(ledgerDir, { recursive: true });
  writeFileSync(path.join(ledgerDir, '_台账.jsonl'), ledger.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
}

console.log(`单元 ${cells.length} 条 → 预计 ${cells.length * ROWS_PER_CELL} 行；分片 ${work.length} 个。`);
for (const pkg of ONLY_PKG) {
  const line = ONLY_SPLIT.map((s) => {
    const n = cells.filter((c) => c.package === pkg && c.split === s).length;
    return `${s}=${n}单元/${n * ROWS_PER_CELL}行`;
  });
  console.log(`  ${pkg}: ${line.join('  ')}`);
}
