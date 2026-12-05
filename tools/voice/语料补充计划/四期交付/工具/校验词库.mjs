/**
 * 四期词库校验器：SubAgent 交回 `工具/词库/<包>.json` 后先跑这个。
 *
 * 词库只放**语言**，不放动作、不放参数值。数值与动作由 `规划.mjs` 按契约决定，
 * 组句时再由 `组句.mjs` 把语言拼回去——所以这里只需要管"是不是人话、够不够多、有没有脏东西"。
 *
 * 用法：
 *   node --disable-warning=ExperimentalWarning "工具/校验词库.mjs" [A]
 */
import path from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LEXDIR = path.join(HERE, '词库');

export const PROTECT_KEYS = [
  'brightness', 'high', 'low', 'comp', 'gate', 'enc', 'limiter', 'loudness', 'onlyThis', 'undo',
];

/** 每包必须出现的症状键（组句器按这些键取句子；缺键会在展开阶段直接报错） */
export const SYMPTOM_KEYS = {
  A: ['clarity.more', 'clarity.less', 'noiseFloor.less', 'noiseFloor.more'],
  B: ['warmth.more', 'warmth.less', 'compression.more', 'compression.less', 'sibilance.less', 'loudness.more'],
  C: ['gate.more', 'gate.less', 'limiter.more', 'limiter.less', 'noiseFloor.less', 'object'],
  D: [
    'band3.gain.more', 'band3.gain.less', 'band4.gain.more', 'band4.gain.less',
    'band5.gain.more', 'band5.gain.less', 'band6.gain.more', 'band6.gain.less',
    'band7.gain.more', 'band7.gain.less', 'narrow', 'broad',
  ],
  E: ['clarity.more', 'warmth.more', 'warmth.less', 'brightness.more', 'brightness.less', 'lowEnd.more'],
  F: ['clarity.more', 'noiseFloor.less', 'warmth.more', 'compression.more', 'brightness.more'],
};

/** 每包必须出现的音色词（E 用；其余包只要给空对象） */
export const STYLE_WORDS = {
  A: [],
  B: [],
  C: [],
  D: [],
  E: ['御姐', '萝莉', '正太', '青叔', '磁性', '低沉', '沙哑', '清冷'],
  F: [],
};

const MIN = {
  scene: 36,
  timing: 18,
  cause: 30,
  protect: 6,
  say: 4,
  question: 18,
  rationale: 8,
  tone: 14,
  symptom: 18,
  style: 6,
};

const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/u;
const PARAM_ID = /(?:eq\.band[1-7]|comp\.|noisegate\.|limit\.|drc3\.|enc\.|rgb\.|mic\.)/i;
const ASCII_WORD = /[A-Za-z]{2,}/;

function len(s) {
  return [...String(s)].length;
}

function checkPhrase(text, where, problems, { min = 3, max = 46 } = {}) {
  if (typeof text !== 'string') return problems.push(`${where} 不是字符串`);
  const t = text.trim();
  if (t !== text) problems.push(`${where} 首尾有空白：${JSON.stringify(text)}`);
  if (len(t) < min) problems.push(`${where} 太短（${len(t)}）：${t}`);
  if (len(t) > max) problems.push(`${where} 太长（${len(t)}）：${t}`);
  if (!/[\u4e00-\u9fff]/.test(t)) problems.push(`${where} 没有中文：${t}`);
  if (EMOJI.test(t)) problems.push(`${where} 含 emoji：${t}`);
  if (PARAM_ID.test(t)) problems.push(`${where} 含参数 ID：${t}`);
  if (ASCII_WORD.test(t)) problems.push(`${where} 含英文单词：${t}`);
  if (/\{|\}|\[|\]|（\d）|\(\d\)/.test(t)) problems.push(`${where} 含花括号/编号：${t}`);
  if (/[，。；]$/.test(t)) problems.push(`${where} 以标点结尾（组句器自己加标点）：${t}`);
}

function checkList(list, where, problems, { min = 10, minLen = 3, maxLen = 46 } = {}) {
  if (!Array.isArray(list)) return problems.push(`${where} 不是数组`);
  if (list.length < min) problems.push(`${where} 只有 ${list.length} 条，至少要 ${min}`);
  const seen = new Set();
  for (const [i, item] of list.entries()) {
    checkPhrase(item, `${where}[${i}]`, problems, { min: minLen, max: maxLen });
    if (typeof item === 'string') {
      const key = item.trim();
      if (seen.has(key)) problems.push(`${where}[${i}] 重复：${key}`);
      seen.add(key);
    }
  }
}

