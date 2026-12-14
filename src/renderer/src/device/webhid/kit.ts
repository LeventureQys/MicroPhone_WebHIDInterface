/**
 * 唯一 import '@webhid-kit' 的地方：把子模块的原生 ESM 收成 ./types.ts 的契约。
 *
 * 上游是第三方代码（third_party/web_hid_utils），这里只做适配不改行为：
 * 虚拟设备走 installVirtualHid 装上的 navigator.hid 替身，真机走原生 navigator.hid。
 */
import {
  BRIDGE_PROTOCOL,
  DEFAULT_BRIDGE_URL,
  VERSION,
  getNativeDevices,
  installVirtualHid,
  isNativeWebHidAvailable,
  requestNativeHidDevice,
  type KitNativeHIDDevice,
} from '@webhid-kit';
import type { WebHidDeviceHandle, WebHidKit, WebHidKitBridge, WebHidUsageFilter } from './types';

function navigatorHid() {
  return (navigator as Navigator & {
    hid?: Partial<EventTarget> & { getDevices?: () => Promise<unknown[]> };
  }).hid;
}
/**
 * 真机句柄的身份字段在 `handle.device` 上，`NativeHidHandle` 自己不转发；
 * 会话侧（`device/webhid/session.ts`）按契约直接读 `vendorId/productId`，缺了会抛
 * `Cannot read properties of undefined`，整条真机链路在枚举阶段就断。这里补一层薄适配，
 * 不改子模块（只读引用），方法一律转发到上游句柄，`opened` 用取值器保持实时。
 *
 * 同一个原生 `HIDDevice` 必须返回同一个适配对象：Chromium 的 `getDevices()` 每次调用
 * 都返回新的 `NativeHidHandle` 包装，但底层 `device` 对象是同一个。若不缓存，DFU 的
 * `awaitReenumeration()` 会把"同一台设备的刷新"误判成"新枚举出来的设备"，在设备复位前
 * 就抢发信息帧（真机 2026-11-04 报 `The device must be opened first.`）。
 */
const handleCache = new WeakMap<object, WebHidDeviceHandle>();

function adaptNativeHandle(handle: KitNativeHIDDevice): WebHidDeviceHandle {
  return adaptHandle(handle, handle.device, navigatorHid());
}

function adaptHandle(
  handle: Omit<WebHidDeviceHandle, 'vendorId' | 'productId'>,
  raw: Pick<WebHidDeviceHandle, 'deviceId' | 'vendorId' | 'productId' | 'productName'>,
  hid?: Partial<EventTarget>,
  bridge?: EventTarget,
): WebHidDeviceHandle {
  const cached = handleCache.get(raw);
  if (cached) return cached;

  // WebHID 在 HID 对象上广播断开事件，用对象身份区分同型号的多台设备。
  const disconnectListeners = new Map<(event: Event) => void, (event: Event) => void>();
  const adapted: WebHidDeviceHandle = {
    deviceId: raw.deviceId,
    vendorId: raw.vendorId,
    productId: raw.productId,
    productName: raw.productName ?? '',
    get opened() {
      return handle.opened;
    },
    open: () => handle.open(),
    close: () => handle.close(),
    // 上游 sendReport 内部按 W3C 规则校验 opened，这里不重复判断
    sendReport: handle.sendReport?.bind(handle),
    addEventListener: (type, listener) => {
      if (type !== 'disconnect') {
        handle.addEventListener(type, listener);
      } else if (!disconnectListeners.has(listener)) {
        const onDisconnect = (event: Event): void => {
          if (event.type === 'close' || (event as Event & { device?: object }).device === raw) listener(event);
        };
        disconnectListeners.set(listener, onDisconnect);
        hid?.addEventListener?.('disconnect', onDisconnect);
        bridge?.addEventListener('close', onDisconnect);
      }
    },
    removeEventListener: (type, listener) => {
      if (type !== 'disconnect') {
        handle.removeEventListener(type, listener);
      } else {
        const onDisconnect = disconnectListeners.get(listener);
        if (!onDisconnect) return;
        disconnectListeners.delete(listener);
        hid?.removeEventListener?.('disconnect', onDisconnect);
        bridge?.removeEventListener('close', onDisconnect);
      }
    },
    decode: (reportType, reportId, data) => handle.decode?.(reportType, reportId, data) ?? { values: {} },
  };
  handleCache.set(raw, adapted);
  return adapted;
}

export function createWebHidKit(): WebHidKit {
  return {
    version: VERSION,
    bridgeUrl: DEFAULT_BRIDGE_URL,
    bridgeProtocol: BRIDGE_PROTOCOL,

    async installVirtualBridge(url: string): Promise<WebHidKitBridge> {
      const installed = await installVirtualHid({ url });
      return {
        // getAllDevices 是套件的调试扩展：忽略授权集合，把桥上的设备全列出来。
        // 设备页是控制台性质，用不上 requestDevice 的授权流程。
        list: async () => (await installed.hid.getAllDevices()).map(
          (handle) => adaptHandle(handle, handle, installed.hid, installed.hid.transport),
        ),
        restore: () => installed.restore(),
      };
    },

    nativeAvailable: () => isNativeWebHidAvailable(),
    nativeDevices: async () => (await getNativeDevices()).map(adaptNativeHandle),
    // 只读存在性：直接问 navigator.hid.getDevices() 并按 VID/PID 过滤，**不**构造 NativeHidHandle。
    // 上游 getNativeDevices() 会对每台设备 computeLayout(描述符)，系统里键盘鼠标一堆，
    // 后台每 1.5 s 跑一次会把枚举线程拖住（2026-11-13 反馈“不需要频繁获取描述符”）。
    probeNative: async (vendorId: number, productId: number) => {
      const hid = navigatorHid();
      if (!hid || typeof hid.getDevices !== 'function') return [];
      const devices = await hid.getDevices();
      const matches: Array<{ vendorId: number; productId: number; productName: string; opened: boolean }> = [];
      for (const raw of devices as Array<{ vendorId?: number; productId?: number; productName?: string; opened?: boolean }>) {
        if (raw.vendorId !== vendorId || raw.productId !== productId) continue;
        matches.push({
          vendorId,
          productId,
          productName: raw.productName ?? '',
          opened: Boolean(raw.opened),
        });
      }
      return matches;
    },
    watchNative: (cb: () => void) => {
      const hid = navigatorHid();
      if (!hid || typeof hid.addEventListener !== 'function') return () => undefined;
      const handler = (): void => cb();
      hid.addEventListener('connect', handler);
      hid.addEventListener('disconnect', handler);
      return () => {
        hid.removeEventListener?.('connect', handler);
        hid.removeEventListener?.('disconnect', handler);
      };
    },
    // 上游 native.js:98 的签名是 requestNativeDevice({ filters, exclusionFilters } = {})；
    // filters 为空时退回不带参调用，保持与改动前逐字一致的行为
    requestNativeDevice: async (filters?: readonly WebHidUsageFilter[]) => {
      const handles = await requestNativeHidDevice(
        filters && filters.length > 0 ? { filters: filters.map((item) => ({ ...item })) } : undefined,
      );
      return handles.map(adaptNativeHandle);
    },
  };
}
