import { findParam, findParamByAddr } from '../domain/params';
import { DEFAULT_REPORT_IDS, type ReportIds } from './protocol';
import { ParamSession, levelToDb } from './proto/session';
import type { WordPair } from './proto/codec';
import { defaultClock, defaultTimers, TIMING, type Clock, type Timers, type TimingOverrides } from './proto/timing';
import {
  EQ_BAND_BASE,
  EQ_BAND_COUNT,
  EQ_BAND_STRIDE,
  EQ_FIELD_ORDER,
  eqBandAddr,
  findRegister,
  fromRaw,
  toRaw,
} from './registers';
import type {
  DeviceBoundTransport,
  DiagEntry,
  EqBandField,
  EqBandWrite,
  LevelFrame,
  ParamEcho,
  ParamReadResult,
  ParamWrite,
  SelfCheckResult,
  SelfCheckStep,
  SessionStats,
  SyncPhase,
  TransportError,
  TransportState,
} from './transport';
import type { WebHidDeviceHandle } from './webhid/types';

export interface WebHidTransportOptions {
  /** 设备句柄；`open()` 会按需 `device.open()`，并要求句柄带 `sendReport` */
  readonly device: WebHidDeviceHandle;
  readonly reportIds?: ReportIds;
  readonly clock?: Clock;
  readonly timers?: Timers;
  readonly timing?: TimingOverrides;
}

/**
 * 自检结果的形状在 `transport.ts` 里定义一次（`DeviceBoundTransport.selfCheck?` 要用），
 * 这里只转出，避免两处结构重复漂移。
 */
export type { SelfCheckResult, SelfCheckStep } from './transport';

/** 输出通道没有采集通路（R5-4）：`outputValid` 恒 false，两栏由界面显示 — */
const SILENT_DB = -96;
/** 峰值保持的线性回落窗口（§6.5 / 任务书 §4.3 第 5 条） */
const PEAK_DECAY_MS = 300;
/** 未开会话时的统计基线（诊断面板未连接状态用） */
const ZERO_STATS: SessionStats = Object.freeze({
  outFrames: 0,
  inFrames: 0,
  crcErrors: 0,
  timeouts: 0,
  retries: 0,
  droppedPolls: 0,
  queueDepth: 0,
});

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (Array.isArray(data)) return Uint8Array.from(data as number[]);
  return null;
}

/** 会话 reject 的 `Error` 上挂着原始 `TransportError`（3.1 的口径），拿不到就归为通道错误 */
function transportErrorOf(cause: unknown): TransportError {
  const wrapped = (cause as { transportError?: TransportError } | null)?.transportError;
  if (wrapped) return wrapped;
  return { kind: 'disconnected', message: messageOf(cause) };
}

/**
 * EQ 段地址反查：`0x2027` 起每段 5 个，段内顺序 enable/type/freq/gain/q。
 *
 * 段使能（段内偏移 0）不算可回填字段——B7 规定设备不回填、上位机也不写；
 * 返回 null 表示"这条上报没有本地模型"，调用方直接忽略。
 */
function bandFieldOf(addr: number): { readonly band: number; readonly field: EqBandField } | null {
  if (addr < EQ_BAND_BASE || addr >= EQ_BAND_BASE + EQ_BAND_COUNT * EQ_BAND_STRIDE) return null;
  const offset = addr - EQ_BAND_BASE;
  const field = EQ_FIELD_ORDER[offset % EQ_BAND_STRIDE];
  if (field === 'enable') return null;
  return { band: Math.floor(offset / EQ_BAND_STRIDE) + 1, field };
}

/**
 * 真实设备的 Transport：把 `ParamSession`（纯协议）接到 WebHID 句柄上。
 *
 * 分工：超时、重试、写合并、轮询节流全在 3.1 的 `ParamSession` 里，
 * 本类只做四件事——报文出入（`sendReport` / `inputreport`）、参数 id ↔ 地址换算、
 * 电平映射与峰值保持、把会话事件翻成 `Transport` 事件。
 */
export class WebHidTransport implements DeviceBoundTransport {
  readonly kind = 'webhid' as const;
  /**
   * DFU 进 Bootloader 后设备会复位重枚举，句柄要换成新枚举出来的那个（`reopen()`），
   * 所以内部可变、对外只给 getter——升级全程是同一个 `WebHidTransport` 实例，
   * 控制器挂在 `onInputBytes` 上的订阅才不会因为换句柄而断。
   */
  private _device: WebHidDeviceHandle;
  readonly reportIds: ReportIds;

