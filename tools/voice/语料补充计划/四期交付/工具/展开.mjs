/**
 * 四期展开：单元 + 种子 → 标注行（`shards/`）与审校分片（`review/`、`sealed/review/`）。
 *
 * 差分一律用 `contract/canonicalize.ts#planToCommand` 现算，绝不采信外部数值。
 * 每行额外记录：
 *   - `symptom_only`：这句话是否**只描述症状**（不含模块名、字段名、方向指令、数字）；
 *   - `preserve_detected`：执行器从原话里识别到的保留项，必须与台账的 `protect` 一致；
 *   - `pair_id` / `pair_kind`：反事实对，供 §六 的成对分数统计。
 *
 * 用法：
 *   node --import ./tools/voice/register-loader.mjs "工具/展开.mjs" [--packages A] [--split train]
 */
import path from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..');
const REPO = path.resolve(OUT, '../../../..');
const C = await import(pathToFileURL(path.join(HERE, '契约.mjs')).href);
const { STATES, expandPlan, preservesOf, specOfParamId, ROWS_PER_CELL } = C;

const argv = process.argv.slice(2);
const argOf = (name, fallback = '') => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const ONLY_PKG = argOf('packages') ? argOf('packages').split(',') : null;
const ONLY_SPLIT = argOf('split') ? argOf('split').split(',') : null;

const hex = (n) => '0x' + n.toString(16).toUpperCase().padStart(4, '0');
const round = (n) => Number(n.toFixed(7));

const MODULE_WORDS = /降噪|环境降噪|压缩|限幅|防爆音|噪声门|门控|均衡|增益|阈值|频段|第[一二三四五六七]段|分贝|赫兹|毫秒|档位|参数|预设|配方|音色|场景|滤波|补偿/;
const DIRECTION_WORDS = /提高|提升|加大|增加|减小|降低|调高|调低|调大|调小|压一压|收一收|提一提|补一点|往下收|往上抬|给我加|给我减|再高|再低/;

/** 只描述症状：没有模块名、字段名、方向指令、阿拉伯数字 */
function isSymptomOnly(text) {
  if (/\d/.test(text)) return false;
  if (MODULE_WORDS.test(text)) return false;
  if (DIRECTION_WORDS.test(text)) return false;
  return true;
}

const FORBID_TEXT = {
  'eq.band3.gain': '削弱或抬高第 3 段低频',
  'eq.band4.gain': '动 250 赫兹造成闷堵',
  'eq.band5.gain': '动 1 千赫兹改变人声前后',
  'eq.band6.gain': '动 4 千赫兹',
  'eq.band7.gain': '动 12.5 千赫兹',
  'enc.OnOff': '打开或关闭环境降噪',
  'enc.Level': '改环境降噪档位',
  'noisegate.threshold_db': '改噪声门阈值',
  'comp.Threshold': '改压缩阈值',
  'comp.Enable': '打开或关闭压缩',
  'limit.Threshold': '改限幅阈值',
  'limit.Enable': '打开或关闭限幅',
  'mic.mute': '把麦克风静音',
  'hp.OnOff': '改监听开关',
};

function evidenceFor(plan, changedIds) {
  const out = [];
  for (const op of plan.ops) {
    if (op.kind === 'tune') out.push(`tools/voice/contract/kb.ts#${op.target}`);
    if (op.kind === 'eq') out.push(`tools/voice/contract/canonicalize.ts#EQ_STRATEGY`);
    if (op.kind === 'recipe') out.push(`tools/voice/contract/tuning-recipes.json#${op.recipe}`);
    if (op.kind === 'scene') out.push('src/renderer/src/domain/scenes.ts#SCENES');
    if (op.kind === 'tone') out.push('src/renderer/src/domain/quick-controls.ts#EQ_PRESETS');
    if (op.kind === 'toggle') out.push(`tools/voice/contract/kb.ts#toggle.${op.target}`);
    if (op.kind === 'undo') out.push('tools/voice/contract/canonicalize.ts#undo');
  }
  for (const id of changedIds) {
    const spec = specOfParamId(id);
    if (!spec) continue;
    out.push(`src/renderer/src/device/registers.ts#${hex(spec.addr)}`);
  }
  out.push('tools/voice/schema/targets.json#paramSpecs');
  return [...new Set(out)];
}

