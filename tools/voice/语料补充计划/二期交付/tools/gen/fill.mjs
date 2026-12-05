/**
 * 族 → 行数：把一族填到指定行数，并保证行数精确。
 *
 * 为什么不是"给个种子数就完事"：一族的变体数取决于槽位空间与实际去重结果，
 * 有的组合只能派生 2 条口令。这里按"缺多少补多少"迭代加种子，直到凑够行数，
 * 最后从尾部剪掉多余变体——**绝不为凑数复制同一句**。
 */
import { makeAtoms } from './common.mjs';

const SPLIT_TAG = { train: 0, dev: 7919, test: 104729 };

export function fillFamily({ family, rows, split, seenTexts, globalTexts }) {
  if (rows <= 0) return [];
  let count = Math.max(1, Math.ceil(rows / 4));
  let best = null;
  let bestProduced = 0;
  const combos = Object.values(family.slots).reduce((n, list) => n * list.length, 1);
  for (let attempt = 0; attempt < 60; attempt += 1) {
    // 每轮都用**副本**：`makeAtoms` 会把生成过的原话写进去，若直接用共享集合，
    // 下一次重试就会把自己上一轮的产物当成"已被占用"而拒绝，产量反而不升。
    const localSeen = new Set(seenTexts);
    const localGlobal = globalTexts ? new Set(globalTexts) : null;
    const atoms = makeAtoms({
      familyId: `${family.id}-${split}`,
      familyName: family.name,
      count,
      slots: family.slots,
      render: (sel, p) => family.render(sel, p),
      seed: (family.seed ^ SPLIT_TAG[split]) >>> 0,
      seenTexts: localSeen,
      strict: false,
      globalTexts: localGlobal,
    });
    const produced = atoms.reduce((n, atom) => n + atom.variants.length, 0);
    const commit = () => {
      for (const key of localSeen) seenTexts.add(key);
      if (localGlobal && globalTexts) for (const key of localGlobal) globalTexts.add(key);
    };
    if (produced > bestProduced) {
      best = { atoms, commit };
      bestProduced = produced;
    }
    if (produced >= rows) {
      commit();
      return trimTo(atoms, rows);
    }
    if (atoms.length >= combos) break;
    count += Math.max(1, Math.ceil((rows - produced) / 3));
  }
  if (best && bestProduced >= rows) {
    best.commit();
    return trimTo(best.atoms, rows);
  }
  throw new Error(`[${family.id}/${split}] 槽位空间只够 ${bestProduced} 行，要求 ${rows} 行（combos=${combos}）`);
}

/** 从尾部剪掉多余变体，再整原子裁剪，保证行数精确 */
function trimTo(atoms, rows) {
  let total = atoms.reduce((n, atom) => n + atom.variants.length, 0);
  const out = atoms.map((atom) => ({ ...atom, variants: [...atom.variants] }));
  while (total > rows && out.length > 0) {
    const last = out[out.length - 1];
    if (last.variants.length > 1) {
      last.variants.pop();
      total -= 1;
    } else {
      out.pop();
      total -= 1;
    }
  }
  return out;
}

/** 一个包的 train/dev/test 三档：0.1 缩放，且各自独立的文本去重集合 */
export function buildFamilies(families, split, seenTexts, globalTexts) {
  const scale = split === 'train' ? 1 : 0.1;
  const atoms = [];
  for (const family of families) {
    atoms.push(...fillFamily({ family, rows: Math.round(family.rows * scale), split, seenTexts, globalTexts }));
  }
  return atoms;
}