  private readonly _clock: Clock;
  private readonly _timers: Timers;
  private readonly _timing: typeof TIMING;
  private _commandTail: Promise<void> = Promise.resolve();
  private _lastReportAt = Number.NEGATIVE_INFINITY;
  private _lastCommandKind: 'parameter' | 'dfu' | null = null;

  private readonly _levelListeners = new Set<(frame: LevelFrame) => void>();
  private readonly _stateListeners = new Set<(state: TransportState) => void>();
  private readonly _syncListeners = new Set<(phase: SyncPhase) => void>();
  private readonly _echoListeners = new Set<(echo: ParamEcho) => void>();
  private readonly _errorListeners = new Set<(error: TransportError) => void>();
  private readonly _diagListeners = new Set<(entry: DiagEntry) => void>();
  private readonly _inputListeners = new Set<(bytes: Uint8Array) => void>();

  private _session: ParamSession | null = null;
  private _state: TransportState = 'idle';
  private _listening = false;
  private _suspended = false;
  private _drainingForDfu = false;
  private _resetting = false;
  /**
   * 挂起期间收到的 `disconnect`（DFU 里设备复位重枚举是这个事件，不算拔线）。
   * 但升级失败后要区分"设备还在"与"句柄已经没了"，否则重试会把帧发到死句柄上。
   */
  private _handleLost = false;
  private _lastPeak: number | null = null;
  private _lastLevelAt: number | null = null;
  /** 最后一条 IN 报告的时刻；入站看门狗据此判"设备不说话" */
  private _lastInboundAt = 0;
  /**
   * 电平轮询是否开着（`0x12` 读 `0x2057`）。由 `DeviceLink` 按"电平是不是走音频输入"设定，
   * 跨 sync / DFU resume 保留：关掉之后重建会话也不许自己开回来。
   */
  private _levelPolling = true;
  /** 写后宽限的截止时刻：设备落 Flash 时静默不算掉线（真机 2026-10-27） */
  private _writeGraceUntil = 0;
  private _watchdogTimer: unknown = null;

  constructor(options: WebHidTransportOptions) {
    this._device = options.device;
    this.reportIds = options.reportIds ?? DEFAULT_REPORT_IDS;
    this._clock = options.clock ?? defaultClock();
    this._timers = options.timers ?? defaultTimers();
    this._timing = { ...TIMING, ...options.timing };
  }

  /** 当前绑定的设备句柄；DFU 重枚举后由 `reopen()` 替换 */
  get device(): WebHidDeviceHandle {
    return this._device;
  }

  state(): TransportState {
    return this._state;
  }

  async open(): Promise<void> {
    if (this._state === 'connecting') return;
    // DFU 挂起期间 `_suspended` 为真但 state 仍是 ready（`suspend()` 不动状态机）：
    // 直接 return 会让"升级失败后重新打开设备"变成一次必然超时的回读，见 `resume()`。
    if (this._suspended) {
      await this.resume();
      return;
    }
    // 裸通道（`reopen()` 后没有参数会话）不能算"已打开"，要补建会话
    if (this._state === 'ready' && this._session !== null) return;
    this._setState('connecting');
    if (!(await this._bindDevice())) return;
    await this._startSession();
  }

  /**
   * 只开设备、挂入站监听，不建参数会话、不回读。
   *
   * DFU 用：设备进 Bootloader 后已经不会说参数协议，`reopen()` 后由升级会话直接发 SigmaBus 帧。
   * 保持同一个 transport 实例，`onInputBytes` / `onError` 的订阅在换句柄后依然有效。
   */
  async reopen(handle: WebHidDeviceHandle): Promise<void> {
    this._stopWatchdog();
    this._unlisten(this._device);
    const previous = this._device;
    const session = this._session;
    this._session = null;
    session?.dispose();
    this._device = handle;
    // 旧句柄的系统 HID 写可能仍阻塞，换句柄后新命令可以继续发送。
    if (previous !== handle) this._commandTail = Promise.resolve();
    this._suspended = true;
    this._handleLost = false;
    this._lastPeak = null;
    this._lastLevelAt = null;
    this._lastInboundAt = this._clock.now();
    this._setState('connecting');
    if (!(await this._bindDevice())) return;
    this._setState('ready');
    if (previous !== handle && previous.opened) {
      // 旧句柄已随复位失效；close 失败没有意义，也不该盖住新句柄已就绪的事实
      void previous.close().catch(() => undefined);
    }
  }

