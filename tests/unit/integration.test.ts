import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createShell } from '../../src/renderer/src/app/shell';
import { MockTransport } from '../../src/renderer/src/device/mock-transport';
import { AppStore } from '../../src/renderer/src/domain/state';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function fakeView(name: string): HTMLElement {
  const node = document.createElement('div');
  node.className = `fake-${name}`;
  node.textContent = name;
  return node;
}

describe('shell', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    document.body.innerHTML = '<div id="app"></div>';
  });

  it('mounts the single-screen console and opens the three panels', async () => {
    const transport = new MockTransport({ hz: 1000 });
    const store = new AppStore(transport, { lang: 'zh' });
    await transport.open();

    const shell = createShell({
      store,
      mock: true,
      console: () => fakeView('console'),
      advanced: () => fakeView('advanced'),
      device: () => fakeView('device'),
      firmware: () => fakeView('firmware'),
      settings: () => fakeView('settings'),
    });
    (document.getElementById('app') as HTMLElement).append(shell.root);

    expect(shell.root.querySelector('.fake-console')).not.toBeNull();
    expect(shell.root.querySelector('.topbar')).not.toBeNull();

    (shell.root.querySelector('#advanced-btn') as HTMLElement).click();
    expect(document.querySelector('.modal .fake-advanced')).not.toBeNull();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(document.querySelector('.modal')).toBeNull();

    (shell.root.querySelector('#connect-btn') as HTMLElement).click();
    expect(document.querySelector('.modal .fake-device')).not.toBeNull();
    shell.closePanel();

    (shell.root.querySelector('#settings-btn') as HTMLElement).click();
    expect(document.querySelector('.modal .fake-settings')).not.toBeNull();
    shell.closePanel();

    transport.close();
  });

  it('keeps the workspace behind the device gate until unlocked', async () => {
    const transport = new MockTransport({ hz: 1000 });
    const store = new AppStore(transport, { lang: 'zh' });
    await transport.open();

    const shell = createShell({
      store,
      locked: true,
      gate: () => {
        const node = document.createElement('div');
        node.className = 'fake-gate';
        node.textContent = 'gate';
        return node;
      },
      console: () => fakeView('console'),
      advanced: () => fakeView('advanced'),
      device: () => fakeView('device'),
      firmware: () => fakeView('firmware'),
      settings: () => fakeView('settings'),
    });
    (document.getElementById('app') as HTMLElement).append(shell.root);

    // 没设备：工作台一帧都不画，只有门禁提示
    expect(shell.locked()).toBe(true);
    expect(shell.root.querySelector('.fake-console')).toBeNull();
    expect(shell.root.querySelector('.fake-gate')).not.toBeNull();

    // 高级参数是设备值的镜像：锁住时按钮禁用、抽屉也打不开
    const advancedBtn = shell.root.querySelector<HTMLButtonElement>('#advanced-btn');
    expect(advancedBtn?.disabled).toBe(true);
    advancedBtn?.click();
    expect(document.querySelector('.modal .fake-advanced')).toBeNull();

    // 设备抽屉仍要能开：设备停在 Bootloader 时要靠它打开固件升级
    (shell.root.querySelector('#connect-btn') as HTMLElement).click();
    expect(document.querySelector('.modal .fake-device')).not.toBeNull();
    shell.closePanel();

    // 设备就绪 → 放开工作台
    shell.setLocked(false);
    expect(shell.locked()).toBe(false);
    expect(shell.root.querySelector('.fake-console')).not.toBeNull();
    expect(shell.root.querySelector('.fake-gate')).toBeNull();
    expect(shell.root.querySelector<HTMLButtonElement>('#advanced-btn')?.disabled).toBe(false);

    (shell.root.querySelector('#advanced-btn') as HTMLElement).click();
    expect(document.querySelector('.modal .fake-advanced')).not.toBeNull();

    // 掉线 → 重新锁住：工作台与高级参数必须撤掉
    shell.setLocked(true);
    expect(shell.root.querySelector('.fake-console')).toBeNull();
    expect(shell.root.querySelector('.fake-gate')).not.toBeNull();
    expect(document.querySelector('.modal')).toBeNull();

    // 但设备 / 固件抽屉是重新连上、救砖的入口，锁住时不能被一起收掉
    shell.openPanel('device');
    expect(document.querySelector('.modal .fake-device')).not.toBeNull();
    shell.closePanel();
    shell.openPanel('firmware');
    expect(document.querySelector('.modal .fake-firmware')).not.toBeNull();
    shell.closePanel();

    transport.close();
  });

  it('rebuilds the console when the language changes', async () => {
    const transport = new MockTransport({ hz: 1000 });
    const store = new AppStore(transport, { lang: 'zh' });
    await transport.open();

    const shell = createShell({
      store,
      console: () => fakeView('console'),
      advanced: () => fakeView('advanced'),
      device: () => fakeView('device'),
      firmware: () => fakeView('firmware'),
      settings: () => fakeView('settings'),
    });
    (document.getElementById('app') as HTMLElement).append(shell.root);

    const before = shell.root.querySelector('.fake-console');
    store.setLang('en');
    const after = shell.root.querySelector('.fake-console');
    expect(after).not.toBe(before);
    expect(shell.root.querySelector('.topbar')).not.toBeNull();

    transport.close();
  });

  it('keeps parameter writes flowing to the transport', async () => {
    const transport = new MockTransport({ hz: 1000 });
    const store = new AppStore(transport, { lang: 'zh' });
    await transport.open();

    const before = transport.writtenBuffer().length;
    store.setParam('noisegate.threshold_db', -50);
    expect(transport.writtenBuffer().length).toBe(before + 1);
    expect(store.get().params['noisegate.threshold_db']).toBe(-50);

    const afterWrite = transport.writtenBuffer().length;
    store.setParam('gain.Mic', 12);
    expect(transport.writtenBuffer().length).toBe(afterWrite);
    transport.close();
  });

  it('scrolls the advanced drawer to the requested section (buglist 2026-11-21 #5)', async () => {
    const transport = new MockTransport({ hz: 1000 });
    const store = new AppStore(transport, { lang: 'zh' });
    await transport.open();

    // openPanel 把滚动放到下一帧（抽屉刚插入时还没有尺寸），单测里同步执行即可
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
      scrolled.push((this as HTMLElement).dataset.section ?? (this as HTMLElement).className);
    } as Element['scrollIntoView'];

    const shell = createShell({
      store,
      console: () => fakeView('console'),
      advanced: () => {
        const view = document.createElement('div');
        for (const section of ['input', 'dynamics', 'eq', 'drc', 'lighting']) {
          const node = document.createElement('section');
          node.className = 'advanced-section';
          node.dataset.section = section;
          view.append(node);
        }
        return view;
      },
      device: () => fakeView('device'),
      firmware: () => fakeView('firmware'),
      settings: () => fakeView('settings'),
    });
    (document.getElementById('app') as HTMLElement).append(shell.root);

    shell.openPanel('advanced', { section: 'eq' });
    expect(scrolled).toEqual(['eq']);

    scrolled.length = 0;
    shell.openPanel('advanced');
    expect(scrolled).toEqual([]);
    shell.closePanel();

    vi.unstubAllGlobals();
    transport.close();
  });
});
