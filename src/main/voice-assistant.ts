import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import {
  VOICE_IPC,
  VOICE_WINDOW_ARG,
  type StudioVoiceReply,
  type StudioVoiceRequest,
  type VoiceChannel,
  type VoiceDebugEvent,
  type VoiceUiState,
} from '../shared/voice';

export type VoiceLaunch = { debug: boolean; input: string[] };

const WINDOW_SIZE = { normal: [430, 510], debug: [880, 610] } as const;

export function parseVoiceLaunch(args: string[]): VoiceLaunch | null {
  const debug = args.includes('--voice-debug');
  if (!debug && !args.includes('--voice-assistant')) return null;
  const wav = args.find((arg) => arg.startsWith('--voice-wav='));
  const text = args.find((arg) => arg.startsWith('--voice-text='));
  return { debug, input: wav ? ['--wav', wav.slice(12)] : text ? ['--text', text.slice(13)] : [] };
}

type WorkerMessage =
  | ({ type: 'request' } & StudioVoiceRequest)
  | { type: 'state'; phase?: VoiceUiState['phase']; level?: number; inputLabel?: string; ttsUnavailable?: boolean }
  | { type: 'diagnostic'; event: VoiceDebugEvent };

export class VoiceAssistant {
  private window: BrowserWindow | null = null;
  private worker: ChildProcess | null = null;
  private launch: VoiceLaunch = { debug: false, input: [] };
  private state: VoiceUiState = { phase: 'starting', level: 0, debug: false, channel: 'unavailable', events: [] };
  private updateTimer: ReturnType<typeof setTimeout> | null = null;
  private nextRequest = 0;
  private readonly requests = new Map<number, { id: number; timer: ReturnType<typeof setTimeout> }>();

