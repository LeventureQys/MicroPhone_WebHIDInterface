/** Independent engineering checks against the application code. No physical device is opened. */
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {planToCommand} from '../../../tools/voice/contract/canonicalize.ts';
import {bandGainDb} from '../../../src/renderer/src/eq/curve.ts';
import {createExecutor} from '../../../tools/voice/executor.mjs';
import {createDrySink} from '../../../tools/voice/sinks/dry.mjs';

const [candidate, outputFile] = process.argv.slice(2);
const report = {version: path.basename(candidate), splits: {}};
report.candidateManifestSHA256 = createHash('sha256').update(fs.readFileSync(path.join(candidate, 'manifest.json'))).digest('hex');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'micstudio-confirm-'));
const switches = {mute: 'mic.mute', signalMute: 'mic.sigMute', monitor: 'hp.OnOff'};
const switchWords = new Map([['麦克风静音', 'mic.mute'], ['电平信号静音', 'mic.sigMute'], ['耳机监听', 'hp.OnOff']]);
const sink = createDrySink();
let writeCalls = 0;
const observedSink = {...sink, async write(cmd) { writeCalls++; await sink.write(cmd); }};
const {server} = createExecutor({sink: 'dry', sinkInstance: observedSink, logDir: temp});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + server.address().port + '/apply';
const post = async body => (await fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json'},
  body: JSON.stringify(body)})).json();

function curveCheck(row, op) {
  const state = row.state;
  const bands = Array.from({length: 7}, (_, i) => state['eq.band' + (i + 1) + '.gain']);
  // Isolate the low-end instruction when a second target intentionally affects another frequency band.
  const plan = {...row.plan, ops: [op]};
  const result = planToCommand(plan, {params: state, bands}, {utterance: row.text, turnId: row.id});
  const after = {...state};
  for (const w of result.bandWrites) after['eq.band' + w.band + '.' + w.field] = w.value;
  const responseDelta = hz => {
    let db = 0;
    for (let i = 1; i <= 7; i++) {
      const key = 'eq.band' + i + '.';
      const band = p => Object.fromEntries(['type','freq','q','gain'].map(f => [f, p[key+f]]));
      db += bandGainDb(band(after), hz, 48000) - bandGainDb(band(state), hz, 48000);
    }
    return db;
  };
  const frequencies = [31.5, 63, 100, 125, 1000];
  const values = frequencies.map(responseDelta);
  const sign = op.direction === 'more' ? 1 : -1;
  const lowMean = (values[1] + values[2] + values[3]) / 3;
  return {targetBandReversedOrSilent: sign * lowMean <= 1e-6,
    midbandDominates: Math.abs(values[4]) >= Math.abs(lowMean),
    deepBassReversed: sign * values[0] < -1e-6,
    deltaDb: Object.fromEntries(frequencies.map((hz, i) => [hz, Number(values[i].toFixed(4))]))};
}

async function confirmCheck(row, useLiteralIntent) {
  await sink.write({writes: Object.entries(row.state).map(([param, value]) => ({param, value}))});
  const baseline = (await sink.readState()).params;
  const op = row.plan.ops[0];
  let field = switches[op?.target];
  let expected = Number(op?.on);
  if (useLiteralIntent) {
    const named = [...switchWords].filter(([word]) => row.raw.includes(word));
    const requested = row.raw.match(/打开|关闭/g) ?? [];
    if (named.length !== 1 || requested.length !== 1) return false;
    field = named[0][1];
    expected = Number(requested[0] === '打开');
    if (field !== switches[op?.target] || expected !== Number(op.on) || baseline[field] === expected) return false;
  }
  const plan = {...row.plan, utterance: row.text};
  writeCalls = 0;
  const initial = await post(plan);
  const before = (await sink.readState()).params;
  const initialWrites = writeCalls;
  const token = initial.command?.confirmToken;
  if (!field || !token || initial.command?.status !== 'needs_confirm' || initialWrites ||
     Object.keys(baseline).some(k => baseline[k] !== before[k])) return false;
  if (useLiteralIntent) {
    const wrong = await post({...plan, confirmToken: token + 'invalid'});
    const afterWrong = (await sink.readState()).params;
    if (wrong.ok || writeCalls || Object.keys(baseline).some(k => baseline[k] !== afterWrong[k])) return false;
  }
  const confirmed = await post({...plan, confirmToken: token});
  const final = (await sink.readState()).params;
  return confirmed.ok === true && !confirmed.mismatch?.length && final[field] === expected &&
    (!useLiteralIntent || writeCalls === 1) &&
    Object.keys(baseline).every(k => k === field || baseline[k] === final[k]);
}

try {
  for (const [split, relative] of Object.entries({train:'review/train.jsonl', dev:'dev/cases.jsonl', reserved:'sealed/review.jsonl'})) {
    const stats = {curves:0, targetBandReversedOrSilent:0, midbandDominates:0, deepBassReversed:0,
      confirms:0, failedConfirm:0, examples:[]};
    report.splits[split] = stats;
    for await (const line of createInterface({input: fs.createReadStream(path.join(candidate, relative)), crlfDelay:Infinity})) {
      const row = JSON.parse(line);
      const lo = row.plan.ops.find(op => op.kind === 'tune' && op.target === 'lowEnd');
      if (lo && row.actual?.delta && 'eq.band3.gain' in row.actual.delta) {
        stats.curves++;
        const outcome = curveCheck(row, lo);
        for (const name of ['targetBandReversedOrSilent','midbandDominates','deepBassReversed']) {
          if (outcome[name]) stats[name]++;
        }
        if ((outcome.targetBandReversedOrSilent || outcome.midbandDominates) && stats.examples.length < 3)
          stats.examples.push({id:row.id, deltaDb:outcome.deltaDb});
      }
      if (row.family.startsWith('G6') && row.plan.ops.length === 1 && switches[row.plan.ops[0]?.target]) {
        stats.confirms++;
        if (!await confirmCheck(row, row.id.startsWith('G6-r4-'))) {
          stats.failedConfirm++;
          if (stats.examples.length < 5) stats.examples.push({id:row.id, failedConfirm:true});
        }
      }
    }
  }
} finally {
  await new Promise(resolve => server.close(resolve));
  for (const file of fs.readdirSync(temp, {withFileTypes:true})) {
    if (file.isFile()) fs.unlinkSync(path.join(temp, file.name));
  }
  fs.rmdirSync(temp);
}
fs.writeFileSync(outputFile, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report.splits));
