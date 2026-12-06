import {readFileSync, writeFileSync} from 'node:fs';
import {
  bandForCenterHz, CONDITIONALS, resolveEqDelta, resolveToggle, resolveTune, withRealBand,
} from '../../../tools/voice/contract/rules.ts';

const data = JSON.parse(readFileSync(new URL('./readback.json', import.meta.url), 'utf8'));

function expand(plan, state) {
  const target = {};
  const add = (field, amount) => {
    target[field] = (target[field] ?? state[field]) + amount;
  };
  const apply = (actions) => {
    for (const action of actions) {
      const field = action.id ?? `eq.band${action.band}.${action.field}`;
      if (action.kind === 'param' || action.kind === 'band') {
        const amount = action.field === 'freq'
          ? Math.round(state[field] * action.delta / 100) : action.delta;
        add(field, amount);
      } else {
        target[field] = action.value;
      }
    }
  };
  const operations = plan?.ops ?? [];
  for (const op of operations) {
    switch (op.kind) {
      case 'tune':
        apply(resolveTune(op.target, op.direction, op.strength));
        break;
      case 'eq': {
        const band = op.band ?? bandForCenterHz(op.centerHz);
        if (typeof band === 'number') {
          apply([withRealBand(resolveEqDelta(op.field, op.direction, op.strength), band)]);
        } else {
          target[`不可调频点:${op.centerHz}`] = 1;
        }
        break;
      }
      case 'toggle':
        apply(resolveToggle(op.target, op.on));
        break;
      case 'set':
        target[op.param] = op.value;
        break;
      case 'offset':
        add(op.param, op.value);
        break;
      default:
        target[`动作类型:${op.kind}`] = 1;
    }
  }
  for (const rule of CONDITIONALS) {
    const requested = operations.some((op) =>
      op.kind === 'tune' && op.target === rule.target && op.direction === rule.direction);
    if (requested && target[rule.when.id] <= rule.when.atOrBelow) {
      apply(rule.then);
    }
  }
  const delta = Object.fromEntries(Object.entries(target).flatMap(([key, value]) => {
    const change = Number((value - (state[key] ?? 0)).toFixed(6));
    return change === 0 ? [] : [[key, change]];
  }));
  return {fields: Object.keys(target), delta};
}

const nominal = Object.fromEntries(data.cases.map((row) => [
  row.id,
  {
    model: expand(row.modelReadback.plan, row.state),
    agent: expand(row.agentReadback.plan, row.state),
  },
]));
writeFileSync(new URL('./nominal.json', import.meta.url), JSON.stringify(nominal, null, 2) + '\n');
