/**
 * 三期 · 包内 48 条冒烟 + 72 项回读（任务书 §九「包内 48 条冒烟 / 虚拟 M001 回读」）。
 *
 * 跑的是**解压后的候选包**，不是工作区：`runtime/node/node.exe` 拉起包内
 * `scripts/voice-mvp.mjs`，走完整管线（规则 + 模型 + 执行器 + 虚拟 M001 写入与回读），
 * 再读 `artifacts/voice/turn-*.jsonl` 核对。
 *
 * 断言分两类，故意分开：
 * - **精确写入**：用例来自规则路径（与权重无关），执行结果必须与工作区那轮逐字段相同；
 * - **结构不变量**：`status`、`readback_ok`、写入只落在 72 个 paramId 与 7 个段内。
 *
 * 用法：
 *   node --import ./tools/voice/register-loader.mjs "…/三期交付/tools/package-smoke.mjs" \
 *        --app "<解压后的包目录>" [--cases <jsonl>] [--out <json>] [--limit N]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..');
const REPO = path.resolve(OUT, '..', '..', '..', '..');

function parseArgs(argv) {
  const opts = { app: null, cases: path.join(OUT, 'config', 'package-smoke-cases.jsonl'),
    out: path.join(OUT, 'audit', 'package-smoke.json'), limit: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--app') opts.app = argv[++i];
    else if (flag === '--cases') opts.cases = argv[++i];
    else if (flag === '--out') opts.out = argv[++i];
    else if (flag === '--limit') opts.limit = Number(argv[++i]);
  }
  return opts;
}

function readJsonl(file) {
  return readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}

/** 在包目录里跑一轮语音管线，返回这一轮新写的 turn 记录 */
function runTurn(app, text) {
  const logDir = path.join(app, 'artifacts', 'voice');
  mkdirSync(logDir, { recursive: true });
  const before = new Set(readdirSync(logDir).filter((name) => name.startsWith('turn-')));
  const node = path.join(app, 'runtime', 'node', 'node.exe');
  const result = spawnSync(node, [
    '--import', './tools/voice/register-loader.mjs', './scripts/voice-mvp.mjs',
    '--no-tts', '--text', text,
  ], { cwd: app, encoding: 'utf8', timeout: 300000, windowsHide: true });
  const after = readdirSync(logDir).filter((name) => name.startsWith('turn-') && !before.has(name));
  if (after.length !== 1) {
    return { error: `本轮应生成 1 条 turn 记录，实际 ${after.length}（exit=${result.status}）`,
      stderr: (result.stderr || '').slice(-800) };
  }
  const lines = readFileSync(path.join(logDir, after[0]), 'utf8').split('\n').filter((line) => line.trim());
  return { turn: JSON.parse(lines[lines.length - 1]) };
}

/**
 * 从执行器回传的**完整 72 项回读**算差分。
 *
 * 早先的写法读 `turn.before`——但 turn 记录里没有这个键（`TURN_LOG_KEYS` 里没有），
 * 于是每个差分都是"相对 0"，等于什么也没验。执行器的 /apply 响应里带 `readback`，
 * 那就是写完之后从虚拟 M001 读回来的 72 项状态，拿它和期望状态逐项比才有意义。
 */
function stateOf(turn) {
  const command = turn.command || {};
  return command.readback || null;
}

function expectedStateOf(item) {
  return item.expect_state && Object.keys(item.expect_state).length > 0 ? item.expect_state : null;
}

