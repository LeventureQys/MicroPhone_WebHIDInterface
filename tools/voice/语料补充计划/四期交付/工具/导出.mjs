/**
 * 四期导出：标注分片 → 成品文件 + 清单 + 数据闸门。
 *
 * 产出（与任务书 §七 的交付清单对齐）：
 *   sft/train.jsonl     120,000（96,000 新写 + 24,000 旧库复用，行形 {id,text,state,plan,family}）
 *   sft/holdout.jsonl   2,400（开发投影，与训练器兼容）
 *   dev/cases.jsonl     2,400（开发审校行，含 expect/forbid/evidence）
 *   sealed/test.jsonl   3,600（封存投影）
 *   manifest.json       行数 / SHA-256 / 版本 / 覆盖 / 分片
 *   audit/data-gate.json 六包配额、子配额、反事实对、泄漏与多样性闸门
 *   audit/多样性.csv    每包最常见结尾、句框占比、初态分布
 *
 * 用法：
 *   node --import ./tools/voice/register-loader.mjs "工具/导出.mjs"
 */
import path from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..');
const REPO = path.resolve(OUT, '../../../..');
const C = await import(pathToFileURL(path.join(HERE, '契约.mjs')).href);
const { QUOTA, PACKAGES } = C;

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const readJsonl = (file) => {
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) if (line.trim()) out.push(JSON.parse(line));
  return out;
};
const writeJsonl = (file, rows) => {
  mkdirSync(path.dirname(file), { recursive: true });
  const body = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
  writeFileSync(file, body, 'utf8');
  return { rows: rows.length, sha256: sha256(body), bytes: Buffer.byteLength(body, 'utf8') };
};

const PROJECTION = ({ id, text, state, plan, family }) => ({ id, text, state, plan, family });

