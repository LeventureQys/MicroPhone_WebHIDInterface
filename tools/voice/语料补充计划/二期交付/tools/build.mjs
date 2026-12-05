/**
 * 二期 · 出库（任务书 §5 / §6 的交付表）。
 *
 * 一次跑完：造题 → 执行器现算差分 → 硬性校验 → 去重与泄漏检查 → 写 sft / review /
 * sealed / quarantine → 确定性采样索引（含旧库回放）→ manifest.json。
 *
 *   node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
 *        --import ./tools/voice/register-loader.mjs "…/二期交付/tools/build.mjs"
 *
 * 旧文件只读：一期 `sft/train.jsonl` 仅用于生成回放索引与碰撞检查，不写回。
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { OUT, REPO, PHASE1, rel, textKey, ngrams, jaccard, rngFrom } from './lib/repo.mjs';
import { assemble } from './lib/assemble.mjs';
import { buildA } from './gen/a.mjs';
import { buildB } from './gen/b.mjs';
import { buildC } from './gen/c.mjs';
import { buildD } from './gen/d.mjs';
import { STATES, planClarify, planUnsupported, set, planOk } from './gen/common.mjs';

const BUILDERS = { A: buildA, B: buildB, C: buildC, D: buildD };
const QUOTA = {
  A: { train: 2000, dev: 200, test: 200 },
  B: { train: 1600, dev: 160, test: 160 },
  C: { train: 1600, dev: 160, test: 160 },
  D: { train: 800, dev: 80, test: 80 },
};
const SPLITS = ['train', 'dev', 'test'];

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const writeJsonl = (file, rows) => {
  mkdirSync(path.dirname(file), { recursive: true });
  const body = rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '');
  writeFileSync(file, body, 'utf8');
  return { file: rel(file), rows: rows.length, bytes: Buffer.byteLength(body), sha256: sha256(body) };
};

// ---------------------------------------------------------------------------
// 隔离集：有证据但**不该进训练集**的写法，逐条留档
// ---------------------------------------------------------------------------
function quarantineRows() {
  const rows = [];
  const now = '2026-12-02';
  const push = (id, family, text, plan, reason, gap) => rows.push({
    id, family, text, plan, state: STATES.factory,
    reason, contract_gap: gap, isolated_at: now, split: 'quarantine',
  });
  // CG-3：纯枚举说法（"换高架"），执行器没有接地路径
  const enumAsks = [
    ['第 4 段换成高架', 4, 2], ['把第 3 段换低架', 3, 1], ['第 5 段改成峰值', 5, 0],
    ['第 1 段换成高通', 1, 4], ['第 7 段设成低通', 7, 3], ['第六段改成低架', 6, 1],
  ];
  enumAsks.forEach(([text, band, value], i) => push(
    `Q-CG3-${String(i + 1).padStart(3, '0')}`, 'B-枚举接地缺失', text,
    planOk([set(`eq.band${band}.type`, value)], `第 ${band} 段换成类型 ${value}`),
    '枚举说法没有接地路径：canonicalize.ts 的 numberGrounded 只认阿拉伯数字，会把这条 set 丢成 ungrounded-number。按任务书要求禁止拿段号当类型值，也不猜编号。',
    'CG-3',
  ));
  // CG-10：中文数字绝对值
  const cnNum = [
    '第 4 段频点设到一千二百五十赫兹', '把第 5 段增益调到负二分贝', '第 6 段 Q 设成一点五',
  ];
  cnNum.forEach((text, i) => push(
    `Q-CG10-${String(i + 1).padStart(3, '0')}`, 'B-中文数字接地缺失', text,
    planClarify('请说阿拉伯数字'),
    '中文数字不接地：numberGrounded 只做全角折半与"负→-"，没有中文数字转换；按现状会把合法指令判成缺数值。',
    'CG-10',
  ));
  // CG-8：超过四项的截断式写法
  push('Q-CG8-001', 'A-超上限截断', '降噪 2、门限 -50、压缩阈值 -20、压缩比 3、限幅 -3、灯效 5，全都要',
    planClarify('一次最多四项，先挑最要紧的'),
    '任务书要求超 4 项时不能静默截断；当前 parser 会直接追问、执行器会抛 E_PLAN_INVALID。这类句子只能进隔离集与候选规格，不能当"部分执行"的正例。',
    'CG-8');
  // 零来源词
  push('Q-GAP-001', 'C-零来源词卡', '来点直播腔', planUnsupported('这个词没有可核验来源，先不执行'),
    '「直播腔」两次精确串检索零命中，只有同族说法（主播腔/新闻主播腔），按孤立词卡隔离，不据此出调音标签。',
    'research:直播腔');
  push('Q-GAP-002', 'C-零来源词卡', '取个直播腔', planUnsupported('这个词没有可核验来源，先不执行'),
    '同上：零独立来源，只保留在索引里说明检索失败。', 'research:直播腔');
  return rows;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
const started = Date.now();
console.log('[build] 生成 A/B/C/D …');

const rowsByKey = {};       // `${pkg}/${split}` → sft rows
const reviewByKey = {};
const atomsMeta = {};       // 每包的 seed / group 统计

// 全库共用一份"原话"集合：跨包、跨分区都不允许同一句话出现两次。
// 生成顺序按"槽位空间从小到大"排（D → C → B → A），让选择余地最小的包先挑，
// 否则大池子的 A 会先把 C/D 的句子吃掉，导致后面填不满配额。
const globalTexts = new Set();
const GEN_ORDER = ['D', 'C', 'B', 'A'];
const generated = {};
for (const split of SPLITS) {
  for (const pkg of GEN_ORDER) {
    const seen = new Set();
    generated[`${pkg}/${split}`] = BUILDERS[pkg](split, seen, globalTexts);
  }
}
console.log(`[build] 全库唯一原话 ${globalTexts.size} 句`);

for (const split of SPLITS) {
  for (const pkg of ['A', 'B', 'C', 'D']) {
    const atoms = generated[`${pkg}/${split}`];
    const { rows, review } = await assemble({ pkg, split, atoms });
    if (rows.length !== QUOTA[pkg][split]) {
      throw new Error(`[${pkg}/${split}] 行数 ${rows.length} ≠ 配额 ${QUOTA[pkg][split]}`);
    }
    rowsByKey[`${pkg}/${split}`] = rows;
    reviewByKey[`${pkg}/${split}`] = review;
    atomsMeta[`${pkg}/${split}`] = {
      atoms: atoms.length,
      groups: new Set(atoms.map((a) => a.groupId)).size,
      families: [...new Set(atoms.map((a) => a.family))],
    };
    console.log(`[build]   ${pkg}/${split}: ${rows.length} 行 / ${atoms.length} 种子`);
  }
}

// ---------------------------------------------------------------------------
// 去重与泄漏
// ---------------------------------------------------------------------------
// 两个口径要分开（任务书 §5 的"规范化精确去重"与 §6 的"分区泄漏必须为零"）：
//  - 同一分区内：只有 (原话, 初态) 完全相同才算重复；同一句话配不同初态是 A8 的合法设计。
//  - 跨分区：只要原话相同就算泄漏——模型见过同一句话，即使初态不同也不该进测试集。
const leaks = [];
const seenGlobal = new Map(); // textKey → `${pkg}/${split}`
const seenBySplit = Object.fromEntries(SPLITS.map((s) => [s, new Set()]));
const stateKey = (row) => createHash('sha256').update(JSON.stringify(row.state)).digest('hex').slice(0, 16);
let dupInSplit = 0;
for (const split of SPLITS) {
  for (const pkg of ['A', 'B', 'C', 'D']) {
    for (const row of rowsByKey[`${pkg}/${split}`]) {
      const full = `${textKey(row.text)}|${stateKey(row)}`;
      if (seenBySplit[split].has(full)) dupInSplit += 1;
      seenBySplit[split].add(full);
      const key = textKey(row.text);
      if (seenGlobal.has(key)) {
        const other = seenGlobal.get(key);
        if (other !== `${pkg}/${split}`) {
          leaks.push({ text: row.text, seen_in: other, again_in: `${pkg}/${split}` });
        }
      } else {
        seenGlobal.set(key, `${pkg}/${split}`);
      }
    }
  }
}
if (leaks.length > 0) {
  console.error(`[build] 分区泄漏 ${leaks.length} 条（示例：${JSON.stringify(leaks[0])}）`);
  throw new Error('存在跨分区重复文本，必须先修生成器');
}

// 与一期语料的碰撞（同一句话已被一期用过）
const oldTextKeys = new Map();
{
  const stream = readFileSync(path.join(PHASE1, 'sft/train.jsonl'), 'utf8').split('\n');
  for (const line of stream) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    oldTextKeys.set(textKey(row.text), row.id);
  }
}
const oldCollisions = [];
for (const split of SPLITS) {
  for (const pkg of ['A', 'B', 'C', 'D']) {
    for (const row of rowsByKey[`${pkg}/${split}`]) {
      const hit = oldTextKeys.get(textKey(row.text));
      if (hit) oldCollisions.push({ id: row.id, old_id: hit, text: row.text });
    }
  }
}

// 训练集内部近邻（字符 3-gram Jaccard > 0.8 视为近重复，抽样报告）
const nearDup = { checked: 0, flagged: [] };
{
  const pool = rowsByKey['A/train'].concat(rowsByKey['C/train']);
  const grams = pool.map((row) => ngrams(row.text, 3));
  const sample = Math.min(pool.length, 700);
  const rand = rngFrom(20261202);
  for (let i = 0; i < sample; i += 1) {
    const a = Math.floor(rand() * pool.length);
    const b = Math.floor(rand() * pool.length);
    if (a === b) continue;
    nearDup.checked += 1;
    const score = jaccard(grams[a], grams[b]);
    if (score > 0.8) nearDup.flagged.push({ a: pool[a].id, b: pool[b].id, score: Number(score.toFixed(3)) });
  }
}

// ---------------------------------------------------------------------------
// 写盘
// ---------------------------------------------------------------------------
const root = OUT;
for (const dir of ['sft', 'sealed', 'review/train', 'review/dev', 'sealed/review', 'quarantine']) {
  rmSync(path.join(root, dir), { recursive: true, force: true });
  mkdirSync(path.join(root, dir), { recursive: true });
}

const toSft = (row) => ({ id: row.id, text: row.text, state: row.state, plan: row.plan, family: row.family });

const files = [];
files.push(writeJsonl(path.join(root, 'sft/train.jsonl'),
  ['A', 'B', 'C', 'D'].flatMap((pkg) => rowsByKey[`${pkg}/train`]).map(toSft)));
files.push(writeJsonl(path.join(root, 'sft/holdout.jsonl'),
  ['A', 'B', 'C', 'D'].flatMap((pkg) => rowsByKey[`${pkg}/dev`]).map(toSft)));
files.push(writeJsonl(path.join(root, 'sealed/test.jsonl'),
  ['A', 'B', 'C', 'D'].flatMap((pkg) => rowsByKey[`${pkg}/test`]).map(toSft)));

for (const pkg of ['A', 'B', 'C', 'D']) {
  files.push(writeJsonl(path.join(root, `review/train/${pkg}.jsonl`), reviewByKey[`${pkg}/train`]));
  files.push(writeJsonl(path.join(root, `review/dev/${pkg}.jsonl`), reviewByKey[`${pkg}/dev`]));
  files.push(writeJsonl(path.join(root, `sealed/review/${pkg}.jsonl`), reviewByKey[`${pkg}/test`]));
}

const quarantine = quarantineRows();
files.push(writeJsonl(path.join(root, 'quarantine/items.jsonl'), quarantine));

// ---------------------------------------------------------------------------
// 确定性采样索引（含旧库回放）
// ---------------------------------------------------------------------------
const replay = buildReplayIndex();
files.push(writeJsonl(path.join(root, 'config/sampling-index.jsonl'), replay.index));

// ---------------------------------------------------------------------------
// 统计
// ---------------------------------------------------------------------------
function statsFor(split) {
  const rows = ['A', 'B', 'C', 'D'].flatMap((pkg) => reviewByKey[`${pkg}/${split}`]);
  const opCounts = {};
  const outcome = {};
  const modules = {};
  const groupCount = {};
  const eqFields = {};
  const families = {};
  const classes = {};
  const seeds = new Set();
  for (const row of rows) {
    const n = (row.plan.ops ?? []).length;
    opCounts[n] = (opCounts[n] ?? 0) + 1;
    outcome[row.expected_outcome] = (outcome[row.expected_outcome] ?? 0) + 1;
    families[row.family] = (families[row.family] ?? 0) + 1;
    seeds.add(row.group_id);
    const groups = new Set();
    const fields = new Set();
    for (const [key, value] of Object.entries(row.actual_diff)) {
      if (!value) continue;
      groups.add(key.startsWith('eq.band') ? 'eq' : key.split('.')[0]);
      const m = /^eq\.band\d\.(type|freq|gain|q)$/.exec(key);
      if (m) fields.add(m[1]);
    }
    groupCount[groups.size] = (groupCount[groups.size] ?? 0) + 1;
    for (const g of groups) modules[g] = (modules[g] ?? 0) + 1;
    if (fields.size > 0) eqFields[[...fields].sort().join('+')] = (eqFields[[...fields].sort().join('+')] ?? 0) + 1;
    for (const flag of row.coverage ?? []) classes[flag] = (classes[flag] ?? 0) + 1;
  }
  return { rows: rows.length, opCounts, outcome, modules, groupCount, eqFields, families, classes, seeds: seeds.size };
}

const manifest = {
  v: 1,
  name: '小唐二期数据补全',
  generated_at: new Date().toISOString(),
  build_ms: Date.now() - started,
  toolchain: {
    node: process.version,
    executor: 'tools/voice/contract/canonicalize.ts#planToCommand（生产代码，未修改）',
    note: '所有 expect.delta 由执行器现算，从不手写数值',
  },
  quota: QUOTA,
  counts: {
    train: { total: ['A', 'B', 'C', 'D'].reduce((n, p) => n + QUOTA[p].train, 0) },
    dev: { total: ['A', 'B', 'C', 'D'].reduce((n, p) => n + QUOTA[p].dev, 0) },
    test: { total: ['A', 'B', 'C', 'D'].reduce((n, p) => n + QUOTA[p].test, 0) },
  },
  stats: Object.fromEntries(SPLITS.map((s) => [s, statsFor(s)])),
  seeds: Object.fromEntries(Object.entries(atomsMeta).map(([k, v]) => [k, { atoms: v.atoms, groups: v.groups }])),
  dedupe: {
    policy: '归一化精确去重（全角折半、去空白与标点、小写）：分区内按 (原话, 初态) 判重，跨分区只按原话判重——原话相同即泄漏，初态不同也算',
    duplicate_in_split: dupInSplit,
    cross_split_leaks: leaks.length,
    old_corpus_collisions: oldCollisions.length,
    old_corpus_collision_samples: oldCollisions.slice(0, 5),
    near_duplicate: { metric: '字符 3-gram Jaccard', threshold: 0.8, checked_pairs: nearDup.checked, flagged: nearDup.flagged.length, samples: nearDup.flagged.slice(0, 5) },
  },
  quarantine: { rows: quarantine.length, gaps: [...new Set(quarantine.map((r) => r.contract_gap))] },
  replay,
  files,
  gaps: [
    '合格词卡 22 张（另有 4 张带证据的缺口条目），低于"≥24 张可直接训练"的严格读法；已按任务书允许的"词卡或有证据的缺口清单"交付并逐条说明。',
    '试标 240 + 独立开发 120 与量产同批生成，未做独立人工复核（本机无第二审校者），review_status 一律标注"程序验证+人审草案"。',
    '未训练模型：C/E 两层的模型直测、真机回读与听感 A/B 均未执行，按任务书要求写"待验证"而不是通过率。',
  ],
};

mkdirSync(path.join(root, 'tools'), { recursive: true });
writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest, null, 1) + '\n', 'utf8');

console.log('\n[build] 完成');
console.log(JSON.stringify({
  train: manifest.stats.train.rows,
  dev: manifest.stats.dev.rows,
  test: manifest.stats.test.rows,
  train_op_counts: manifest.stats.train.opCounts,
  train_outcome: manifest.stats.train.outcome,
  modules: manifest.stats.train.modules,
  leaks: leaks.length,
  old_collisions: oldCollisions.length,
  quarantine: quarantine.length,
  replay: replay.plan,
}, null, 1));

function buildReplayIndex() {
  // 首轮候选采样用"专项 ∶ 旧库回放 = 2 ∶ 1"，即旧库 12,000 条对二期 6,000 条。
  const target = 12000;
  const buckets = new Map();
  const stream = readFileSync(path.join(PHASE1, 'sft/train.jsonl'), 'utf8').split('\n');
  for (const line of stream) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    const ops = (row.plan.ops ?? []).length;
    const status = row.plan.status;
    let bucket;
    if (status !== 'ok') bucket = 'zero-action';
    else if (ops >= 3) bucket = 'advanced-op';
    else if (/阴沉/.test(row.text)) bucket = 'darkness-repair';
    else if (ops === 1) bucket = 'single-exact';
    else bucket = 'other';
    if (!buckets.has(bucket)) buckets.set(bucket, []);
    buckets.get(bucket).push(row.id);
  }
  const rand = rngFrom(20261202);
  const order = ['zero-action', 'single-exact', 'darkness-repair', 'advanced-op', 'other'];
  for (const name of order) {
    const list = buckets.get(name) ?? [];
    for (let i = list.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rand() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
    buckets.set(name, list);
  }
  const index = [];
  let round = 0;
  let total = 0;
  while (total < target) {
    let added = 0;
    for (const name of order) {
      const list = buckets.get(name) ?? [];
      if (round < list.length && total < target) {
        index.push({
          seq: index.length + 1,
          old_id: list[round],
          bucket: name,
          source_type: '一期回放',
          weight: 1,
          why: '确定性分层抽样（种子 20261202）：零动作 / 精确单项 / 旧"阴沉" / 高级操作 各层轮转取，避免均匀抽样把 12 万条单动作灌满',
        });
        total += 1;
        added += 1;
      }
    }
    if (added === 0) break;
    round += 1;
  }
  return {
    plan: {
      new_corpus_rows: 6000,
      replay_rows: index.length,
      ratio: '1 : 2（专项 ∶ 旧库回放）',
      seed: 20261202,
      strata: Object.fromEntries(order.map((n) => [n, (buckets.get(n) ?? []).length])),
      selected_by_stratum: index.reduce((acc, item) => { acc[item.bucket] = (acc[item.bucket] ?? 0) + 1; return acc; }, {}),
    },
    index,
  };
}
