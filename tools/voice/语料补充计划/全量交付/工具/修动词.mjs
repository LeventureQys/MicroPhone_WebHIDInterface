/**
 * 机械修复：把「接地失败」的口令修到能被 `numberGrounded` 认出来，并逐条记账。
 *
 * 只做四类**保守**替换，且只在原句确实接地失败时动手：
 *   降 N / 调低 N  → 降低 N
 *   提 N / 调高 N  → 提高 N
 *   <方向词>了 N  → <方向词> N
 *   <方向词>到 N  → <方向词> N（仅当该句已因接地失败时）
 *
 * 每处改动写入 `清单/机械修复.jsonl`，供验收报告统计。
 */
import path from 'node:path';
import { readFileSync, writeFileSync, existsSync, appendFileSync, readdirSync, mkdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..');
const REPO = path.resolve(OUT, '../../../..');

const { planToCommand } = await import(
  pathToFileURL(path.join(REPO, 'tools/voice/contract/canonicalize.ts')).href
);
const STATES = JSON.parse(readFileSync(path.join(OUT, '清单/states.json'), 'utf8'));

const RULES = [
  [/(?<!降低|下调|减少|削减)(?:降|调低)\s*(?=\d)/g, '降低 '],
  [/(?<!提高|上调|增加|提升)(?:提|调高)\s*(?=\d)/g, '提高 '],
  [/(降低|提高|减少|增加|提升|上调|下调|削减|加|减)(?:了|到)\s*(?=\d)/g, '$1 '],
];

function needsGrounding(plan, state, text) {
  const bands = Array.from({ length: 7 }, (_, n) => state[`eq.band${n + 1}.gain`]);
  try {
    const result = planToCommand(plan, { params: state, bands }, { turnId: 'repair', utterance: text });
    return result.danger.some((d) => d.reason === 'ungrounded-number');
  } catch {
    return false;
  }
}

function repairText(plan, state, text) {
  if (!needsGrounding(plan, state, text)) return null;
  let out = text;
  for (const [re, to] of RULES) out = out.replace(re, to);
  if (out === text) return null;
  if (needsGrounding(plan, state, out)) return null;
  return out;
}

const seedsRoot = path.join(OUT, 'seeds');
if (!existsSync(seedsRoot)) { console.log('没有 seeds 目录'); process.exit(0); }
const logPath = path.join(OUT, '清单/机械修复.jsonl');
mkdirSync(path.dirname(logPath), { recursive: true });
writeFileSync(logPath, '', 'utf8');

let changed = 0;
let shards = 0;
for (const dirName of readdirSync(seedsRoot)) {
  const dir = path.join(seedsRoot, dirName);
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
  for (const file of files) {
    const cellsPath = path.join(OUT, 'cells', dirName, file);
    if (!existsSync(cellsPath)) continue;
    const cells = new Map();
    for (const line of readFileSync(cellsPath, 'utf8').split('\n')) {
      if (line.trim()) { const c = JSON.parse(line); cells.set(c.cell_id, c); }
    }
    const seedsPath = path.join(dir, file);
    const lines = readFileSync(seedsPath, 'utf8').split('\n').filter((l) => l.trim());
    let touched = 0;
    const out = lines.map((line) => {
      const seed = JSON.parse(line);
      const cell = cells.get(seed.cell_id);
      if (!cell) return line;
      const state = { ...STATES[cell.state_ref], ...(cell.state_patch ?? {}) };
      for (const key of cell.missing ?? []) delete state[key];
      const utterances = seed.utterances.map((text) => {
        const fixed = repairText(cell.plan, state, text);
        if (!fixed) return text;
        touched += 1;
        appendFileSync(logPath, JSON.stringify({
          shard: `${dirName}/${file}`, cell_id: seed.cell_id, before: text, after: fixed,
        }) + '\n', 'utf8');
        return fixed;
      });
      seed.utterances = utterances;
      return JSON.stringify(seed);
    });
    if (touched) {
      writeFileSync(seedsPath, out.join('\n') + '\n', 'utf8');
      changed += touched;
      shards += 1;
      console.log(`${dirName}/${file}: 修复 ${touched} 条`);
    }
  }
}
console.log(`共修复 ${changed} 条口令，涉及 ${shards} 个分片；明细见 清单/机械修复.jsonl`);