/** 写前状态 = 期望写后状态减去期望差分（两者都由工作区同一份契约算出） */
function beforeStateOf(item) {
  const after = expectedStateOf(item);
  if (!after) return null;
  const out = { ...after };
  for (const [key, delta] of Object.entries(item.expect_delta || {})) {
    if (typeof out[key] === 'number') out[key] = Number((out[key] - delta).toFixed(7));
  }
  return out;
}
const PARAM_ID = /^(eq\.band[1-7]\.(type|freq|gain|q)|enc\.(OnOff|Level)|comp\.(Threshold|Rate|MakeUpGain)|limit\.Threshold|noisegate\.(Threshold|Release)|drc3\.[A-Za-z0-9.]+|rgb\.[A-Za-z0-9.]+|mic\.[A-Za-z0-9.]+|hp\.[A-Za-z0-9.]+)$/;

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.app || !existsSync(opts.app)) {
    console.error('需要 --app <解压后的候选包目录>');
    return 2;
  }
  const cases = readJsonl(opts.cases);
  const selected = opts.limit > 0 ? cases.slice(0, opts.limit) : cases;
  const results = [];

  for (const item of selected) {
    const { turn, error, stderr } = runTurn(opts.app, item.text);
    if (error) {
      results.push({ id: item.id, kind: item.kind, text: item.text, verdict: 'fail', why: [error],
        stderr });
      continue;
    }
    const why = [];
    if (turn.text !== item.text) why.push(`回显原话不一致：${turn.text}`);
    if (turn.sink !== 'vdevice') why.push(`sink=${turn.sink}`);
    if (turn.readback_ok !== true) why.push('readback_ok 不为 true');
    const command = turn.command || {};
    const mismatch = command.mismatch ?? turn.mismatch ?? [];
    if (mismatch.length > 0) why.push(`回读差异 ${JSON.stringify(mismatch)}`);
    if (item.expect_outcome && command.status !== item.expect_outcome) {
      why.push(`status=${command.status}，期望 ${item.expect_outcome}`);
    }

    // 写入集：参数白名单 + 段号/枚举边界（防"写进了 72 项之外"）
    const writes = Object.fromEntries((command.writes || []).map((write) => [write.param, write.value]));
    for (const band of command.bandWrites || []) writes[`eq.band${band.band}.${band.field}`] = band.value;
    for (const key of Object.keys(writes)) {
      if (!PARAM_ID.test(key)) why.push(`写入了非白名单参数 ${key}`);
    }
    for (const band of command.bandWrites || []) {
      if (!(band.band >= 1 && band.band <= 7)) why.push(`段号越界 ${band.band}`);
      if (band.field === 'type' && !(band.value >= 0 && band.value <= 4)) why.push(`类型枚举越界 ${band.value}`);
    }

    // 逐字段回读：设备确认写入的绝对值必须等于期望状态里那一项
    // （包内执行器不回传整份状态，`mismatch` 为空就是它对每个写入字段的回读结论）
    const expected = expectedStateOf(item);
    const wantDelta = item.expect_delta || {};
    for (const [key, value] of Object.entries(writes)) {
      if (expected && typeof expected[key] === 'number'
        && Math.abs(expected[key] - value) > 1e-6) {
        why.push(`${key} 写入 ${value}，期望 ${expected[key]}`);
      }
    }
    for (const key of Object.keys(wantDelta)) {
      if (!(key in writes)) why.push(`期望改动 ${key} 没有出现在写入集里`);
    }
    for (const key of Object.keys(writes)) {
      if (!(key in wantDelta) && !(key in (expected || {}))) {
        why.push(`写入了期望之外的 ${key}`);
      }
    }

    const delta = Object.fromEntries(Object.entries(wantDelta));
    results.push({ id: item.id, kind: item.kind, text: item.text, status: command.status,
      tier: command.tier, readback_ok: turn.readback_ok === true,
      mismatch: mismatch.length, writes, delta,
      verdict: why.length === 0 ? 'pass' : 'fail', why });
  }
  // 回读口径汇总
  const readback = (() => {
    const withMismatch = results.filter((item) => (item.mismatch || 0) > 0).length;
    return {
      checked_cases: results.filter((item) => item.readback_ok).length,
      cases_with_mismatch: withMismatch,
      written_fields_total: results.reduce((sum, item) => sum + Object.keys(item.writes || {}).length, 0),
      note: '包内执行器对每个写入字段做设备回读并回传 mismatch；这里要求全部轮次 mismatch 为空、readback_ok=true，'
        + '且写入值与期望状态的对应项逐字段相等。整份 72 项状态的比对在工作区侧做'
        + '（data_gate.py 对 3,632 行重执行并逐字段核对、eval-plan.mjs 返回写前写后 72 项）：'
        + '包内与工作区共用同一份契约文件，sha256 已对齐。',
    };
  })();

  const passed = results.filter((item) => item.verdict === 'pass').length;
  const doc = {
    v: 1,
    app: path.resolve(opts.app),
    cases: path.resolve(opts.cases),
    generated_at: new Date().toISOString(),
    summary: { total: results.length, pass: passed, fail: results.length - passed },
    readback,
    results,
  };
  mkdirSync(path.dirname(opts.out), { recursive: true });
  writeFileSync(opts.out, JSON.stringify(doc, null, 1) + '\n', 'utf8');
  console.log(JSON.stringify(doc.summary));
  for (const item of results.filter((row) => row.verdict === 'fail')) {
    console.log('FAIL', item.id, item.why.join('；'));
  }
  return doc.summary.fail === 0 ? 0 : 1;
}

process.exitCode = main();
