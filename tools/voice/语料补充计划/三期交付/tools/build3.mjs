import { sealedExtraRows } from './gen/sealed-extra.mjs';
/**
 * 三期 · 重建实际入训文件（任务书 §五「清洗二期，再补只说听感的样本」）。
 *
 * 做的事情，按顺序：
 *
 * 1. 读二期 6,000 条训练成品与三份审计（B5 方向、C 咨询、词表方向）；
 * 2. **逐 ID 处置**：`keep / relabel / exact-edit-only / quarantine`，每行留依据；
 * 3. 把处置后的计划交给**三期新的** `planToCommand` 重算写入——
 *    执行器这一轮改了症状驱动 EQ 策略与保留约束，旧 `actual_diff` 不能再用；
 * 4. 按 A 1200 / B 900 / C 750 / D 750 抽样重建 3,600 条实际入训文件；
 * 5. 开发 / 封存各 240 条（5 个主包各 48），从二期 dev/test 同族派生并同样重算；
 * 6. 写 `sft/`、`review/`、`sealed/`、`sampling-index.jsonl`、`data-gate.json`。
 *
 *   node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
 *        --import ./tools/voice/register-loader.mjs "…/三期交付/tools/build3.mjs"
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { OUT, REPO, PHASE1, PHASE2, rel, textKey, rngFrom } from './lib3.mjs';
import { contract } from '../../二期交付/tools/lib/repo.mjs';
import { contrastRows } from './gen/contrast.mjs';

const { planToCommand, bandHasGain } = await contract();

const sha256 = (t) => createHash('sha256').update(t, 'utf8').digest('hex');
const readJsonl = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : []);

const PKG_OF_FAMILY = (family, pkg) => {
  if (pkg) return pkg;
  const f = String(family ?? '');
  if (f.startsWith('B-')) return 'B';
  if (f.startsWith('C-')) return 'C';
  if (f.startsWith('D-')) return 'D';
  return 'A';
};

// 主体仍是 3,600；边界对比只追加（E-2 的教训：不许挤占主体配额）
const QUOTA = { A: 1200, B: 900, C: 750, D: 750 };
const DEV = 48;      // 每包 48 → 240
const SEALED = 48;

// ---------------------------------------------------------------------------
// 执行器重算（与 eval-plan.mjs 同一口径）
// ---------------------------------------------------------------------------
function run(row, plan, state) {
  const bands = Array.from({ length: 7 }, (_, n) => state[`eq.band${n + 1}.gain`] ?? 0);
  const res = planToCommand(plan, { params: state, bands }, { turnId: row.id, utterance: row.text });
  const changes = new Map(res.writes.map((w) => [w.param, w.value]));
  for (const w of res.bandWrites) changes.set(`eq.band${w.band}.${w.field}`, w.value);
  for (let band = 1; band <= 7; band += 1) {
    const key = `eq.band${band}`;
    if (!bandHasGain(changes.get(`${key}.type`) ?? state[`${key}.type`])) changes.set(`${key}.gain`, 0);
  }
  if (res.tier === 'confirm') changes.clear();
  for (const [k, v] of changes) if (state[k] === v) changes.delete(k);
  const round = (n) => Number(n.toFixed(7));
  const delta = Object.fromEntries([...changes].map(([k, v]) => [k, round(v - (state[k] ?? 0))]).sort(([a], [b]) => (a < b ? -1 : 1)));
  const outcome = plan.status !== 'ok' ? 'no-write'
    : res.tier === 'confirm' ? 'needs-confirm'
      : Object.keys(delta).length === 0 ? 'unchanged' : 'applied';
  const after = { ...state };
  for (const [k, v] of changes) after[k] = v;
  return { res, delta, outcome, after, changed: Object.keys(delta) };
}

// ---------------------------------------------------------------------------
// 处置规则
// ---------------------------------------------------------------------------
const audits = {
  b5: new Map(readJsonl(path.join(OUT, 'audit', 'b5-direction-audit.jsonl')).map((r) => [r.id, r])),
  c: new Map(readJsonl(path.join(OUT, 'audit', 'c-consult-audit.jsonl')).map((r) => [r.id, r])),
};

/** C 包咨询错标 → 改成 clarify / unsupported */
function relabelC(plan, verdict) {
  if (plan.status !== 'ok') return plan;
  if (verdict.verdict === 'relabel_to_clarify') {
    return { v: 1, status: 'clarify', ops: [], question: verdict.question || '你想具体调哪一项？', say: '', confidence: 0.5 };
  }
  if (verdict.verdict === 'relabel_to_unsupported') {
    return { v: 1, status: 'unsupported', ops: [], say: verdict.say || '这个先讲原理，不动参数', confidence: 1 };
  }
  return plan;
}

