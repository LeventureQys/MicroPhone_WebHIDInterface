/** Run with node --import ./tools/voice/register-loader.mjs tools/voice/datagen/relative.mjs */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planToCommand } from '../contract/canonicalize.ts';
import { bandHasGain } from '../../../src/renderer/src/eq/types.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = file => readFileSync(path.join(root, file), 'utf8');
const styles = read('data/style-priors.zh.jsonl').trim().split(/\r?\n/).map(line => JSON.parse(line));
const recipes = JSON.parse(read('contract/tuning-recipes.json'));
const specs = JSON.parse(read('schema/targets.json')).paramSpecs;
const dataDir = path.join(root, 'train/out/relative-v1-data');
mkdirSync(dataDir, { recursive: true });
const destination = path.join(root, 'data/relative-tuning.sqlite');
const temp = destination + '.' + process.pid;
const db = new DatabaseSync(':memory:');
db.exec(`
  PRAGMA foreign_keys=ON;
  BEGIN;
  CREATE TABLE parameters(id TEXT PRIMARY KEY, unit TEXT, minimum REAL, maximum REAL, step REAL);
  CREATE TABLE states(id INTEGER PRIMARY KEY, name TEXT UNIQUE, params TEXT NOT NULL CHECK(json_valid(params)));
  CREATE TABLE families(id TEXT PRIMARY KEY, description TEXT);
  CREATE TABLE requests(id INTEGER PRIMARY KEY, family TEXT REFERENCES families, utterance TEXT UNIQUE, split TEXT);
  CREATE TABLE examples(id INTEGER PRIMARY KEY, request_id INTEGER REFERENCES requests,
    state_id INTEGER REFERENCES states, plan TEXT, outcome TEXT, selected INTEGER, UNIQUE(request_id,state_id));
  CREATE TABLE changes(example_id INTEGER REFERENCES examples, parameter TEXT REFERENCES parameters,
    before REAL, delta REAL, after REAL, PRIMARY KEY(example_id,parameter));
  CREATE INDEX by_family ON requests(family,split);
  CREATE VIEW cases AS SELECT e.id,r.family,r.utterance,r.split,s.name AS profile,s.params AS before_state,
    f.description,e.selected,e.plan,e.outcome,json_patch(s.params,COALESCE((SELECT json_group_object(parameter,after)
      FROM changes WHERE example_id=e.id),'{}')) AS after_state FROM examples e
    JOIN requests r ON r.id=e.request_id JOIN states s ON s.id=e.state_id JOIN families f ON f.id=r.family;
`);
for (const [id, s] of Object.entries(specs)) db.prepare('INSERT INTO parameters VALUES(?,?,?,?,?)').run(id, s.unit, s.min, s.max, s.step);
const profiles = [
  { name: '出厂' },
  { name: '偏暗', gains: [2, 1, -1, -4, -3] },
  { name: '偏亮', gains: [-2, -1, 1, 3, 4] },
  { name: '高频近上限', gains: [0, 0, 0, 11.6, 12] },
  { name: '低频近下限', gains: [-32, -31.7, 0, 0, 0] },
  { name: '自定义动态', gains: [-1, 2, -3, 1, -2] },
];
const defaults = Object.fromEntries(Object.entries(specs).map(([key, s]) => [key, s.default]));
const modules = [
  ['降噪', 'enc.OnOff', 'noiseFloor', 'less'], ['压缩', 'comp.Enable', 'compression', 'more'],
  ['限幅', 'limit.Enable', 'limiter', 'more'], ['噪声门', 'noisegate.Enable', 'gate', 'more']
];
const states = profiles.map(({ name, gains }, i) => {
  const params = { ...defaults };
  if (gains) {
    gains.forEach((gain, index) => { params[`eq.band${index + 3}.gain`] = gain; });
    for (const [j, [, key]] of modules.entries()) params[key] = (i + j) % 2;
    Object.assign(params, {
      'enc.Level': i % (specs['enc.Level'].max + 1), 'comp.Threshold': -10 - 3 * i, 'comp.Rate': 1 + i * 0.5,
      'limit.Threshold': -i, 'noisegate.threshold_db': -30 - 4 * i, 'noisegate.release_ms': 40 + 20 * i,
      'drc3.low.threshold': -10 - i * 2, 'drc3.mid.threshold': -12 - i * 2, 'drc3.high.threshold': -16 - i * 2
    });
  }
  for (const [key, value] of Object.entries(params)) {
    const s = specs[key], steps = (value - s.min) / s.step;
    if (value < s.min || value > s.max || Math.abs(steps - Math.round(steps)) > 1e-6) throw Error(key + '=' + value);
  }
  db.prepare('INSERT INTO states VALUES(?,?,?)').run(i + 1, name, JSON.stringify(params));
  return params;
});
const exportsBySplit = { train: [], holdout: [], test: [], effects: [] };
const texts = new Set();
const descriptions = new Map([...styles, ...recipes].map(group => [group.id, group.knowledge]));
const remember = db.prepare('INSERT INTO requests(family,utterance,split) VALUES(?,?,?)');
const save = db.prepare('INSERT INTO examples(request_id,state_id,plan,outcome,selected) VALUES(?,?,?,?,?)');
const change = db.prepare('INSERT INTO changes VALUES(?,?,?,?,?)');
function add(family, text, source, { split = 'train', sample = [] } = {}) {
  if (texts.has(text)) throw Error('重复口令 ' + text);
  texts.add(text);
  db.prepare('INSERT OR IGNORE INTO families VALUES(?,?)').run(family, descriptions.get(family) ?? family);
  const request = remember.run(family, text, split).lastInsertRowid;
  states.forEach((params, i) => {
    const plan = typeof source === 'function' ? source(params) : source;
    const bands = Array.from({ length: 7 }, (_, n) => params['eq.band' + (n + 1) + '.gain']);
    const result = planToCommand(plan, { params, bands }, { turnId: 'corpus', utterance: text });
    if (result.danger.some(item => item.reason !== 'confirm-required')) {
      throw Error('参数校验未通过：' + text + ' ' + JSON.stringify(result.danger));
    }
    const changes = new Map(result.writes.map(w => [w.param, w.value]));
    for (const w of result.bandWrites) changes.set('eq.band' + w.band + '.' + w.field, w.value);
    for (let band = 1; band <= 7; band++) {
      const key = 'eq.band' + band;
      if (!bandHasGain(changes.get(key + '.type') ?? params[key + '.type'])) changes.set(key + '.gain', 0);
    }
    if (result.tier === 'confirm') changes.clear();
    for (const [id, value] of changes) if (params[id] === value) changes.delete(id);
    let outcome = plan.status;
    if (outcome === 'ok') outcome = changes.size ? 'applied' : 'unchanged';
    if (result.tier === 'confirm') outcome = 'needs_confirm';
    const selected = sample.includes(i);
    const example = save.run(request, i + 1, JSON.stringify(plan), outcome, Number(selected)).lastInsertRowid;
    for (const [key, v] of changes) change.run(example, key, params[key], +(v - params[key]).toFixed(7), v);
    if (selected) exportsBySplit[split].push({ id: 'relative-' + example, text, plan, state: params, family });
  });
}
function ok(op, say) { return { v: 1, status: 'ok', ops: [op], say, confidence: 1 }; }
const unseen = {
  'warm-slight': '现在这把嗓子偏凉，添一丁点暖意就够了',
  'bright-slight': '留着这条曲线，让高音再透一丝',
  'comp-up-medium': '前后两句音量落差太大，帮我把动态压稳',
  'warm-and-clear': '声音稍微暖些，吐字也略微靠前一点',
  'noise-down-slight': '录进去的空调沙沙声想再轻一丝',
  'gate-open-slight': '念到句号前那个轻音总消失，门稍微放松些',
  'level-down-slight': '这个麦输出略响，只要往回收一点点',
  'eq-band-gain-down': '第四段目前有些抢，增益稍微往下挪一点',
  'no-mutation': '就保留耳机里现在这个效果，先停手',
  'reverb-add': '给独白做个空旷大厅的长混响'
};
for (const [index, group] of styles.entries()) {
  if (group.id === 'relative-number') continue; // 旧先验会要求用户换算绝对值。
  group.utterances.forEach((t, n) => add(group.id, t, group.plan, { sample: n === 1 ? [index % 6] : [] }));
  if (unseen[group.id]) add(group.id, unseen[group.id], group.plan, { split: 'holdout', sample: [1, 2] });
}
const offsets = [
  ['eq.band4.gain', '第4段增益', 2, 'dB'], ['eq.band6.gain', '第6段增益', 3, 'dB'],
  ['eq.band7.gain', '第7段增益', 1.5, 'dB'], ['eq.band5.q', '第5段Q值', 0.2, ''],
  ['eq.band3.freq', '第3段中心频率', 20, 'Hz'], ['comp.Threshold', '压缩器阈值', 2, 'dB'],
  ['comp.Rate', '压缩比', 0.3, ''], ['comp.MakeUpGain', '压缩补偿增益', 1, 'dB'],
  ['noisegate.release_ms', '噪声门释放时间', 15, 'ms'], ['limit.Threshold', '限幅器阈值', 1, 'dB'],
  ['enc.Level', '降噪档位', 1, '档'], ['drc3.high.ratio', '高区压缩比', 0.2, '']
];
for (const [key, label, amount, unit] of offsets) {
  for (const [sign, verbs] of [[1, ['提高', '增加', '上调']], [-1, ['降低', '减少', '下调']]]) {
    for (const [n, verb] of verbs.entries()) {
      const text = (n === 1 ? '请把' : '') + label + (n === 2 ? '在原值上' : '') + verb + amount + unit;
      const plan = ok({ kind: 'offset', param: key, value: sign * amount }, '按当前值增减参数');
      add('增减-' + key, text, plan, { sample: [1 + n] });
    }
  }
}
for (const [text, param, value] of [
  ['把第6段增益再减去2dB', 'eq.band6.gain', -2],
  ['请把噪声门释放时间在当前值上增加22ms', 'noisegate.release_ms', 22],
  ['第4段增益在原值上加1.5dB', 'eq.band4.gain', 1.5]
]) add('精确相对量', text, ok({ kind: 'offset', param, value }, '按当前值增减参数'), { split: 'holdout', sample: [1, 2] });
for (const [index, r] of recipes.entries()) {
  const plan = ok({ kind: 'recipe', recipe: r.id }, '采用' + r.name + '设置');
  [...r.utterances, '应用' + r.name + '配方'].forEach((text, n) => add(r.id, text, plan, { sample: [(index + n) % 6] }));
}
for (const [index, c] of JSON.parse(read('lexicons/parameter-examples.zh.json')).entries()) {
  const value = c.values[1], unit = specs[c.id].unit;
  add('设定-' + c.id, '把' + c.name + '设为' + value + unit, ok({ kind: 'set', param: c.id, value }, '按指定值设置参数'), { sample: [index % 6] });
}
for (const [name, key, target, direction] of modules) {
  const conditional = params => params[key] === 0 ? ok({ kind: 'toggle', target, on: true }, '先打开' + name) :
    ok({ kind: 'tune', target, direction, strength: 'slight' }, '稍微加强' + name);
  const train = [
    '看看X开关，没开就先开，开着才稍微加强', 'X关着的话就打开，开着的话稍微加一点',
    '我想调X，没启用就只启用，已经启用就轻轻加一点', '看一下X，开了就稍微加强，没开只开',
    'X要是关的就先开，已经打开就微微加一点', '按X当前状态调，开着再加一点，关着先打开',
    '帮我看X，没有开就启动，已经开着才加强一丝', '先看X开没开，关着就开，开着就略微加强'
  ];
  const test = ['查一下X现在的状态，关着只需要开起来，开着就再加强一丁点',
    'X如果正在工作就多加一点力度，否则只打开开关'];
  for (const [split, phrases] of [['train', train], ['holdout', test]]) {
    for (const [n, phrase] of phrases.entries()) add('条件-' + target, phrase.replace('X', name), conditional,
      { split, sample: split === 'train' ? [1 + n % 4, 2 + n % 4] : [1, 2] });
  }
}
// 独立验收使用另外两套起点，其中一套的高频已接近上界。
for (const [family, text] of [
  ['bright-slight', '高频的光泽能再轻轻提一丝吗'],
  ['warm-slight', '原来的走向我喜欢，只想给人声轻轻添点暖意'],
  ['bass-down-slight', '低音往回收一丝，原来调好的高音我想留着'],
  ['comp-down-slight', '动态被挤得有点紧，稍微放松压缩'],
  ['warm-and-clear', '轻轻添点温暖感，同时让咬字稍微更清楚些'],
  ['no-mutation', '暂时不用调，保留我现在的效果'],
]) add(family, text, styles.find(group => group.id === family).plan, { split: 'test', sample: [3, 4] });
add('精确相对量', '请把第7段增益在原值上增加2dB', ok({ kind: 'offset', param: 'eq.band7.gain', value: 2 }, '按当前值增减参数'),
  { split: 'test', sample: [3, 4] });