  /**
   * 退出 DFU 挂起（升级失败 / 中止的收场）：清掉挂起标记与看门狗，参数会话原样保留。
   *
   * 只清标记不动会话：设备可能停在 Bootloader，`resume()` 的同步会白等到超时；
   * 由调用方决定是"试着恢复参数通道"还是"保留裸通道继续刷固件"。
   */
  cancelDfu(): void {
    this._suspended = false;
    this._handleLost = false;
    this._stopWatchdog();
  }

  /** 挂起期间设备是真的拔了（还是只是复位重枚举）；`reacquire()` 据此决定要不要换句柄 */
  handleLost(): boolean {
    return this._handleLost;
  }

  private async _bindDevice(): Promise<boolean> {
    const device = this._device;
    try {
      if (!device.opened) await device.open();
    } catch (error) {
      this._fail({ kind: 'disconnected', message: `打开设备失败：${messageOf(error)}` });
      return false;
    }

    if (typeof device.sendReport !== 'function') {
      // 没有出站通路就无法承载参数协议：宁可整条链路报错，也不要留下"看起来已连接"的假象
      this._fail({ kind: 'disconnected', message: '设备句柄没有 sendReport，无法发送参数帧' });
      return false;
    }
    this._listen(device);
    // 能打开就说明句柄是活的：之前挂起期间记下的"已断开"作废
    this._handleLost = false;
    return true;
  }

  /** 建参数会话并完成一次回读；DFU 之后 `resume()` 也走这里 */
  private async _startSession(): Promise<void> {
    const stale = this._session;
    this._session = null;
    // 旧会话可能还挂着轮询定时器：换会话前必须销毁，否则两套定时器会一起发帧
    stale?.dispose();
    this._setState('connecting');
    const session = new ParamSession({
      send: (reports, signal, onStart) => this.sendCommand(reports, signal, { onStart }),
      reportIds: this.reportIds,
      clock: this._clock,
      timers: this._timers,
      timing: this._timing,
      onPhase: (phase) => this._handlePhase(phase),
      onEcho: (addr, raw) => this._handleEcho(addr, raw),
      onError: (error) => {
        // 致命错误统一由 _handlePhase('error') 派发一次 disconnected，这里只转发可恢复的本地错误
        if (this._session?.phase() === 'error') return;
        this._emit(this._errorListeners, error);
      },
      onDiag: (entry) => this._emit(this._diagListeners, entry),
      onLevel: (sample) => this._handleLevel(sample.raw, sample.at),
    });
    this._session = session;
    // 轮询在同步完成后自动开启（S-e 末尾的 startPolling 只看这个开关），
    // 因此必须在 sync() 之前置位，否则电平永远不来（R5）
    session.setPolling(this._levelPolling);

    try {
      await session.sync();
    } catch (error) {
      this._fail(transportErrorOf(error));
      return;
    }
    this._suspended = false;
    this._setState('ready');
    // 没有周期请求就没有"设备沉默"可判，看门狗只在轮询开着时值守
    if (this._levelPolling) this._startWatchdog();
  }

  /** 参数与 DFU 共用一个出站队列，换协议时也要给设备留出处理上一条命令的时间。 */
  sendCommand(
    reports: readonly Uint8Array[],
    signal: AbortSignal,
    { kind = 'parameter', onStart }: { kind?: 'parameter' | 'dfu'; onStart?: () => void } = {},
  ): Promise<void> {
    const device = this._device;
    const command = this._commandTail.then(async () => {
      if (signal.aborted) return;
      const commandGapMs = kind === 'dfu' && this._lastCommandKind === 'dfu'
        ? this._timing.dfuCommandGapMs
        : this._timing.hidCommandGapMs;
      const reportGapMs = kind === 'dfu' ? this._timing.dfuReportGapMs : 0;
      const wait = this._lastReportAt + commandGapMs - this._clock.now();
      if (wait > 0) await this._wait(wait);
      const sendReport = device.sendReport;
      if (typeof sendReport !== 'function') throw new Error('设备句柄没有 sendReport');
      for (const [index, report] of reports.entries()) {
        if (signal.aborted) return;
        if (device !== this._device || !device.opened || this._handleLost || this._state === 'idle') {
          throw new Error('设备已断开，无法发送 HID 命令');
        }
        if (index === 0) onStart?.();
        if (signal.aborted) return;
        this._lastReportAt = this._clock.now();
        this._lastCommandKind = kind;
        await sendReport.call(device, this.reportIds.out, report);
        if (index + 1 < reports.length && reportGapMs > 0) await this._wait(reportGapMs);
      }
    });
    this._commandTail = command.catch(() => undefined);
    return command;
  }

