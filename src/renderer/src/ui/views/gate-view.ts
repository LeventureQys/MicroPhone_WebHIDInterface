/**
 * 设备门禁视图：没有设备时占住工作台的位置，只给"连接设备 / 重新检测 / 设备与设置"三个出口。
 *
 * 只画状态、不发请求：探测与连接都在 main.ts 里（那里才有 AutoConnector / DeviceLink）。
 * 文案在构建与 `refresh()` 时经 `t()` 求值：门禁活得比语言切换久，切语言要能跟着变。
 */
import type { GateState } from '../../app/workspace-gate';
import { t } from '../../i18n';
import { icon } from '../icons';

export interface GateViewOptions {
  /** 主按钮：主动连一次设备（自动连接被关掉 / 被暂停时也要能用） */
  readonly onConnect: () => void;
  /** 重新探测系统里的设备 */
  readonly onRescan: () => void;
  /** 打开设备抽屉（选设备 / 通道 / 诊断 / 固件升级都在那里） */
  readonly onOpenDevice: () => void;
}

export interface GateView {
  readonly root: HTMLElement;
  setState: (state: GateState) => void;
  /** 语言切换后重算静态文案，并重画当前状态 */
  refresh: () => void;
  destroy: () => void;
}

const STATUS_KEY: Record<GateState['phase'], string> = {
  searching: 'gate.status.searching',
  notFound: 'gate.status.notFound',
  detected: 'gate.status.detected',
  connecting: 'gate.status.connecting',
  failed: 'gate.status.failed',
};

const BUSY_PHASES = new Set<GateState['phase']>(['searching', 'connecting']);

function button(label: string, variant: 'primary' | 'ghost', onClick: () => void): HTMLButtonElement {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = `btn ${variant === 'primary' ? 'btn--primary' : 'btn--ghost'} gate-action`;
  node.textContent = label;
  node.addEventListener('click', onClick);
  return node;
}

export function createGateView(options: GateViewOptions): GateView {
  const root = document.createElement('div');
  root.className = 'gate';
  root.dataset.gate = '1';

  const card = document.createElement('section');
  card.className = 'gate-card';
  card.setAttribute('role', 'status');

  const mark = document.createElement('div');
  mark.className = 'gate-mark';
  mark.append(icon('usb', 26));

  const title = document.createElement('h1');
  title.className = 'gate-title';

  const desc = document.createElement('p');
  desc.className = 'gate-desc';

  const status = document.createElement('p');
  status.className = 'gate-status';
  const spinner = document.createElement('span');
  spinner.className = 'gate-spinner';
  spinner.setAttribute('aria-hidden', 'true');
  const statusText = document.createElement('span');
  statusText.className = 'gate-status-text';
  statusText.dataset.field = 'status';
  status.append(spinner, statusText);

  const actions = document.createElement('div');
  actions.className = 'gate-actions';
  const connectBtn = button('', 'primary', () => options.onConnect());
  connectBtn.id = 'gate-connect';
  const rescanBtn = button('', 'ghost', () => options.onRescan());
  rescanBtn.id = 'gate-rescan';
  const deviceBtn = button('', 'ghost', () => options.onOpenDevice());
  deviceBtn.id = 'gate-device';
  actions.append(connectBtn, rescanBtn, deviceBtn);

  const note = document.createElement('p');
  note.className = 'gate-note';

  card.append(mark, title, desc, status, actions, note);
  root.append(card);

  let current: GateState = { phase: 'searching' };

  const renderTexts = (): void => {
    title.textContent = t('gate.title');
    desc.textContent = t('gate.desc');
    note.textContent = t('gate.note');
    connectBtn.textContent = t('gate.connect');
    rescanBtn.textContent = t('gate.rescan');
    deviceBtn.textContent = t('gate.device');
  };

  const render = (): void => {
    const unsupported = current.unsupported === true;
    const timedOut = current.phase === 'notFound' && current.timedOut === true;
    const busy = BUSY_PHASES.has(current.phase);
    root.dataset.gatePhase = unsupported ? 'unsupported' : timedOut ? 'timeout' : current.phase;
    status.classList.toggle('is-busy', busy && !unsupported);
    status.classList.toggle('is-error', current.phase === 'failed' || unsupported || timedOut);
    // 主文案只说"设备不在线"：协议层的"没有应答 / 同步失败"当悬停提示，
    // 否则用户会把它当成要自己处理的故障（2026-12 反馈）
    statusText.textContent = unsupported
      ? t('gate.status.unsupported')
      : current.phase === 'failed'
        ? t('gate.status.failed')
        : timedOut
          ? t('gate.status.timeout')
          : t(STATUS_KEY[current.phase]);
    status.title = current.phase === 'failed' && current.detail ? current.detail : '';
    // 环境不支持 WebHID 时主按钮没有意义；连接中也不许重复点
    connectBtn.disabled = unsupported || current.phase === 'connecting';
    rescanBtn.disabled = unsupported || current.phase === 'connecting';
    deviceBtn.disabled = false;
  };

  renderTexts();
  render();

  return {
    root,
    setState: (state) => {
      current = state;
      render();
    },
    refresh: () => {
      renderTexts();
      render();
    },
    // 本视图不订阅任何全局对象：按钮监听挂在自身节点上，随节点一起被回收
    destroy: () => undefined,
  };
}
