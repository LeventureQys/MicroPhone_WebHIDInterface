/**
 * 把 72 个可写 paramId 的 min/max/step/unit/default 打出来（二期造题时选值用）。
 *
 *   node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
 *        --import ./tools/voice/register-loader.mjs "…/二期交付/tools/specs.mjs"
 */
import { contract } from './lib/repo.mjs';

const { targets } = await contract();
const ids = targets.PARAM_IDS;
const rows = ids.map((id) => {
  const s = targets.PARAM_SPECS[id];
  return { id, min: s.min, max: s.max, step: s.step ?? 1, unit: s.unit ?? '', default: s.default };
});

const byGroup = {};
for (const row of rows) {
  const group = row.id.startsWith('eq.band') ? 'eq' : row.id.split('.')[0];
  (byGroup[group] ??= []).push(row);
}
for (const [group, list] of Object.entries(byGroup)) {
  console.log(`\n## ${group} (${list.length})`);
  for (const r of list) {
    const span = r.max - r.min;
    const steps = r.step > 0 ? Math.round(span / r.step) : '?';
    console.log(`${r.id}\t${r.min}..${r.max}\tstep=${r.step}\tsteps=${steps}\tunit=${r.unit}\tdefault=${r.default}`);
  }
}
console.log(`\nTOTAL ${rows.length}`);
