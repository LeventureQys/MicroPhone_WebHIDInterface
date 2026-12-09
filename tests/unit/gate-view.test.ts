import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang, t } from '../../src/renderer/src/i18n';
import { createGateView } from '../../src/renderer/src/ui/views/gate-view';

function mount(): {
  gate: ReturnType<typeof createGateView>;
  root: HTMLElement;
  status: HTMLElement;
  connect: HTMLButtonElement;
  rescan: HTMLButtonElement;
} {
  const gate = createGateView({ onConnect: vi.fn(), onRescan: vi.fn(), onOpenDevice: vi.fn() });
  document.body.append(gate.root);
  return {
    gate,
    root: gate.root,
    status: gate.root.querySelector<HTMLElement>('.gate-status') as HTMLElement,
    connect: gate.root.querySelector<HTMLButtonElement>('#gate-connect') as HTMLButtonElement,
    rescan: gate.root.querySelector<HTMLButtonElement>('#gate-rescan') as HTMLButtonElement,
  };
}

describe('device gate view', () => {
  beforeEach(() => {
    setLang('zh');
    document.body.innerHTML = '';
  });

  it('renders the prompt and wires the three exits', () => {
    const onConnect = vi.fn();
    const onRescan = vi.fn();
    const onOpenDevice = vi.fn();
    const gate = createGateView({ onConnect, onRescan, onOpenDevice });
    document.body.append(gate.root);

    expect(gate.root.dataset.gate).toBe('1');
    expect(gate.root.querySelector('.gate-title')?.textContent).toBe(t('gate.title'));
    expect(gate.root.querySelector('.gate-desc')?.textContent).toBe(t('gate.desc'));
    expect(gate.root.querySelector('.gate-note')?.textContent).toBe(t('gate.note'));

    gate.root.querySelector<HTMLButtonElement>('#gate-connect')?.click();
    gate.root.querySelector<HTMLButtonElement>('#gate-rescan')?.click();
    gate.root.querySelector<HTMLButtonElement>('#gate-device')?.click();
    expect(onConnect).toHaveBeenCalledTimes(1);
    expect(onRescan).toHaveBeenCalledTimes(1);
    expect(onOpenDevice).toHaveBeenCalledTimes(1);

    gate.destroy();
  });

  it('describes every phase and locks the primary button while connecting', () => {
    const { gate, root, status, connect, rescan } = mount();
    const statusText = status.querySelector<HTMLElement>('.gate-status-text') as HTMLElement;

    gate.setState({ phase: 'searching' });
    expect(root.dataset.gatePhase).toBe('searching');
    expect(statusText.textContent).toBe(t('gate.status.searching'));
    expect(status.classList.contains('is-busy')).toBe(true);
    expect(connect.disabled).toBe(false);

    gate.setState({ phase: 'notFound' });
    expect(statusText.textContent).toBe(t('gate.status.notFound'));
    expect(status.classList.contains('is-busy')).toBe(false);

    // 探测超时说"超时"，别让用户以为设备一定不在
    gate.setState({ phase: 'notFound', timedOut: true });
    expect(root.dataset.gatePhase).toBe('timeout');
    expect(statusText.textContent).toBe(t('gate.status.timeout'));
    expect(status.classList.contains('is-error')).toBe(true);
    expect(connect.disabled).toBe(false);

    gate.setState({ phase: 'detected' });
    expect(statusText.textContent).toBe(t('gate.status.detected'));

    gate.setState({ phase: 'connecting' });
    expect(statusText.textContent).toBe(t('gate.status.connecting'));
    expect(connect.disabled).toBe(true);
    expect(rescan.disabled).toBe(true);

    // 设备不在线：主文案只说"请连接设备"，协议层原因只做悬停提示
    gate.setState({ phase: 'failed', detail: '设备操作失败' });
    expect(root.dataset.gatePhase).toBe('failed');
    expect(statusText.textContent).toBe(t('gate.status.failed'));
    expect(status.title).toBe('设备操作失败');
    expect(status.classList.contains('is-error')).toBe(true);
    expect(connect.disabled).toBe(false);

    gate.setState({ phase: 'failed' });
    expect(statusText.textContent).toBe(t('gate.status.failed'));
    expect(status.title).toBe('');

    gate.destroy();
  });

  it('blocks the primary button when the environment has no WebHID', () => {
    const { gate, root, status, connect } = mount();
    gate.setState({ phase: 'failed', unsupported: true });
    expect(root.dataset.gatePhase).toBe('unsupported');
    expect(status.querySelector('.gate-status-text')?.textContent).toBe(t('gate.status.unsupported'));
    expect(connect.disabled).toBe(true);
    gate.destroy();
  });

  it('re-renders the static copy after a language switch', () => {
    const { gate, root, status } = mount();
    gate.setState({ phase: 'notFound' });

    setLang('en');
    gate.refresh();

    expect(root.querySelector('.gate-title')?.textContent).toBe(t('gate.title'));
    expect(root.querySelector('.gate-desc')?.textContent).toBe(t('gate.desc'));
    expect(status.querySelector('.gate-status-text')?.textContent).toBe(t('gate.status.notFound'));
    gate.destroy();
  });
});