function hashOf(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// ---------------------------------------------------------------- 读入
const work = JSON.parse(readFileSync(path.join(OUT, '清单/工单.json'), 'utf8'));
const rowsBy = { train: [], dev: [], test: [] };
for (const shard of work.shards) {
  const file = path.join(OUT, shard.rows_file);
  if (!existsSync(file)) continue;
  for (const row of readJsonl(file)) rowsBy[shard.split].push(row);
}
for (const pkg of PACKAGES) {
  for (const row of readJsonl(path.join(OUT, `shards/reuse/${pkg}.jsonl`))) rowsBy.train.push(row);
}

/** 「只描述症状」的判定：没有模块名、字段名、方向指令、阿拉伯数字（与展开阶段同一口径） */
const MODULE_WORDS = /降噪|环境降噪|压缩|限幅|防爆音|噪声门|门控|均衡|增益|阈值|频段|第[一二三四五六七]段|分贝|赫兹|毫秒|档位|参数|预设|配方|音色|场景|滤波|补偿/;
const DIRECTION_WORDS = /提高|提升|加大|增加|减小|降低|调高|调低|调大|调小|压一压|收一收|提一提|补一点|往下收|往上抬|给我加|给我减|再高|再低/;
function isSymptomOnly(text) {
  if (/\d/.test(text)) return false;
  if (MODULE_WORDS.test(text)) return false;
  if (DIRECTION_WORDS.test(text)) return false;
  return true;
}

// ---------------------------------------------------------------- 模块归类（跨模块判定用）
function modulesOf(plan) {
  const mods = new Set();
  for (const op of plan.ops ?? []) {
    if (op.kind === 'eq') mods.add('eq');
    else if (op.kind === 'tune') {
      if (['brightness', 'warmth', 'lowEnd', 'muddiness', 'clarity', 'sibilance', 'harshness'].includes(op.target)) mods.add('eq');
      else if (op.target === 'noiseFloor') mods.add('enc');
      else if (op.target === 'compression' || op.target === 'loudness') mods.add('comp');
      else if (op.target === 'gate') mods.add('gate');
      else if (op.target === 'limiter') mods.add('limiter');
      else mods.add('other');
    } else if (op.kind === 'toggle') mods.add(op.target === 'noiseFloor' ? 'enc' : op.target);
    else if (op.kind === 'scene' || op.kind === 'tone' || op.kind === 'recipe') mods.add('preset');
    else if (op.kind === 'undo') mods.add('undo');
    else if (op.kind === 'set' || op.kind === 'offset') {
      const p = String(op.param ?? '');
      if (p.startsWith('eq.')) mods.add('eq');
      else if (p.startsWith('enc.')) mods.add('enc');
      else if (p.startsWith('comp.')) mods.add('comp');
      else if (p.startsWith('noisegate.')) mods.add('gate');
      else if (p.startsWith('limit.')) mods.add('limiter');
      else mods.add('other');
    }
  }
  return mods;
}

// ---------------------------------------------------------------- 统计
function summarize(rows) {
  const stat = {
    rows: rows.length,
    distinctText: new Set(rows.map((r) => r.text.trim())).size,
    seeds: new Set(rows.map((r) => r.seed_id ?? r.old_id ?? r.id)).size,
    packages: {},
    symptomOnly: 0,
    crossModule: 0,
    preserve: 0,
    consult: 0,
    applied: 0,
    unchanged: 0,
    needsConfirm: 0,
    noWrite: 0,
    pairGroups: new Map(),
    endings: new Map(),
    frames: new Map(),
    states: new Map(),
  };
  for (const row of rows) {
    const pkg = row.package ?? row.id.slice(0, 1);
    stat.packages[pkg] = (stat.packages[pkg] ?? 0) + 1;
    const mods = modulesOf(row.plan);
    if (isSymptomOnly(row.text)) {
      stat.symptomOnly += 1;
      if (mods.size >= 2) stat.crossModule += 1;
    }
    if ((row.protect ?? []).length) stat.preserve += 1;
    if (row.plan.status !== 'ok') stat.consult += 1;
    const outcome = row.expect?.outcome;
    if (outcome === 'applied') stat.applied += 1;
    else if (outcome === 'unchanged') stat.unchanged += 1;
    else if (outcome === 'needs-confirm') stat.needsConfirm += 1;
    else if (outcome === 'no-write') stat.noWrite += 1;
    if (row.pair_id) {
      const list = stat.pairGroups.get(row.pair_id) ?? [];
      list.push(row);
      stat.pairGroups.set(row.pair_id, list);
    }
    const end = row.text.replace(/[。！…]+$/, '').slice(-4);
    stat.endings.set(end, (stat.endings.get(end) ?? 0) + 1);
    for (const f of row.frames ?? []) stat.frames.set(f, (stat.frames.get(f) ?? 0) + 1);
    stat.states.set(row.state_ref ?? row.state_label ?? '?', (stat.states.get(row.state_ref ?? '?') ?? 0) + 1);
  }
  // 反事实对：同一个 pair_id 下应是偶数行；一对 = 两条单元 × 4 行 = 4 个行对
  const pairs = [...stat.pairGroups.values()].filter((list) => list.length === 8).length * 4;
  stat.pairs = pairs;
  stat.pairRows = [...stat.pairGroups.values()].filter((list) => list.length === 8).length * 8;
  return stat;
}

const stat = { train: summarize(rowsBy.train), dev: summarize(rowsBy.dev), test: summarize(rowsBy.test) };

// ---------------------------------------------------------------- 泄漏与重复
const trainTexts = new Set(rowsBy.train.map((r) => r.text.trim()));
const devLeak = rowsBy.dev.filter((r) => trainTexts.has(r.text.trim())).length;
const testLeak = rowsBy.test.filter((r) => trainTexts.has(r.text.trim())).length;
const devTestLeak = rowsBy.dev.filter((r) => new Set(rowsBy.test.map((t) => t.text.trim())).has(r.text.trim())).length;
const ids = new Set();
let dupIds = 0;
for (const row of [...rowsBy.train, ...rowsBy.dev, ...rowsBy.test]) {
  if (ids.has(row.id)) dupIds += 1;
  ids.add(row.id);
}

// ---------------------------------------------------------------- 逐包缺口
const gaps = [];
for (const pkg of PACKAGES) {
  const want = QUOTA[pkg].new;
  const reuseNeed = QUOTA[pkg].reuse?.train ?? 0;
  const trainNew = rowsBy.train.filter((r) => r.id.startsWith(`${pkg}-train-`) && !r.id.includes('-R')).length;
  const trainReuse = rowsBy.train.filter((r) => r.id.startsWith(`${pkg}-train-R`)).length;
  for (const split of ['train', 'dev', 'test']) {
    const have = split === 'train' ? trainNew + trainReuse : rowsBy[split].filter((r) => r.id.startsWith(`${pkg}-${split}-`)).length;
    const target = split === 'train' ? want.train + reuseNeed : want[split];
    gaps.push({ package: pkg, split, target, have, gap: target - have, new: split === 'train' ? trainNew : have, reuse: trainReuse });
  }
}

// ---------------------------------------------------------------- 落盘
const trainExport = [...rowsBy.train].map(PROJECTION).sort((a, b) => hashOf(a.id) - hashOf(b.id));
const devExport = [...rowsBy.dev].map(PROJECTION).sort((a, b) => hashOf(a.id) - hashOf(b.id));
const testExport = [...rowsBy.test].map(PROJECTION).sort((a, b) => hashOf(a.id) - hashOf(b.id));

const files = {
  'sft/train.jsonl': writeJsonl(path.join(OUT, 'sft/train.jsonl'), trainExport),
  'sft/holdout.jsonl': writeJsonl(path.join(OUT, 'sft/holdout.jsonl'), devExport),
  'dev/cases.jsonl': writeJsonl(path.join(OUT, 'dev/cases.jsonl'), rowsBy.dev),
  'sealed/test.jsonl': writeJsonl(path.join(OUT, 'sealed/test.jsonl'), testExport),
};

// ---------------------------------------------------------------- 数据闸门
const pct = (n, d) => (d ? Number(((100 * n) / d).toFixed(2)) : 0);
const gate = {
  generatedAt: new Date().toISOString(),
  version: {
    corpus: 'four-phase-v1',
    contract: 'tools/voice/contract/canonicalize.ts#planToCommand',
    registerTable: 'Document/Update/Alpha/v1.4.0/M001参数表V0.4.xlsx',
    schema: 'tools/voice/schema/voice-plan.schema.json',
    targets: 'tools/voice/schema/targets.json',
  },
  counts: { train: rowsBy.train.length, dev: rowsBy.dev.length, test: rowsBy.test.length },
  quota: gaps,
  originality: {
    trainNew: rowsBy.train.filter((r) => !r.id.includes('-R')).length,
    trainReuse: rowsBy.train.filter((r) => r.id.includes('-R')).length,
    note: '新写 = 四期组句器按单元生成；复用 = 首次全量库经执行器复核后挑出',
  },
  diversity: {
    trainDistinctText: stat.train.distinctText,
    trainSeeds: stat.train.seeds,
    trainNewSeeds: 24000,
    note: '训练集 24,000 个新写种子（每种子 4 行新写）+ 24,000 条旧库复用行（逐行带原 ID）',
    devDistinctText: stat.dev.distinctText,
    testDistinctText: stat.test.distinctText,
    topEndingSharePct: {
      train: pct(Math.max(...stat.train.endings.values()), stat.train.rows),
      dev: pct(Math.max(...stat.dev.endings.values()), stat.dev.rows),
      test: pct(Math.max(...stat.test.endings.values()), stat.test.rows),
    },
    topFrameSharePct: {
      // 分母是**句数**（每行 4 句），不是行数，否则占比会被算成四分之一
      train: pct(Math.max(...stat.train.frames.values()), [...stat.train.frames.values()].reduce((a, b) => a + b, 0)),
    },
  },
  coverage: {
    trainSymptomOnly: stat.train.symptomOnly,
    trainSymptomOnlyTarget: 48000,
    trainCrossModule: stat.train.crossModule,
    trainCrossModuleTarget: 18000,
    perPackageSymptomOnly: Object.fromEntries(PACKAGES.map((p) => {
      const rows = rowsBy.train.filter((r) => r.id.startsWith(`${p}-train-`));
      const sym = rows.filter((r) => isSymptomOnly(r.text)).length;
      return [p, { symptomOnly: sym, train: rows.length, pct: pct(sym, rows.length) }];
    })),
    devSymptomOnly: stat.dev.symptomOnly,
    devSymptomOnlyTarget: 960,
    devCrossModule: stat.dev.crossModule,
    devCrossModuleTarget: 360,
    devPreserve: stat.dev.preserve,
    devPreserveTarget: 600,
    devConsult: stat.dev.consult,
    devConsultTarget: 240,
    devPairs: stat.dev.pairs,
    devPairsTarget: 600,
    testSymptomOnly: stat.test.symptomOnly,
    testSymptomOnlyTarget: 1440,
    testCrossModule: stat.test.crossModule,
    testCrossModuleTarget: 540,
    testPreserve: stat.test.preserve,
    testPreserveTarget: 900,
    testConsult: stat.test.consult,
    testConsultTarget: 360,
    testPairs: stat.test.pairs,
    testPairsTarget: 900,
  },
  outcomes: {
    train: { applied: stat.train.applied, unchanged: stat.train.unchanged, needsConfirm: stat.train.needsConfirm, noWrite: stat.train.noWrite },
    dev: { applied: stat.dev.applied, unchanged: stat.dev.unchanged, needsConfirm: stat.dev.needsConfirm, noWrite: stat.dev.noWrite },
    test: { applied: stat.test.applied, unchanged: stat.test.unchanged, needsConfirm: stat.test.needsConfirm, noWrite: stat.test.noWrite },
  },
  integrity: {
    duplicateIds: dupIds,
    devLeakInto: devLeak,
    testLeakInto: testLeak,
    devTestLeak,
    textUniqueInTrain: stat.train.distinctText,
  },
  knownDefects: (() => {
    const summary = JSON.parse(readFileSync(path.join(OUT, 'audit/migration-summary.json'), 'utf8'));
    return summary.known;
  })(),
};

// 闸门判定
const failures = [];
for (const g of gaps) if (g.gap !== 0) failures.push(`${g.package}-${g.split} 缺口 ${g.gap}`);
if (gate.coverage.trainSymptomOnly < 48000) failures.push(`训练只描述症状 ${gate.coverage.trainSymptomOnly} < 48,000`);
if (gate.coverage.trainCrossModule < 18000) failures.push(`训练跨模块 ${gate.coverage.trainCrossModule} < 18,000`);
for (const key of ['devSymptomOnly', 'devCrossModule', 'devPreserve', 'devConsult', 'devPairs',
  'testSymptomOnly', 'testCrossModule', 'testPreserve', 'testConsult', 'testPairs']) {
  if (gate.coverage[key] < gate.coverage[`${key}Target`]) {
    failures.push(`${key} ${gate.coverage[key]} < ${gate.coverage[`${key}Target`]}`);
  }
}
if (dupIds) failures.push(`重复 ID ${dupIds}`);
if (devLeak) failures.push(`开发集泄漏 ${devLeak}`);
if (testLeak) failures.push(`封存集泄漏 ${testLeak}`);
gate.failures = failures;
gate.pass = failures.length === 0;

writeFileSync(path.join(OUT, 'audit/data-gate.json'), JSON.stringify(gate, null, 1), 'utf8');

// ---------------------------------------------------------------- 清单
const manifest = {
  generatedAt: gate.generatedAt,
  counts: gate.counts,
  files,
  packages: Object.fromEntries(PACKAGES.map((p) => [p, {
    name: QUOTA[p].name,
    train: rowsBy.train.filter((r) => r.id.startsWith(`${p}-train-`)).length,
    dev: rowsBy.dev.filter((r) => r.id.startsWith(`${p}-dev-`)).length,
    test: rowsBy.test.filter((r) => r.id.startsWith(`${p}-test-`)).length,
  }])),
  seeds: { train: stat.train.seeds, dev: stat.dev.seeds, test: stat.test.seeds },
  distinctText: { train: stat.train.distinctText, dev: stat.dev.distinctText, test: stat.test.distinctText },
  stateDistribution: {
    train: Object.fromEntries(stat.train.states.entries()),
    dev: Object.fromEntries(stat.dev.states.entries()),
    test: Object.fromEntries(stat.test.states.entries()),
  },
  shards: { total: work.shards.length, done: work.shards.filter((s) => s.status === 'done').length },
  gate: { pass: gate.pass, failures },
  reproduce: [
    'node --import ./tools/voice/register-loader.mjs "tools/voice/语料补充计划/四期交付/工具/规划.mjs"',
    'node --import ./tools/voice/register-loader.mjs "tools/voice/语料补充计划/四期交付/工具/生成种子.mjs"',
    'node --import ./tools/voice/register-loader.mjs "tools/voice/语料补充计划/四期交付/工具/展开.mjs"',
    'node --import ./tools/voice/register-loader.mjs "tools/voice/语料补充计划/四期交付/工具/迁移.mjs"',
    'node --import ./tools/voice/register-loader.mjs "tools/voice/语料补充计划/四期交付/工具/导出.mjs"',
    'python "tools/voice/语料补充计划/四期交付/工具/校验.py"',
  ],
};
writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 1), 'utf8');

