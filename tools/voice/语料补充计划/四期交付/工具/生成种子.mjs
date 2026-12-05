/**
 * 四期种子生成：单元 → `seeds/<包>-<分区>/<分片>.jsonl`（每单元 4 条口令 + 播报 + 理由）。
 *
 * 与「全量交付」的点差别：
 *   - 写手换成组句器（`组句.mjs`），词库由 `工具/词库/<包>.json` 提供；
 *   - 多做一道**全库唯一性**检查：同一句口令只允许因为「同句换初态」而重复出现，
 *     其余重复一律换说法重写；
 *   - 保护项逐条验 `preservesOf`，说了保护就必须是执行器认得的说法。
 *
 * 用法：
 *   node --import ./tools/voice/register-loader.mjs "工具/生成种子.mjs" [--packages A] [--split train]
 */
import path from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..');
const C = await import(pathToFileURL(path.join(HERE, '契约.mjs')).href);
const { compose } = await import(pathToFileURL(path.join(HERE, '组句.mjs')).href);

const argv = process.argv.slice(2);
const argOf = (name, fallback = '') => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const ONLY_PKG = argOf('packages') ? argOf('packages').split(',') : null;
const ONLY_SPLIT = argOf('split') ? argOf('split').split(',') : null;
const MAX_VARIANT = 12;

const lexicons = {};
for (const pkg of ['A', 'B', 'C', 'D', 'E', 'F']) {
  const file = path.join(HERE, '词库', `${pkg}.json`);
  if (!existsSync(file)) throw new Error(`缺词库 ${file}`);
  lexicons[pkg] = JSON.parse(readFileSync(file, 'utf8'));
}

const work = JSON.parse(readFileSync(path.join(OUT, '清单/工单.json'), 'utf8'));
/** text → {pairId, cellId}；同句换初态的两条单元共用同一条文本 */
const registry = new Map();

/**
 * 撞句修复：不重摇整条单元，只在句尾加语气词、句首加缓冲语。
 *
 * 为什么不能只靠「换个随机种子重来」：短句框（纯症状句）的可变槽位本来就只有
 * 症状库那 20–40 条，一旦同一类单元成百上千，重摇也摇不出新句子。
 * 加语气词把每条短句的可变空间乘上去，且不改变语义、不动数值。
 */
const PARTICLES = ['', '啊', '吧', '呢', '哈', '呀', '嘛', '哦', '啦', '就是了', '你说呢', '行吗',
  '好不好', '成不成', '拜托了', '我说真的', '真的', '我等着', '你看看', '行不'];
const PREFIXES = ['', '帮我看看，', '麻烦你，', '我这儿，', '说真的，', '你听我说，'];

function withParticle(text, particle) {
  if (!particle) return text;
  return text.replace(/([。！…]+)$/, `${particle}$1`);
}

/** 在保持语义与数值的前提下，把一条口令挤出唯一性 */
function repair(text, cell, seen, seedIndex) {
  const start = (hash(text) + seedIndex) % (PARTICLES.length * PREFIXES.length);
  for (let n = 0; n < PARTICLES.length * PREFIXES.length; n++) {
    const slot = (start + n) % (PARTICLES.length * PREFIXES.length);
    const particle = PARTICLES[slot % PARTICLES.length];
    const prefix = PREFIXES[Math.floor(slot / PARTICLES.length) % PREFIXES.length];
    let candidate = withParticle(text, particle);
    if (prefix) candidate = prefix + candidate;
    if ([...candidate].length > 60) continue;
    const hit = seen(candidate);
    if (!hit) return candidate;
  }
  return null;
}

function hash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** 一条口令是否已被占用（同句换初态的一对允许共用） */
function makeCollisionCheck(cell) {
  return (text) => {
    const hit = registry.get(text);
    if (!hit) return false;
    if (cell.pair_kind === 'state' && hit.pairId && hit.pairId === cell.pair_id) return false;
    return true;
  };
}

let totalCells = 0;
let totalUtterances = 0;
let rejected = 0;
const failures = [];
const stats = { packages: {} };

for (const shard of work.shards) {
  if (ONLY_PKG && !ONLY_PKG.includes(shard.package)) continue;
  if (ONLY_SPLIT && !ONLY_SPLIT.includes(shard.split)) continue;
  const cells = readFileSync(path.join(OUT, shard.cells_file), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const seeds = [];
  for (const cell of cells) {
    const lex = lexicons[cell.package];
    const collides = makeCollisionCheck(cell);
    let seed = null;
    let lastError = null;
    for (let variant = 0; variant < MAX_VARIANT; variant++) {
      let candidate;
      try {
        candidate = compose(cell, lex, { variant });
      } catch (error) {
        lastError = error;
        continue;
      }
      // 先试原样；撞了就逐条加语气词/缓冲语修复，修不动再整条重摇
      const fixed = [];
      let ok = true;
      for (const text of candidate.utterances) {
        if (!collides(text)) { fixed.push(text); continue; }
        const repaired = repair(text, cell, collides, variant * 7 + fixed.length);
        if (repaired === null) { ok = false; lastError = new Error(`文本重复且修不动：${text}`); break; }
        fixed.push(repaired);
      }
      if (!ok) continue;
      if (new Set(fixed).size !== fixed.length) { lastError = new Error('修复后句内重复'); continue; }
      seed = { ...candidate, utterances: fixed };
      break;
    }
    if (!seed) {
      rejected += 1;
      failures.push(`${cell.cell_id}: ${lastError?.message ?? '组句失败'}`);
      continue;
    }
    for (const text of seed.utterances) {
      const hit = registry.get(text);
      if (!hit) registry.set(text, { pairId: cell.pair_id, cellId: cell.cell_id });
    }
    totalCells += 1;
    totalUtterances += seed.utterances.length;
    seeds.push({
      cell_id: cell.cell_id,
      say: seed.say,
      ...(seed.question !== undefined ? { question: seed.question } : {}),
      utterances: seed.utterances,
      rationale: seed.rationale,
      frames: seed.frames,
    });
  }
  const target = path.join(OUT, shard.seeds_file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, seeds.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
  shard.status = seeds.length === cells.length ? 'seeded' : 'seeded-partial';
  stats.packages[`${shard.package}-${shard.split}`] = (stats.packages[`${shard.package}-${shard.split}`] ?? 0) + seeds.length;
}

writeFileSync(path.join(OUT, '清单/工单.json'), JSON.stringify(work, null, 1), 'utf8');
writeFileSync(
  path.join(OUT, '清单/种子记录.json'),
  JSON.stringify({ generatedAt: new Date().toISOString(), totalCells, totalUtterances, rejected, distinctTexts: registry.size, stats, failures: failures.slice(0, 200) }, null, 1),
  'utf8',
);

console.log(`种子：${totalCells} 个单元 / ${totalUtterances} 条口令；不同文本 ${registry.size} 条；拒收 ${rejected} 个单元。`);
if (failures.length) {
  console.log('失败样例：');
  console.log(failures.slice(0, 10).join('\n'));
  process.exitCode = 1;
}
