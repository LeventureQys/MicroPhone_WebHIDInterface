import type { AppStore } from '../domain/state';
import { t } from '../i18n';
import { openModal, type ModalHandle } from '../ui/modal';
import { createTopbar } from '../ui/topbar';
import type { AdvancedSectionId } from '../ui/views/advanced-view';

export type PanelId = 'advanced' | 'device' | 'firmware' | 'settings';

export interface ShellApi {
  /** `section` 给定时打开后直接滚到该分区（高级参数专用） */
  openAdvanced: (section?: AdvancedSectionId) => void;
  openDevice: () => void;
  openFirmware: () => void;
  openSettings: () => void;
}

export interface OpenPanelOptions {
  /** 高级参数：打开后滚到哪一节（`data-section`） */
  readonly section?: AdvancedSectionId;
}

export interface ShellOptions {
  store: AppStore;
  /** 调试模式（`?mock=1`）：顶栏才标"演示"，正常启动没有数据来源可标 */
  mock?: boolean;
  /** 初始是否锁住工作台（没有设备时只显示门禁提示） */
  locked?: boolean;
  /** 门禁提示视图；缺省用一行占位，锁住时不至于露出空白 */
  gate?: () => HTMLElement;
  /** 一屏工作台：所有主要逻辑都在这里 */
  console: (api: ShellApi) => HTMLElement;
  advanced: () => HTMLElement;
  device: () => HTMLElement;
  firmware: () => HTMLElement;
  settings: () => HTMLElement;
}

export interface Shell {
  root: HTMLElement;
  openPanel: (id: PanelId, options?: OpenPanelOptions) => void;
  closePanel: () => void;
  /**
   * 锁住 / 放开工作台。
   *
   * 锁住时把工作台换成门禁提示：设备没连上时界面上的参数全是演示值，
   * 放出来就会被当成真机读数（2026-12 需求：必须有设备才允许进入）。
   * 锁住期间「高级参数」不可用；设备 / 固件 / 设置抽屉仍可打开——
   * 设备停在 Bootloader 时要靠固件抽屉救回来。
   */
  setLocked: (locked: boolean) => void;
  locked: () => boolean;
}

const PANEL_META: Record<PanelId, { title: string; subtitle: string; size: 'narrow' | 'medium' | 'wide' }> = {
  advanced: { title: 'advanced.title', subtitle: 'advanced.desc', size: 'wide' },
  device: { title: 'device.modalTitle', subtitle: 'device.subtitle', size: 'medium' },
  // 固件升级是一条单列流程，宽抽屉只会把它拉成一条长横线
  firmware: { title: 'fw.title', subtitle: 'fw.subtitle', size: 'narrow' },
  settings: { title: 'settings.title', subtitle: 'settings.subtitle', size: 'medium' },
};

export function createShell(opts: ShellOptions): Shell {
  const root = document.createElement('div');
  root.className = 'app-shell';

  const topbarHost = document.createElement('header');
  topbarHost.className = 'topbar';

  const consoleHost = document.createElement('main');
  consoleHost.className = 'console-host';

  root.append(topbarHost, consoleHost);

  let panel: ModalHandle | null = null;
  let panelId: PanelId | null = null;
  let locked = opts.locked === true;
  let gateElement: HTMLElement | null = null;

  const closePanel = (): void => {
    panel?.close();
    panel = null;
    panelId = null;
  };

  /** 没有门禁视图时的占位：至少让用户知道程序没卡死（样式见 layout.css） */
  const placeholder = (): HTMLElement => {
    const node = document.createElement('div');
    node.className = 'boot-placeholder gate-placeholder';
    node.textContent = 'MIC STUDIO';
    return node;
  };

  const gate = (): HTMLElement => {
    if (gateElement === null) {
      gateElement = opts.gate?.() ?? placeholder();
    }
    return gateElement;
  };

  const panelContent: Record<PanelId, () => HTMLElement> = {
    advanced: opts.advanced,
    device: opts.device,
    firmware: opts.firmware,
    settings: opts.settings,
  };

  const openPanel = (id: PanelId, options?: OpenPanelOptions): void => {
    // 高级参数是设备值的镜像：没设备时它只有演示数据，不许打开
    if (locked && id === 'advanced') return;
    closePanel();
    const meta = PANEL_META[id];
    const opened = openModal({
      title: t(meta.title),
      subtitle: t(meta.subtitle),
      size: meta.size,
      content: panelContent[id](),
    });
    panel = opened;
    panelId = id;
    if (options?.section) scrollPanelTo(opened.root, options.section);
  };

  /**
   * 打开后滚到指定分区：抽屉刚插进 DOM 时还没有尺寸，等一帧再滚。
   * 滚动容器是 `.modal-body`，`scrollIntoView` 会自己找到它；
   * 分区的 `scroll-margin-top` 负责避开吸顶的跳转条（见 components.css）。
   * 跳转条的高亮由 advanced-view 的 scroll 捕获监听负责，这里不用另外通知它。
   */
  const scrollPanelTo = (panelRoot: HTMLElement, section: AdvancedSectionId): void => {
    window.requestAnimationFrame(() => {
      const target = panelRoot.querySelector<HTMLElement>(`.advanced-section[data-section="${section}"]`);
      target?.scrollIntoView({ block: 'start' });
    });
  };

  const api: ShellApi = {
    openAdvanced: (section) => openPanel('advanced', section ? { section } : undefined),
    openDevice: () => openPanel('device'),
    openFirmware: () => openPanel('firmware'),
    openSettings: () => openPanel('settings'),
  };

  const disposeChildren = (host: HTMLElement): void => {
    for (const child of Array.from(host.children)) {
      (child as HTMLElement & { destroy?: () => void }).destroy?.();
    }
  };

  let currentConsole: HTMLElement | null = null;

  const destroyConsole = (): void => {
    if (currentConsole === null) return;
    (currentConsole as HTMLElement & { destroy?: () => void }).destroy?.();
    currentConsole.remove();
    currentConsole = null;
  };

  const mountConsole = (): void => {
    destroyConsole();
    if (locked) {
      // 门禁节点由 main.ts 持有并复用（状态由它 patch），这里只负责摆位置
      consoleHost.replaceChildren(gate());
      return;
    }
    currentConsole = opts.console(api);
    consoleHost.replaceChildren(currentConsole);
  };

  const mountChrome = (): void => {
    disposeChildren(topbarHost);
    topbarHost.replaceChildren(
      createTopbar({
        store: opts.store,
        mock: opts.mock,
        locked,
        onAdvanced: api.openAdvanced,
        onDevice: api.openDevice,
        onSettings: api.openSettings,
      }),
    );
  };

  mountChrome();
  mountConsole();

  const setLocked = (next: boolean): void => {
    if (next === locked) return;
    locked = next;
    // 锁住时只收掉「高级参数」：它画的是设备值的镜像，留着就是半屏假数据。
    // 设备 / 固件 / 设置抽屉是重新连上、救砖的入口，锁住时反而要留着给用户用。
    if (locked && panelId === 'advanced') closePanel();
    mountChrome();
    mountConsole();
  };

  let lastLang = opts.store.get().lang;
  opts.store.onChange((state) => {
    if (state.lang === lastLang) return;
    lastLang = state.lang;
    // 文案在构建时求值：重建顶栏与工作台，并关掉正在看的抽屉
    closePanel();
    mountChrome();
    mountConsole();
  });

  return {
    root,
    openPanel,
    closePanel,
    setLocked,
    locked: () => locked,
  };
}
