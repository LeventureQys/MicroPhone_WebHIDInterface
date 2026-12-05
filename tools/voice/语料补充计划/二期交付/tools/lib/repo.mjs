/**
 * 二期生成器的公共入口：定位仓库根，动态 import 生产代码里的 TS 契约。
 *
 * 为什么不在生成器里 `import '../../contract/x.ts'`：二期交付目录在中文化路径下，
 * 相对路径会以「脚本自身目录」为基准解析，深层目录里很容易写错。统一走 REPO 绝对路径，
 * 一处写错就全错，便于排查。
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 二期交付根（本文件在 <二期交付>/tools/lib/） */
export const OUT = path.resolve(HERE, '..', '..');
/** 仓库根（二期交付 → 语料补充计划 → voice → tools → 仓库根） */
export const REPO = path.resolve(OUT, '..', '..', '..', '..');
export const VOICE = path.join(REPO, 'tools/voice');
export const PHASE1 = path.join(VOICE, '语料补充计划/全量交付');

export const rel = (p) => path.relative(REPO, p).split(path.sep).join('/');

async function load(relPath) {
  return import(pathToFileURL(path.join(REPO, relPath)).href);
}

const cache = new Map();
export async function ts(relPath) {
  if (!cache.has(relPath)) cache.set(relPath, await load(relPath));
  return cache.get(relPath);
}

export async function contract() {
  const canonicalize = await ts('tools/voice/contract/canonicalize.ts');
  const eqTypes = await ts('src/renderer/src/eq/types.ts');
  const curve = await ts('src/renderer/src/eq/curve.ts');
  const rules = await ts('tools/voice/contract/rules.ts');
  const targets = await ts('tools/voice/contract/targets.ts');
  return { planToCommand: canonicalize.planToCommand, canonicalize, bandHasGain: eqTypes.bandHasGain,
    curve, rules, targets };
}

/**
 * 执行器的标准评估：与 `全量交付/工具/复核全量.mjs` 同一段代码路径。
 * 返回 `{ outcome, delta, changed, writes, bandWrites, danger, tier, preview, say, undo }`。
 */
export async function evaluate({ id, text, state, plan }) {
  const { planToCommand, bandHasGain } = await contract();
  const bands = Array.from({ length: 7 }, (_, n) => state[`eq.band${n + 1}.gain`] ?? 0);
  const result = planToCommand(plan, { params: state, bands }, { turnId: id, utterance: text });
  const changes = new Map(result.writes.map((w) => [w.param, w.value]));
  for (const w of result.bandWrites) changes.set(`eq.band${w.band}.${w.field}`, w.value);
  for (let band = 1; band <= 7; band += 1) {
    const key = `eq.band${band}`;
    if (!bandHasGain(changes.get(`${key}.type`) ?? state[`${key}.type`])) changes.set(`${key}.gain`, 0);
  }
  if (result.tier === 'confirm') changes.clear();
  for (const [key, value] of changes) if (state[key] === value) changes.delete(key);
  const round = (n) => Number(n.toFixed(7));
  const delta = Object.fromEntries(
    [...changes].map(([k, v]) => [k, round(v - (state[k] ?? 0))]).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  const changed = Object.keys(delta);
  const outcome = plan.status !== 'ok'
    ? 'no-write'
    : result.tier === 'confirm'
      ? 'needs-confirm'
      : changed.length === 0
        ? 'unchanged'
        : 'applied';
  return {
    outcome, delta, changed,
    writes: result.writes, bandWrites: result.bandWrites,
    danger: result.danger, tier: result.tier, preview: result.preview,
    say: result.say, undo: result.undo,
  };
}

/** 字段首段 → 模块组（eq 的 7 段共用一个组，与 audit_baseline.py 同口径） */
export function groupOf(param) {
  if (param.startsWith('eq.band')) return 'eq';
  return param.split('.', 1)[0];
}

export function groupsOf(delta) {
  return [...new Set(Object.keys(delta).filter((k) => delta[k]).map(groupOf))].sort();
}

/** 确定性 PRNG（mulberry32）：同一 seed 在任何机器上出同一串 */
export function rngFrom(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function makePicker(seed) {
  const rand = rngFrom(seed);
  const pick = (list) => list[Math.floor(rand() * list.length) % list.length];
  const pickN = (list, n) => {
    const pool = [...list];
    const out = [];
    while (out.length < n && pool.length > 0) out.push(pool.splice(Math.floor(rand() * pool.length), 1)[0]);
    return out;
  };
  const chance = (p) => rand() < p;
  return { rand, pick, pickN, chance };
}

/** 文本去重键：去掉空白与标点、全角折半，用于"同一种说法"判重 */
export function textKey(text) {
  return text
    .replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[\s，。！？、,.!?；;：:"'“”‘’（）()【】\[\]—…·]/g, '')
    .toLowerCase();
}

/** 字符 n-gram（中文按字切） */
export function ngrams(text, n = 3) {
  const chars = [...textKey(text)];
  const out = new Set();
  for (let i = 0; i + n <= chars.length; i += 1) out.add(chars.slice(i, i + n).join(''));
  return out;
}

export function jaccard(a, b) {
  let inter = 0;
  for (const item of a) if (b.has(item)) inter += 1;
  return inter / (a.size + b.size - inter || 1);
}
