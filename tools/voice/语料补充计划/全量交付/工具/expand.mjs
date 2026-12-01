/**
 * 全量语料：单元 + 口述 → 标注行。
 *
 * 输入：`cells/<pkg>-<split>/<shard>.jsonl`（代码生成）与 `seeds/<pkg>-<split>/<shard>.jsonl`（SubAgent 写）
 * 输出：`shards/<pkg>-<split>/<shard>.jsonl`（完整标注，含 expect/evidence/rationale）
 *       `review/<split>/<pkg>-<shard>.jsonl`（审校分片，train/dev 用）
 *       `sealed/review/<pkg>-<shard>.jsonl`（封存测试的审校分片）
 *
 * 差分一律调 `contract/canonicalize.ts#planToCommand` 现算，绝不采用外部给的数值。
 */
import path from 'node:path';
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..');
const REPO = path.resolve(OUT, '../../../..');

const { planToCommand, specOfParamId } = await import(
  pathToFileURL(path.join(REPO, 'tools/voice/contract/canonicalize.ts')).href
);
const { bandHasGain } = await import(
  pathToFileURL(path.join(REPO, 'src/renderer/src/eq/types.ts')).href
);
const STATES = JSON.parse(readFileSync(path.join(OUT, '清单/states.json'), 'utf8'));
const INDEX = JSON.parse(readFileSync(path.join(OUT, '清单/参数索引.json'), 'utf8'));

const ADDR_ROW = new Map();
for (const row of INDEX) {
  const addr = String(row['地址'] ?? '');
  if (addr.startsWith('0x')) ADDR_ROW.set(addr.toLowerCase(), row['V0.4 工作表与行'] ?? null);
}
const hex = (n) => '0x' + n.toString(16).toUpperCase().padStart(4, '0');
const round = (n) => Number(n.toFixed(7));
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/u;

const TARGET_KB = {
  brightness: 'brightness', warmth: 'warmth', lowEnd: 'lowEnd', muddiness: 'muddiness',
  clarity: 'clarity', sibilance: 'sibilance', harshness: 'harshness', noiseFloor: 'noiseFloor',
  compression: 'compression', loudness: 'loudness', gate: 'gate', limiter: 'limiter', rgbMode: 'rgbMode',
};

function expandPlan(plan, params, text, turnId) {
  const bands = Array.from({ length: 7 }, (_, n) => params[`eq.band${n + 1}.gain`]);
  const result = planToCommand(plan, { params, bands }, { turnId, utterance: text });
  const changes = new Map(result.writes.map((w) => [w.param, w.value]));
  for (const w of result.bandWrites) changes.set(`eq.band${w.band}.${w.field}`, w.value);
  for (let band = 1; band <= 7; band++) {
    const key = `eq.band${band}`;
    if (!bandHasGain(changes.get(`${key}.type`) ?? params[`${key}.type`])) changes.set(`${key}.gain`, 0);
  }
  if (result.tier === 'confirm') changes.clear();
  for (const [id, value] of changes) if (params[id] === value) changes.delete(id);
  return { result, changes };
}

function evidenceFor(plan, changedIds) {
  const out = [];
  for (const op of plan.ops) {
    if (op.kind === 'tune') out.push(`tools/voice/contract/kb.ts#${TARGET_KB[op.target] ?? op.target}`);
    if (op.kind === 'eq') out.push('tools/voice/contract/kb.ts#eqDeltas');
    if (op.kind === 'recipe') out.push(`tools/voice/contract/tuning-recipes.json#${op.recipe}`);
    if (op.kind === 'scene') out.push('src/renderer/src/domain/scenes.ts#SCENES');
    if (op.kind === 'tone') out.push('src/renderer/src/domain/quick-controls.ts#EQ_PRESETS');
    if (op.kind === 'toggle') out.push(`tools/voice/contract/kb.ts#toggle.${op.target}`);
  }
  for (const id of changedIds) {
    const spec = specOfParamId(id);
    if (!spec) continue;
    const addr = hex(spec.addr);
    out.push(`src/renderer/src/device/registers.ts#${addr}`);
    const row = ADDR_ROW.get(addr.toLowerCase());
    if (row) out.push(`Document/Update/Alpha/v1.4.0/M001参数表V0.4.xlsx#${row}`);
  }
  out.push('tools/voice/schema/targets.json#paramSpecs');
  return [...new Set(out)];
}