  async close(): Promise<void> {
    this._stopWatchdog();
    this._unlisten(this.device);
    const session = this._session;
    this._session = null;
    session?.dispose();
    this._lastPeak = null;
    this._lastLevelAt = null;
    this._suspended = false;
    this._handleLost = false;
    this._setState('idle');
  }

  write(updates: readonly ParamWrite[]): void {
    const pairs: WordPair[] = [];
    for (const update of updates ?? []) {
      const spec = findParam(update.id);
      if (!spec) {
        this._emit(this._errorListeners, {
          kind: 'len',
          id: update.id,
          message: `未知参数 id：${update.id}`,
        });
        continue;
      }
      if (spec.readonly) {
        // R2-3/R3-3：只读参数一帧都不发，错误经 onError 上报，由 store 侧提示
        this._emit(this._errorListeners, {
          kind: 'readOnly',
          id: spec.id,
          addr: spec.addr,
          message: `只读参数不接受写入：${spec.id}`,
        });
        continue;
      }
      const register = findRegister(spec.addr);
      if (!register) {
        this._emit(this._errorListeners, {
          kind: 'len',
          id: spec.id,
          message: `参数缺少寄存器定义：${spec.id}`,
        });
        continue;
      }
      pairs.push({ addr: spec.addr, raw: toRaw(register, update.value) });
    }
    const session = this._session;
    if (session === null || pairs.length === 0) return;
    if (this._suspended || this._resetting) return;
    this._noteWrite();
    session.write(pairs);
  }

  /**
   * EQ 可调段写入：段号 1..7 → `eqBandAddr(band-1, field)`，工程量经寄存器规格换算成原始值。
   * 与标量共用 `ParamSession` 的节流与合并——同段的四个字段地址相邻，会被合成一条 `0x11`。
   */
  writeBands(updates: readonly EqBandWrite[]): void {
    const pairs: WordPair[] = [];
    for (const update of updates ?? []) {
      if (!Number.isInteger(update.band) || update.band < 1 || update.band > EQ_BAND_COUNT) {
        this._emit(this._errorListeners, {
          kind: 'range',
          message: `EQ 段号越界（应为 1..${EQ_BAND_COUNT}）：${update.band}`,
        });
        continue;
      }
      const register = findRegister(eqBandAddr(update.band - 1, update.field));
      if (!register) {
        this._emit(this._errorListeners, {
          kind: 'len',
          message: `EQ 字段缺少寄存器定义：band ${update.band}.${update.field}`,
        });
        continue;
      }
      pairs.push({ addr: register.addr, raw: toRaw(register, update.value) });
    }
    const session = this._session;
    if (session === null || pairs.length === 0) return;
    if (this._suspended || this._resetting) return;
    this._noteWrite();
    session.write(pairs);
  }

  onLevels(cb: (frame: LevelFrame) => void): () => void {
    this._levelListeners.add(cb);
    return () => {
      this._levelListeners.delete(cb);
    };
  }

  onStateChange(cb: (state: TransportState) => void): () => void {
    this._stateListeners.add(cb);
    return () => {
      this._stateListeners.delete(cb);
    };
  }

  /**
   * 全量回读：46 项标量按 `findParamByAddr` 换回工程量，
   * EQ 可调段另装进 `bands`（键为寄存器字段名，见 `ParamReadResult`）。
   */
  async readAll(): Promise<ParamReadResult> {
    const session = this._session;
    if (session === null) throw new Error('通道尚未打开，无法回读');
    if (this._resetting || this._suspended) throw new Error('设备参数通道正在切换');
    return this._readAll(session);
  }

  async verifyParameterWrites(addresses: readonly number[], { nonFatal = false } = {}): Promise<ReadonlyMap<number, number>> {
    const session = this._session;
    if (session === null || this._resetting || this._suspended || session.phase() !== 'ready') {
      throw new Error('设备参数通道尚未就绪');
    }
    const { entries } = await session.read(addresses, { settleWrites: true, nonFatal });
    if (this._session !== session || this._resetting || this._suspended || session.phase() !== 'ready') {
      throw new Error('设备参数通道已切换');
    }
    const values = new Map(entries.map(({ addr, raw }) => [addr, raw]));
    if (addresses.some((addr) => !values.has(addr))) throw new Error('设备回读缺少参数');
    return values;
  }

