/**
 * 无语音构建（`MICSTUDIO_VOICE=0`）的 main 侧替身。
 *
 * 由 `electron.vite.config.ts` 的别名替换 `./voice-assistant`：不建语音窗口、不注册
 * 语音 IPC、不 spawn worker，主进程调用点（parseVoiceLaunch / show / isOpen / stop）
 * 一行都不用改，产物里也不会带上 voice-assistant.ts 与 shared/voice。
 */

export interface VoiceLaunch {
  debug: boolean;
  input: string[];
}

export function parseVoiceLaunch(_args?: readonly string[]): VoiceLaunch | null {
  return null;
}

export class VoiceAssistant {
  constructor(..._args: unknown[]) {}

  isOpen(): boolean {
    return false;
  }

  show(_launch: VoiceLaunch): void {}

  stop(): void {}
}
