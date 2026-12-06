import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VoiceResult, VoiceUiState } from '../../src/shared/voice';

vi.mock('../../src/renderer/src/voice-orb', () => ({ mountVoiceOrb: () => () => {} }));

afterEach(() => {
  delete window.voiceAssistant;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const waiting: VoiceUiState = { phase: 'waiting', level: 0, channel: 'demo', debug: false, events: [] };

async function mountVoiceWindow(): Promise<(state: Partial<VoiceUiState>) => void> {
  vi.resetModules();
  const html = readFileSync('src/renderer/voice.html', 'utf8');
  const page = new DOMParser().parseFromString(html, 'text/html').querySelector('main')!;
  document.body.replaceChildren(document.importNode(page, true));
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: vi.fn() })));
  let receive: (state: VoiceUiState) => void = () => {};
  window.voiceAssistant = {
    getState: async () => waiting,
    onState: (callback) => { receive = callback; return () => {}; },
    openStudio: async () => {},
    restart: async () => {},
  };

  await import('../../src/renderer/src/voice');
  return (state) => receive({ ...waiting, ...state });
}

describe('voice window feedback', () => {
  it('shows verified parameter changes without the transcript or preliminary reply', async () => {
    const receive = await mountVoiceWindow();
    const card = document.querySelector<HTMLElement>('.voice-outcome')!;
    const debug = document.querySelector<HTMLElement>('.voice-debug')!;
    const result: VoiceResult = {
      kind: 'result', status: 'applied', channel: 'device', message: '等你确认后执行',
      changes: [{ id: 'eq.band7.gain', before: -2.5, after: -1 }],
    };
    const events = [{ kind: 'heard', text: '调试转写', normalized: '' }, result] as const;

    receive({ phase: 'applying', result, events });
    receive({ result, events });
    expect(card.hidden).toBe(false);
    expect(card.dataset.outcome).toBe('applied');
    expect(card.querySelector('.voice-outcome-channel')).not.toBeNull();
    expect(card.querySelector('.voice-changes dd')?.textContent).toBe('-2.5 dB → -1 dB');
    expect(card.textContent).not.toContain(result.message);
    expect(debug.hidden).toBe(true);
    expect(debug.textContent).not.toContain('调试转写');

    receive({ debug: true, result, events });
    expect(card.hidden).toBe(true);
    expect(debug.hidden).toBe(false);
    expect(debug.textContent).toContain('调试转写');
    expect(debug.querySelector('.voice-changes dd')?.textContent).toBe('-2.5 dB → -1 dB');
  });

  it('keeps confirmation and failed verification distinct from an unchanged result', async () => {
    const receive = await mountVoiceWindow();
    const card = document.querySelector<HTMLElement>('.voice-outcome')!;
    for (const [status, expected, message] of [
      ['needs_confirm', 'needs_confirm', '要开启麦克风静音吗？'],
      ['failed', 'failed', '设备状态未能确认，请查看当前设置'],
      ['applied', 'unchanged', '参数已经是这个值'],
    ] as const) {
      receive({ result: { kind: 'result', status, changes: [], message } });
      expect(card.dataset.outcome).toBe(expected);
      if (status === 'applied') expect(card.textContent).not.toContain(message);
      else expect(card.textContent).toContain(message);
      expect(card.querySelector('.voice-changes')).toBeNull();
    }
    receive({ phase: 'listening' });
    expect(card.hidden).toBe(true);
  });

  it('keeps long changes collapsed across microphone level updates', async () => {
    const receive = await mountVoiceWindow();
    const card = document.querySelector<HTMLElement>('.voice-outcome')!;
    const result: VoiceResult = {
      kind: 'result', status: 'applied', channel: 'demo', message: '',
      changes: [1, 2, 3, 4, 5].map((band) => ({ id: `eq.band${band}.gain`, before: 0, after: 1 })),
    };
    receive({ result });
    const more = card.querySelector('details')!;
    expect(more.open).toBe(false);
    expect(card.querySelectorAll(':scope > .voice-changes dt')).toHaveLength(3);
    expect(more.querySelectorAll('dt')).toHaveLength(2);
    more.open = true;
    receive({ result: { ...result }, level: 0.5 });
    expect(card.querySelector('details')).toBe(more);
    expect(more.open).toBe(true);
  });
});
