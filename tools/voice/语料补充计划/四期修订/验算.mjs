import {createInterface} from 'node:readline';
import {planToCommand} from '../../contract/canonicalize.ts';
import {bandHasGain} from '../../../../src/renderer/src/eq/types.ts';
import {bandGainDb} from '../../../../src/renderer/src/eq/curve.ts';
import {EQ_PRESETS} from '../../../../src/renderer/src/domain/quick-controls.ts';
import {SCENES, scenePatch} from '../../../../src/renderer/src/domain/scenes.ts';

const names = {eq:'eq',enc:'enc',comp:'comp',limit:'limiter',noisegate:'gate'};
const enables = {enc:'enc.OnOff',comp:'comp.Enable',limiter:'limit.Enable',gate:'noisegate.Enable'};
const held = {eq:/^eq\./,enc:/^enc\./,comp:/^comp\./,gate:/^noisegate\./,high:/^eq\.band[67]\./,mic:/^mic\./,loud:/^comp\.MakeUpGain$/};
function run(plan,state,text,confirmed=false) {
  const bands=Array.from({length:7},(_,i)=>state[`eq.band${i+1}.gain`]);
  const result=planToCommand(plan,{params:state,bands},{utterance:text,turnId:'audit',confirmed});
  const after={...state};
  if (confirmed || result.tier!=='confirm') {
    for (const {param,value} of result.writes) after[param]=value;
    for (const {band,field,value} of result.bandWrites) after[`eq.band${band}.${field}`]=value;
    for (let n=1;n<=7;n++) if (!bandHasGain(after[`eq.band${n}.type`])) after[`eq.band${n}.gain`]=0;
  }
  const delta=Object.fromEntries(Object.entries(after).filter(([k,v])=>v!==state[k]).map(([k,v])=>[k,Number((v-state[k]).toFixed(7))]));
  return {result,after,delta};
}
function response(state,hz) {
  let sum=0;
  for (let n=1;n<=7;n++) {
    const band=Object.fromEntries(['type','freq','q','gain'].map(k=>[k,state[`eq.band${n}.${k}`]]));
    sum+=bandGainDb({...band,index:n},hz,48000);
  }
  return sum;
}
function verify(row) {
  const {state,plan,normalized,reference:ref}=row;
  const {result,after,delta}=run(plan,state,normalized);
  const fields=Object.keys(delta);
  const active=[...new Set(fields.map(k=>names[k.split('.')[0]]).filter(m=>m&&(!enables[m]||after[enables[m]]===1)))].sort();
  const issues=[];
  const equal=(a,b)=>Math.abs(a-b)<1e-6;
  const exact=(values,actual=after)=>Object.entries(values??{}).every(([k,v])=>equal(actual[k],v));
  if (result.danger.some(d=>d.reason!=='confirm-required') || result.tier==='excluded') issues.push('executor');
  if (ref.noWrite && fields.length) issues.push('expected-zero-writes');
  if (ref.status && ref.status!==plan.status) issues.push('status');
  if (ref.style && !row.text.includes(ref.style)) issues.push('missing-style');
  if (!exact(ref.exact)) issues.push('exact-fields');
  if (ref.only && fields.some(k=>!ref.only.includes(k))) issues.push('unexpected-field');
  if (row.protect.some(h=>fields.some(k=>held[h]?.test(k)))) issues.push('protected-field');
  if (ref.modules && (JSON.stringify(active)!==JSON.stringify([...new Set(ref.modules)].sort()) ||
      fields.some(k=>!ref.modules.includes(names[k.split('.')[0]])))) issues.push('modules');
  if (Object.entries(ref.signed??{}).some(([k,sign])=>!(delta[k]*sign>0))) issues.push('direction');
  if (ref.signed?.['noisegate.threshold_db']===1 && after['noisegate.threshold_db']<=-80) issues.push('gate-threshold');
  let curve;
  if (ref.curve) {
    const [hz,sign]=ref.curve;
    curve=[hz/2,hz,2*hz].filter(f=>f>=20&&f<=20000).map(f=>[f,Number((response(after,f)-response(state,f)).toFixed(5))]);
    if (curve.some(([f,d])=>f===hz ? !(sign*d>=1&&sign*d<=3) : Math.abs(d)>0.5)) issues.push('frequency-response');
  }
  if (ref.confirm) {
    const next=run(plan,state,normalized,true);
    if (result.tier!=='confirm'||!exact(ref.confirm,next.after)||Object.keys(next.delta).some(k=>!(k in ref.confirm))) issues.push('confirmation');
  }
  if (ref.undo) {
    const h=ref.history;
    const before={...state,...h.before};
    const previous=run(h.plan,before,h.utterance);
    if (!result.undo||fields.length||!Object.keys(previous.delta).length||!exact(ref.undo,before)||
        !exact(state,previous.after)) issues.push('undo-fixture');
  }
  if (ref.preset) {
    const [kind,value]=ref.preset;
    let expected={...state};
    if (kind==='scene') {
      const patch=scenePatch(SCENES.find(s=>s.id===value),Array.from({length:7},(_,i)=>state[`eq.band${i+1}.gain`]));
      Object.assign(expected,patch.params);
      patch.gains.forEach((v,i)=>expected[`eq.band${i+1}.gain`]=v);
    } else EQ_PRESETS[value].forEach((v,i)=>expected[`eq.band${i+1}.gain`]=v);
    if (result[kind]!==value||!exact(expected)) issues.push('preset');
  }
  return {issues,delta,active,tier:result.tier,...(curve?{curve}:{})};
}
for await (const line of createInterface({input:process.stdin,crlfDelay:Infinity})) {
  const rows=JSON.parse(line);
  process.stdout.write(JSON.stringify(rows.map(verify))+'\n');
}
