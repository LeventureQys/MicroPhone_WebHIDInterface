/**
 * 无语音构建（`MICSTUDIO_VOICE=0`）的渲染端替身。
 *
 * 由 `electron.vite.config.ts` 的别名替换 `./app/voice-control`：不注册语音请求回调，
 * 也不会把 `tools/voice/contract/targets` 打进渲染包。入口 main.ts 的调用点保持不变。
 */
import type { MicStudioApi } from '../../../shared/types';
import type { DeviceLink } from '../device/link';
import type { AppStore } from '../domain/state';

export function installVoiceControl(_api: MicStudioApi, _store: AppStore, _link: DeviceLink): void {
  // 纯上位机构建：没有语音助手
}