  async writeOptionalRegisters(entries: readonly WordPair[]): Promise<void> {
    const session = this._session;
    if (session === null || this._resetting || this._suspended || session.phase() !== 'ready') {
      throw new Error('设备参数通道尚未就绪');
    }
    await session.writeConfirmed(entries);
  }

  async factoryReset(): Promise<ParamReadResult> {
    const session = this._session;
    if (
      session === null ||
      this._suspended ||
      this._resetting ||
      this._state !== 'ready' ||
      session.phase() !== 'ready'
    ) {
      throw new Error('设备参数通道尚未就绪');
    }
    this._resetting = true;
    session.setPolling(false);
    this._stopWatchdog();
    this._emit(this._syncListeners, 'syncing');
    try {
      try {
        await session.factoryReset();
      } catch (error) {
        if (this._session === session && session.phase() === 'ready') {
          this._emit(this._syncListeners, 'ready');
        }
        throw error;
      }
      // 写 ACK 后设备可能仍在保存参数，沿用写入后的静默窗口。
      await this._wait(this._timing.writeSettleMs);
      if (this._session !== session || this._state !== 'ready') throw new Error('设备已断开');
      return await this._readAll(session);
    } finally {
      this._resetting = false;
      if (this._session === session && this._state === 'ready') {
        session.setPolling(this._levelPolling);
        if (this._levelPolling) this._startWatchdog();
      }
    }
  }

  private async _readAll(session: ParamSession): Promise<ParamReadResult> {
    const result = await session.sync();
    const preset: Record<string, number> = {};
    for (const [addrText, raw] of Object.entries(result.preset.values)) {
      const spec = findParamByAddr(Number(addrText));
      if (!spec) continue;
      const register = findRegister(spec.addr);
      if (!register) continue;
      preset[spec.id] = fromRaw(register, raw);
    }
    return { preset, device: result.device, bands: this._bandsFromPreset(result.preset.values) };
  }

  onSync(cb: (phase: SyncPhase) => void): () => void {
    this._syncListeners.add(cb);
    return () => {
      this._syncListeners.delete(cb);
    };
  }

  onParamEcho(cb: (echo: ParamEcho) => void): () => void {
    this._echoListeners.add(cb);
    return () => {
      this._echoListeners.delete(cb);
    };
  }

  onError(cb: (error: TransportError) => void): () => void {
    this._errorListeners.add(cb);
    return () => {
      this._errorListeners.delete(cb);
    };
  }

  onDiag(cb: (entry: DiagEntry) => void): () => void {
    this._diagListeners.add(cb);
    return () => {
      this._diagListeners.delete(cb);
    };
  }

  /**
   * 原始 IN 载荷订阅（不含 report ID）。
   *
   * DFU 期间参数会话被 `suspend()` 掐断喂字节，但字节仍在这里派发；
   * 订阅方（4.2 的 DFU 会话）自己拆 SigmaBus 帧，两边互不抢流。
   */
  onInputBytes(cb: (bytes: Uint8Array) => void): () => void {
    this._inputListeners.add(cb);
    return () => {
      this._inputListeners.delete(cb);
    };
  }

  /**
   * 参数会话的统计快照。会话未建（未 open / 已 close）时给全 0，
   * 诊断面板据此在未连接时显示 0 而不是崩溃或显示上次的数字。
   */
  stats(): SessionStats {
    const session = this._session;
    if (session === null) return { ...ZERO_STATS };
    return session.stats();
  }

