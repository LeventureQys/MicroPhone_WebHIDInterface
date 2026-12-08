import { defineConfig } from 'electron-vite';
import path from 'node:path';

// 语音助手（小唐）是可选特性：`MICSTUDIO_VOICE=0` 打包「纯上位机」版本。
// 关掉时不仅不建语音窗口/不起 worker，连语音页与语音模块都不进产物：
// main / renderer 各用一个空实现替身覆盖 import，渲染端的 voice.html 也移出构建入口。
const voiceEnabled = process.env.MICSTUDIO_VOICE !== '0';
const flags = { __MICSTUDIO_VOICE__: JSON.stringify(voiceEnabled) };

// 产物路径由 electron-vite 固定为 out/main、out/preload、out/renderer，
// 不要在 build 里写 outDir：那是 vite 的字段，不在这三个端配置的类型里。
export default defineConfig({
  main: {
    define: flags,
    resolve: voiceEnabled ? {} : {
      alias: [{ find: /^\.\/voice-assistant$/, replacement: path.resolve(__dirname, 'src/main/voice-assistant-off.ts') }],
    },
    build: { rollupOptions: { input: 'src/main/index.ts' } },
  },
  preload: {
    define: flags,
    build: { rollupOptions: { input: 'src/preload/index.ts' } },
  },
  renderer: {
    root: 'src/renderer',
    define: flags,
    resolve: {
      alias: [
        { find: '@shared', replacement: path.resolve(__dirname, 'src/shared') },
        { find: '@renderer', replacement: path.resolve(__dirname, 'src/renderer/src') },
        // 第三方 WebHID 套件（git submodule，原生 ESM，无构建步骤）；
        // vitest.config.ts 里必须配同一个别名，否则单测解析不到。
        { find: '@webhid-kit', replacement: path.resolve(__dirname, 'third_party/web_hid_utils/packages/webhid-kit/src/index.js') },
        ...(voiceEnabled ? [] : [{
          find: /^\.\/app\/voice-control$/,
          replacement: path.resolve(__dirname, 'src/renderer/src/app/voice-control-off.ts'),
        }]),
      ],
    },
    build: {
      rollupOptions: {
        input: {
          index: path.resolve(__dirname, 'src/renderer/index.html'),
          ...(voiceEnabled ? { voice: path.resolve(__dirname, 'src/renderer/voice.html') } : {}),
        },
      },
    },
  },
});
