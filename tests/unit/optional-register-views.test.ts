import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelTransport } from '../../src/renderer/src/device/channel-transport';
import { ACK_DATA_ERR, ACK_DEV_ADDR_ERR, ACK_NO_ERR, encodeAck } from '../../src/renderer/src/device/proto/codec';
import { decodeStream, encodeFrame, FUNC_ACK, FUNC_RAND_READ, FUNC_RAND_WRITE } from '../../src/renderer/src/device/proto/frame';
import { createRegisterAccess } from '../../src/renderer/src/device/register-access';
import { WebHidTransport } from '../../src/renderer/src/device/webhid-transport';
import { EncDebug } from '../../src/renderer/src/domain/enc-debug';
import { AppStore } from '../../src/renderer/src/domain/state';
import { setLang, t } from '../../src/renderer/src/i18n';
import { createEncDebugView } from '../../src/renderer/src/ui/views/enc-debug-view';
import { createInputView } from '../../src/renderer/src/ui/views/input-view';
import { createLightingView } from '../../src/renderer/src/ui/views/lighting-view';
import { bindRegisterDevice, createFakeRegisters, FakeHidDevice } from './helpers/webhid-fakes';

async function connect() {
  const device = new FakeHidDevice();
  const raw = createFakeRegisters();
  for (const [addr, value] of [
    [0x2024, 1], [0x2074, 1], [0x2073, 3], [0x2076, 0x34], [0x2077, 0x56], [0x2078, 0x78],
    [0x2079, 0], [0x207a, 1234], [0x207b, 500],
  ]) raw.set(addr, value);
  bindRegisterDevice(device, raw);
  const transport = new WebHidTransport({
    device,
    timing: { hidCommandGapMs: 0, writeThrottleMs: 2, writeGapMs: 1, writeSettleMs: 4, requestTimeoutMs: 20,
      writeTimeoutMs: 30, writePauseAfterTimeoutMs: 12 },
  });
  transport.setLevelPolling(false);
  const channel = new ChannelTransport(transport);
  const store = new AppStore(channel);
  channel.onParamEcho((echo) => {
    if (echo.kind === 'param') store.applyEcho(echo.id, echo.value);
  });
  const errors = vi.fn();
  channel.onError(errors);
  await channel.open();
  const registers = createRegisterAccess(channel, store);
  return { transport, device, raw, store, errors, registers };
}

function click(root: HTMLElement, label: string): void {
  const button = Array.from(root.querySelectorAll('button')).find((node) => node.textContent === t(label));
  expect(button?.disabled, label).toBe(false);
  button!.click();
}

function status(root: HTMLElement): string {
  return Array.from(root.querySelectorAll('[role="status"]')).map((node) => node.textContent).join(' ');
}

async function settle(ms = 60): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

function destroy(view: HTMLElement & { destroy?: () => void }): void {
  view.destroy?.();
}

function rejectRegisterRequest(device: FakeHidDevice, func: number, addr: number, reply: Uint8Array | null): void {
  const respond = device.responder!;
  device.responder = (reportId, bytes) => {
    const frame = decodeStream(bytes).frames[0];
    const step = func === FUNC_RAND_WRITE ? 4 : 2;
    if (frame?.func === func) {
      for (let offset = 0; offset < frame.data.length; offset += step) {
        if ((frame.data[offset] * 256 + frame.data[offset + 1]) === addr) return reply;
      }
    }
    return respond(reportId, bytes);
  };
}

