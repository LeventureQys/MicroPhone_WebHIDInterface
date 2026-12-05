import type { VoiceDebugAction, VoiceDebugEvent, VoiceParamChange } from '../../shared/voice';
import { findParam } from './domain/params';
import { t } from './i18n';
import { isBooleanSpec } from './ui/views/param-list';

function node<K extends keyof HTMLElementTagNameMap>(tag: K, content?: string, className?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (content) element.textContent = content;
  if (className) element.className = className;
  return element;
}

function formatValue(id: string, value: number): string {
  const field = id.match(/^eq\.band[1-7]\.(type|freq|gain|q)$/)?.[1];
  if (field === 'type') return t(`eq.type.${value}`);
  const spec = findParam(id);
  if (spec && isBooleanSpec(spec)) return t(value ? 'voice.value.on' : 'voice.value.off');
  const unit = field === 'freq' ? 'Hz' : field === 'gain' ? 'dB' : spec?.unit;
  const formatted = new Intl.NumberFormat(document.documentElement.lang, { maximumFractionDigits: 4 }).format(value);
  return unit ? `${formatted} ${unit}` : formatted;
}

function parameterName(id: string): string {
  const band = /^eq\.band([1-7])\.(type|freq|gain|q)$/.exec(id);
  if (band) return t('voice.eqBandField', { band: band[1], field: t(`eq.column.${band[2]}`) });
  return findParam(id) ? t(`param.${id}.label`) : id;
}

function describe(action: VoiceDebugAction): string {
  switch (action.kind) {
    case 'tune':
      return t(`voice.adjust.${action.direction}`, {
        parameter: t(`voice.target.${action.target}`), strength: t(`voice.strength.${action.strength}`),
      });
    case 'eq': {
      const field = t(`eq.column.${action.field ?? 'gain'}`);
      const parameter = action.band
        ? t('voice.eqBandField', { band: action.band, field })
        : t('voice.eqFreqField', { hz: action.centerHz ?? 0, field });
      return t(`voice.adjust.${action.direction}`, { parameter, strength: t(`voice.strength.${action.strength}`) });
    }
    case 'toggle':
      return t('voice.toggle', { state: t(action.on ? 'voice.value.on' : 'voice.value.off'), parameter: t(`voice.target.${action.target}`) });
    case 'recipe':
      return t('voice.recipe.' + action.recipe);
    case 'set':
      return t('voice.set', { parameter: parameterName(action.param), value: formatValue(action.param, action.value) });
    case 'offset':
      return t('voice.offset', { parameter: parameterName(action.param), value: (action.value > 0 ? '+' : '') + formatValue(action.param, action.value) });
    case 'scene':
      return t('voice.scene', { name: t(`console.scene.${action.scene}`) });
    case 'tone':
      return t('voice.tone', { name: t(`console.preset.${action.tone}`) });
    case 'undo':
      return t('voice.control.undo');
    case 'control':
      return t(`voice.control.${action.action}`);
  }
}

function step(title: string, ...content: HTMLElement[]): HTMLElement {
  const item = node('section', undefined, 'voice-trace-step');
  item.append(node('h3', t(title)), ...content);
  return item;
}

function values(changes: readonly VoiceParamChange[]): HTMLElement {
  const list = node('dl', undefined, 'voice-changes');
  for (const { id, before, after } of changes) {
    const change = node('div');
    change.append(node('dt', parameterName(id)));
    const numeric = node('dd');
    numeric.append(node('span', formatValue(id, before), 'voice-before'), ' → ', node('strong', formatValue(id, after)));
    change.append(numeric);
    list.append(change);
  }
  return list;
}

export function renderVoiceTrace(panel: HTMLElement, events: readonly VoiceDebugEvent[]): void {
  const heard = events.find((event) => event.kind === 'heard');
  if (!heard) {
    panel.replaceChildren(node('p', t('voice.trace.empty'), 'voice-trace-empty'));
    return;
  }

  const recognition = step('voice.trace.heard', node('p', heard.text || t('voice.trace.noSpeech'), 'voice-transcript'));
  if (heard.normalized && heard.normalized !== heard.text) {
    recognition.append(node('p', t('voice.trace.normalized', { text: heard.normalized }), 'voice-trace-detail'));
  }
  const sections = [recognition];
  const route = events.filter((event) => event.kind === 'route').at(-1);
  const plan = events.find((event) => event.kind === 'plan');
  const result = events.find((event) => event.kind === 'result');
  if (route) {
    const detail = route.route === 'llm' && route.parameterCount
      ? t('voice.trace.llmContext', { count: route.parameterCount })
      : t(`voice.trace.route.${route.route}`);
    const analysis = step('voice.trace.analysis', node('p', detail, 'voice-trace-detail'));
    if (plan?.actions.length) {
      const actions = node('ul', undefined, 'voice-intents');
      actions.replaceChildren(...plan.actions.map((action) => node('li', describe(action))));
      analysis.append(actions);
    } else if (plan?.message) {
      analysis.append(node('p', plan.message, 'voice-intent'));
    }
    sections.push(analysis);
  }

  if (result) {
    const outcome = result.status === 'applied'
      ? result.changes.length === 0 ? 'unchanged' : result.channel === 'device' ? 'verified' : 'demo'
      : result.status;
    const applied = step('voice.trace.changes', node('p', t(`voice.trace.result.${outcome}`), 'voice-result'));
    applied.dataset.outcome = outcome;
    if (result.changes.length > 0) applied.append(values(result.changes));
    else if (result.message && result.message !== plan?.message) {
      applied.append(node('p', result.message, 'voice-trace-detail'));
    }
    sections.push(applied);
  } else if (plan?.status === 'ok') {
    sections.push(step('voice.trace.changes', node('p', t('voice.trace.applying'), 'voice-trace-detail')));
  }
  panel.replaceChildren(...sections);
}
