import { RegisterAccessError, type RegisterAccess } from '../device/register-access';
import { ENC_DEBUG_ADDRS, findRegister, fromRaw, toRaw } from '../device/registers';
import type { Transport } from '../device/transport';
import { findParam } from './params';
import type { AppStore } from './state';

const LEGACY_SWITCHES = ['noisegate.Enable', 'enc.OnOff'] as const;
const LEGACY_ADDRS = LEGACY_SWITCHES.map((id) => findParam(id)!.addr);
/**
 * 调试期间连降噪档位一起锁写：固件 0.0.8 实测「写 0x2025 = 0」会把 0x2079/0x207B
 * 改成它内部的一组值（0 / 0.5），三项 ENC 就被悄悄改写，面板上的读数会失真。
 */
const LOCKED_PARAMS = [...LEGACY_SWITCHES, 'enc.Level'] as const;

export const ENC_DEBUG_REGISTERS = ENC_DEBUG_ADDRS.map((addr) => findRegister(addr)!);

type DebugAction = 'read' | 'enable' | 'apply' | 'restore';

interface Baseline {
  readonly values: ReadonlyMap<number, number>;
  settingsTouched: boolean;
}

export class EncDebug {
  private target: Transport;
  private baseline: Baseline | null = null;
  private releaseSwitches: (() => void) | null = null;
  private switchesConfirmed = false;
  private readonly listeners = new Set<() => void>();
  values = ENC_DEBUG_REGISTERS.map(({ defaultRaw }) => defaultRaw);
  busy = false;
  feedback: { action: DebugAction; error?: unknown } | null = null;
  connectionChanged = false;

  constructor(private readonly store: AppStore, private readonly registers: RegisterAccess) {
    this.target = registers.current();
    store.onChange(() => {
      const target = registers.current();
      if (target !== this.target) {
        const wasActive = this.baseline !== null;
        this.target = target;
        this.baseline = null;
        this.switchesConfirmed = false;
        this.connectionChanged ||= wasActive || this.busy;
        this.feedback = null;
        this.values = ENC_DEBUG_REGISTERS.map(({ defaultRaw }) => defaultRaw);
        this.unlock();
      }
      this.notify();
    });
  }

  get ready(): boolean {
    return this.registers.ready(this.target);
  }

  get active(): boolean {
    return this.baseline !== null;
  }

  get interlocked(): boolean {
    return this.active && this.switchesConfirmed && LEGACY_SWITCHES.every((id) => this.store.get().params[id] === 0);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  read(): Promise<void> {
    return this.run('read', async (target) => {
      const values = await this.registers.read(target, ENC_DEBUG_ADDRS);
      this.requireCurrent(target);
      this.values = this.checkedSettings(values);
    });
  }

  enable(): Promise<void> {
    if (this.active) return Promise.resolve();
    return this.run('enable', async (target) => {
      this.releaseSwitches = this.store.blockParamWrites(LOCKED_PARAMS);
      try {
        const values = await this.registers.read(target, [...ENC_DEBUG_ADDRS, ...LEGACY_ADDRS]);
        this.requireCurrent(target);
        if (LEGACY_ADDRS.some((addr) => values.get(addr) !== 0 && values.get(addr) !== 1)) {
          throw new RegisterAccessError('invalid');
        }
        this.values = this.checkedSettings(values);
        this.baseline = { values, settingsTouched: false };
        await this.interlock(target, values);
      } finally {
        if (!this.active) this.unlock();
      }
    });
  }

  apply(rawValues: readonly number[]): Promise<void> {
    const baseline = this.baseline;
    if (!baseline) return Promise.resolve();
    return this.run('apply', async (target) => {
      const switches = await this.registers.read(target, LEGACY_ADDRS);
      await this.interlock(target, switches);
      baseline.settingsTouched = true;
      await this.registers.write(target, ENC_DEBUG_ADDRS.map((addr, index) => ({ addr, raw: rawValues[index] })));
      this.requireCurrent(target);
      this.values = [...rawValues];
    });
  }

  restore(): Promise<void> {
    const baseline = this.baseline;
    if (!baseline) return Promise.resolve();
    return this.run('restore', async (target) => {
      if (baseline.settingsTouched) {
        const current = await this.registers.read(target, ENC_DEBUG_ADDRS);
        await this.registers.write(target, ENC_DEBUG_ADDRS
          .map((addr) => ({ addr, raw: baseline.values.get(addr)! }))
          .filter(({ addr, raw }) => current.get(addr) !== raw));
        baseline.settingsTouched = false;
      }
      this.switchesConfirmed = false;
      await this.registers.write(target, LEGACY_ADDRS.map((addr) => ({ addr, raw: baseline.values.get(addr)! })));
      this.requireCurrent(target);
      this.values = this.checkedSettings(baseline.values);
      this.baseline = null;
      this.unlock();
    });
  }

  private async interlock(target: Transport, before: ReadonlyMap<number, number>): Promise<void> {
    this.switchesConfirmed = false;
    const writes = LEGACY_ADDRS.filter((addr) => before.get(addr) !== 0).map((addr) => ({ addr, raw: 0 }));
    await this.registers.write(target, writes);
    this.requireCurrent(target);
    for (const id of LEGACY_SWITCHES) this.store.applyEcho(id, 0, { updateSceneBaseline: false });
    this.switchesConfirmed = true;
  }

  private requireCurrent(target: Transport): void {
    if (!this.registers.ready(target)) throw new RegisterAccessError('unavailable');
  }

  private checkedSettings(values: ReadonlyMap<number, number>): number[] {
    return ENC_DEBUG_REGISTERS.map((spec) => {
      const raw = values.get(spec.addr);
      if (raw === undefined || raw !== toRaw(spec, fromRaw(spec, raw))) {
        throw new RegisterAccessError('invalid');
      }
      return raw;
    });
  }

  private async run(action: DebugAction, operation: (target: Transport) => Promise<void>): Promise<void> {
    if (this.busy || !this.ready) return;
    const target = this.target;
    this.busy = true;
    this.connectionChanged = false;
    this.feedback = null;
    this.notify();
    try {
      await operation(target);
      if (target === this.target) this.feedback = { action };
    } catch (error) {
      if (target === this.target) this.feedback = { action, error };
    } finally {
      this.busy = false;
      this.notify();
    }
  }

  private unlock(): void {
    const release = this.releaseSwitches;
    this.releaseSwitches = null;
    release?.();
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}