  /**
   * 自检（R8-2/R8-3）：回读全量 → 读 ENC 档位 → 写回原值再读比对。
   * 只写"原值"，因此无论成功失败都不改变设备状态。
   */
  async selfCheck(): Promise<SelfCheckResult> {
    const steps: SelfCheckStep[] = [];
    const session = this._session;
    const target = findParam('enc.Level');
    const register = target ? findRegister(target.addr) : undefined;
    if (session === null || this._resetting || this._suspended) {
      return { ok: false, steps: [{ name: 'session', ok: false, detail: '通道尚未打开' }] };
    }
    if (!target || !register) {
      return { ok: false, steps: [{ name: 'spec', ok: false, detail: 'enc.Level 未定义' }] };
    }

    try {
      await session.sync();
      steps.push({ name: 'sync', ok: true, detail: '回读全量完成' });
    } catch (error) {
      steps.push({ name: 'sync', ok: false, detail: messageOf(error) });
      return { ok: false, steps };
    }

    let raw = 0;
    try {
      if (this._resetting || this._suspended || this._session !== session) throw new Error('设备参数通道正在切换');
      const reply = await session.read([target.addr]);
      const entry = reply.entries.find((item) => item.addr === target.addr);
      if (!entry) throw new Error('应答里没有目标地址');
      raw = entry.raw;
      steps.push({
        name: 'read',
        ok: true,
        detail: `0x${target.addr.toString(16).toUpperCase()} = ${fromRaw(register, raw)}`,
      });
    } catch (error) {
      steps.push({ name: 'read', ok: false, detail: messageOf(error) });
      return { ok: false, steps };
    }

    try {
      if (this._resetting || this._suspended || this._session !== session) throw new Error('设备参数通道正在切换');
      session.write([{ addr: target.addr, raw }]);
      // 写走的是合并节流队列：先让它发出去，再留一次请求超时的余量等应答
      await this._wait(this._timing.writeThrottleMs + this._timing.requestTimeoutMs);
      if (this._resetting || this._suspended || this._session !== session) throw new Error('设备参数通道正在切换');
      const reply = await session.read([target.addr]);
      const entry = reply.entries.find((item) => item.addr === target.addr);
      const ok = entry !== undefined && entry.raw === raw;
      steps.push({
        name: 'writeBack',
        ok,
        detail: ok ? '写回原值并读回一致' : `写回后读回不一致（期望 ${raw}，实得 ${entry?.raw ?? '无应答'}）`,
      });
    } catch (error) {
      steps.push({ name: 'writeBack', ok: false, detail: messageOf(error) });
    }

    return { ok: steps.every((step) => step.ok), steps };
  }

  /**
   * DFU 前：停轮询、停喂参数会话、丢弃新写；不 dispose（升级结束后还要用同一个会话）。
   * 入站字节仍旧派发给 `onInputBytes` 订阅者，DFU 会话才能拿到状态帧。
   */
  async suspend(): Promise<void> {
    this._suspended = true;
    this._stopWatchdog();
    this._drainingForDfu = true;
    try {
      await this._session?.drainForDfu();
    } finally {
      this._drainingForDfu = false;
    }
  }

  /**
   * DFU 后：恢复喂字节与轮询并重新同步。
   *
   * 也是"升级失败/中止后把参数通道拉回来"的入口：句柄已经随拔线/复位消失时快速失败，
   * 不再对着死句柄等满一轮同步超时（那会让失败界面多停 1.5 s 且毫无信息量）。
   */
  async resume(): Promise<void> {
    this._suspended = false;
    if (this._handleLost) {
      this._fail({ kind: 'disconnected', message: '设备已断开，需要重新取句柄后再恢复参数通道' });
      return;
    }
    const session = this._session;
    if (session === null) {
      // `reopen()` 换过句柄后没有会话（DFU 期间不建参数会话），这里补建并回读
      if (!(await this._bindDevice())) return;
      await this._startSession();
      return;
    }
    try {
      await session.sync();
      session.setPolling(this._levelPolling);
      this._setState('ready');
      if (this._levelPolling) this._startWatchdog();
    } catch (error) {
      this._fail(transportErrorOf(error));
    }
  }

  /**
   * 电平轮询开关（`0x12` 读 `0x2057`）。
   *
   * 真机固件不上报电平（`0x2057` 恒 0），电平改由同一台设备的音频输入算（`AudioLevelMeter`）；
   * 此时这条 20 ms 一次的读只剩空转流量——50 帧/s ≈ 18 万帧/小时，长期压着下位机主循环，
   * 用户担心把设备卡死（2026-11 反馈）。所以 `DeviceLink` 在音频电平接管后关掉它，
   * 只有拿不到麦克风（权限被拒 / 没有输入）时才退回设备上报。
   *
   * 关轮询必须连入站看门狗一起停：不再有周期请求，就不存在"设备沉默"这回事，否则 2 s 后
   * 会自己判成掉线。真实拔线仍由 HID `disconnect` 事件立即上报（R5-3 的另一半），
   * 设备无响应则会在写参数超时时暴露。
   */
  setLevelPolling(enabled: boolean): void {
    if (this._levelPolling === enabled) return;
    this._levelPolling = enabled;
    const session = this._session;
    if (session === null || this._resetting || this._suspended) return;
    session.setPolling(enabled);
    if (!enabled) {
      this._stopWatchdog();
      return;
    }
    if (this._state === 'ready' && !this._suspended) this._startWatchdog();
  }