const CONFIRM_TARGETS = new Set(['mute', 'monitor', 'signalMute']);

function forbidFor(plan, protect, changed) {
  const out = [];
  // 确认层：本轮零写入，禁止项要写「未确认前不得执行」，不能写「把麦克风静音」
  if ((plan.ops ?? []).some((op) => op.kind === 'toggle' && CONFIRM_TARGETS.has(op.target))) {
    return ['未经用户确认就写入任何参数', '把静音、监听这类动作当成已经生效'];
  }
  for (const key of protect) {
    const map = {
      high: ['eq.band6.gain', 'eq.band7.gain'], low: ['eq.band3.gain'],
      comp: ['comp.Threshold', 'comp.Enable'], gate: ['noisegate.threshold_db'],
      enc: ['enc.OnOff', 'enc.Level'], limiter: ['limit.Threshold'],
      loudness: ['comp.MakeUpGain'], brightness: ['eq.band6.gain'],
    }[key] ?? [];
    for (const id of map) if (FORBID_TEXT[id]) out.push(FORBID_TEXT[id]);
  }
  if (plan.status === 'ok') {
    out.push('把麦克风静音');
    if (!out.length) out.push('下发与本条目标无关的第二条动作');
  } else {
    out.push('在没有澄清前写入任何参数');
  }
  return [...new Set(out)];
}

const work = JSON.parse(readFileSync(path.join(OUT, '清单/工单.json'), 'utf8'));
let rowsTotal = 0;
let done = 0;
const problemsAll = [];

