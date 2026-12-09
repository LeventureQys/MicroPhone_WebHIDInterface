import './styles/tokens.css';
import './styles/base.css';
import './styles/layout.css';
import './styles/components.css';

import { isDebugMockBoot } from './app/boot-mode';
import { createShell, type Shell } from './app/shell';
import { installVoiceControl } from './app/voice-control';
import { gateStateOf, workspaceAllowed } from './app/workspace-gate';
import { AudioLevelMeter } from './device/audio-meter';
import { AutoConnector } from './device/auto-connect';
import { ChannelTransport } from './device/channel-transport';
import { DiagnosticsHub } from './device/diagnostics';
import { FirmwareController } from './device/dfu/controller';
import { EXPECTED_PRODUCT_ID, EXPECTED_VENDOR_ID, DeviceLink, formatLinkText, type LinkState } from './device/link';
import { MockTransport } from './device/mock-transport';
import { createRegisterAccess } from './device/register-access';
import { createWebHidSession } from './device/webhid';
import { errorKeyOf } from './device/webhid/session';
import { createChannelConfigStore, loadChannelConfig } from './domain/channel-config';
import { EncDebug } from './domain/enc-debug';
import { migrateSceneStorage } from './domain/scene-presets';
import { AppStore } from './domain/state';
import { currentLang, t } from './i18n';
import { createAdvancedView } from './ui/views/advanced-view';
import { createConsoleView } from './ui/views/console-view';
import { createDeviceView } from './ui/views/device-view';
import { createEncDebugView } from './ui/views/enc-debug-view';
import { createFirmwareView } from './ui/views/firmware-view';
import { createGateView } from './ui/views/gate-view';
import { createSettingsView } from './ui/views/settings-view';

/** 桥接地址来自设置页（`micstudio.bridgeUrl`，§5.15），缺省 ws://127.0.0.1:8765/ws */
function readBridgeUrl(): string {
  return loadChannelConfig().bridgeUrl;
}

/** 门禁探测的上限：`getDevices()` 个别机器上不返回，不能让提示停在"正在查找" */
const GATE_PROBE_TIMEOUT_MS = 2500;

/** 只读探测的三种结论：找到 / 确实没有 / 超时（不能断言"没有"） */
type PresenceProbe = 'found' | 'missing' | 'timeout';