function validateSeed(cell, seed) {
  const problems = [];
  if (!seed || typeof seed !== 'object') return ['seed 不是对象'];
  if (seed.cell_id !== cell.cell_id) problems.push(`cell_id 不符：${seed.cell_id}`);
  const utts = Array.isArray(seed.utterances) ? seed.utterances : [];
  if (utts.length !== 4) problems.push(`utterances 需要 4 条，实际 ${utts.length}`);
  const seen = new Set();
  for (const [i, text] of utts.entries()) {
    if (typeof text !== 'string') { problems.push(`utterances[${i}] 不是字符串`); continue; }
    const t = text.trim();
    if (t.length < 4) problems.push(`utterances[${i}] 过短：${text}`);
    if (t.length > 60) problems.push(`utterances[${i}] 过长：${text}`);
    if (seen.has(t)) problems.push(`utterances[${i}] 与前条重复：${text}`);
    seen.add(t);
    if (!/[\u4e00-\u9fff]/.test(t)) problems.push(`utterances[${i}] 没有中文：${text}`);
    if (/[A-Za-z]{2,}\.|eq\.band|comp\.|noisegate\.|drc3\./i.test(t)) problems.push(`utterances[${i}] 含参数 id：${text}`);
  }
  if (cell.plan.status === 'clarify') {
    const q = seed.question;
    if (typeof q !== 'string' || !q.trim()) problems.push('clarify 缺 question');
    else if ([...q].length > 20) problems.push(`question 超过 20 字：${q}`);
    if (seed.say) problems.push('clarify 不应带 say');
  } else {
    const say = seed.say;
    if (typeof say !== 'string' || !say.trim()) problems.push('缺 say');
    else if ([...say].length > 30) problems.push(`say 超过 30 字：${say}`);
    else if (EMOJI.test(say)) problems.push('say 含 emoji');
    if (seed.question) problems.push('非 clarify 不应带 question');
  }
  if (typeof seed.rationale !== 'string' || seed.rationale.trim().length < 8) problems.push('缺 rationale');
  return problems;
}

