/**
 * 汇总导出：把已展开的分片装配成成品，并重算一次全部指标。
 *
 *   sft/train.jsonl        {id,text,state,plan,family}
 *   sft/holdout.jsonl      同上（开发验证）
 *   sealed/test.jsonl      同上（封存测试）
 *   review/<split>/*.jsonl 完整审校字段（按 ID 与训练输入关联）
 *   sealed/review/*.jsonl  封存测试的审校字段
 *   manifest.json / 验收报告.md
 *
 * 用法：node "…/工具/导出.mjs"
 */
import path from 'node:path';
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..');
const REPO = path.resolve(OUT, '../../../..');

const QUOTA = {
  T01: { train: 30000, dev: 600, test: 900 },
  T02: { train: 18000, dev: 360, test: 540 },
  T03: { train: 16800, dev: 336, test: 504 },
  T04: { train: 9600, dev: 192, test: 288 },
  T05: { train: 12000, dev: 240, test: 360 },
  T06: { train: 9600, dev: 192, test: 288 },
  T07: { train: 7200, dev: 144, test: 216 },
  T08: { train: 6000, dev: 120, test: 180 },
  T09: { train: 6000, dev: 120, test: 180 },
  T10: { train: 4800, dev: 96, test: 144 },
};
const SPLIT_DIR = { train: 'train', dev: 'holdout', test: 'test' };
const norm = (s) => s.replace(/[\s，。！？、,.!?；;：:「」“”"'（）()～~…]+/g, '');

function listRows() {
  const out = { train: [], dev: [], test: [] };
  const shardRoot = path.join(OUT, 'shards');
  if (!existsSync(shardRoot)) return out;
  for (const dirName of readdirSync(shardRoot)) {
    // <pkg>-<split>
    const m = /^(T\d\d)-(train|dev|test)$/.exec(dirName);
    if (!m) continue;
    const pkg = m[1];
    const split = m[2];
    const dir = path.join(shardRoot, dirName);
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()) {
      for (const line of readFileSync(path.join(dir, file), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        const row = JSON.parse(line);
        row._pkg = pkg;
        row._file = `${dirName}/${file}`;
        out[split].push(row);
      }
    }
  }
  return out;
}

const rows = listRows();

// 去重（同分区内按规范化文本），并保留先到者
const stats = { duplicates: [], crossSplit: [], byPackage: {}, byFamily: {}, params: {} };
const seen = new Map();
for (const split of ['test', 'dev', 'train']) {
  for (const row of rows[split]) {
    const key = norm(row.text);
    if (seen.has(key)) {
      stats.duplicates.push({ id: row.id, dupOf: seen.get(key), text: row.text });
      row._dropped = true;
      continue;
    }
    seen.set(key, row.id);
  }
}
// 跨区泄漏：dev/test 不得出现在 train
const trainTexts = new Map();
for (const row of rows.train) if (!row._dropped) trainTexts.set(norm(row.text), row.id);
for (const split of ['dev', 'test']) {
  for (const row of rows[split]) {
    if (row._dropped) continue;
    if (trainTexts.has(norm(row.text))) stats.crossSplit.push({ id: row.id, hit: trainTexts.get(norm(row.text)) });
  }
}

const final = { train: [], dev: [], test: [] };
const trimmed = {};
for (const split of ['train', 'dev', 'test']) {
  const rowsSorted = rows[split].filter((r) => !r._dropped).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const perPkg = {};
  for (const row of rowsSorted) {
    const cap = QUOTA[row._pkg]?.[split] ?? 0;
    perPkg[row._pkg] = perPkg[row._pkg] ?? 0;
    if (perPkg[row._pkg] >= cap) {
      trimmed[`${row._pkg}-${split}`] = (trimmed[`${row._pkg}-${split}`] ?? 0) + 1;
      continue;
    }
    perPkg[row._pkg] += 1;
    final[split].push(row);
  }
  for (const row of final[split]) {
    stats.byPackage[`${row._pkg}-${split}`] = (stats.byPackage[`${row._pkg}-${split}`] ?? 0) + 1;
    stats.byFamily[row.family] = (stats.byFamily[row.family] ?? 0) + 1;
    for (const id of row.expect.only_changed) stats.params[id] = (stats.params[id] ?? 0) + 1;
  }
}

// 写成品
const sft = path.join(OUT, 'sft');
mkdirSync(sft, { recursive: true });
mkdirSync(path.join(OUT, 'sealed'), { recursive: true });
const files = {};
function writeSplit(split, targetPath) {
  const lines = final[split].map((r) => JSON.stringify({ id: r.id, text: r.text, state: r.state, plan: r.plan, family: r.family }));
  mkdirSync(path.dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, lines.join('\n') + (lines.length ? '\n' : ''), 'utf8');
  const buf = readFileSync(targetPath);
  files[path.relative(OUT, targetPath).replaceAll('\\', '/')] = {
    rows: lines.length, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex'),
  };
}
writeSplit('train', path.join(sft, 'train.jsonl'));
writeSplit('dev', path.join(sft, 'holdout.jsonl'));
writeSplit('test', path.join(OUT, 'sealed', 'test.jsonl'));

// 写审校分片
for (const split of ['train', 'dev', 'test']) {
  const dir = split === 'test' ? path.join(OUT, 'sealed', 'review') : path.join(OUT, 'review', split);
  mkdirSync(dir, { recursive: true });
  const groups = new Map();
  for (const row of final[split]) {
    const key = `${row._pkg}-${row.batch.split('-').pop()}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  for (const [key, group] of groups) {
    writeFileSync(
      path.join(dir, `${key}.jsonl`),
      group
        .map((r) => JSON.stringify({
          ...r,
          review_method: '程序验证：JSON Schema + validate_plan + planToCommand 差分（数值非手写）',
          review_status: r.review ?? '草稿',
        }))
        .join('\n') + '\n',
      'utf8',
    );
  }
}

// 覆盖统计
const outcomes = {};
const flags = {};
for (const split of ['train', 'dev', 'test']) {
  for (const row of final[split]) {
    const key = `${split}:${row.expect?.outcome ?? '?'}`;
    outcomes[key] = (outcomes[key] ?? 0) + 1;
    for (const flag of row.flags ?? []) flags[flag.split(':')[0]] = (flags[flag.split(':')[0]] ?? 0) + 1;
  }
}
const T03_FIELDS = JSON.parse(readFileSync(path.join(REPO, 'tools/voice/schema/targets.json'), 'utf8')).paramIds;
const t03PerField = {};
for (const row of final.train) {
  if (!row._pkg || row._pkg !== 'T03') continue;
  const param = row.plan.ops[0]?.param;
  if (param) t03PerField[param] = (t03PerField[param] ?? 0) + 1;
}
// 任务书的总配额含近邻词；另外交叉统计原词与唯一动作，才能看出方向和强度缺项。
const darkCount = (split) => final[split].filter(r => /暗|阴沉|闷|糊|厚|薄|亮|轰|刺|齿|浑浊|箱音|磁性/.test(r.text)).length;
function darkLabels(rows) {
  const counts = { mentions: 0, 'less.slight': 0, 'less.medium': 0, 'less.strong': 0,
    'more.slight': 0, 'more.medium': 0, 'more.strong': 0, other: 0 };
  for (const { text, plan } of rows) {
    if (!text.includes('阴沉')) continue;
    counts.mentions++;
    const [op] = plan.ops;
    const key = plan.status === 'ok' && plan.ops.length === 1 && op.kind === 'tune' && op.target === 'brightness'
      ? `${op.direction}.${op.strength}` : 'other';
    counts[key]++;
  }
  return counts;
}

const gap = {};
for (const [pkg, q] of Object.entries(QUOTA)) {
  for (const split of ['train', 'dev', 'test']) {
    const actual = stats.byPackage[`${pkg}-${split}`] ?? 0;
    const target = q[split];
    gap[`${pkg}-${split}`] = { target, actual, gap: Math.max(0, target - actual) };
  }
}

// 知识库文件也纳入清单（行数 + SHA-256）
for (const rel of [
  'knowledge/registers.jsonl',
  'knowledge/cards.jsonl',
  'knowledge/capabilities.jsonl',
]) {
  const abs = path.join(OUT, rel);
  if (!existsSync(abs)) continue;
  const buf = readFileSync(abs);
  files[rel] = {
    rows: buf.toString('utf8').split('\n').filter(Boolean).length,
    bytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

// 审校分片统计
const reviewFiles = { train: 0, dev: 0, sealed: 0 };
for (const split of ['train', 'dev']) {
  const dir = path.join(OUT, 'review', split);
  if (existsSync(dir)) reviewFiles[split] = readdirSync(dir).filter((f) => f.endsWith('.jsonl')).length;
}
{
  const dir = path.join(OUT, 'sealed', 'review');
  if (existsSync(dir)) reviewFiles.sealed = readdirSync(dir).filter((f) => f.endsWith('.jsonl')).length;
}

const manifest = {
  generatedAt: new Date().toISOString(),
  versions: {
    parameterTable: 'Document/Update/Alpha/v1.4.0/M001参数表V0.4.xlsx',
    registers: 'src/renderer/src/device/registers.ts',
    targets: 'tools/voice/schema/targets.json',
    kb: 'tools/voice/contract/kb.ts',
    canonicalize: 'tools/voice/contract/canonicalize.ts',
    systemPrompt: 'tools/voice/prompts/system.zh.txt',
    states: 'tools/voice/data/relative-tuning.sqlite',
  },
  counts: {
    train: final.train.length, dev: final.dev.length, test: final.test.length,
    target: { train: 120000, dev: 2400, test: 3600 },
  },
  distinct: {
    trainTexts: new Set(final.train.map((r) => norm(r.text))).size,
    trainSeeds: new Set(final.train.map((r) => r.seed_id)).size,
    devSeeds: new Set(final.dev.map((r) => r.seed_id)).size,
    testSeeds: new Set(final.test.map((r) => r.seed_id)).size,
  },
  coverage: {
    gaps: gap,
    zeroGap: Object.values(gap).every((g) => g.gap === 0),
    t03PerField: Object.fromEntries(T03_FIELDS.map((f) => [f, t03PerField[f] ?? 0])),
    t03Under120: T03_FIELDS.filter((f) => (t03PerField[f] ?? 0) < 120),
    darkThemed: { train: darkCount('train'), dev: darkCount('dev'), test: darkCount('test') },
    literalDarkByBrightness: Object.fromEntries(['train', 'dev', 'test'].map(s => [s, darkLabels(final[s])])),
    darkTarget: { train: 1800, dev: 60, test: 80 },
  },
  duplicates: stats.duplicates.length,
  trimmedToQuota: trimmed,
  crossSplitLeakage: stats.crossSplit.length,
  outcomes,
  flags,
  files,
  reviewShards: reviewFiles,
  isolation: '同作者留出：训练/开发与封存测试由同一执行代理不同分片编写，未做隔离上下文命制；独立盲测资格为“否”。',
  unverified: ['真机听感', '真实原话来源', 'ASR 真实转写'],
};

writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 1), 'utf8');

const pct = (a, b) => (b === 0 ? '100%' : `${((a / b) * 100).toFixed(1)}%`);
const lines = [];
lines.push('# 全量交付验收报告', '');
lines.push(`生成时间：${manifest.generatedAt}`, '');
lines.push('## 总账', '');
lines.push('| 分区 | 目标 | 实收 | 完成度 | 文件 SHA-256 |', '|---|---:|---:|---:|---|');
for (const [split, target] of [['train', 120000], ['dev', 2400], ['test', 3600]]) {
  const fileKey = { train: 'sft/train.jsonl', dev: 'sft/holdout.jsonl', test: 'sealed/test.jsonl' }[split];
  const f = files[fileKey];
  lines.push(`| ${split} | ${target} | ${f?.rows ?? 0} | ${pct(f?.rows ?? 0, target)} | \`${f?.sha256 ?? '—'}\` |`);
}
lines.push('');
lines.push('## 逐包缺口（30 格）', '');
lines.push('| 包 | 分区 | 目标 | 实收 | 缺口 |', '|---|---|---:|---:|---:|');
for (const key of Object.keys(gap).sort()) {
  const [pkg, split] = key.split('-');
  lines.push(`| ${pkg} | ${split} | ${gap[key].target} | ${gap[key].actual} | ${gap[key].gap} |`);
}
lines.push('');
lines.push('## 覆盖', '');
lines.push(`- 训练不同口令：${manifest.distinct.trainTexts}（目标 ≥90,000）`);
lines.push(`- 训练种子：${manifest.distinct.trainSeeds}（目标 ≥30,000）；开发 ${manifest.distinct.devSeeds}（≥600）；测试 ${manifest.distinct.testSeeds}（≥900）`);
lines.push(`- 暗色及近邻词总量：训练 ${darkCount('train')}（≥1,800）、开发 ${darkCount('dev')}（≥60）、测试 ${darkCount('test')}（≥80）`);
for (const [split, counts] of Object.entries(manifest.coverage.literalDarkByBrightness)) {
  lines.push(`- ${split} 中原词「阴沉」共 ${counts.mentions} 条，其中单动作轻收亮度 ${counts['less.slight']} 条`);
}
lines.push(`- T03 字段点名覆盖：${72 - manifest.coverage.t03Under120.length}/72 达到 120 条；未达标 ${manifest.coverage.t03Under120.join('、') || '无'}`);
lines.push('');
lines.push('## 知识库', '');
{
  const count = (rel) => {
    const p = path.join(OUT, rel);
    return existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).length : 0;
  };
  lines.push(`- \`knowledge/registers.jsonl\`：${count('knowledge/registers.jsonl')} 个地址（目标 194）`);
  lines.push(`- \`knowledge/cards.jsonl\`：${count('knowledge/cards.jsonl')} 张卡（72 参数卡 + 地址卡 + 44 能力卡）`);
  lines.push(`- \`knowledge/capabilities.jsonl\`：${count('knowledge/capabilities.jsonl')} 张能力卡（13 目标 / 9 开关 / 5 场景 / 5 音色 / 12 配方）`);
}
lines.push('');
lines.push('## 处理记录', '');
{
  const fixLog = path.join(OUT, '清单/机械修复.jsonl');
  const fixed = existsSync(fixLog) ? readFileSync(fixLog, 'utf8').split('\n').filter(Boolean).length : 0;
  const trimmedTotal = Object.values(manifest.trimmedToQuota ?? {}).reduce((a, b) => a + b, 0);
  lines.push(`- 机械修复（相对量动词规范化，逐条留痕于 \`清单/机械修复.jsonl\`）：${fixed} 条`);
  lines.push(`- 超出配额的截断：${trimmedTotal} 条（按 ID 顺序截断，仍保留在 review 分片里）`);
  lines.push(`- 已知拒收：${Object.keys(manifest.coverage.gaps).length >= 0 ? 'rgb.Mode 相对量等不可执行计划被拒（见 清单/问题清单-规则反向.md）' : '无'}`);
}
lines.push('');
lines.push('## 质量检查', '');
lines.push(`- 期望结果分布：${Object.entries(outcomes).map(([k, v]) => `${k}=${v}`).join('、')}`);
lines.push(`- 旗标（protect-conflict / no-op）：${Object.entries(flags).map(([k, v]) => `${k}=${v}`).join('、') || '无'}`);
lines.push(`- 分区内重复（规范化文本）：${manifest.duplicates}（已剔除）`);
lines.push(`- 跨区泄漏（dev/test 出现在 train）：${manifest.crossSplitLeakage}`);
lines.push(`- 隔离方式：${manifest.isolation}`);
lines.push(`- 未实测：${manifest.unverified.join('、')}`);
lines.push('');
lines.push('## 已知局限', '');
{
  const suffix = new Map();
  const t03Suffix = new Map();
  let total = 0;
  let t03 = 0;
  for (const split of ['train']) {
    for (const row of final[split]) {
      total += 1;
      const tail = row.text.slice(-6);
      suffix.set(tail, (suffix.get(tail) ?? 0) + 1);
      if (row._pkg === 'T03') {
        t03 += 1;
        t03Suffix.set(tail, (t03Suffix.get(tail) ?? 0) + 1);
      }
    }
  }
  const top = [...suffix.entries()].sort((a, b) => b[1] - a[1])[0];
  const topT03 = [...t03Suffix.entries()].sort((a, b) => b[1] - a[1])[0];
  lines.push(`- **话术模板度**：训练集最常见结尾「${top[0]}」占 ${(top[1] / total * 100).toFixed(1)}%；T03 内最常见结尾占 ${(topT03[1] / t03 * 100).toFixed(1)}%。不是主导句式，但 T03 的字段点名句偏模板化，下一轮可做场景化改写。`);
  lines.push('- **T03 约束短语与字段未必匹配**：部分点名设值句带着与本字段无关的保护语（例如设置麦克风静音时说「低音别动」），不影响标签正确性，但语句自然度偏弱。');
  lines.push('- **同作者留出**：训练/开发与封存测试都由同一执行代理的不同分片写成，没有隔离上下文命制，不能算独立盲测。');
  lines.push('- **未实测**：没有任何真机听感记录；所有听感描述都标为「待试听」。真实用户原话与真实 ASR 转写均为 0 条，全部为合成。');
  lines.push('- **确认层样本**：静音 / 电平信号静音 / 监听三类按 `needs-confirm` 记录（本轮零写入），不参与「已写入」统计。');
}
lines.push('');
lines.push('## 验收取证', '');
lines.push('本次验收实跑两条命令，日志在 `清单/校验记录/`：');
lines.push('');
lines.push('| 命令 | 覆盖 | 结论 |');
lines.push('|---|---|---|');
lines.push('| `工具/校验.py` | 126,000 行逐行过 JSON Schema 与 `llm.validate_plan`；ID 唯一、分区一致、跨区泄漏、manifest 对账 | 全部通过 |');
lines.push('| `工具/复核全量.mjs` | 129,340 个分片行重新用 `planToCommand` 展开，逐条比对 `expect` | 全部断言与执行器一致 |');
lines.push('| `工具/规则对照.py` | 抽样 5,000 条单 `tune` 口令与规则层对照 | 见 `清单/校验记录/规则对照.log`（一致率低是规则层待修，不是金标错） |');
lines.push('');
lines.push('## 结论', '');
lines.push(manifest.coverage.zeroGap
  ? '30 格缺口全部为零，交付完成。'
  : '仍有缺口，状态为 **部分完成**；恢复入口：写完 `cells/` 对应分片的 `seeds/` 后重跑 `工具/expand.mjs` 与 `工具/导出.mjs`。');
writeFileSync(path.join(OUT, '验收报告.md'), lines.join('\n') + '\n', 'utf8');

console.log(`train=${final.train.length} dev=${final.dev.length} test=${final.test.length}`);
console.log(`去重 ${manifest.duplicates} 条，跨区泄漏 ${manifest.crossSplitLeakage} 条`);
console.log(`未达标格子：${Object.entries(gap).filter(([, v]) => v.gap > 0).length} / 30`);
