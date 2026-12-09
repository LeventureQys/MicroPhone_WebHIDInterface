import { describe, expect, it } from 'vitest';
import { gateStateOf, workspaceAllowed } from '../../src/renderer/src/app/workspace-gate';

describe('workspace gate', () => {
  it('only lets the workspace through with a usable device link', () => {
    expect(workspaceAllowed({ status: 'ready', hasTransport: true })).toBe(true);
    expect(workspaceAllowed({ status: 'idle', hasTransport: false })).toBe(false);
    expect(workspaceAllowed({ status: 'connecting', hasTransport: true })).toBe(false);
    expect(workspaceAllowed({ status: 'error', hasTransport: false })).toBe(false);
  });

  it('stays open during DFU but never for a device that does not answer', () => {
    // 升级中要把进度条与出口留在界面上
    expect(workspaceAllowed({ status: 'dfu', hasTransport: true })).toBe(true);
    // 参数同步失败但句柄还在（设备停在 Bootloader）：也算"不在线"，一律回提示页；
    // 救砖走提示页的「设备与设置 → 固件升级」，句柄仍由 DeviceLink 保留
    expect(workspaceAllowed({ status: 'error', hasTransport: true })).toBe(false);
  });

  it('walks through searching → not found → detected → connecting', () => {
    const idle = { status: 'idle' as const, hasTransport: false };
    expect(gateStateOf({ ...idle, present: false, probing: true })).toEqual({ phase: 'searching' });
    expect(gateStateOf({ ...idle, present: false, probing: false })).toEqual({ phase: 'notFound' });
    // 探测超时不是"确实没设备"：要能引导用户点「重新检测」
    expect(gateStateOf({ ...idle, present: false, probing: false, timedOut: true })).toEqual({
      phase: 'notFound',
      timedOut: true,
    });
    expect(gateStateOf({ ...idle, present: true, probing: false })).toEqual({ phase: 'detected' });
    expect(gateStateOf({ status: 'connecting', hasTransport: true, present: true, probing: false })).toEqual({
      phase: 'connecting',
    });
  });

  it('reports the translated failure reason and marks unsupported environments', () => {
    const errorState = { status: 'error' as const, hasTransport: false, present: false, probing: false };
    expect(gateStateOf({ ...errorState, errorText: '设备操作失败' })).toEqual({
      phase: 'failed',
      detail: '设备操作失败',
    });
    expect(gateStateOf(errorState)).toEqual({ phase: 'failed', detail: null });
    expect(gateStateOf({ ...errorState, status: 'idle', unsupported: true })).toEqual({
      phase: 'failed',
      unsupported: true,
    });
  });
});
