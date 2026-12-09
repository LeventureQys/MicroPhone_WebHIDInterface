import { EQ_FIELDS, PARAM_IDS } from '../../../../tools/voice/contract/targets';
import type { MicStudioApi } from '../../../shared/types';
import type { StudioVoiceOperation, VoiceChannel, VoiceState } from '../../../shared/voice';
import type { DeviceLink } from '../device/link';
import { eqBandAddr, findRegister, fromRaw } from '../device/registers';
import type { AppStore } from '../domain/state';
import { findParam } from '../domain/params';
import type { EqBand, EqFilterType } from '../eq/types';

function setBandField(band: EqBand, field: (typeof EQ_FIELDS)[number], value: number): void {
  if (field === 'type') band.type = value as EqFilterType;
  else band[field] = value;
}

export interface VoiceControlOptions {
  /**
   * 调试模式（`?mock=1`）才把 Mock 当作可写的"演示通道"。
   * 正常启动时没设备就报"参数通道尚未就绪"：语音助手也不许改演示参数（2026-12 需求）。
   */
  readonly allowDemo?: boolean;
}

export function installVoiceControl(
  api: MicStudioApi,
  store: AppStore,
  link: DeviceLink,
  options: VoiceControlOptions = {},
): void {
  const scalarIds = PARAM_IDS.filter((id) => findParam(id));
  let channel: VoiceChannel = 'unavailable';
  let transport: ReturnType<DeviceLink['transport']> = null;
  let target = '';

  function updateChannel(): void {
    const status = link.getState().status;
    const nextTransport = link.transport();
    const next = status === 'ready' && nextTransport && store.get().sync === 'ready' ? 'device'
      : options.allowDemo === true && status === 'idle' && store.channelKind() === 'mock' ? 'demo' : 'unavailable';
    if (next === channel && nextTransport === transport && target) return;
    channel = next;
    transport = nextTransport;
    target = crypto.randomUUID();
    api.reportVoiceChannel(channel);
  }

  function snapshot(): VoiceState {
    const { params, bands } = store.get();
    const current: Record<string, number> = {};
    for (const id of scalarIds) current[id] = params[id];
    for (const band of bands.slice(0, 7)) {
      for (const field of EQ_FIELDS) current[`eq.band${band.index + 1}.${field}`] = band[field];
    }
    return { target, channel, params: current, bands: bands.slice(0, 7).map(({ gain }) => gain) };
  }

  async function run(operation: StudioVoiceOperation): Promise<VoiceState> {
    if (operation.v !== 1) throw new Error('协议版本不支持');
    updateChannel();
    if (channel === 'unavailable') throw new Error('MIC STUDIO 参数通道尚未就绪');
    if (operation.op === 'read') return snapshot();
    if (operation.op !== 'write' || operation.target !== target) throw new Error('MIC STUDIO 参数通道已切换');
    if (operation.basis) {
      const current = snapshot().params;
      if (Object.entries(operation.basis).some(([id, value]) => current[id] !== value)) throw new Error('E_STATE_CHANGED');
    }
    const active = channel === 'device' ? transport : null;
    const addresses = new Map<string, number>();
    const before = store.get();
    const nextBands = before.bands.map((band) => ({ ...band }));
    for (const { id, value } of operation.writes) {
      const spec = findParam(id);
      if (!spec || spec.readonly || !Number.isFinite(value)) throw new Error('语音参数无效');
      addresses.set(id, spec.addr);
    }
    for (const { band, field, value } of operation.bands) {
      if (!Number.isInteger(band) || band < 1 || band > 7 || field === 'enable' ||
          !EQ_FIELDS.includes(field) || !Number.isFinite(value)) throw new Error('语音 EQ 参数无效');
      setBandField(nextBands[band - 1], field, value);
      addresses.set(`eq.band${band}.${field}`, eqBandAddr(band - 1, field));
    }
    for (const { id, value } of operation.writes) store.setParam(id, value);
    store.setBands(nextBands);
    if (!active || addresses.size === 0) return snapshot();

    const expected = snapshot();
    // 改成高通或低通时，AppStore 会一并归零该段增益。
    for (const band of before.bands.slice(0, 7)) {
      const id = `eq.band${band.index + 1}.gain`;
      if (band.gain !== expected.params[id]) addresses.set(id, eqBandAddr(band.index, 'gain'));
    }
    const raw = await active.verifyParameterWrites([...addresses.values()]);
    updateChannel();
    if (operation.target !== target) throw new Error('MIC STUDIO 参数通道已切换');
    const after = snapshot();
    const params = { ...after.params };
    const bands = store.get().bands.map((band) => ({ ...band }));
    for (const [id, addr] of addresses) {
      const spec = findRegister(addr);
      const value = raw.get(addr);
      if (!spec || value === undefined) throw new Error('设备回读缺少参数');
      params[id] = fromRaw(spec, value);
      // 用户可能在回读等待期间又拖动了控件，保留这次更新。
      if (after.params[id] !== expected.params[id]) continue;
      const eq = /^eq\.band([1-7])\.(type|freq|gain|q)$/.exec(id);
      if (eq) setBandField(bands[Number(eq[1]) - 1], eq[2] as (typeof EQ_FIELDS)[number], params[id]);
      else store.applyEcho(id, params[id]);
    }
    store.applyBands(bands);
    return { ...after, params, bands: bands.slice(0, 7).map(({ index }) => params[`eq.band${index + 1}.gain`]) };
  }

  link.onChange(updateChannel);
  store.addEventListener('change', updateChannel);
  api.onVoiceRequest(async ({ id, operation }) => {
    try {
      return { id, ok: true, state: await run(operation) };
    } catch (error) {
      return { id, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  updateChannel();
}