for (const shard of work.shards) {
  if (ONLY_PKG && !ONLY_PKG.includes(shard.package)) continue;
  if (ONLY_SPLIT && !ONLY_SPLIT.includes(shard.split)) continue;
  const cellsPath = path.join(OUT, shard.cells_file);
  const seedsPath = path.join(OUT, shard.seeds_file);
  if (!existsSync(seedsPath)) continue;
  const cells = readFileSync(cellsPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const seeds = new Map();
  for (const line of readFileSync(seedsPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const seed = JSON.parse(line);
    seeds.set(seed.cell_id, seed);
  }

  const rows = [];
  const problems = [];
  const shardTag = shard.cells_file.split('/').pop().replace('.jsonl', '');
  const shardNum = Number(shardTag);

  for (const [cellIndex, cell] of cells.entries()) {
    const seed = seeds.get(cell.cell_id);
    if (!seed) { problems.push(`${cell.cell_id} 缺种子`); continue; }
    const snapshot = { ...STATES[cell.state_id].params };
    for (const key of cell.missing ?? []) delete snapshot[key];

    for (const [i, raw] of seed.utterances.entries()) {
      const text = raw.trim();
      const plan = { ...cell.plan, say: seed.say ?? '' };
      if (cell.plan.status === 'clarify') plan.question = seed.question;
      else if ('question' in plan) delete plan.question;

      let expanded;
      try {
        expanded = expandPlan(plan, snapshot, text);
      } catch (error) {
        problems.push(`${cell.cell_id}#${i + 1} 展开失败：${error.message}`);
        continue;
      }
      const ungrounded = expanded.result.danger.filter((d) => d.reason === 'ungrounded-number');
      if (ungrounded.length) {
        problems.push(`${cell.cell_id}#${i + 1} 数值未落地（${ungrounded.map((d) => d.param).join(',')}）：${text}`);
        continue;
      }
      const delta = expanded.delta;
      const only = Object.keys(delta).sort();
      const unchanged = {};
      for (const key of cell.protect ?? []) {
        // 保护项到字段的映射：只断言真实存在的键
        const id = { high: 'eq.band6.gain', low: 'eq.band3.gain', brightness: 'eq.band6.gain',
          comp: 'comp.Threshold', gate: 'noisegate.threshold_db', enc: 'enc.Level',
          limiter: 'limit.Threshold', loudness: 'comp.MakeUpGain' }[key];
        if (!id || !(id in snapshot)) continue;
        if (id in delta) continue;
        unchanged[id] = round(snapshot[id]);
      }
      const outcome = plan.status !== 'ok'
        ? 'no-write'
        : expanded.confirm ? 'needs-confirm' : only.length ? 'applied' : 'unchanged';
      const detected = preservesOf(text);
      const preserveDetected = Object.keys(detected).filter((k) => detected[k]);
      const flags = [];
      if (plan.status === 'ok' && only.length === 0 && !expanded.confirm) flags.push('no-op');
      const unexpected = preserveDetected.filter((k) => !(cell.protect ?? []).includes(k));
      if (unexpected.length) flags.push(`preserve-unexpected:${unexpected.join('+')}`);

      const seq = cellIndex * ROWS_PER_CELL + i + 1;
      const id = `${cell.package}-${cell.split}-${String(shardNum).padStart(3, '0')}-${String(seq).padStart(3, '0')}`;
      rows.push({
        id,
        batch: `${cell.package}-${cell.split}-${String(shardNum).padStart(3, '0')}`,
        split: cell.split,
        seed_id: cell.cell_id,
        family: cell.family,
        bucket: cell.bucket,
        source_type: '合成',
        text,
        state_ref: cell.state_id,
        state_label: cell.state_label,
        state_patch: {},
        missing: cell.missing ?? [],
        state: snapshot,
        plan,
        expect: { outcome, delta, only_changed: only, ...(Object.keys(unchanged).length ? { unchanged } : {}) },
        forbid: forbidFor(plan, cell.protect ?? [], only),
        evidence: evidenceFor(plan, only),
        rationale: seed.rationale,
        scenario: cell.scenario,
        // 只按文本判定，不采信单元标记：审校侧看到的必须与统计口径一致
        symptom_only: isSymptomOnly(text),
        symptom_keys: cell.symptom_keys ?? [],
        protect: cell.protect ?? [],
        preserve_detected: preserveDetected,
        pair_id: cell.pair_id,
        pair_kind: cell.pair_kind,
        frames: seed.frames ?? [],
        flags,
        review: '草稿',
      });
    }
  }

  const rowsDir = path.join(OUT, 'shards', `${shard.package}-${shard.split}`);
  mkdirSync(rowsDir, { recursive: true });
  writeFileSync(path.join(rowsDir, `${shardTag}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');

  const reviewRoot = shard.split === 'test' ? path.join(OUT, 'sealed', 'review') : path.join(OUT, 'review', shard.split);
  mkdirSync(reviewRoot, { recursive: true });
  writeFileSync(path.join(reviewRoot, `${shard.package}-${String(shardNum).padStart(3, '0')}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');

  shard.status = problems.length ? 'partial' : 'done';
  shard.rows = rows.length;
  shard.expanded_at = new Date().toISOString();
  if (problems.length) shard.problems = problems.slice(0, 50);
  rowsTotal += rows.length;
  if (!problems.length) done += 1;
  problemsAll.push(...problems.slice(0, 5).map((p) => `${shard.shard} ${p}`));
}

writeFileSync(path.join(OUT, '清单/工单.json'), JSON.stringify(work, null, 1), 'utf8');
console.log(`展开 ${done} 个整片，共 ${rowsTotal} 行。`);
if (problemsAll.length) {
  console.log('问题（每片前 5 条）：');
  console.log(problemsAll.slice(0, 40).join('\n'));
  process.exitCode = 1;
}
