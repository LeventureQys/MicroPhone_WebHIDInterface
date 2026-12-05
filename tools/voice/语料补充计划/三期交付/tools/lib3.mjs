/**
 * 三期工具层的公共路径与工具（`三期交付/tools/lib3.mjs`）。
 *
 * 与二期 `lib/repo.mjs` 分开，是因为三期要同时读**二期交付**与**三期交付**两个根。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 三期交付根 */
export const OUT = path.resolve(HERE, '..');
/** 二期交付根 */
export const PHASE2 = path.resolve(OUT, '..', '二期交付');
/** 一期交付根 */
export const PHASE1 = path.resolve(OUT, '..', '全量交付');
/** 仓库根（三期交付 → 语料补充计划 → voice → tools → 仓库根） */
export const REPO = path.resolve(OUT, '..', '..', '..', '..');

export const rel = (p) => path.relative(REPO, p).split(path.sep).join('/');

/** 归一化文本键：全角折半、去空白与标点、小写 */
export function textKey(text) {
  return String(text)
    .replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[\s，。！？、,.!?；;：:"'“”‘’（）()【】\[\]—…·]/g, '')
    .toLowerCase();
}

/** 确定性 PRNG（mulberry32） */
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
