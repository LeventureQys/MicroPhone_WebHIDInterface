import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VoiceUiState } from '../../src/shared/voice';

vi.mock('../../src/renderer/src/voice-orb', () => ({ mountVoiceOrb: () => () => {} }));

afterEach(() => {
  delete window.voiceAssistant;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('voice window feedback', () => {
  it('keeps the reply visible in normal mode when audio playback fails and listening resumes', async () => {
    const html = readFileSync('src/renderer/voice.html', 'utf8');
    const page = new DOMParser().parseFromString(html, 'text/html').querySelector('main')!;
    document.body.replaceChildren(document.importNode(page, true));
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: vi.fn() })));
    const waiting: VoiceUiState = { phase: 'waiting', level: 0, channel: 'demo', debug: false, events: [] };
    let receive: (state: VoiceUiState) => void = () => {};
    window.voiceAssistant = {
      getState: async () => waiting,
      onState: (callback) => { receive = callback; return () => {}; },
      openStudio: async () => {},
      restart: async () => {},
    };

    await import('../../src/renderer/src/voice');
    const reply = document.querySelector<HTMLElement>('.voice-reply')!;
    const audio = document.querySelector<HTMLElement>('.voice-tts-unavailable')!;
    receive({ ...waiting, phase: 'speaking', lastReply: '没听清，请再说一次' });
    receive({ ...waiting, lastReply: '没听清，请再说一次', ttsUnavailable: true });
    expect(document.querySelector<HTMLElement>('.voice-debug')?.hidden).toBe(true);
    expect(reply.hidden).toBe(false);
    expect(reply.textContent).toContain('没听清，请再说一次');
    expect(audio.hidden).toBe(false);

    receive({ ...waiting, lastReply: '已处理这次指令', ttsUnavailable: false });
    expect(reply.textContent).toContain('已处理这次指令');
    expect(audio.hidden).toBe(true);
  });
});
