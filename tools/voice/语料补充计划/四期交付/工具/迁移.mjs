/**
 * 四期旧库迁移：把首次全量 12 万训练库扫一遍，挑出可复核复用的行。
 *
 * 任务书 §三 的要求落在这里：
 *   1. 建底账：逐行重跑执行器，记录保留 / 修正 / 隔离的处置与理由；
 *   2. 先处理已知缺陷：压缩关着却标了「增强压缩」、降噪关着却标「压底声」这类
 *      「模块没生效」的行一律隔离（合法预置例外可查）；
 *   3. 已知 232 条（M3）与 M4 的 13 条逐 ID 处置，写进 quarantine。
 *
 * 产出：
 *   audit/migration.jsonl   旧库逐行底账（id / 去向 / 理由 / 归类包 / 新 ID）
 *   audit/quarantine.jsonl  隔离行（含 232 + 13 的逐 ID 裁定）
 *   shards/reuse/<包>.jsonl 复用行（含 state / plan / 原 ID）
 *
 * 用法：
 *   node --import ./tools/voice/register-loader.mjs "工具/迁移.mjs" [--limit 2000]
 */
import path from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..');
const REPO = path.resolve(OUT, '../../../..');
const C = await import(pathToFileURL(path.join(HERE, '契约.mjs')).href);
const { QUOTA, expandPlan, preservesOf } = C;

const OLD = path.join(REPO, 'tools/voice/语料补充计划/全量交付/sft/train.jsonl');
const M3 = path.join(REPO, 'tools/voice/语料补充计划/三期交付/research/multimodule-20261203/M3-compression-labels.jsonl');
const M4 = path.join(REPO, 'tools/voice/语料补充计划/三期交付/research/multimodule-20261203/M4-compression-labels.jsonl');

const argv = process.argv.slice(2);
const LIMIT = (() => {
  const hit = argv.find((a) => a.startsWith('--limit='));
  return hit ? Number(hit.slice(8)) : Infinity;
})();

const MODULE_OF_TARGET = {
  compression: 'comp.Enable', gate: 'noisegate.Enable',
  limiter: 'limit.Enable', noiseFloor: 'enc.OnOff', loudness: null, multiband: 'drc3.Enable',
};
/** 用户明确「只预置参数、暂不开模块」时，模块不生效是**正确**答案 */
const PRESET_ONLY = /只.*预置|先别开|别开(压缩|降噪|门|防爆音)|开关我自己|压缩先关|只把?阈值|先把阈值/;

function normalize(text) {
  return String(text).replace(/[\s，。！？…、；：""''（）()]/g, '');
}

function classify(row) {
  const plan = row.plan ?? {};
  const opsList = plan.ops ?? [];
  if (plan.status !== 'ok' || opsList.length === 0) return 'F';
  const first = opsList[0];
  const kind = first.kind;
  if (kind === 'eq') return 'D';
  if (kind === 'set') {
    const param = String(first.param ?? '');
    if (param.startsWith('eq.band')) return 'D';
    return 'F';
  }
  if (kind === 'scene' || kind === 'tone' || kind === 'recipe' || kind === 'undo') return 'F';
  if (kind === 'toggle') return 'F';
  if (kind === 'offset') {
    const param = String(first.param ?? '');
    if (param.startsWith('eq.band')) return 'D';
    if (/^comp\.(Threshold|Rate|KneeWidth|Attack|Release)$/.test(param)) return 'B';
    if (/^limit\./.test(param)) return 'C';
    if (/^noisegate\./.test(param)) return 'C';
    if (param === 'enc.Level') return 'A';
    return 'F';
  }
  if (kind === 'tune') {
    const target = first.target;
    if (target === 'noiseFloor' || target === 'clarity') return 'A';
    if (target === 'compression' || target === 'loudness' || target === 'warmth') return 'B';
    if (target === 'gate' || target === 'limiter') return 'C';
    if (['brightness', 'lowEnd', 'muddiness', 'sibilance', 'harshness'].includes(target)) return 'E';
    return 'F';
  }
  return 'F';
}

