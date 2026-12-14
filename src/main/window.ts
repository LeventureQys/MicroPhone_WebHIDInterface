import { BrowserWindow, Menu } from 'electron';
import path from 'node:path';
import { windowIcon } from './window-icon';

export interface WindowSize {
  width?: number;
  height?: number;
}

export interface WindowOptions extends WindowSize {
  readonly visible?: boolean;
  /** 追加到渲染进程 argv，preload 用它接收主进程掌握的版本/区域信息 */
  readonly additionalArguments?: readonly string[];
  /** 追加到页面 URL 的查询参数（`mock=1` 这类调试开关，渲染进程用 location.search 读） */
  readonly query?: Readonly<Record<string, string>>;
}

export function createMainWindow(options: WindowOptions = {}): BrowserWindow {
  const win = new BrowserWindow({
    width: options.width ?? 1280,
    height: options.height ?? 820,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    backgroundColor: '#0b0d11',
    autoHideMenuBar: true,
    title: 'MIC STUDIO',
    icon: windowIcon,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [...(options.additionalArguments ?? [])],
    },
  });

  if (options.visible !== false) win.on('ready-to-show', () => win.show());

  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) {
    const url = new URL(devUrl);
    for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value);
    void win.loadURL(url.toString());
  } else {
    void win.loadFile(
      path.join(__dirname, '../renderer/index.html'),
      options.query ? { query: { ...options.query } } : undefined,
    );
  }

  win.webContents.on('did-fail-load', (_event, code, description) => {
    console.error('[window] did-fail-load', code, description);
  });
  win.webContents.on('console-message', (_event, _level, message) => {
    console.log('[renderer]', message);
  });

  return win;
}

export function applyWindowMenu(): void {
  Menu.setApplicationMenu(null);
}