function expandShard(shard, opts) {
  const cellsPath = path.join(OUT, shard.cells_file);
  const seedsPath = path.join(OUT, shard.seeds_file);
  if (!existsSync(seedsPath)) return { status: 'todo' };
  const cells = readFileSync(cellsPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const seeds = new Map();
  for (const line of readFileSync(seedsPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const seed = JSON.parse(line);
      seeds.set(seed.cell_id, seed);
    } catch (error) {
      return { status: 'error', problems: [`seeds 文件第 ${seeds.size + 1} 行不是 JSON：${error.message}`] };
    }
  }

  const rows = [];
  const problems = [];
  // 行号基址按分片序号固定推导，保证重复展开/乱序展开时 ID 不变
  const shardIndex = Number(shard.cells_file.split('/').pop().replace('.jsonl', ''));
  const base = shardIndex * 400;
  for (const [cellIndex, cell] of cells.entries()) {
    const seed = seeds.get(cell.cell_id);
    const cellProblems = validateSeed(cell, seed);
    if (cellProblems.length) {
      problems.push(`${cell.cell_id}: ${cellProblems.join('；')}`);
      continue;
    }
    const snapshot = STATES[cell.state_ref];
    if (!snapshot) { problems.push(`${cell.cell_id}: 起点不存在 ${cell.state_ref}`); continue; }
    const paramsFull = { ...snapshot, ...cell.state_patch };
    const state = { ...paramsFull };
    for (const key of cell.missing ?? []) delete state[key];

    for (const [i, raw] of seed.utterances.entries()) {
      const text = raw.trim();
      const plan = { ...cell.plan, say: seed.say ?? '' };
      if (cell.plan.status === 'clarify') plan.question = seed.question;
      else if ('question' in plan) delete plan.question;

      let result;
      let changes;
      try {
        ({ result, changes } = expandPlan(plan, state, text, cell.cell_id));
      } catch (error) {
        problems.push(`${cell.cell_id}#${i + 1}: 展开失败 ${error.message}`);
        continue;
      }
      const ungrounded = result.danger.filter((d) => d.reason === 'ungrounded-number');
      if (ungrounded.length) {
        problems.push(`${cell.cell_id}#${i + 1}: 数值未在原话中出现（${ungrounded.map((d) => d.param).join(',')}）：${text}`);
        continue;
      }
      // confirm 层（静音 / 电平信号静音 / 监听）：计划合法，但执行器整轮等二次确认，
      // 所以本轮零写入。这是训练里真实的「确认前不写」样本，不能当错误丢掉。
      const confirmTier = result.tier === 'confirm';
      const delta = confirmTier
        ? {}
        : Object.fromEntries(
            [...changes].map(([k, v]) => [k, round(v - state[k])]).sort(([a], [b]) => (a < b ? -1 : 1)),
          );
      const only = Object.keys(delta);
      const unchanged = {};
      const flags = [];
      if (!confirmTier) {
        for (const key of cell.protect ?? []) {
          if (!(key in state)) continue;
          if (key in delta) {
            // 起点不同时，set 的取值可能与保护项撞上：丢掉这条保护断言并记旗标，交给审校
            flags.push(`protect-conflict:${key}`);
            continue;
          }
          unchanged[key] = round(state[key]);
        }
      }
      const outcome = plan.status !== 'ok'
        ? 'no-write'
        : confirmTier
          ? 'needs-confirm'
          : only.length === 0
            ? 'unchanged'
            : 'applied';
      if (plan.status === 'ok' && only.length === 0 && !confirmTier) flags.push('no-op');

      const n = base + cellIndex * 4 + i;
      const batch = 101 + Math.floor(n / 100);
      const seq = (n % 100) + 1;
      const id = `${cell.package}-${cell.split}-${String(batch).padStart(3, '0')}-${String(seq).padStart(2, '0')}`;
      rows.push({
        id,
        batch: `${cell.package}-${cell.split}-${String(batch).padStart(3, '0')}`,
        split: cell.split,
        seed_id: cell.cell_id,
        family: cell.family,
        source_type: '合成',
        text,
        state_ref: cell.state_ref,
        state_patch: cell.state_patch,
        missing: cell.missing,
        state,
        plan,
        expect: {
          outcome,
          delta,
          only_changed: only,
          ...(Object.keys(unchanged).length ? { unchanged } : {}),
        },
        forbid: cell.forbid?.length
          ? cell.forbid
          : ['下发与本条目标无关的第二条动作', '切换音色或加载场景预设'],
        evidence: evidenceFor(plan, only),
        rationale: seed.rationale.trim(),
        scenario: cell.scenario,
        constraint: cell.constraint,
        flags,
        review: '草稿',
      });
    }
  }

  const rowsDir = path.join(OUT, 'shards', `${shard.package}-${shard.split}`);
  mkdirSync(rowsDir, { recursive: true });
  const rowsFile = path.join(rowsDir, `${shard.cells_file.split('/').pop()}`);
  writeFileSync(rowsFile, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');

  return { status: problems.length ? 'partial' : 'done', rows: rows.length, problems };
}

// ---------------------------------------------------------------- CLI
const argv = process.argv.slice(2);
const argOf = (name, fallback = '') => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const onlyShard = argOf('shard');
const work = JSON.parse(readFileSync(path.join(OUT, '清单/工单.json'), 'utf8'));

// 每个 shard 的行号基址由分片序号推导，与展开顺序无关
let total = 0;
let done = 0;
const allProblems = [];
for (const shard of work.shards) {
  if (onlyShard && shard.shard !== onlyShard) continue;
  const result = expandShard(shard, { allowUnchanged: true });
  if (result.status === 'todo') continue;
  shard.status = result.status;
  shard.rows = result.rows;
  shard.expanded_at = new Date().toISOString();
  if (result.problems?.length) {
    shard.problems = result.problems.slice(0, 50);
    allProblems.push(...result.problems.slice(0, 10).map((p) => `${shard.shard} ${p}`));
  }
  total += result.rows ?? 0;
  if (result.status === 'done') done += 1;
}

writeFileSync(path.join(OUT, '清单/工单.json'), JSON.stringify(work, null, 1), 'utf8');
console.log(`展开 ${done} 个完整分片、共 ${total} 行。`);
if (allProblems.length) {
  console.log('问题（前 10 条/分片）：');
  console.log(allProblems.join('\n'));
}
