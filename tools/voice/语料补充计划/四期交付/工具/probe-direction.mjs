/**
 * 探针 2：模块类 tune 目标在不同初态上的净变化方向。
 *
 * 为什么要单独探：`noiseFloor` / `compression` / `gate` / `limiter` / `loudness` 的规则层
 * 用的是**绝对** `paramSet`（不是相对增量），所以同一条 `tune` 在不同初态上可能是**反向**的。
 * 四期要按初态给答案，必须先把这张表量出来。
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { STATES, expandPlan } = await import(pathToFileURL(path.join(HERE, '契约.mjs')).href);

const SIG = {
  noiseFloor: ['enc.OnOff', 'enc.Level'],
  compression: ['comp.Enable', 'comp.Threshold', 'comp.Rate'],
  gate: ['noisegate.Enable', 'noisegate.threshold_db'],
  limiter: ['limit.Enable', 'limit.Threshold'],
  loudness: ['comp.MakeUpGain'],
};

const ids = ['S01', 'S02', 'S03', 'S04', 'S05', 'S06', 'S07', 'S08', 'S09', 'S10', 'S11', 'S12', 'S13', 'S24'];
for (const target of Object.keys(SIG)) {
  console.log(`\n### ${target}`);
  for (const direction of ['less', 'more']) {
    for (const strength of ['slight', 'medium', 'strong']) {
      const plan = { v: 1, status: 'ok', ops: [{ kind: 'tune', target, direction, strength }], say: '', confidence: 1 };
      const cells = [];
      for (const id of ids) {
        const params = { ...STATES[id].params };
        const r = expandPlan(plan, params, '');
        const parts = SIG[target]
          .filter((k) => k in r.delta)
          .map((k) => `${k.split('.').pop()}=${params[k]}→${Number((params[k] + r.delta[k]).toFixed(4))}`);
        cells.push(`${id}:${parts.length ? parts.join(',') : '∅'}${r.confirm ? '[confirm]' : ''}`);
      }
      console.log(`${direction.padEnd(4)} ${strength.padEnd(6)} | ${cells.join(' | ')}`);
    }
  }
}

// 双目标组合是否互不干扰
console.log('\n### 组合：clarity.more + noiseFloor.less');
for (const id of ids.slice(0, 6)) {
  const params = { ...STATES[id].params };
  const plan = {
    v: 1, status: 'ok', confidence: 1, say: '',
    ops: [
      { kind: 'tune', target: 'clarity', direction: 'more', strength: 'medium' },
      { kind: 'tune', target: 'noiseFloor', direction: 'less', strength: 'medium' },
    ],
  };
  const r = expandPlan(plan, params, '');
  console.log(id, JSON.stringify(r.delta));
}

// toggle 的实际写入
console.log('\n### toggle 目标');
for (const target of ['noiseFloor', 'gate', 'limiter', 'compression', 'rgbMode', 'mute', 'monitor', 'multiband', 'signalMute']) {
  for (const on of [true, false]) {
    const params = { ...STATES['S01'].params };
    const plan = { v: 1, status: 'ok', ops: [{ kind: 'toggle', target, on }], say: '', confidence: 1 };
    const r = expandPlan(plan, params, '');
    console.log(`${target.padEnd(10)} ${String(on).padEnd(5)} | ${JSON.stringify(r.delta)}${r.confirm ? ' [confirm]' : ''}`);
  }
}

// 场景 / 音色 / 配方 的写入规模
console.log('\n### scene / tone / recipe 写入字段数');
const { TARGETS } = await import(pathToFileURL(path.join(HERE, '契约.mjs')).href);
for (const [kind, values] of [
  ['scene', TARGETS.scenes],
  ['tone', TARGETS.tones],
  ['recipe', TARGETS.recipes],
]) {
  for (const value of values) {
    const params = { ...STATES['S01'].params };
    const op = kind === 'scene' ? { kind: 'scene', scene: value }
      : kind === 'tone' ? { kind: 'tone', tone: value } : { kind: 'recipe', recipe: value };
    const plan = { v: 1, status: 'ok', ops: [op], say: '', confidence: 1 };
    const r = expandPlan(plan, params, '');
    console.log(`${kind.padEnd(6)} ${value.padEnd(14)} | ${Object.keys(r.delta).length} 项 | ${Object.keys(r.delta).slice(0, 8).join(',')}`);
  }
}