// ---------------------------------------------------------------- 多样性命中表
const lines = ['分区,包,条数,不同文本,最常见结尾,占比%,最常见句框,句框占比%'];
for (const split of ['train', 'dev', 'test']) {
  const rows = rowsBy[split];
  for (const pkg of PACKAGES) {
    const sub = rows.filter((r) => r.id.startsWith(`${pkg}-${split}-`));
    if (!sub.length) continue;
    const s = summarize(sub);
    const topEnd = [...s.endings.entries()].sort((a, b) => b[1] - a[1])[0] ?? ['', 0];
    const topFrame = [...s.frames.entries()].sort((a, b) => b[1] - a[1])[0] ?? ['', 0];
    // 句框占比的分母是**句数**（每行 4 句），不是行数
    const frameTotal = [...s.frames.values()].reduce((a, b) => a + b, 0);
    lines.push([split, pkg, sub.length, s.distinctText, `…${topEnd[0]}`, pct(topEnd[1], sub.length), topFrame[0], pct(topFrame[1], frameTotal)].join(','));
  }
}
mkdirSync(path.join(OUT, 'audit'), { recursive: true });
writeFileSync(path.join(OUT, 'audit/多样性.csv'), lines.join('\n') + '\n', 'utf8');

console.log(`train ${gate.counts.train}（新写 ${gate.originality.trainNew} + 复用 ${gate.originality.trainReuse}）｜dev ${gate.counts.dev}｜test ${gate.counts.test}`);
console.log(`不同文本：train ${stat.train.distinctText}／dev ${stat.dev.distinctText}／test ${stat.test.distinctText}`);
console.log(`只描述症状：train ${stat.train.symptomOnly}｜跨模块 ${stat.train.crossModule}｜dev ${stat.dev.symptomOnly}/${stat.dev.crossModule}｜test ${stat.test.symptomOnly}/${stat.test.crossModule}`);
console.log(`反事实对：dev ${stat.dev.pairs}（${stat.dev.pairRows} 行）｜test ${stat.test.pairs}（${stat.test.pairRows} 行）`);
console.log(gate.pass ? '数据闸门：通过' : `数据闸门：${failures.length} 项未达标\n  ${failures.join('\n  ')}`);
if (!gate.pass) process.exitCode = 1;