  constructor(private readonly studio: () => BrowserWindow | null, showStudio: () => void) {
    const fromVoice = (event: IpcMainInvokeEvent): boolean =>
      event.sender === this.window?.webContents && event.senderFrame === event.sender.mainFrame;
    const fromStudio = (event: IpcMainEvent): boolean =>
      event.sender === this.studio()?.webContents && event.senderFrame === event.sender.mainFrame;
    ipcMain.handle(VOICE_IPC.state, (event) => fromVoice(event) ? this.publicState() : null);
    ipcMain.handle(VOICE_IPC.openStudio, (event) => {
      if (fromVoice(event)) showStudio();
    });
    ipcMain.handle(VOICE_IPC.restart, (event) => {
      if (fromVoice(event) && this.state.phase === 'error' && !this.worker) this.start();
    });
    ipcMain.on(VOICE_IPC.channel, (event, channel: VoiceChannel) => {
      if (fromStudio(event)) this.update({ channel });
    });
    ipcMain.on(VOICE_IPC.reply, (event, reply: StudioVoiceReply) => {
      if (!fromStudio(event)) return;
      const pending = this.requests.get(reply.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.requests.delete(reply.id);
      this.reply({ ...reply, id: pending.id });
    });
  }

  isOpen(): boolean {
    return this.window !== null && !this.window.isDestroyed();
  }

  show(launch: VoiceLaunch): void {
    const [width, height] = launch.debug ? WINDOW_SIZE.debug : WINDOW_SIZE.normal;
    if (this.window) {
      this.launch = this.worker ? { ...this.launch, debug: launch.debug } : launch;
      this.window.setSize(width, height);
      this.update({ debug: launch.debug });
      if (this.window.isMinimized()) this.window.restore();
      this.window.show();
      this.window.focus();
      if (!this.worker) this.start();
      return;
    }
    this.launch = launch;
    const win = new BrowserWindow({
      width,
      height,
      minWidth: 360,
      minHeight: 420,
      autoHideMenuBar: true,
      title: 'MIC STUDIO',
      show: false,
      backgroundColor: '#101820',
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        additionalArguments: [VOICE_WINDOW_ARG],
        partition: 'micstudio-voice',
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    this.window = win;
    this.studio()?.webContents.setBackgroundThrottling(false);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.session.setPermissionCheckHandler(() => false);
    win.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    win.webContents.session.setDevicePermissionHandler(() => false);
    win.once('ready-to-show', () => win.show());
    win.once('closed', () => {
      this.window = null;
      this.stop();
      const studio = this.studio();
      studio?.webContents.setBackgroundThrottling(true);
      if (studio && !studio.isVisible()) studio.close();
    });
    const dev = process.env.ELECTRON_RENDERER_URL;
    const page = dev ? win.loadURL(new URL('voice.html', dev).href) :
      win.loadFile(path.join(__dirname, '../renderer/voice.html'));
    void page.catch((error: Error) => console.error('[voice]', error.message));
    this.start();
  }

  stop(): void {
    for (const { timer } of this.requests.values()) clearTimeout(timer);
    this.requests.clear();
    if (this.worker?.connected) this.worker.disconnect();
    this.worker = null;
  }

  private start(): void {
    this.update({ phase: 'starting', debug: this.launch.debug, level: 0, events: [], inputLabel: '',
      lastReply: '', ttsUnavailable: false });
    const root = app.getAppPath();
    const script = path.join(root, 'tools', 'voice', 'studio-worker.mjs');
    const node = [
      path.join(root, 'runtime', 'node', 'node.exe'),
      process.env.MICSTUDIO_NODE,
      path.join(app.getPath('home'), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
    ].find((item) => item && existsSync(item)) ?? 'node.exe';
    if (!existsSync(script)) {
      console.error('[voice] Voice runtime files are missing.');
      this.update({ phase: 'error' });
      return;
    }
    const child = spawn(node, [
      '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--import', './tools/voice/register-loader.mjs',
      script, ...this.launch.input,
    ], {
      cwd: root,
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
    });
    this.worker = child;
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      if (this.worker === child) console.error('[voice]', chunk.trim());
    });
    child.on('message', (message: WorkerMessage) => {
      if (this.worker !== child) return;
      if (message.type === 'diagnostic') {
        const { event } = message;
        const events = event.kind === 'heard' ? [] : this.state.events;
        this.update({ events: [...events, event], ...(event.kind === 'result' ? { lastReply: event.message } : {}) });
      }
      if (message.type === 'state') {
        const { phase, level, inputLabel, ttsUnavailable } = message;
        this.update({
          ...(phase ? { phase, level: 0 } : {}),
          ...(phase === 'listening' || phase === 'transcribing' ? { lastReply: '' } : {}),
          ...(typeof level === 'number' ? { level } : {}),
          ...(typeof inputLabel === 'string' ? { inputLabel } : {}),
          ...(typeof ttsUnavailable === 'boolean' ? { ttsUnavailable } : {}),
        });
      }
      if (message.type === 'request') this.forward(message);
    });
    const exited = (code: number | null): void => {
      if (this.worker !== child) return;
      this.stop();
      if (code !== 0 || this.launch.input.length === 0) this.update({ phase: 'error', level: 0 });
    };
    child.on('error', (error) => {
      console.error('[voice]', error.message);
      exited(null);
    });
    child.once('exit', exited);
  }

  private forward({ id, operation }: StudioVoiceRequest): void {
    const studio = this.studio();
    if (!studio || studio.isDestroyed()) {
      this.reply({ id, ok: false, error: 'MIC STUDIO is closed' });
      return;
    }
    const requestId = ++this.nextRequest;
    const timer = setTimeout(() => {
      this.requests.delete(requestId);
      this.reply({ id, ok: false, error: 'MIC STUDIO request timed out' });
    }, 8000);
    this.requests.set(requestId, { id, timer });
    studio.webContents.send(VOICE_IPC.request, { id: requestId, operation });
  }

  private reply(reply: StudioVoiceReply): void {
    if (this.worker?.connected) this.worker.send({ type: 'reply', ...reply }, () => {});
  }

  private publicState(): VoiceUiState {
    return this.state.debug ? this.state : { ...this.state, events: [] };
  }

  private update(state: Partial<VoiceUiState>): void {
    this.state = { ...this.state, ...state };
    if (!this.window || this.updateTimer) return;
    this.updateTimer = setTimeout(() => {
      this.updateTimer = null;
      this.window?.webContents.send(VOICE_IPC.subscribe, this.publicState());
    }, 50);
  }
}
