import type { VoiceUiState } from '../../shared/voice';
import { currentLang, t } from './i18n';
import { renderVoiceTrace } from './voice-debug';
import { mountVoiceOrb } from './voice-orb';
import { renderVoiceResult } from './voice-result';
import './styles/voice.css';

const page = document.querySelector<HTMLElement>('.voice')!;
const phase = document.querySelector<HTMLElement>('.voice-phase')!;
const hint = document.querySelector<HTMLElement>('.voice-hint')!;
const outcome = document.querySelector<HTMLElement>('.voice-outcome')!;
const status = document.querySelector<HTMLElement>('.voice-state')!;
const channel = document.querySelector<HTMLElement>('.voice-channel')!;
const open = document.querySelector<HTMLButtonElement>('.voice-open')!;
const restart = document.querySelector<HTMLButtonElement>('.voice-restart')!;
const debug = document.querySelector<HTMLElement>('.voice-debug')!;
const trace = debug.querySelector<HTMLElement>('.voice-trace')!;
const api = window.voiceAssistant;
const setOrb = mountVoiceOrb(document.querySelector<HTMLCanvasElement>('.orb')!);
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

document.documentElement.lang = currentLang();
document.title = t('voice.title');
document.querySelector('.voice-name')!.textContent = t('voice.name');
open.textContent = t('voice.open');
restart.textContent = t('voice.restart');
debug.querySelector('h2')!.textContent = t('voice.debug');
trace.setAttribute('aria-label', t('voice.debug'));

let lastTrace = '';
let lastResult = '';
let lastPhase: VoiceUiState['phase'] | undefined;
let statusAnimation: Animation | undefined;
reducedMotion.addEventListener('change', () => {
  if (reducedMotion.matches) statusAnimation?.cancel();
});

function render(state: VoiceUiState): void {
  page.dataset.phase = state.phase;
  page.dataset.channel = state.channel;
  page.dataset.debug = String(state.debug);
  const result = state.debug ? undefined : state.result;
  page.dataset.result = String(!!result);
  setOrb(state.phase, state.level);
  if (lastPhase !== state.phase) {
    phase.textContent = t(`voice.phase.${state.phase}`);
    statusAnimation?.cancel();
    if (!reducedMotion.matches) {
      statusAnimation = status.animate(
        [{ opacity: .35, transform: 'translateY(5px)' }, { opacity: 1, transform: 'translateY(0)' }],
        { duration: 340, easing: 'cubic-bezier(.24,.72,.34,1)' },
      );
    }
    lastPhase = state.phase;
  }
  const hintText = state.phase === 'waiting' && state.inputLabel
    ? t('voice.hint.waitingInput', { label: state.inputLabel }) : t(`voice.hint.${state.phase}`);
  if (hint.textContent !== hintText) hint.textContent = hintText;
  channel.textContent = t(`voice.channel.${state.channel}`);
  const resultKey = result ? JSON.stringify(result) : '';
  if (resultKey !== lastResult) {
    renderVoiceResult(outcome, result);
    lastResult = resultKey;
  }
  restart.hidden = state.phase !== 'error';
  debug.hidden = !state.debug;
  const content = state.debug ? JSON.stringify(state.events) : '';
  if (content !== lastTrace) {
    renderVoiceTrace(trace, state.events);
    lastTrace = content;
  }
}

render({ phase: 'starting', level: 0, channel: 'unavailable', debug: false, events: [] });
if (api) {
  void api.getState().then(render);
  api.onState(render);
  open.addEventListener('click', () => { void api.openStudio(); });
  restart.addEventListener('click', () => { void api.restart(); });
}
