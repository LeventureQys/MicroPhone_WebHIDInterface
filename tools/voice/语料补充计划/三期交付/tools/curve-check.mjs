/**
 * 三期 · 曲线守卫（任务书 §四「以 1.25 kHz 窄共振为例…」）。
 *
 * 给定写前 / 写后的 72 项快照，用 `src/renderer/src/eq/curve.ts` 在同一频率网格上
 * 算整条曲线，输出目标频点与保护频点的响应差。
 *
 *   node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
 *        --import ./tools/voice/register-loader.mjs "…/三期交付/tools/curve-check.mjs" <in.json> <out.json>
 *
 * 输入：`{cases:[{id, before, after, targetHz, guards:{hz:maxAbsDelta}}]}`
 * 输出：`{results:[{id, points:[{hz, beforeDb, afterDb, deltaDb}], verdict}]}`
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../../../..');

const { computeCurve, EQ_TYPE_PEAK } =
  await import(pathToFileURL(path.join(REPO, 'src/renderer/src/eq/curve.ts')).href);

const SAMPLE_RATE = 48000;

function bandOf(state, n) {
  return {
    index: n,
    type: state[`eq.band${n}.type`] ?? EQ_TYPE_PEAK,
    freq: state[`eq.band${n}.freq`] ?? 1000,
    gain: state[`eq.band${n}.gain`] ?? 0,
    q: state[`eq.band${n}.q`] ?? 0.7,
  };
}

/**
 * 在任意目标频率处取整条曲线的响应。
 *
 * 实现方式：把 `computeCurve` 的频率网格压到「目标频率附近极窄的一段」，
 * 取唯一那一点。这样用的是仓库自己的 biquad 实现（含 Q/类型/采样率处理），
 * 不是我在评测层重写一份频响公式。
 */
/**
 * 在整条 20 Hz–20 kHz 对数网格上算一次曲线，再按目标频率取最近网格点。
 *
 * 不能用"把网格压到目标频率附近"的写法：`buildCoeff` 里的架式/高低通归一化会用
 * freqMin/freqMax 做端点，退化成一个 0.02% 宽的窗口会把响应整体算歪（实测所有频点
 * 都得到同一个 −2 dB）。整条网格 + 最近点才和界面画的是同一条曲线。
 */
const GRID = Array.from({ length: 4096 }, (_, i) => 20 * Math.pow(1000, i / 4095));

function curves(state) {
  const bands = Array.from({ length: 7 }, (_, i) => bandOf(state, i + 1));
  return computeCurve(bands, { sampleRate: SAMPLE_RATE, pointCount: 4096 });
}

function pick(points, hz) {
  let best = points[0];
  let bestDistance = Infinity;
  for (const p of points) {
    const d = Math.abs(Math.log(p.freq / hz));
    if (d < bestDistance) {
      best = p;
      bestDistance = d;
    }
  }
  return best.gainDb ?? 0;
}

const input = process.argv[2];
const output = process.argv[3];
const doc = JSON.parse(readFileSync(input, 'utf8'));
const cases = Array.isArray(doc) ? doc : doc.cases ?? [];
const results = [];
for (const c of cases) {
  const guards = c.guards ?? {};
  const target = c.targetHz;
  const hzs = [...new Set([target, ...Object.keys(guards).map(Number)])].filter(Number.isFinite).sort((a, b) => a - b);
  const points = [];
  let ok = true;
  const reasons = [];
  for (const hz of hzs) {
    let beforeDb;
    let afterDb;
    try {
      beforeDb = pick(curves(c.before), hz);
      afterDb = pick(curves(c.after), hz);
    } catch (error) {
      results.push({ id: c.id, error: String(error && error.message ? error.message : error) });
      beforeDb = null;
      afterDb = null;
    }
    if (beforeDb === null) break;
    const deltaDb = Number((afterDb - beforeDb).toFixed(2));
    points.push({ hz, beforeDb: Number(beforeDb.toFixed(2)), afterDb: Number(afterDb.toFixed(2)), deltaDb });
    if (hz === target) {
      const [lo, hi] = c.targetDrop ?? [-3, -1];
      if (!(deltaDb <= hi && deltaDb >= lo)) {
        ok = false;
        reasons.push(`目标 ${hz} Hz 变化 ${deltaDb} dB，不在 [${lo}, ${hi}]`);
      }
    } else if (guards[hz] !== undefined) {
      if (Math.abs(deltaDb) > guards[hz]) {
        ok = false;
        reasons.push(`保护 ${hz} Hz 变化 ${deltaDb} dB，超过 ±${guards[hz]}`);
      }
    }
  }
  results.push({ id: c.id, points, verdict: ok ? 'pass' : 'fail', reasons });
}
writeFileSync(output, JSON.stringify({ v: 1, results }, null, 1) + '\n', 'utf8');
console.log(JSON.stringify({ cases: cases.length, fail: results.filter((r) => r.verdict === 'fail').length,
  errors: results.filter((r) => r.error).length }));
