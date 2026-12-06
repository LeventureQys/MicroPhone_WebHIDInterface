import type { VoiceDebugAction, VoiceDebugEvent } from '../../shared/voice';
import { t } from './i18n';
import { formatVoiceValue, voiceChanges, voiceNode as node, voiceParameterName } from './voice-result';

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
      return t('voice.set', { parameter: voiceParameterName(action.param), value: formatVoiceValue(action.param, action.value) });
    case 'offset':
      return t('voice.offset', { parameter: voiceParameterName(action.param), value: (action.value > 0 ? '+' : '') + formatVoiceValue(action.param, action.value) });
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
    if (result.changes.length > 0) applied.append(voiceChanges(result.changes));
    else if (result.message && result.message !== plan?.message) {
      applied.append(node('p', result.message, 'voice-trace-detail'));
    }
    sections.push(applied);
  } else if (plan?.status === 'ok') {
    sections.push(step('voice.trace.changes', node('p', t('voice.trace.applying'), 'voice-trace-detail')));
  }
  panel.replaceChildren(...sections);
}