for (const [name, key, target, direction] of modules) {
  add('条件-' + target, name + '关着就先打开，已经打开才稍微加强', params => params[key] ?
    ok({ kind: 'tune', target, direction, strength: 'slight' }, '稍微加强' + name) :
    ok({ kind: 'toggle', target, on: true }, '先打开' + name), { split: 'test', sample: [3, 4] });
}
// 同一请求遍历六种实际可写起点，用完整回读发现误动的模块。
const lightAdjustment = (target, direction) => ({kind: 'tune', target, direction, strength: 'slight'});
const reduceNoise = lightAdjustment('noiseFloor', 'less');
for (const [text, ops] of [
  ['风扇的底噪再压一点', [reduceNoise]],
  ['请再压一点风扇声', [reduceNoise]],
  ['降噪再强一点', [reduceNoise]],
  ['把降噪稍微减弱一点', [lightAdjustment('noiseFloor', 'more')]],
  ['让环境声多留一点', [lightAdjustment('noiseFloor', 'more')]],
  ['尾音老被切掉，把噪声门放松一点', [lightAdjustment('gate', 'less')]],
  ['让人声清晰一点，顺便把底噪压一点', [lightAdjustment('clarity', 'more'), reduceNoise]],
  ['底噪再压一点，还要加强压缩', [reduceNoise, lightAdjustment('compression', 'more')]],
]) {
  add('降噪与动态联动', text, {v: 1, status: 'ok', ops, say: '按当前参数微调', confidence: 1},
    {split: 'effects', sample: states.map((_, i) => i)});
}
db.exec('COMMIT');
if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw Error('数据库校验失败');
db.prepare('VACUUM INTO ?').run(temp);
db.close();
renameSync(temp, destination);
for (const [name, rows] of Object.entries(exportsBySplit)) {
  writeFileSync(path.join(dataDir, name + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
}
console.log({
  database: destination, requests: texts.size, examples: texts.size * states.length,
  selected: Object.fromEntries(Object.entries(exportsBySplit).map(([k, rows]) => [k, rows.length]))
});