/** 返回 `{action, reason}`；`action` ∈ keep / quarantine */
function auditRow(row) {
  const plan = row.plan;
  const state = row.state;
  if (!plan || !state) return { action: 'quarantine', reason: '缺 plan 或 state' };
  let expanded;
  try {
    expanded = expandPlan(plan, { ...state }, row.text ?? '');
  } catch (error) {
    return { action: 'quarantine', reason: `展开失败：${error.message.slice(0, 80)}` };
  }
  const ungrounded = expanded.result.danger.filter((d) => d.reason === 'ungrounded-number');
  if (ungrounded.length) return { action: 'quarantine', reason: `数值未接地：${ungrounded.map((d) => d.param).join(',')}` };
  if (plan.status !== 'ok') return { action: 'keep', reason: `${plan.status}：不写设备` };

  // 模块没生效：计划要求「听得出变化」，但模块开关最终仍是 0
  for (const op of plan.ops) {
    if (op.kind !== 'tune' && op.kind !== 'toggle') continue;
    const target = op.kind === 'toggle' ? op.target : op.target;
    const enableId = MODULE_OF_TARGET[target];
    if (!enableId) continue;
    const wantsEffect = op.kind === 'toggle' ? op.on : op.direction === 'more' || target === 'noiseFloor';
    if (!wantsEffect) continue;
    const before = state[enableId];
    const after = enableId in expanded.delta ? state[enableId] + expanded.delta[enableId] : before;
    if (before === 0 && after === 0) {
      if (PRESET_ONLY.test(row.text ?? '')) {
        return { action: 'keep', reason: `合法预置：${target} 保持关闭，用户只要求写参数` };
      }
      return { action: 'quarantine', reason: `模块未生效：${target} 计划后开关仍为 0` };
    }
  }
  // 「门控相对收紧」但阈值还停在 −80 以下：门根本没闭合，等于没动（审校 P0-③ 的旧库等价物）
  const gateMore = plan.ops.some((op) => op.kind === 'tune' && op.target === 'gate' && op.direction === 'more');
  if (gateMore) {
    const after = (expanded.delta['noisegate.threshold_db'] !== undefined
      ? state['noisegate.threshold_db'] + expanded.delta['noisegate.threshold_db']
      : state['noisegate.threshold_db']);
    if (after <= -80 && (state['noisegate.Enable'] ?? 1) === 1) {
      return { action: 'quarantine', reason: `门控收紧后阈值仍 ${after} dB，门没有闭合` };
    }
  }
  // 「响度加一点」只写压缩补偿增益，压缩却还是关着：用户听不到（审校 P0-② 的旧库等价物）
  const wantsLouder = plan.ops.some((op) => op.kind === 'tune' && op.target === 'loudness' && op.direction === 'more');
  if (wantsLouder) {
    const enabledAfter = (expanded.delta['comp.Enable'] !== undefined
      ? state['comp.Enable'] + expanded.delta['comp.Enable']
      : state['comp.Enable']);
    if (enabledAfter === 0) return { action: 'quarantine', reason: '压缩旁路时只写补偿增益，响度没有变化' };
  }
  // 通滤波段上的增益调整没有意义
  for (const op of plan.ops) {
    if (op.kind === 'eq' && typeof op.band === 'number' && (op.field ?? 'gain') === 'gain') {
      const type = state[`eq.band${op.band}.type`];
      if (type >= 3) return { action: 'quarantine', reason: `第 ${op.band} 段是通滤波，增益不可调` };
    }
  }
  // 保留项与动作冲突：说「高频别动」却动了第 6/7 段
  const pres = preservesOf(row.text ?? '');
  const changedIds = Object.keys(expanded.delta);
  if (pres.high && changedIds.some((id) => /^eq\.band[67]\./.test(id))) {
    return { action: 'quarantine', reason: '保留项冲突：说高频别动却动了第 6/7 段' };
  }
  if (pres.low && changedIds.some((id) => /^eq\.band3\./.test(id))) {
    return { action: 'quarantine', reason: '保留项冲突：说低音别动却动了第 3 段' };
  }
  if (pres.comp && changedIds.some((id) => /^comp\./.test(id))) {
    return { action: 'quarantine', reason: '保留项冲突：说压缩别动却动了压缩' };
  }
  if (changedIds.length === 0) return { action: 'quarantine', reason: '零写入（旧标签与实际效果不一致）' };
  return { action: 'keep', reason: `可复用：${changedIds.length} 个字段有差分` };
}

// ---------------------------------------------------------------- 主流程
const oldRows = [];
for (const line of readFileSync(OLD, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  if (oldRows.length >= LIMIT) break;
  oldRows.push(JSON.parse(line));
}

const migration = [];
const quarantine = [];
const pools = { A: [], B: [], C: [], D: [], E: [], F: [] };
const seenText = new Set();

// 四期新写行已经占了这些原话：复用行必须避开，否则导出后同分区会出现「同文同状态」的重复行
const NEW_TEXTS = new Set();
{
  const work = JSON.parse(readFileSync(path.join(OUT, '清单/工单.json'), 'utf8'));
  for (const shard of work.shards) {
    const file = path.join(OUT, shard.rows_file);
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      NEW_TEXTS.add(JSON.parse(line).text.trim());
    }
  }
}

