/**
 * 从执行器导出每个语义维度的动作表：一次 tune 在给定初态上实际写哪些字段、写多少。
 *
 * 为什么不用手抄 kb.ts：档位成品值、单轮上限（TURN_CAPS）与夹紧都在执行器里，
 * 手抄一遍就等于第二份真值。这里只问执行器要结果。
 *
 * 用法（cwd = 仓库根）：
 *   node --no-warnings --import ./tools/voice/register-loader.mjs \
 *     tools/voice/语料补充计划/四期方向修复/工具/导出动作.mjs < 请求.json > 动作.json
 * 请求：[{state, requests:[{target,direction,strength}]}]，只取第一条 state。
 */
import {createInterface} from 'node:readline';
import {planToCommand} from '../../../contract/canonicalize.ts';
import {bandHasGain} from '../../../../../src/renderer/src/eq/types.ts';

const ENABLES = {enc: 'enc.OnOff', comp: 'comp.Enable', limiter: 'limit.Enable', gate: 'noisegate.Enable'};

function run(ops, state) {
  const plan = {v: 1, status: 'ok', ops, say: '', confidence: 1};
  const bands = Array.from({length: 7}, (_, i) => state[`eq.band${i + 1}.gain`]);
  const result = planToCommand(plan, {params: state, bands}, {utterance: '', turnId: 'export', confirmed: false});
  const after = {...state};
  if (result.tier !== 'confirm') {
    for (const {param, value} of result.writes) after[param] = value;
    for (const {band, field, value} of result.bandWrites) after[`eq.band${band}.${field}`] = value;
    for (let n = 1; n <= 7; n++) if (!bandHasGain(after[`eq.band${n}.type`])) after[`eq.band${n}.gain`] = 0;
  }
  const delta = {};
  for (const [key, value] of Object.entries(after)) if (value !== state[key]) delta[key] = Number((value - state[key]).toFixed(4));
  return {delta, after, tier: result.tier, danger: result.danger, writes: result.writes, bandWrites: result.bandWrites};
}

for await (const line of createInterface({input: process.stdin, crlfDelay: Infinity})) {
  const {state, requests} = JSON.parse(line);
  const table = {};
  for (const request of requests) {
    const key = `${request.target}/${request.direction}/${request.strength}`;
    const ops = [{kind: 'tune', ...request}];
    const enable = ENABLES[request.target];
    if (enable && state[enable] === 0) ops.unshift({kind: 'toggle', target: request.target, on: true});
    table[key] = run(ops, state);
  }
  process.stdout.write(JSON.stringify(table) + '\n');
}