async function boot(): Promise<void> {
  const mount = document.getElementById('app');
  if (!mount) throw new Error('#app not found');

  // 旧版把设备回读写进「自定义」曲线：升级时清一次曲线类记录（见 scene-presets 的迁移注释）
  migrateSceneStorage();

  /*
   * 设备门禁（2026-12 需求）：没有真机就不许进工作台。
   *
   * 界面里的参数是设备值的镜像，没连设备时只有 MockTransport 的演示数据；
   * 放它进工作台会被当成设备读数，改参数也只会写进空气。所以正常启动一律先停在
   * 门禁提示上，等 `DeviceLink` 真连接成功（或正在升级 / 停在 Bootloader 但句柄还在）才放行。
   *
   * 唯一例外是代码调试：`?mock=1`（主进程 `--mock`，以及 `--screenshot` / `--exec-file`
   * 这类验收取证参数会自动带上）跳过门禁，直接进演示数据。
   */
  const mockDebug = isDebugMockBoot(window.location.search);

  // 一条参数链路：ChannelTransport 决定现在说话的是 Mock 还是真实设备，
  // AppStore / 各视图只认这一个 Transport，切换通道不重建订阅（任务书 §4.10）
  const mock = new MockTransport({ scene: 'speech', hz: 50 });
  const channel = new ChannelTransport(mock);
  const store = new AppStore(channel, { lang: currentLang() });
  const registers = createRegisterAccess(channel, store);
  const encDebug = new EncDebug(store, registers);
  // HID 会话比视图活得久：切语言或开关抽屉时连接不断
  const webhid = createWebHidSession({ bridgeUrl: readBridgeUrl() });
  // 真机固件不上报 0x2057（恒 0）：电平改由同一台设备的音频输入算，连上就采、断开就停；
  // 拔插 / 驱动重载后采集断开时，只要设备还在系统里就自动重开（onEvent 只进控制台日志）
  const audioMeter = new AudioLevelMeter();
  const link = new DeviceLink({
    session: webhid,
    channel,
    mock,
    store,
    audioLevels: audioMeter,
    onEvent: (message) => console.log('[audio-level]', message),
  });
  window.micstudio?.onStudioVisibility(visible => link.setMeterVisible(visible));
  await channel.open();

  // 后台自动连接（默认开）：系统里插着 M001（VID 0x0A67 / PID 0x0010）但上位机还没连上时
  // 主动连起来；设置页的开关实时改这里的行为（真机 2026-11 需求）
  const channelConfig = createChannelConfigStore();
  const autoConnect = new AutoConnector({
    link,
    session: webhid,
    onEvent: (message) => console.log('[auto-connect]', message),
  });
  autoConnect.setEnabled(channelConfig.get().autoConnect);
  channelConfig.subscribe((config) => autoConnect.setEnabled(config.autoConnect));

  // 诊断数据面：参数链路的帧日志进 hub，DFU 会话的帧日志也进同一个 hub（诊断卡只看一个来源）
  const hub = new DiagnosticsHub({ ringSize: loadChannelConfig().diagLimit });
  channel.onDiag((entry) => hub.push(entry));
  const firmware = new FirmwareController({
    link,
    onDiag: (entry) => {
      hub.push(entry);
      if (entry.summary.startsWith('DFU failed')) console.warn('[dfu]', entry.summary);
    },
    // 升级期间暂停后台自动连接，收场后再武装
    autoConnect,
  });

  // ---- 门禁视图与状态机 ----------------------------------------------------
  let shellRef: Shell | null = null;
  /** 系统里现在有没有目标设备（只读探测；不解析描述符） */
  let devicePresent = false;
  /** 上一次探测是超时而不是"确实没有"：提示用语不同（超时要引导用户重新检测） */
  let probeTimedOut = false;
  let probing = false;
  let probed = false;
  let entered = mockDebug;

  const gate = createGateView({
    onConnect: () => void connectFromGate(),
    onRescan: () => {
      // 用户手动要求再查一次：撤销自动连接的暂停/停手，立刻重新探测并让它去连
      autoConnect.resume();
      void refreshPresence();
    },
    onOpenDevice: () => shellRef?.openPanel('device'),
  });

  /** 失败原因：链路优先（它知道参数同步失败），其次会话（打开句柄 / 选择器失败） */
  const gateErrorText = (state: LinkState, hasTransport: boolean): string | null => {
    if (state.status === 'error') {
      const text = formatLinkText(state.error) ?? (hasTransport ? formatLinkText(state.warning) : null);
      if (text !== null) return text;
    }
    const session = webhid.getState();
    return session.error === null ? null : t(errorKeyOf(session.errorCode));
  };

  /** 只更新门禁文案（不碰锁定状态） */
  const updateGateState = (): void => {
    const state = link.getState();
    const hasTransport = link.transport() !== null;
    gate.setState(
      gateStateOf({
        status: state.status,
        hasTransport,
        present: devicePresent,
        probing: probing || !probed,
        timedOut: probeTimedOut,
        // 会话空闲 = 用户自己断开 / 从没连过；只有"会话还活着但链路掉了"才按故障提示
        dismissed: webhid.getState().status === 'idle',
        errorText: gateErrorText(state, hasTransport),
        unsupported: !webhid.nativeAvailable(),
      }),
    );
  };

  const renderGate = (): void => {
    const state = link.getState();
    const hasTransport = link.transport() !== null;
    const allowed = workspaceAllowed({ status: state.status, hasTransport });

    if (allowed) {
      if (!entered) {
        entered = true;
        shell.setLocked(false);
        console.log(
          `[boot] 设备已就绪，进入工作台（${state.device?.modelCode ?? state.deviceId ?? 'device'}）`,
        );
      }
      return;
    }

    if (entered) {
      // 正在重连 / 复位重枚举：设备已经在打开过程中，别把工作台拆掉再装回来
      if (state.status === 'connecting') return;
      // 其余任何"设备不可用"（掉线 / 参数同步失败 / 用户断开）一律立刻退出工作台：
      // 继续留着只会让用户对着"设备没有应答"改参数（2026-12 用户要求）
      entered = false;
      shell.setLocked(true);
      const reason = gateErrorText(state, hasTransport);
      console.log(`[boot] 设备不在线（${state.status}），退出工作台回到提示页`, reason ?? '');
    }

    updateGateState();
  };

  /** 只读探测系统里有没有 M001：只问 `getDevices()` 并按 VID/PID 过滤，不碰别的 HID 设备 */
  async function refreshPresence(): Promise<void> {
    if (probing) return;
    probing = true;
    renderGate();
    let outcome: PresenceProbe = 'missing';
    try {
      outcome = await probePresence();
    } finally {
      devicePresent = outcome === 'found';
      probeTimedOut = outcome === 'timeout';
      probing = false;
      probed = true;
    }
    console.log(
      `[gate] 设备探测：${
        outcome === 'found' ? '发现 M001' : outcome === 'timeout' ? '超时（getDevices 没有返回）' : '没有发现 M001'
      }`,
    );
    renderGate();
  }

  /**
   * 探测要有时限：`navigator.hid.getDevices()` 在个别机器上会一直不返回（HID 服务没起来 /
   * 权限还没建立），不能让用户对着"正在查找设备…"干等。超时按"找不到 + 可重试"提示。
   */
  async function probePresence(): Promise<PresenceProbe> {
    if (!webhid.nativeAvailable()) return 'missing';
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timedOut = new Promise<PresenceProbe>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), GATE_PROBE_TIMEOUT_MS);
    });
    try {
      const found = webhid
        .probeNative({ vendorId: EXPECTED_VENDOR_ID, productId: EXPECTED_PRODUCT_ID })
        .then((devices): PresenceProbe => (devices.length > 0 ? 'found' : 'missing'))
        .catch((): PresenceProbe => 'missing');
      return await Promise.race([found, timedOut]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /**
   * 门禁上的「连接设备」：先看系统里有没有已授权的设备（后台自动连接走的就是这条路），
   * 没有才唤起一次系统选择器。成功与否都靠链路状态反映回门禁，这里不另外记状态。
   */
  async function connectFromGate(): Promise<void> {
    autoConnect.resume();
    if (!webhid.nativeAvailable()) {
      renderGate();
      return;
    }
    try {
      const session = webhid.getState();
      if (session.status !== 'ready' || session.mode !== 'native') await webhid.connect('native');
      else await webhid.refresh();

      const listed = webhid.getState().devices;
      const target = pickDevice(listed);
      if (target !== undefined) {
        await link.attach(target.id);
      } else {
        // 没有已授权设备：系统选择器把目标设备授权进来（按钮点击的用户手势还没过期）
        await link.requestNativeDevice();
        const authorized = pickDevice(webhid.getState().devices);
        if (authorized !== undefined) await link.attach(authorized.id);
      }
    } catch (error) {
      console.warn('[gate] 连接设备失败', error);
    }
    await refreshPresence();
  }

  // 抽屉之间互相跳转（设备 → 固件 / 设置），回调里用 shell 自己的句柄
  const shell = createShell({
    store,
    mock: mockDebug,
    // 没设备就直接把工作台挡在门禁后面：连一帧演示数据都不画
    locked: !mockDebug,
    gate: () => gate.root,
    console: (api) =>
      createConsoleView(
        store,
        channel,
        api,
        {
          snapshot: () => link.getState().device,
          onChange: (cb) => link.onChange(() => cb()),
        },
        registers,
      ),
    advanced: () => createAdvancedView(store, { registers, encDebug: () => createEncDebugView(encDebug) }),
    device: () =>
      createDeviceView(webhid, {
        link,
        hub,
        autoConnect,
        onOpenFirmware: () => shellRef?.openPanel('firmware'),
        onOpenSettings: () => shellRef?.openPanel('settings'),
      }),
    firmware: () => createFirmwareView({ controller: firmware, onClose: () => shellRef?.closePanel() }),
    settings: () => createSettingsView(store, {
      configStore: channelConfig,
      resetDevice: () => link.factoryReset(),
    }),
  });
  shellRef = shell;
  mount.replaceChildren(shell.root);

  if (mockDebug) {
    console.log('[boot] 调试模式：跳过设备门禁，数据为演示值（?mock=1 / --mock）');
  } else {
    link.onChange(() => renderGate());
    webhid.onChange(() => renderGate());
    renderGate();
    void refreshPresence();
  }

  // 门禁文案在构建时求值：切语言要重画（工作台由 shell 自己重建）
  let lastLang = store.get().lang;
  store.onChange((state) => {
    if (state.lang === lastLang) return;
    lastLang = state.lang;
    gate.refresh();
  });

  if (window.micstudio) {
    // 语音助手同样要过门禁：只有调试模式才允许它改演示参数
    installVoiceControl(window.micstudio, store, link, { allowDemo: mockDebug });
  }

  // 验收截图脚本用它打开指定抽屉
  (window as Window & { __micstudioGo?: (panel: string) => void }).__micstudioGo = (panel) => {
    if (panel === 'advanced' || panel === 'device' || panel === 'firmware' || panel === 'settings') {
      shell.openPanel(panel);
      return;
    }
    shell.closePanel();
  };

  console.log('[boot] renderer ready', `channel=${channel.kind}`, `link=${link.getState().status}`, `mock=${mockDebug}`);
}

/** 设备表里优先取 M001（VID/PID），没有就退回列表第一台（用户可能插的是升级模式设备） */
function pickDevice(
  devices: readonly { readonly id: string; readonly vendorId: number; readonly productId: number }[],
): { readonly id: string } | undefined {
  return (
    devices.find((item) => item.vendorId === EXPECTED_VENDOR_ID && item.productId === EXPECTED_PRODUCT_ID) ??
    devices[0]
  );
}

void boot().catch((error) => {
  console.error('[boot] failed', error);
});
