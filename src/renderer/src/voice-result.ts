import type { VoiceParamChange, VoiceResult } from '../../shared/voice';
import { findParam } from './domain/params';
import { t } from './i18n';
import { isBooleanSpec } from './ui/views/param-list';

export function voiceNode<K extends keyof HTMLElementTagNameMap>(
  tag: K, content?: string, className?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (content) element.textContent = content;
  if (className) element.className = className;
  return element;
}

export function formatVoiceValue(id: string, value: number): string {
  const field = id.match(/^eq\.band[1-7]\.(type|freq|gain|q)$/)?.[1];
  if (field === 'type') return t('eq.type.' + value);
  const spec = findParam(id);
  if (spec && isBooleanSpec(spec)) return t(value ? 'voice.value.on' : 'voice.value.off');
  const unit = field === 'freq' ? 'Hz' : field === 'gain' ? 'dB' : spec?.unit;
  const formatted = new Intl.NumberFormat(document.documentElement.lang, { maximumFractionDigits: 4 }).format(value);
  return unit ? [formatted, unit].join(' ') : formatted;
}

export function voiceParameterName(id: string): string {
  const band = /^eq\.band([1-7])\.(type|freq|gain|q)$/.exec(id);
  if (band) return t('voice.eqBandField', { band: band[1], field: t('eq.column.' + band[2]) });
  const spec = findParam(id);
  if (!spec) return id;
  const label = t('param.' + id + '.label');
  if (['comp', 'limit', 'noisegate'].includes(spec.module) && !id.endsWith('.Enable')) {
    return t('voice.moduleParameter', { module: t('module.' + spec.module), label });
  }
  return label;
}

export function voiceChanges(changes: readonly VoiceParamChange[]): HTMLElement {
  const list = voiceNode('dl', undefined, 'voice-changes');
  for (const { id, before, after } of changes) {
    const change = voiceNode('div');
    const numeric = voiceNode('dd');
    numeric.append(
      voiceNode('span', formatVoiceValue(id, before), 'voice-before'),
      ' → ',
      voiceNode('strong', formatVoiceValue(id, after)),
    );
    change.append(voiceNode('dt', voiceParameterName(id)), numeric);
    list.append(change);
  }
  return list;
}

const PREVIEW_COUNT = 3;

export function renderVoiceResult(card: HTMLElement, result: VoiceResult | undefined): void {
  card.hidden = !result;
  card.replaceChildren();
  if (!result) return;

  const changes = result.status === 'applied' ? result.changes : [];
  const outcome = result.status === 'applied' && changes.length === 0 ? 'unchanged' : result.status;
  card.dataset.outcome = outcome;
  const heading = voiceNode('div', undefined, 'voice-outcome-heading');
  heading.setAttribute('role', 'status');
  const mark = voiceNode('span', undefined, 'voice-outcome-mark');
  mark.setAttribute('aria-hidden', 'true');
  const copy = voiceNode('div', undefined, 'voice-outcome-copy');
  const title = voiceNode('h2', t('voice.outcome.' + outcome, { count: changes.length }));
  copy.append(title);
  if (result.status !== 'applied' && result.message) copy.append(voiceNode('p', result.message));
  heading.append(mark, copy);
  if (changes.length && (result.channel === 'device' || result.channel === 'demo')) {
    const key = result.channel === 'device' ? 'voice.outcome.device' : 'voice.channel.demo';
    heading.append(voiceNode('span', t(key), 'voice-outcome-channel'));
  }
  card.append(heading);

  if (changes.length) card.append(voiceChanges(changes.slice(0, PREVIEW_COUNT)));
  if (changes.length > PREVIEW_COUNT) {
    const more = voiceNode('details', undefined, 'voice-outcome-more');
    const count = changes.length - PREVIEW_COUNT;
    more.append(voiceNode('summary', t('voice.outcome.more', { count })), voiceChanges(changes.slice(PREVIEW_COUNT)));
    card.append(more);
  }
}