  /** 当前是否在向设备要电平（诊断卡与单测用） */
  levelPolling(): boolean {
    return this._levelPolling;
  }

  // ---- 入站 --------------------------------------------------------------

  private readonly _onInputReport = (event: Event): void => {
    const detail = (event as { detail?: unknown }).detail ?? event;
    const report = detail as { reportId?: unknown; data?: unknown };
    const reportId = Number(report.reportId ?? 0);
    if (reportId !== this.reportIds.in) return;
    const bytes = toBytes(report.data);
    if (bytes === null || bytes.length === 0) return;
    // 任何一条 IN 报告都算"设备还活着"，DFU 期间也算（看门狗只在 ready 且未挂起时判定）
    this._lastInboundAt = this._clock.now();
    // 一路：原始载荷——DFU 期间参数会话不说话，但字节必须照旧派发给订阅者
    this._emit(this._inputListeners, bytes);
    if (this._suspended && !this._drainingForDfu) return;
    // 另一路：参数会话（report ID 由 HID 层剥掉，63 B 补位零由 decodeStream 消解，R-1）
    this._session?.handleBytes(bytes);
  };

  private readonly _onDisconnect = (): void => {
    // 挂起期间设备复位重枚举是预期动作：由 DFU 的 awaitReenumeration 接管。
    // 但要记下"这条句柄没了"，升级失败后 `reacquire()` 才知道该换句柄而不是继续用这根。
    this._handleLost = true;
    if (this._suspended) return;
    this._fail({ kind: 'disconnected', message: '设备已断开' });
  };

  private _listen(device: WebHidDeviceHandle): void {
    if (this._listening) return;
    device.addEventListener('inputreport', this._onInputReport);
    device.addEventListener('disconnect', this._onDisconnect);
    this._listening = true;
  }

  private _unlisten(device: WebHidDeviceHandle): void {
    if (!this._listening) return;
    try {
      device.removeEventListener('inputreport', this._onInputReport);
      device.removeEventListener('disconnect', this._onDisconnect);
    } catch {
      // 设备对象已释放时移除监听会抛，忽略：这条链路本来就要废弃了
    }
    this._listening = false;
  }

  // ---- 会话事件 → Transport 事件 ------------------------------------------

  private _handlePhase(phase: SyncPhase): void {
    this._emit(this._syncListeners, phase);
    if (phase !== 'error') return;
    this._stopWatchdog();
    this._session?.setPolling(false);
    this._setState('error');
    this._emit(this._errorListeners, {
      kind: 'disconnected',
      message: '参数会话进入 error（请求超时或通道错误），请重新连接',
    });
  }

  /**
   * 设备主动上报的一条 `(addr, raw)`（协议 0x10 的设备→主机方向）。
   *
   * 地址落在三处之一：46 项标量 → `param`；EQ 可调段 → `band`；其余（预设名、保留位、
   * 设备内部段）本版本没有本地模型，直接忽略。0x2057 电平不走这里（会话先分流到 onLevel）。
   */
  private _handleEcho(addr: number, raw: number): void {
    const register = findRegister(addr);
    if (!register) return;
    const value = fromRaw(register, raw);
    const spec = findParamByAddr(addr);
    if (spec) {
      this._emit(this._echoListeners, { kind: 'param', id: spec.id, value });
      return;
    }
    const band = bandFieldOf(addr);
    if (!band) return;
    this._emit(this._echoListeners, { kind: 'band', band: band.band, field: band.field, value });
  }

  /**
   * 电平：`raw 0..256` 线性映射到 dBFS（B4 未标定），峰值保持按 300 ms 线性回落。
   * 输出通道没有采集通路，两栏固定 `-96` 且 `outputValid = false`（R5-4）。
   */
  private _handleLevel(raw: number, at: number): void {
    const rms = levelToDb(raw);
    let peak = rms;
    if (this._lastPeak !== null && this._lastLevelAt !== null) {
      const elapsed = Math.max(0, at - this._lastLevelAt);
      const decayed = this._lastPeak - (elapsed / PEAK_DECAY_MS) * (this._lastPeak - rms);
      peak = Math.max(rms, decayed);
    }
    this._lastPeak = peak;
    this._lastLevelAt = at;
    const frame: LevelFrame = {
      t: at,
      inputRms: rms,
      inputPeak: peak,
      outputRms: SILENT_DB,
      outputPeak: SILENT_DB,
      inputValid: true,
      outputValid: false,
    };
    this._emit(this._levelListeners, frame);
  }

