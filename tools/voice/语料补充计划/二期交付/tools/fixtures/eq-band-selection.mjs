/**
 * 二期 · EQ 组与选段行为的验证夹具（任务书 §3B「复查当前按 centerHz 选段的函数」）。
 *
 *   node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
 *        --import ./tools/voice/register-loader.mjs "…/二期交付/tools/fixtures/eq-band-selection.mjs"
 *
 * 只读：不改生产代码。结论进 audit/contract-gaps.md 的 CG-6 / CG-7。
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../../../../..');

const { planToCommand } = await import(
  pathToFileURL(path.join(REPO, 'tools/voice/contract/canonicalize.ts')).href
);
const rules = await import(pathToFileURL(path.join(REPO, 'tools/voice/contract/rules.ts')).href);

const base = {
  'eq.band1.type': 4, 'eq.band1.freq': 50, 'eq.band1.gain': 0, 'eq.band1.q': 0.7,
  'eq.band2.type': 3, 'eq.band2.freq': 20000, 'eq.band2.gain': 0, 'eq.band2.q': 0.7,
  'eq.band3.type': 0, 'eq.band3.freq': 63, 'eq.band3.gain': -3.5, 'eq.band3.q': 0.7,
  'eq.band4.type': 0, 'eq.band4.freq': 250, 'eq.band4.gain': 0, 'eq.band4.q': 0.7,
  'eq.band5.type': 0, 'eq.band5.freq': 1000, 'eq.band5.gain': 0, 'eq.band5.q': 0.7,
  'eq.band6.type': 0, 'eq.band6.freq': 4000, 'eq.band6.gain': 0, 'eq.band6.q': 0.7,
  'eq.band7.type': 0, 'eq.band7.freq': 12500, 'eq.band7.gain': 0, 'eq.band7.q': 0.7,
  'enc.OnOff': 0, 'enc.Level': 0,
};

const plan = {
  v: 1, status: 'ok',
  ops: [{ kind: 'eq', centerHz: 3200, direction: 'less', strength: 'slight', field: 'gain' }],
  say: '三千二那里削一点', confidence: 1,
};
const text = '3.2 k 附近削一点';

function run(state, label) {
  const bands = Array.from({ length: 7 }, (_, n) => state[`eq.band${n + 1}.gain`]);
  const r = planToCommand(plan, { params: state, bands }, { turnId: label, utterance: text });
  return {
    label,
    selected: r.bandWrites.map((w) => `eq.band${w.band}.${w.field}`),
    preview: r.preview,
  };
}

// 状态 B：把第 5 段挪到 3200 Hz、第 6 段挪到 6000 Hz —— 正确"按用户当前曲线"应选第 5 段
const swapped = { ...base, 'eq.band5.freq': 3200, 'eq.band6.freq': 6000 };

const out = {
  v: 1,
  bandForCenterHz: {
    '3200Hz（静态表）': rules.bandForCenterHz(3200),
    '3200Hz 时的最近段': rules.nearestBandOf(3200),
    centerHzOfBand6: rules.centerHzOfBand(6),
    centerHzOfBand5: rules.centerHzOfBand(5),
  },
  cases: [
    run(base, 'A 默认曲线（band5=1000, band6=4000）'),
    run(swapped, 'B 自定义曲线（band5=3200, band6=6000，用户实际想要的是第 5 段）'),
  ],
  conclusion: null,
};
const a = out.cases[0].selected.join(',');
const b = out.cases[1].selected.join(',');
out.conclusion = a === b
  ? '同一句在两个不同曲线状态下选中同一段：选段只看静态 BANDS 表，看不见用户自定义后的频点。'
  : '两个状态选了不同的段：选段会看当前状态。';

console.log(JSON.stringify(out, null, 1));
