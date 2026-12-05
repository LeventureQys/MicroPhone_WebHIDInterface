/**
 * 探针：把 L1 动作在「出厂」状态上展开成实际写入，供四期生成器选动作与写作口径参考。
 * 只读，不改任何数据。
 */
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../../../..');
const OUT3 = path.join(REPO, 'tools/voice/语料补充计划/全量交付');

const { planToCommand } = await import(pathToFileURL(path.join(REPO, 'tools/voice/contract/canonicalize.ts')).href);
const STATES = JSON.parse(readFileSync(path.join(OUT3, '清单/states.json'), 'utf8'));
const base = STATES['出厂'];

function run(plan, state = base, utterance = '') {
  const { say, ...rest } = plan;
  const bands = Array.from({ length: 7 }, (_, n) => state[`eq.band${n + 1}.gain`]);
  const res = planToCommand({ ...rest, say: say ?? 'X' }, { params: state, bands }, { turnId: 'probe', utterance });
  const writes = res.writes.map((w) => `${w.param}=${w.value}`);
  const bandWrites = res.bandWrites.map((w) => `eq.band${w.band}.${w.field}=${w.value}`);
  return {
    writes, bandWrites, tier: res.tier,
    danger: res.danger.map((d) => `${d.reason}:${d.param ?? ''}`),
    preview: res.preview,
  };
}

const TARGETS = ['brightness', 'warmth', 'lowEnd', 'muddiness', 'clarity', 'sibilance', 'harshness',
  'noiseFloor', 'compression', 'loudness', 'gate', 'limiter', 'rgbMode'];

console.log('=== tune 目标 × 方向 × 力度（出厂态）===');
for (const target of TARGETS) {
  for (const direction of ['more', 'less']) {
    for (const strength of ['slight', 'medium', 'strong']) {
      const plan = { v: 1, status: 'ok', ops: [{ kind: 'tune', target, direction, strength }], say: 'X', confidence: 1 };
      const r = run(plan);
      const changed = [...r.writes, ...r.bandWrites];
      console.log(`${target.padEnd(12)} ${direction.padEnd(4)} ${strength.padEnd(6)} | ${changed.join(', ') || '（无写入）'}${r.tier !== 'immediate' ? ' [' + r.tier + ']' : ''}`);
    }
  }
}

console.log('\n=== eq 段/字段 × 方向 × 力度（出厂态）===');
for (const band of [3, 4, 5, 6, 7]) {
  for (const field of ['gain', 'q', 'freq']) {
    for (const direction of ['more', 'less']) {
      const plan = { v: 1, status: 'ok', ops: [{ kind: 'eq', band, field, direction, strength: 'slight' }], say: 'X', confidence: 1 };
      const r = run(plan);
      console.log(`band${band} ${field} ${direction} | ${[...r.writes, ...r.bandWrites].join(', ') || '（无写入）'}`);
    }
  }
}

console.log('\n=== 各起点快照的关键字段 ===');
for (const [name, st] of Object.entries(STATES)) {
  console.log(name, JSON.stringify({
    encOnOff: st['enc.OnOff'], encLevel: st['enc.Level'],
    compEnable: st['comp.Enable'], compTh: st['comp.Threshold'],
    gateEnable: st['noisegate.Enable'], gateTh: st['noisegate.threshold_db'],
    limitEnable: st['limit.Enable'], drc3: st['drc3.Enable'],
    bands: [3, 4, 5, 6, 7].map((b) => st[`eq.band${b}.gain`]),
    freqs: [3, 4, 5, 6, 7].map((b) => st[`eq.band${b}.freq`]),
  }));
}