describe('V0.5 register controls', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setLang('zh');
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads, interlocks across views, scales staged values and restores the device after reopening the panel', async () => {
    const { transport, device, store, raw, registers, errors } = await connect();
    const debug = new EncDebug(store, registers);
    const view = createEncDebugView(debug);
    const legacy = createInputView(store);
    click(view, 'encDebug.read');
    await settle();
    const factor = view.querySelector<HTMLInputElement>('input[data-register="ENC_over_sub"]')!;
    const gain = view.querySelector<HTMLInputElement>('input[data-register="ENC_min_gain"]')!;
    expect(factor.valueAsNumber).toBe(1.234);
    expect(gain.valueAsNumber).toBe(0.5);
    expect(raw.get(0x2024)).toBe(1);

    click(view, 'encDebug.enable');
    await settle();
    expect(status(view)).toContain(t('encDebug.interlocked'));
    // 调 ENC 必须让降噪算法开着（关掉 0x2024 只改寄存器、声音不变），噪声门则必须旁通
    expect([raw.get(0x2024), raw.get(0x2074)]).toEqual([1, 0]);
    expect(legacy.querySelector<HTMLInputElement>('[data-param="noisegate.Enable"] input')?.disabled).toBe(true);
    expect(legacy.querySelector<HTMLInputElement>('[data-param="enc.OnOff"] input')?.disabled).toBe(true);
    // 固件 0.0.8：写 0x2025=0 会连带改三项 ENC，所以调试期间降噪档位也锁写
    expect(legacy.querySelector<HTMLInputElement>('[data-param="enc.Level"] input[type="number"]')?.disabled).toBe(true);
    store.setParam('noisegate.Enable', 1); // 场景和语音也走同一个写入口
    store.setParam('enc.OnOff', 1);
    store.setParam('enc.Level', 9);
    await settle();
    expect([store.get().params['enc.OnOff'], store.get().params['noisegate.Enable']]).toEqual([1, 0]);
    expect(store.get().params['enc.Level']).toBe(2); // 回读值 0x2025=2，锁写后没被 9 覆盖

    const useAdj = view.querySelector<HTMLInputElement>('[data-register="ENC_use_adj"] input')!;
    useAdj.checked = true;
    factor.value = '5';
    gain.value = '0.001';
    click(view, 'encDebug.apply');
    await settle();
    expect([raw.get(0x2079), raw.get(0x207a), raw.get(0x207b)]).toEqual([1, 5000, 1]);
    expect(status(view)).toContain(t('encDebug.apply.done'));

    destroy(view);
    const reopened = createEncDebugView(debug);
    click(reopened, 'encDebug.restore');
    await settle();
    expect([raw.get(0x2079), raw.get(0x207a), raw.get(0x207b)]).toEqual([0, 1234, 500]);
    expect([raw.get(0x2024), raw.get(0x2074)]).toEqual([1, 1]);
    expect(store.isParamWriteBlocked('enc.OnOff')).toBe(false);
    expect(store.isParamWriteBlocked('enc.Level')).toBe(false);
    expect(status(reopened)).toContain(t('encDebug.restore.done'));
    expect(errors).not.toHaveBeenCalled();
    expect(device.sent.length).toBeGreaterThan(2);
    destroy(reopened);
    destroy(legacy);
    await transport.close();
  });

  it('keeps the link ready and the original switches on when old firmware ignores the ENC read', async () => {
    const { transport, device, store, raw, registers, errors } = await connect();
    rejectRegisterRequest(device, FUNC_RAND_READ, 0x2079, null);
    const view = createEncDebugView(new EncDebug(store, registers));
    click(view, 'encDebug.enable');
    await settle();
    expect(status(view)).toContain(t('register.error.timeout'));
    expect([raw.get(0x2024), raw.get(0x2074)]).toEqual([1, 1]);
    expect(transport.state()).toBe('ready');
    expect(transport.stats()).toMatchObject({ timeouts: 1, retries: 0 });
    store.setParam('mic.mute', 1);
    await settle();
    expect(raw.get(0x2022)).toBe(1);
    expect(errors).not.toHaveBeenCalled();
    destroy(view);
    await transport.close();
  });

  it('explains a range rejection as firmware that has not caught up with the V0.5 table', async () => {
    const { transport, device, store, raw, registers, errors } = await connect();
    rejectRegisterRequest(device, FUNC_RAND_READ, 0x2079, encodeFrame(FUNC_ACK, encodeAck(ACK_DATA_ERR)));
    const view = createEncDebugView(new EncDebug(store, registers));
    click(view, 'encDebug.enable');
    await settle();
    expect(status(view)).toContain(t('encDebug.enable.failed', { reason: t('register.error.ack', { code: '0005' }) }));
    expect(status(view)).toContain(t('encDebug.firmwareHint'));
    expect([raw.get(0x2024), raw.get(0x2074)]).toEqual([1, 1]);
    expect(transport.state()).toBe('ready');
    expect(errors).not.toHaveBeenCalled();
    destroy(view);
    await transport.close();
  });

  it('reports ENC write timeouts, absorbs a late ACK and lets the user restore', async () => {
    const { transport, device, store, raw, registers, errors } = await connect();
    const view = createEncDebugView(new EncDebug(store, registers));
    click(view, 'encDebug.enable');
    await settle();
    rejectRegisterRequest(device, FUNC_RAND_WRITE, 0x2079, null);
    click(view, 'encDebug.apply');
    await settle(32);
    expect(status(view)).toContain(t('encDebug.apply.failed', { reason: t('register.error.timeout') }));
    expect(transport.state()).toBe('ready');

    const sentBeforeNextWrite = device.sent.length;
    store.setParam('mic.mute', 1);
    await settle(4);
    expect(device.sent).toHaveLength(sentBeforeNextWrite);
    device.emitInputReport(0x11, [...encodeFrame(FUNC_ACK, encodeAck(ACK_NO_ERR))]);
    await settle();
    expect(raw.get(0x2022)).toBe(1);
    expect(transport.stats()).toMatchObject({ timeouts: 1, retries: 0 });
    click(view, 'encDebug.restore');
    await settle();
    expect(status(view)).toContain(t('encDebug.restore.done'));
    expect([raw.get(0x2024), raw.get(0x2074)]).toEqual([1, 1]);
    expect(errors).not.toHaveBeenCalled();
    destroy(view);
    await transport.close();
  });

  it('can retry restore while keeping both switches off when the extended write is rejected', async () => {
    const { transport, device, store, raw, registers, errors } = await connect();
    const view = createEncDebugView(new EncDebug(store, registers));
    click(view, 'encDebug.enable');
    await settle();
    view.querySelector<HTMLInputElement>('input[data-register="ENC_over_sub"]')!.value = '2';
    click(view, 'encDebug.apply');
    await settle();
    expect(raw.get(0x207a)).toBe(2000);

    const respond = device.responder;
    rejectRegisterRequest(device, FUNC_RAND_WRITE, 0x207a, encodeFrame(FUNC_ACK, encodeAck(ACK_DEV_ADDR_ERR)));
    click(view, 'encDebug.restore');
    await settle();
    expect(status(view)).toContain('0x0001');
    expect([raw.get(0x2024), raw.get(0x2074)]).toEqual([1, 0]);
    expect(transport.state()).toBe('ready');
    expect(transport.stats().retries).toBe(0);
    expect(errors).not.toHaveBeenCalled();

    device.responder = respond;
    click(view, 'encDebug.restore');
    await settle();
    expect([raw.get(0x207a), raw.get(0x2024), raw.get(0x2074)]).toEqual([1234, 1, 1]);
    destroy(view);
    await transport.close();
  });

  it('reads R/G/B and applies their exact bytes as the custom color', async () => {
    const { transport, store, raw, registers } = await connect();
    const view = createLightingView(store, registers);
    const swatches = Array.from(view.querySelectorAll<HTMLElement>('[data-param="rgb.Mode"] .lighting-swatch'));
    expect(swatches.map((node) => node.dataset.mode)).toEqual(['0', '1', '2', '3', '4', '5', '6', '7']);
    expect(swatches.map((node) => node.textContent)).toEqual([
      t('lighting.preset.rainbow'), t('lighting.preset.ripple'), t('lighting.preset.purple'), t('lighting.preset.blue'),
      t('lighting.preset.yellow'), t('lighting.preset.green'), t('lighting.preset.deepBlue'), t('lighting.palette.custom.short'),
    ]);
    expect(view.querySelector('.seg-btn')).toBeNull();

    swatches[3].click();
    await settle();
    expect(raw.get(0x2073)).toBe(3);

    swatches[7].click();
    await settle(120);
    expect(raw.get(0x2073)).toBe(7);
    const hex = view.querySelector<HTMLInputElement>('.lighting-hex')!;
    // 打开自定义时从设备读出上次的颜色（connect 里写的是 0x34/0x56/0x78）
    expect(hex.value).toBe('#345678');

    hex.value = '#1279ab';
    hex.dispatchEvent(new Event('change', { bubbles: true }));
    await settle(120);
    expect([raw.get(0x2076), raw.get(0x2077), raw.get(0x2078), raw.get(0x2073)]).toEqual([18, 121, 171, 7]);
    expect(store.get().params['rgb.Mode']).toBe(7);
    expect(status(view)).toContain(t('lighting.palette.apply.done'));

    destroy(view);
    const reopened = createLightingView(store, registers);
    await settle(120);
    reopened.querySelector<HTMLElement>('[data-param="rgb.Mode"] .lighting-swatch[data-mode="7"]')!.click();
    await settle(120);
    expect(reopened.querySelector<HTMLInputElement>('.lighting-hex')?.value).toBe('#1279AB');
    reopened.querySelector<HTMLElement>('[data-param="rgb.Mode"] .lighting-swatch[data-mode="3"]')!.click();
    await settle();
    expect(raw.get(0x2073)).toBe(3);
    destroy(reopened);
    await transport.close();
  });

  it('keeps the preset and reports an error when firmware rejects mode 7 and the new color addresses', async () => {
    const { transport, device, store, raw, registers, errors } = await connect();
    rejectRegisterRequest(device, FUNC_RAND_WRITE, 0x2076, encodeFrame(FUNC_ACK, encodeAck(ACK_DATA_ERR)));
    rejectRegisterRequest(device, FUNC_RAND_WRITE, 0x2073, encodeFrame(FUNC_ACK, encodeAck(ACK_DATA_ERR)));
    const view = createLightingView(store, registers);
    view.querySelector<HTMLElement>('[data-param="rgb.Mode"] .lighting-swatch[data-mode="7"]')!.click();
    await settle(120);
    const hex = view.querySelector<HTMLInputElement>('.lighting-hex')!;
    hex.value = '#1279ab';
    hex.dispatchEvent(new Event('change', { bubbles: true }));
    await settle(120);
    expect(status(view)).toContain('0x0005');
    expect(raw.get(0x2073)).toBe(3);
    expect(transport.state()).toBe('ready');
    expect(errors).not.toHaveBeenCalled();
    destroy(view);
    await transport.close();
  });

  it('confirms mode and RGB by readback when the device applies writes without sending ACKs', async () => {
    const { transport, device, store, raw, registers } = await connect();
    const respond = device.responder!;
    let writes = 0;
    device.responder = (reportId, bytes) => {
      const reply = respond(reportId, bytes);
      if (decodeStream(bytes).frames[0]?.func !== FUNC_RAND_WRITE) return reply;
      writes += 1;
      return null;
    };
    const view = createLightingView(store, registers);
    view.querySelector<HTMLButtonElement>('.lighting-swatch--custom')!.click();
    await settle(120);
    expect(store.get().params['rgb.Mode']).toBe(7);

    const hex = view.querySelector<HTMLInputElement>('.lighting-hex')!;
    hex.value = '#1279AB';
    hex.dispatchEvent(new Event('change', { bubbles: true }));
    await settle(120);
    expect([raw.get(0x2076), raw.get(0x2077), raw.get(0x2078)]).toEqual([18, 121, 171]);
    expect(status(view)).toContain(t('lighting.palette.apply.done'));
    expect(writes).toBe(2);
    destroy(view);
    await transport.close();
  });

  it('keeps the preset when reading custom RGB times out and the base registers still reply', async () => {
    const { transport, device, store, raw, registers } = await connect();
    rejectRegisterRequest(device, FUNC_RAND_READ, 0x2076, null);
    const view = createLightingView(store, registers);
    view.querySelector<HTMLButtonElement>('.lighting-swatch--custom')!.click();
    await settle(120);
    expect(raw.get(0x2073)).toBe(3);
    expect(status(view)).toContain(t('register.error.timeout'));
    expect(transport.state()).toBe('ready');
    destroy(view);
    await transport.close();
  });

  it('marks the channel disconnected when neither custom RGB nor the base register replies', async () => {
    const { transport, device, store, raw, registers, errors } = await connect();
    device.responder = () => null;
    const view = createLightingView(store, registers);
    view.querySelector<HTMLButtonElement>('.lighting-swatch--custom')!.click();
    await settle(120);
    expect(raw.get(0x2073)).toBe(3);
    expect(transport.state()).toBe('error');
    expect(errors).toHaveBeenCalledWith(expect.objectContaining({ kind: 'disconnected' }));
    destroy(view);
    await transport.close();
  });
});