export function validateLexicon(lex) {
  const problems = [];
  if (!lex || typeof lex !== 'object' || Array.isArray(lex)) return ['词库不是对象'];
  const pkg = lex.package;
  if (!Object.hasOwn(SYMPTOM_KEYS, pkg)) return [`package 非法：${JSON.stringify(pkg)}`];

  checkList(lex.scene, 'scene', problems, { min: MIN.scene, minLen: 3, maxLen: 30 });
  checkList(lex.timing, 'timing', problems, { min: MIN.timing, minLen: 2, maxLen: 16 });
  checkList(lex.cause, 'cause', problems, { min: MIN.cause, minLen: 3, maxLen: 26 });
  checkList(lex.question, 'question', problems, { min: MIN.question, minLen: 6, maxLen: 20 });
  checkList(lex.rationale, 'rationale', problems, { min: MIN.rationale, minLen: 10, maxLen: 80 });
  checkList(lex.tone, 'tone', problems, { min: MIN.tone, minLen: 1, maxLen: 10 });

  if (!lex.symptom || typeof lex.symptom !== 'object') {
    problems.push('缺 symptom 对象');
  } else {
    for (const key of SYMPTOM_KEYS[pkg]) {
      if (!Array.isArray(lex.symptom[key])) problems.push(`symptom 缺键 ${key}`);
      else checkList(lex.symptom[key], `symptom.${key}`, problems, { min: MIN.symptom, minLen: 4, maxLen: 40 });
    }
    for (const key of Object.keys(lex.symptom)) {
      if (!SYMPTOM_KEYS[pkg].includes(key)) problems.push(`symptom 多出未登记的键 ${key}（组句器不会用到）`);
    }
  }

  if (!lex.protect || typeof lex.protect !== 'object') {
    problems.push('缺 protect 对象');
  } else {
    for (const key of PROTECT_KEYS) {
      if (!Array.isArray(lex.protect[key])) problems.push(`protect 缺键 ${key}`);
      else checkList(lex.protect[key], `protect.${key}`, problems, { min: MIN.protect, minLen: 3, maxLen: 22 });
    }
    for (const key of Object.keys(lex.protect)) {
      if (!PROTECT_KEYS.includes(key)) problems.push(`protect 多出未登记的键 ${key}`);
    }
  }

  if (!lex.say || typeof lex.say !== 'object') {
    problems.push('缺 say 对象');
  } else {
    for (const key of SYMPTOM_KEYS[pkg]) {
      if (!Array.isArray(lex.say[key])) problems.push(`say 缺键 ${key}`);
      else checkList(lex.say[key], `say.${key}`, problems, { min: MIN.say, minLen: 4, maxLen: 24 });
    }
    for (const key of Object.keys(lex.say)) {
      if (!SYMPTOM_KEYS[pkg].includes(key)) problems.push(`say 多出未登记的键 ${key}`);
    }
  }

  if (STYLE_WORDS[pkg].length) {
    if (!lex.style || typeof lex.style !== 'object') problems.push('缺 style 对象');
    else {
      for (const word of STYLE_WORDS[pkg]) {
        if (!Array.isArray(lex.style[word])) problems.push(`style 缺键 ${word}`);
        else checkList(lex.style[word], `style.${word}`, problems, { min: MIN.style, minLen: 5, maxLen: 40 });
      }
    }
  }

  if (lex.unsupported !== undefined) {
    if (!Array.isArray(lex.unsupported)) problems.push('unsupported 不是数组');
    else {
      for (const [i, item] of lex.unsupported.entries()) {
        if (!item || typeof item !== 'object') { problems.push(`unsupported[${i}] 不是对象`); continue; }
        checkPhrase(item.text, `unsupported[${i}].text`, problems, { min: 6, maxLen: 40 });
        checkPhrase(item.say, `unsupported[${i}].say`, problems, { min: 4, maxLen: 26 });
      }
    }
  }
  return problems;
}

// ---------------------------------------------------------------- CLI
const only = process.argv[2];
const pkgs = only ? [only] : Object.keys(SYMPTOM_KEYS);
let bad = 0;
for (const pkg of pkgs) {
  const file = path.join(LEXDIR, `${pkg}.json`);
  if (!existsSync(file)) { console.log(`${pkg}: 缺文件 ${file}`); bad += 1; continue; }
  let lex;
  try {
    lex = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    console.log(`${pkg}: JSON 解析失败 —— ${error.message}`); bad += 1; continue;
  }
  if (lex.package !== pkg) { console.log(`${pkg}: package 字段是 ${JSON.stringify(lex.package)}`); bad += 1; }
  const problems = validateLexicon(lex);
  if (problems.length === 0) {
    const count = (o) => Object.values(o ?? {}).reduce((n, v) => n + (Array.isArray(v) ? v.length : 0), 0);
    const total = lex.scene.length + lex.timing.length + lex.cause.length
      + count(lex.symptom) + count(lex.protect) + count(lex.say)
      + lex.question.length + lex.rationale.length + lex.tone.length + count(lex.style);
    console.log(`${pkg}: 通过 —— 共 ${total} 条短语`);
  } else {
    bad += 1;
    console.log(`${pkg}: ${problems.length} 个问题`);
    for (const p of problems.slice(0, 40)) console.log(`  - ${p}`);
    if (problems.length > 40) console.log(`  …还有 ${problems.length - 40} 条`);
  }
}
process.exitCode = bad ? 1 : 0;
