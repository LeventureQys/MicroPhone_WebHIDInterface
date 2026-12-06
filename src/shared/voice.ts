import type { EqBandWrite, ParamWrite } from '../renderer/src/device/transport';

export const VOICE_IPC = {
  state: 'voice:state',
  subscribe: 'voice:subscribe',
  openStudio: 'voice:open-studio',
  restart: 'voice:restart',
  request: 'voice:request',
  reply: 'voice:reply',
  channel: 'voice:channel',
} as const;

export const VOICE_WINDOW_ARG = '--micstudio-voice-window';

export type VoicePhase = 'starting' | 'warming' | 'reconnecting' | 'waiting' | 'listening' | 'transcribing' |
  'thinking' | 'applying' | 'confirming' | 'speaking' | 'error';
export type VoiceChannel = 'demo' | 'device' | 'unavailable';

export interface VoiceParamChange {
  readonly id: string;
  readonly before: number;
  readonly after: number;
}

export type VoiceDebugAction =
  | { kind: 'tune'; target: string; direction: string; strength: string }
  | { kind: 'eq'; band?: number; centerHz?: number; field?: string; direction: string; strength: string }
  | { kind: 'toggle'; target: string; on: boolean }
  | { kind: 'set' | 'offset'; param: string; value: number }
  | { kind: 'scene'; scene: string }
  | { kind: 'tone'; tone: string }
  | { kind: 'undo' }
  | { kind: 'recipe'; recipe: string }
  | { kind: 'control'; action: 'confirm' | 'cancel' | 'undo' };

export type VoiceDebugEvent =
  | { kind: 'heard'; text: string; normalized: string }
  | { kind: 'route'; route: 'rule' | 'llm' | 'control' | 'fallback'; parameterCount?: number }
  | { kind: 'plan'; status: 'ok' | 'clarify' | 'unsupported'; actions: readonly VoiceDebugAction[]; message: string }
  | {
      kind: 'result'; status: 'applied' | 'needs_confirm' | 'rejected' | 'failed';
      channel?: VoiceChannel; changes: readonly VoiceParamChange[]; message: string;
    };

export interface VoiceUiState {
  readonly inputLabel?: string;
  readonly lastReply?: string;
  readonly ttsUnavailable?: boolean;
  readonly phase: VoicePhase;
  readonly level: number;
  readonly debug: boolean;
  readonly channel: VoiceChannel;
  readonly events: readonly VoiceDebugEvent[];
}

export interface VoiceUiApi {
  getState(): Promise<VoiceUiState>;
  onState(cb: (state: VoiceUiState) => void): () => void;
  openStudio(): Promise<void>;
  restart(): Promise<void>;
}

export interface VoiceState {
  readonly target: string;
  readonly channel: VoiceChannel;
  readonly params: Readonly<Record<string, number>>;
  readonly bands: readonly number[];
}

export type StudioVoiceOperation =
  | { readonly v: 1; readonly op: 'read' }
  | {
      readonly v: 1;
      readonly op: 'write';
      readonly target: string;
      readonly basis?: Readonly<Record<string, number>>;
      readonly writes: readonly ParamWrite[];
      readonly bands: readonly EqBandWrite[];
    };

export interface StudioVoiceRequest {
  readonly id: number;
  readonly operation: StudioVoiceOperation;
}

export type StudioVoiceReply = { readonly id: number } & (
  | { readonly ok: true; readonly state: VoiceState }
  | { readonly ok: false; readonly error: string }
);

declare global {
  interface Window {
    voiceAssistant?: VoiceUiApi;
  }
}
