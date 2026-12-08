import { findParamByAddr } from '../domain/params';
import type { AppStore } from '../domain/state';
import type { ChannelTransport } from './channel-transport';
import type { WordPair } from './proto/codec';
import { findRegister, fromRaw, toRaw } from './registers';
import type { Transport } from './transport';
import { WebHidTransport } from './webhid-transport';

export class RegisterAccessError extends Error {
  constructor(readonly reason: 'unavailable' | 'mismatch' | 'invalid') {
    super(reason);
  }
}

export interface RegisterAccess {
  current(): Transport;
  ready(target: Transport): boolean;
  read(target: Transport, addresses: readonly number[]): Promise<ReadonlyMap<number, number>>;
  write(target: Transport, entries: readonly WordPair[]): Promise<void>;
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

  const read: RegisterAccess['read'] = async (target, addresses) => {
    requireReady(target);
    if (target instanceof WebHidTransport) {
      const values = await target.verifyParameterWrites(addresses, { nonFatal: true });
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

  const write: RegisterAccess['write'] = async (target, entries) => {
    requireReady(target);
    if (entries.length === 0) return;
    let confirmed: ReadonlyMap<number, number>;
    if (target instanceof WebHidTransport) {
      await target.writeOptionalRegisters(entries);
      confirmed = await read(target, entries.map(({ addr }) => addr));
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
      throw new RegisterAccessError('mismatch');
    }
  };

  return { current, ready, read, write };
}