for (const row of oldRows) {
  const { action, reason } = auditRow(row);
  const pkg = classify(row);
  const norm = normalize(row.text);
  if (action === 'quarantine') {
    quarantine.push({ old_id: row.id, package: pkg, action: 'quarantine', reason, family: row.family, text: row.text });
    migration.push({ old_id: row.id, action: 'quarantine', reason, package: pkg, new_id: null });
    continue;
  }
  if (NEW_TEXTS.has(String(row.text).trim())) {
    migration.push({ old_id: row.id, action: 'dedupe', reason: '与四期新写行同文', package: pkg, new_id: null });
    continue;
  }
  if (seenText.has(norm)) {
    migration.push({ old_id: row.id, action: 'dedupe', reason: '与已选复用行同文', package: pkg, new_id: null });
    continue;
  }
  pools[pkg].push({ row, reason });
  migration.push({ old_id: row.id, action: 'candidate', reason, package: pkg, new_id: null });
  seenText.add(norm);
}

// 已知 232 条（M3）与 M4 的 13 条：逐 ID 处置
const known = [];
for (const [file, label] of [[M3, 'M3'], [M4, 'M4']]) {
  if (!existsSync(file)) continue;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const item = JSON.parse(line);
    const enabled = item.after_enabled;
    const action = enabled === 1 || enabled === true ? 'keep' : 'quarantine';
    const record = {
      old_id: item.id,
      source: label,
      package: 'B',
      action,
      reason: action === 'keep'
        ? '压缩确实生效（after_enabled=1），保留为已知回归'
        : '压缩关闭时标了增强压缩，执行后仍关闭（任务书 §三 已知缺陷）',
      family: item.family,
      text: item.text,
      plan: item.plan,
      after_enabled: enabled,
      delta: item.delta,
    };
    known.push(record);
    quarantine.push(record);
  }
}

// 配额挑选：按 (package, 桶) 的配额从候选池里取，按 hash 定序保证可复现
function pickHash(id) {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

mkdirSync(path.join(OUT, 'shards/reuse'), { recursive: true });
mkdirSync(path.join(OUT, 'audit'), { recursive: true });

const selection = {};
let reuseTotal = 0;
for (const pkg of Object.keys(QUOTA)) {
  const need = QUOTA[pkg].reuse?.train ?? 0;
  if (!need) continue;
  const pool = pools[pkg].slice().sort((a, b) => pickHash(a.row.id) - pickHash(b.row.id));
  const chosen = pool.slice(0, need);
  selection[pkg] = { need, available: pool.length, chosen: chosen.length };
  const rows = chosen.map((item, index) => {
    const newId = `${pkg}-train-R${String(index + 1).padStart(6, '0')}`;
    const entry = migration.find((m) => m.old_id === item.row.id);
    if (entry) { entry.action = 'reuse'; entry.new_id = newId; }
    return {
      id: newId,
      split: 'train',
      package: pkg,
      source_type: '旧库复用',
      old_id: item.row.id,
      old_family: item.row.family,
      text: item.row.text,
      state: item.row.state,
      plan: item.row.plan,
      family: `${pkg}-复用-${item.row.family ?? '未分类'}`,
      reason: item.reason,
    };
  });
  writeFileSync(path.join(OUT, `shards/reuse/${pkg}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  reuseTotal += rows.length;
}

writeFileSync(path.join(OUT, 'audit/migration.jsonl'), migration.map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf8');
writeFileSync(path.join(OUT, 'audit/quarantine.jsonl'), quarantine.map((q) => JSON.stringify(q)).join('\n') + '\n', 'utf8');

const actionCount = migration.reduce((acc, m) => { acc[m.action] = (acc[m.action] ?? 0) + 1; return acc; }, {});
writeFileSync(
  path.join(OUT, 'audit/migration-summary.json'),
  JSON.stringify({
    generatedAt: new Date().toISOString(),
    scanned: oldRows.length,
    actionCount,
    selection,
    reuseTotal,
    known: {
      m3: known.filter((k) => k.source === 'M3').length,
      m3Quarantined: known.filter((k) => k.source === 'M3' && k.action === 'quarantine').length,
      m4: known.filter((k) => k.source === 'M4').length,
      m4Quarantined: known.filter((k) => k.source === 'M4' && k.action === 'quarantine').length,
    },
  }, null, 1),
  'utf8',
);

console.log(`旧库扫描 ${oldRows.length} 行：${JSON.stringify(actionCount)}`);
console.log(`复用挑选：${JSON.stringify(selection)} → 合计 ${reuseTotal} 行`);
console.log(`已知缺陷：M3 ${known.filter((k) => k.source === 'M3').length} 条（隔离 ${known.filter((k) => k.source === 'M3' && k.action === 'quarantine').length}），M4 ${known.filter((k) => k.source === 'M4').length} 条（隔离 ${known.filter((k) => k.source === 'M4' && k.action === 'quarantine').length}）`);