  // ---- 内部工具 ----------------------------------------------------------

  private _bandsFromPreset(
    values: Readonly<Record<number, number>>,
  ): Readonly<Record<string, number>> | undefined {
    const bands: Record<string, number> = {};
    let found = 0;
    for (let band = 0; band < EQ_BAND_COUNT; band += 1) {
      for (const field of EQ_FIELD_ORDER) {
        // B7：段的 Enable 只回读记录、不回填也不写，界面侧保持设备原值
        if (field === 'enable') continue;
        const spec = findRegister(eqBandAddr(band, field));
        if (!spec) continue;
        const raw = values[spec.addr];
        if (raw === undefined) continue;
        bands[spec.field] = fromRaw(spec, raw);
        found += 1;
      }
    }
    return found > 0 ? bands : undefined;
  }

  private _wait(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      this._timers.setTimeout(resolve, ms);
    });
  }

  /** 记一笔写活动：看门狗与轮询让位都按"最后一次写"算宽限 */
  private _noteWrite(): void {
    this._writeGraceUntil = this._clock.now() + this._timing.writeGraceMs;
  }

  // ---- 入站看门狗（R5-3） --------------------------------------------------

  /**
   * 从"现在"重新起算静默窗口。open/resume 成功后调用：刚同步完一定刚收到过字节，
   * 若沿用旧时间戳会把正常连接立刻判成掉线。
   */
  private _startWatchdog(): void {
    this._stopWatchdog();
    this._lastInboundAt = this._clock.now();
    this._scheduleWatchdog();
  }

  private _stopWatchdog(): void {
    if (this._watchdogTimer === null) return;
    this._timers.clearTimeout(this._watchdogTimer);
    this._watchdogTimer = null;
  }

  private _scheduleWatchdog(): void {
    this._watchdogTimer = this._timers.setTimeout(() => {
      this._watchdogTimer = null;
      this._checkWatchdog();
    }, this._timing.inboundCheckMs);
  }

  private _checkWatchdog(): void {
    // DFU 挂起或已不在 ready 时既不判定也不再排下一拍；恢复时由 open/resume 重新起表
    if (this._state !== 'ready' || this._suspended) return;
    const now = this._clock.now();
    // 写后宽限：设备写 Flash 时主循环停摆但 USB 中断仍活着，静默 ≠ 掉线。
    // 宽限同时看本地写时刻与会话的写帧时刻（后者覆盖排队与重发）。
    if (now < this._writeGraceUntil || this._session?.writeActivityWithin(this._timing.writeGraceMs)) {
      this._scheduleWatchdog();
      return;
    }
    const silentMs = now - this._lastInboundAt;
    if (silentMs > this._timing.inboundWatchdogMs) {
      this._handleSilentChannel(silentMs);
      return;
    }
    this._scheduleWatchdog();
  }

  /**
   * 长时间零入站：轮询超时不会报错（S-f），所以沉默只能在这里升级成通道错误，
   * 否则顶栏会一直显示"已连接/已同步"，而电平其实早就没有数据了。
   */
  private _handleSilentChannel(silentMs: number): void {
    this._stopWatchdog();
    this._session?.setPolling(false);
    this._setState('error');
    this._emit(this._errorListeners, {
      kind: 'disconnected',
      message: `连续 ${silentMs} ms 收不到任何入站报告，判定设备已断开`,
    });
  }

  private _setState(next: TransportState): void {
    if (this._state === next) return;
    this._state = next;
    this._emit(this._stateListeners, next);
  }

  private _fail(error: TransportError): void {
    this._stopWatchdog();
    // 失败即退出 DFU 挂起：留着 `_suspended` 会让写入被静默丢弃、拔线也不再上报
    this._suspended = false;
    // 句柄还开着就保留入站监听：参数协议失败不等于设备死了（很可能停在 Bootloader），
    // DFU 还要靠 `onInputBytes` 收状态帧；只有设备真的没打开才摘监听。
    if (!this._device.opened) this._unlisten(this._device);
    const session = this._session;
    this._session = null;
    session?.dispose();
    this._setState('error');
    this._emit(this._errorListeners, error);
  }

  private _emit<T>(listeners: Set<(value: T) => void>, value: T): void {
    for (const cb of [...listeners]) cb(value);
  }
}