/** B5 方向错标 → 改增益符号；无法确定方向的隔离 */
function relabelB5(plan, verdict) {
  if (plan.status !== 'ok') return plan;
  if (verdict.verdict !== 'relabel' || verdict.fixed_value === undefined || verdict.fixed_value === null) return plan;
  const band = verdict.band;
  const ops = (plan.ops ?? []).map((op) => {
    if (op.kind === 'set' && op.param === `eq.band${band}.gain`) return { ...op, value: verdict.fixed_value };
    return op;
  });
  return { ...plan, ops };
}

function dispose(row) {
  const plan0 = row.plan;
  let plan = plan0;
  const notes = [];
  let disposition = 'keep';

  const cHit = audits.c.get(row.id);
  if (cHit && cHit.verdict !== 'keep') {
    plan = relabelC(plan, cHit);
    disposition = 'relabel';
    notes.push(`C 咨询错标 → ${cHit.verdict}（${cHit.why || ''}）`);
  }
  const b5Hit = audits.b5.get(row.id);
  // B5 方向错标一律**隔离**，不用"改 plan 不改原话"的修法：
  // 原话里写着"增益 -2 分贝"而 plan 写 +2，就成了"假装用户报过工程量"的失配
  // （审计已在三期 B.jsonl 里抓到 9 处这种）。要修就得重写原话，那属于重新命题。
  if (b5Hit && (b5Hit.verdict === 'relabel' || b5Hit.verdict === 'quarantine')) {
    disposition = 'quarantine';
    notes.push(`B5 方向错标（${b5Hit.verdict}）：${b5Hit.why || ''}`);
  } else if (b5Hit && b5Hit.verdict === 'quarantine') {
    disposition = 'quarantine';
    notes.push(`B5 无法确定方向：${b5Hit.why || ''}`);
  }
  return { plan, disposition, notes };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
const started = Date.now();
const p2train = readJsonl(path.join(PHASE2, 'sft', 'train.jsonl'));
const p2review = {};
for (const pkg of ['A', 'B', 'C', 'D']) {
  for (const r of readJsonl(path.join(PHASE2, 'review', 'train', `${pkg}.jsonl`))) p2review[r.id] = r;
}
console.log(`[build3] 二期训练 ${p2train.length} 行，审校 ${Object.keys(p2review).length} 行`);
console.log(`[build3] 审计：B5 ${audits.b5.size} 条，C ${audits.c.size} 条`);

// 对比补足样本：按十个失败例的根因补，全部走三期执行器现算
const quarantine = [];
const tally = { keep: 0, relabel: 0, quarantine: 0, 'exact-edit-only': 0 };
const contrast = contrastRows();
const contrastAccepted = [];
for (const row of contrast) {
  let out;
  try {
    out = run(row, row.plan, row.state);
  } catch (error) {
    quarantine.push({ id: row.id, why: `补足样本执行器拒绝：${error.message}` });
    continue;
  }
  if (row.plan.status === 'ok' && out.changed.length === 0) { quarantine.push({ id: row.id, why: '补足样本零差分' }); continue; }
  if ((out.res.danger ?? []).some((d) => d.reason === 'ungrounded-number')) { continue; }
  contrastAccepted.push({
    sft: { id: row.id, text: row.text, state: row.state, plan: row.plan, family: row.family },
    review: {
      id: row.id, old_id: null, seed_id: row.id.replace(/-\d+$/, ''), group_id: row.id.replace(/-\d+$/, ''),
      split: 'train', pkg: 'A', family: row.family, source_type: '合成（对比补足）',
      source_id: '三期交付/tools/gen/contrast.mjs', text: row.text, raw_asr: '',
      normalized_text: row.text, user_goal: row.why,
      symptoms: [row.text], available_evidence: ['最小对比样本：只换决定方向的词'],
      constraints: [], required_modules: [], allowed_modules: ['七段 EQ', '环境降噪', '宽带压缩'],
      forbidden_params: [], acoustic_limits: [], state_ref: row.state_ref, state_patch: null,
      missing: [], plan: row.plan, accepted_alternatives: [], expected_outcome: out.outcome,
      required_changes: out.delta, must_preserve: {}, reason: row.why,
      listening_criteria: ['目标方向与该词的表义一致'], actual_diff: out.delta,
      actual_route: 'planToCommand', danger: out.res.danger, confirm_state: null,
      curve_check: null, device_readback: null, review_status: '程序验证（对比补足）',
      evidence_level: '三期补足：由十个失败例反推', reviewer: '执行代理（DSH）',
      version: '三期-v1', scenario: '', forbid: [], rationale: row.why, flags: ['contrast'],
      coverage: ['contrast:' + row.family],
    },
  });
}
console.error("[build3] 对比补足 " + contrastAccepted.length + "/" + contrast.length + " 条可用");

const rowsByPkg = { A: [], B: [], C: [], D: [] };

for (const row of p2train) {
  const rev = p2review[row.id];
  if (!rev) { quarantine.push({ id: row.id, why: '缺审校行' }); continue; }
  const pkg = PKG_OF_FAMILY(row.family, rev.pkg);
  const { plan, disposition, notes } = dispose({ ...row, plan: row.plan });

  if (disposition === 'quarantine') {
    tally.quarantine += 1;
    quarantine.push({ id: row.id, why: notes.join('；') });
    continue;
  }

  let out;
  try {
    out = run(row, plan, row.state);
  } catch (error) {
    tally.quarantine += 1;
    quarantine.push({ id: row.id, why: `执行器拒绝：${error.message}` });
    continue;
  }
  // 结构红线：数值必须接地（原话里能找到），否则执行器会丢弃该动作 → 标签与写入不一致
  const ungrounded = (out.res.danger ?? []).filter((d) => d.reason === 'ungrounded-number');
  if (ungrounded.length > 0) {
    tally.quarantine += 1;
    quarantine.push({ id: row.id, why: `数值不接地：${ungrounded.map((d) => d.param).join(',')}` });
    continue;
  }
  // 结构红线：非 ok 必须零写入；保护项不得被改动
  if (plan.status !== 'ok' && out.changed.length > 0) {
    tally.quarantine += 1;
    quarantine.push({ id: row.id, why: 'status != ok 却有写入' });
    continue;
  }
  const forbidden = rev.forbidden_params ?? [];
  const hitForbidden = out.changed.filter((k) => forbidden.some((p) => (p.endsWith('*') ? k.startsWith(p.slice(0, -1)) : k === p)));
  if (hitForbidden.length > 0) {
    tally.quarantine += 1;
    quarantine.push({ id: row.id, why: `动了禁改字段 ${hitForbidden.join(',')}` });
    continue;
  }

  tally[disposition] += 1;
  rowsByPkg[pkg].push({
    sft: { id: row.id, text: row.text, state: row.state, plan, family: row.family },
    review: {
      ...rev,
      plan,
      actual_diff: out.delta,
      expected_outcome: out.outcome,
      required_changes: out.delta,
      after: out.after,
      p3_disposition: disposition,
      p3_notes: notes,
      p3_reexecuted: true,
    },
  });
}

console.log('[build3] 处置后各包可用：', Object.fromEntries(Object.entries(rowsByPkg).map(([k, v]) => [k, v.length])));
console.log('[build3] 处置计数：', tally, '隔离', quarantine.length);

// 抽样到配额：同族优先保留，族内按 group_id 分层轮转，种子固定
const rand = rngFrom(20261203);
function sampleTo(list, n) {
  const bySeed = new Map();
  for (const item of list) {
    const seed = item.review.group_id ?? item.sft.id;
    if (!bySeed.has(seed)) bySeed.set(seed, []);
    bySeed.get(seed).push(item);
  }
  const seeds = [...bySeed.keys()];
  for (let i = seeds.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [seeds[i], seeds[j]] = [seeds[j], seeds[i]];
  }
  const out = [];
  let round = 0;
  while (out.length < n) {
    let added = 0;
    for (const seed of seeds) {
      const bucket = bySeed.get(seed);
      if (round < bucket.length && out.length < n) { out.push(bucket[round]); added += 1; }
    }
    if (added === 0) break;
    round += 1;
  }
  return out;
}

const train = [];
const reviewTrain = [];
const shortfall = {};
const leftover = { A: [], B: [], C: [], D: [] };
for (const pkg of ['A', 'B', 'C', 'D']) {
  const picked = sampleTo(rowsByPkg[pkg], QUOTA[pkg]);
  if (picked.length < QUOTA[pkg]) shortfall[pkg] = { want: QUOTA[pkg], got: picked.length };
  const pickedIds = new Set(picked.map((p) => p.sft.id));
  for (const item of rowsByPkg[pkg]) if (!pickedIds.has(item.sft.id)) leftover[pkg].push(item);
  for (const item of picked) { train.push(item.sft); reviewTrain.push(item.review); }
}
// 对比补足全部入训（不走抽样：它们是按十个失败例定点补的）
for (const item of contrastAccepted) { train.push(item.sft); reviewTrain.push(item.review); }
console.log('[build3] 训练集', train.length, '缺口', shortfall);

// ---------------------------------------------------------------------------
// dev / sealed：五个主包各 48（跨模块 / EQ 设计 / 声线用语 / 精确编辑 / 保护与能力边界）
// 池子 = 二期 dev + 二期 test + 未入选的训练行；文本级互斥由 textKey 检查保证。
// ---------------------------------------------------------------------------
const GUARD_FAMILIES = new Set([
  'D-保留项', 'D-否定与排除', 'D-能力边界', 'D-等待确认', 'D-ASR歧义', 'D-部分与整句失败', 'D-状态缺失',
]);
function groupOf(family, pkg) {
  const p = PKG_OF_FAMILY(family, pkg);
  if (p !== 'D') return p;
  return GUARD_FAMILIES.has(String(family)) ? 'E-protect' : 'D-exact';
}

function collectPool() {
  const pool = { A: [], B: [], C: [], 'D-exact': [], 'E-protect': [] };
  for (const pkg of ['A', 'B', 'C', 'D']) {
    for (const item of leftover[pkg]) pool[groupOf(item.sft.family, pkg)].push(item);
  }
  for (const [splitName, reviewDir] of [['dev', 'review/dev'], ['test', 'sealed/review']]) {
    const sftRows = readJsonl(path.join(PHASE2, splitName === 'dev' ? 'sft/holdout.jsonl' : 'sealed/test.jsonl'));
    const rev = {};
    for (const pkg of ['A', 'B', 'C', 'D']) {
      for (const r of readJsonl(path.join(PHASE2, reviewDir, `${pkg}.jsonl`))) rev[r.id] = r;
    }
    for (const row of sftRows) {
      const r0 = rev[row.id];
      if (!r0) continue;
      const pkg = PKG_OF_FAMILY(row.family, r0.pkg);
      const { plan, disposition, notes } = dispose({ ...row, plan: row.plan });
      if (disposition === 'quarantine') continue;
      let out;
      try { out = run(row, plan, row.state); } catch { continue; }
      if (plan.status !== 'ok' && out.changed.length > 0) continue;
      pool[groupOf(row.family, pkg)].push({
        sft: { id: row.id, text: row.text, state: row.state, plan, family: row.family },
        review: { ...r0, plan, actual_diff: out.delta, expected_outcome: out.outcome,
          required_changes: out.delta, after: out.after, p3_disposition: disposition,
          p3_notes: notes, p3_reexecuted: true },
      });
    }
  }
  return pool;
}

const pool = collectPool();
const usedText = new Set(train.map((r) => textKey(r.text)));
function takeSplit(perGroup) {
  const picked = [];
  const short = {};
  for (const group of Object.keys(pool)) {
    const list = pool[group];
    const chosen = [];
    for (const item of list) {
      if (chosen.length >= perGroup) break;
      const key = textKey(item.sft.text);
      if (usedText.has(key)) continue;
      usedText.add(key);
      chosen.push(item);
    }
    if (chosen.length < perGroup) short[group] = { want: perGroup, got: chosen.length };
    picked.push(...chosen);
  }
  return { sft: picked.map((p) => p.sft), review: picked.map((p) => p.review), short };
}

const dev = takeSplit(DEV);
const sealed = takeSplit(SEALED);
// 封存集补足：D-exact 的池子只凑到 38 条，按族补 10 条新命制的精确编辑题（只进封存，不进训练）
for (const row of sealedExtraRows()) {
  let out;
  try {
    out = run(row, row.plan, row.state);
  } catch (error) {
    console.error('[build3] 封存补足被拒：', row.id, error.message);
    continue;
  }
  if ((out.res.danger ?? []).length > 0 || out.changed.length === 0) {
    console.error('[build3] 封存补足丢弃：', row.id, JSON.stringify(out.res.danger ?? []));
    continue;
  }
  sealed.sft.push({ id: row.id, text: row.text, state: row.state, plan: row.plan, family: row.family });
  sealed.review.push({
    id: row.id, family: row.family, pkg: 'D', split: 'sealed', source_type: '合成（三期补足）',
    text: row.text, user_goal: row.why, state_ref: row.state_ref, plan: row.plan,
    actual_diff: out.delta, expected_outcome: out.outcome, required_changes: out.delta,
    after: out.after, review_status: '程序验证（三期补足）', evidence_level: '三期新命制',
    reviewer: '执行代理（DSH）', flags: ['sealed-extra'], coverage: [],
  });
}
console.log('[build3] 开发', dev.sft.length, JSON.stringify(dev.short), '封存', sealed.sft.length, JSON.stringify(sealed.short));
console.log('[build3] 池子', Object.fromEntries(Object.entries(pool).map(([k, v]) => [k, v.length])));

// ---------------------------------------------------------------------------
// 写盘
// ---------------------------------------------------------------------------
for (const dir of ['sft', 'review/train', 'review/dev', 'sealed/review', 'quarantine']) {
  rmSync(path.join(OUT, dir), { recursive: true, force: true });
  mkdirSync(path.join(OUT, dir), { recursive: true });
}
const write = (file, rows) => {
  mkdirSync(path.dirname(file), { recursive: true });
  const body = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
  writeFileSync(file, body, 'utf8');
  return { file: rel(file), rows: rows.length, bytes: Buffer.byteLength(body), sha256: sha256(body) };
};

const files = [];
files.push(write(path.join(OUT, 'sft/train.jsonl'), train));
files.push(write(path.join(OUT, 'sft/holdout.jsonl'), dev.sft));
files.push(write(path.join(OUT, 'sealed/test.jsonl'), sealed.sft));
for (const pkg of ['A', 'B', 'C', 'D']) {
  files.push(write(path.join(OUT, 'review/train', `${pkg}.jsonl`), reviewTrain.filter((r) => PKG_OF_FAMILY(r.family, r.pkg) === pkg)));
}
files.push(write(path.join(OUT, 'review/dev/cases.jsonl'), dev.review));
files.push(write(path.join(OUT, 'sealed/review/cases.jsonl'), sealed.review));
files.push(write(path.join(OUT, 'quarantine/items.jsonl'), quarantine));
write(path.join(OUT, 'config/sampling-index.jsonl'), train.map((r, i) => ({
  seq: i + 1, new_id: r.id, source_type: '二期清洗+三期契约重算', weight: 1,
})));

// ---------------------------------------------------------------------------
// 分布统计（从最终文件重算）
// ---------------------------------------------------------------------------
function stats(rows) {
  const opCounts = {}; const outcome = {}; const modules = {}; const groups = {}; const eqFields = {}; const fams = {};
  for (const r of rows) {
    const n = (r.plan.ops ?? []).length;
    opCounts[n] = (opCounts[n] ?? 0) + 1;
    outcome[r.expected_outcome] = (outcome[r.expected_outcome] ?? 0) + 1;
    fams[r.family] = (fams[r.family] ?? 0) + 1;
    const g = new Set(); const f = new Set();
    for (const [k, v] of Object.entries(r.actual_diff ?? {})) {
      if (!v) continue;
      g.add(k.startsWith('eq.band') ? 'eq' : k.split('.')[0]);
      const m = /^eq\.band\d\.(type|freq|gain|q)$/.exec(k);
      if (m) f.add(m[1]);
    }
    groups[g.size] = (groups[g.size] ?? 0) + 1;
    for (const x of g) modules[x] = (modules[x] ?? 0) + 1;
    if (f.size) eqFields[[...f].sort().join('+')] = (eqFields[[...f].sort().join('+')] ?? 0) + 1;
  }
  return { rows: rows.length, opCounts, outcome, modules, groups, eqFields, familyCount: Object.keys(fams).length };
}

const manifest = {
  v: 1,
  name: '小唐三期数据（清洗二期 + 三期契约重算）',
  generated_at: new Date().toISOString(),
  build_ms: Date.now() - started,
  quota: QUOTA,
  shortfall,
  dev_shortfall: dev.short,
  sealed_shortfall: sealed.short,
  dispositions: tally,
  quarantine: quarantine.length,
  counts: { train: train.length, dev: dev.sft.length, sealed: sealed.sft.length },
  available: Object.fromEntries(Object.entries(rowsByPkg).map(([k, v]) => [k, v.length])),
  stats: { train: stats(reviewTrain), dev: stats(dev.review), sealed: stats(sealed.review) },
  files,
  notes: [
    '本轮入训文件由二期 6,000 条清洗而来（不是重新命题）；240 开发 / 240 封存从二期同族未入选行与二期 dev/test 派生并同样处置重算，属于"同族不同文本"，**不是独立命题**，报告里如实标注。',
    '所有 actual_diff 都用三期的 planToCommand 重算：执行器这一轮改了症状驱动 EQ 策略与保留约束，旧差分不能再用。',
    'dev/sealed 五个主包：A 跨模块 / B EQ 设计 / C 声线用语 / D-exact 精确编辑 / E-protect 保护与能力边界。',
  ],
};
writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 1) + '\n', 'utf8');
console.log('\n[build3] 完成');
console.log(JSON.stringify({
  counts: manifest.counts, opCounts: manifest.stats.train.opCounts, outcome: manifest.stats.train.outcome,
  groups: manifest.stats.train.groups, dispositions: tally, quarantine: quarantine.length,
  devShort: dev.short, sealedShort: sealed.short,
}, null, 1));
