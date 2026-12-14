import { findParamByAddr } from '../domain/params';
import type { AppStore } from '../domain/state';
import type { ChannelTransport } from './channel-transport';
import type { WordPair } from './proto/codec';
import { findRegister, fromRaw, RGB_MODE_ADDR, toRaw } from './registers';
import type { Transport, TransportError } from './transport';
import { WebHidTransport } from './webhid-transport';

export class RegisterAccessError extends Error {
  constructor(readonly reason: 'unavailable' | 'mismatch' | 'invalid') {
    super(reason);
  }
}

export interface RegisterAccess {
  current(): Transport;
  ready(target: Transport): boolean;
  read(target: Transport, addresses: readonly number[], options?: { checkConnectionOnTimeout?: boolean }): Promise<ReadonlyMap<number, number>>;
  write(target: Transport, entries: readonly WordPair[], options?: { verifyOnTimeout?: boolean }): Promise<void>;
}

function isTimeout(error: unknown): boolean {
  return (error as { transportError?: TransportError } | null)?.transportError?.kind === 'timeout';
}

export function createRegisterAccess(channel: ChannelTransport, store: AppStore): RegisterAccess {
  const mockValues = new Map<number, number>();
  const current = (): Transport => channel.active();
  const ready = (target: Transport): boolean =>
    current() === target && target.state() === 'ready' &&
    (target.kind === 'mock' || store.get().sync === 'ready');
  const requireReady = (target: Transport): void => {
    if (!ready(target)) throw new RegisterAccessError('unavailable');
  };

  const read: RegisterAccess['read'] = async (target, addresses, { checkConnectionOnTimeout = false } = {}) => {
    requireReady(target);
    if (target instanceof WebHidTransport) {
      let values: ReadonlyMap<number, number>;
      try {
        values = await target.verifyParameterWrites(addresses, { nonFatal: true });
      } catch (error) {
        if (!checkConnectionOnTimeout || !isTimeout(error) || !ready(target)) throw error;
        // 旧固件也支持灯效模式。用它区分扩展地址无应答和整条参数链路离线。
        const probe = await target.verifyParameterWrites([RGB_MODE_ADDR]);
        values = addresses.length === 1 && addresses[0] === RGB_MODE_ADDR
          ? probe
          : await target.verifyParameterWrites(addresses, { nonFatal: true });
      }
      requireReady(target);
      return values;
    }
    if (target.kind !== 'mock') throw new RegisterAccessError('unavailable');
    return new Map(addresses.map((addr) => {
      const register = findRegister(addr)!;
      const param = findParamByAddr(addr);
      const value = param && store.get().params[param.id];
      const raw = value === undefined ? mockValues.get(addr) ?? register.defaultRaw : toRaw(register, value);
      return [addr, raw];
    }));
  };

  const write: RegisterAccess['write'] = async (target, entries, { verifyOnTimeout = false } = {}) => {
    requireReady(target);
    if (entries.length === 0) return;
    let confirmed: ReadonlyMap<number, number>;
    let writeTimeout: unknown;
    if (target instanceof WebHidTransport) {
      try {
        await target.writeOptionalRegisters(entries);
      } catch (error) {
        if (!verifyOnTimeout || !isTimeout(error)) throw error;
        // 写可能已经落盘。会话会吸收迟到的 ACK，再让回读上总线。
        writeTimeout = error;
      }
      confirmed = await read(target, entries.map(({ addr }) => addr), { checkConnectionOnTimeout: verifyOnTimeout });
    } else if (target.kind === 'mock') {
      confirmed = new Map(entries.map(({ addr, raw }) => [addr, raw]));
      for (const { addr, raw } of entries) mockValues.set(addr, raw);
    } else {
      throw new RegisterAccessError('unavailable');
    }
    requireReady(target);
    for (const { addr } of entries) {
      const param = findParamByAddr(addr);
      if (param) {
        store.applyEcho(param.id, fromRaw(findRegister(addr)!, confirmed.get(addr)!), { updateSceneBaseline: false });
      }
    }
    if (entries.some(({ addr, raw }) => confirmed.get(addr) !== raw)) {
      throw writeTimeout ?? new RegisterAccessError('mismatch');
    }
  };

  return { current, ready, read, write };
}
