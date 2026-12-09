import { RGB_COLOR_ADDRS, RGB_CUSTOM_MODE, RGB_MODE_ADDR } from '../device/registers';
import { RegisterAccessError, type RegisterAccess } from '../device/register-access';
import type { Transport } from '../device/transport';
import type { AppState, AppStore } from '../domain/state';
import {
  LIGHT_PRESET_COLORS,
  hexToRgb,
  hsvToRgb,
  loadLightColor,
  normalizeHex,
  rgbToHex,
  rgbToHsv,
  saveLightColor,
  type Hsv,
} from '../domain/lighting';
import { t } from '../i18n';
import { registerActionError } from './views/register-feedback';

export interface LightingPaletteOptions {
  store: AppStore;
  /**
   * 预设色只写 `0x2073`，自定义色还要读写 `0x2076`–`0x2078`。
   * 没有注入时色板仍然可用，但自定义色格子会禁用（单测里只测布局的情况）。
   */
  registers?: RegisterAccess;
  /** 主界面用紧凑 4×2 小格 + 浮层色板；高级参数用一行大格 + 内嵌色板 */
  variant: 'console' | 'advanced';
}

export interface LightingPaletteHandle {
  readonly root: HTMLElement;
  sync(state: AppState): void;
  destroy(): void;
}

type StatusLevel = 'neutral' | 'success' | 'error';
type DragTarget = 'sv' | 'hue' | null;

const STATUS_CLEAR_MS = 2600;
const COMMIT_DEBOUNCE_MS = 160;
const POPOVER_GAP = 8;

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));

/**
 * 灯效色板：一行预设色块 + 一个可自定义的色块，点哪儿就选哪儿。
 *
 * 预设色 = 固件 `0x2073` 的 0…6，自定义色 = 7（`0x2076`–`0x2078`）。
 * 界面上不出现模式编号：预设只写模式，自定义打开色板后写 RGB 再切模式，
 * 两者靠同一份 `rgb.Mode` 天然互斥。
 */
export function createLightingPalette(options: LightingPaletteOptions): LightingPaletteHandle {
  const { store, registers, variant } = options;
  const root = document.createElement('div');
  root.className = `lighting-palette lighting-palette--${variant}`;
  root.dataset.param = 'rgb.Mode';
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', t('lighting.palette.label'));

  let customColor = loadLightColor();
  let hsv = rgbToHsv(hexToRgb(customColor) ?? [255, 255, 255]);
  /** 用户每次改色都加一；回读在途时用户已经改了色，就不要拿旧回读覆盖 */
  let colorRevision = 0;
  let busy = false;
  let boardOpen = false;
  let dragging: DragTarget = null;
  let dragPointer = -1;
  let destroyed = false;
  let statusTimer: number | null = null;
  let commitTimer: number | null = null;
  let lastActive: number | null = null;
  let readTarget: Transport | null = null;
  let readReady = false;
  let reading = false;

  // ---- 色块 ---------------------------------------------------------------
  const presetButtons = LIGHT_PRESET_COLORS.map((color, mode) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'lighting-swatch';
    button.dataset.mode = String(mode);
    button.dataset.color = color;
    button.style.setProperty('--swatch', color);
    button.title = t('lighting.palette.preset', { n: mode + 1 });
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => selectPreset(mode));
    root.append(button);
    return button;
  });

  const customButton = document.createElement('button');
  customButton.type = 'button';
  customButton.className = 'lighting-swatch lighting-swatch--custom';
  customButton.dataset.mode = String(RGB_CUSTOM_MODE);
  customButton.title = t('lighting.palette.custom');
  customButton.setAttribute('aria-label', customButton.title);
  customButton.setAttribute('aria-pressed', 'false');
  const customFill = document.createElement('span');
  customFill.className = 'lighting-swatch-fill';
  customFill.style.background = customColor;
  customButton.append(customFill);
  customButton.addEventListener('click', () => selectCustom());
  root.append(customButton);

  // ---- 色板（SV 方块 + 色相条 + HEX） -------------------------------------
  const board = document.createElement('div');
  board.className = 'lighting-board';
  board.hidden = true;

  const boardHead = document.createElement('div');
  boardHead.className = 'lighting-board-head';
  const boardTitle = document.createElement('span');
  boardTitle.className = 'lighting-board-title';
  boardTitle.textContent = t('lighting.palette.board');
  const hexInput = document.createElement('input');
  hexInput.className = 'lighting-hex';
  hexInput.type = 'text';
  hexInput.maxLength = 7;
  hexInput.spellcheck = false;
  hexInput.autocomplete = 'off';
  hexInput.value = customColor.toUpperCase();
  hexInput.setAttribute('aria-label', t('lighting.palette.hex'));
  const closeButton = document.createElement('button');
  closeButton.type = 'button';
  closeButton.className = 'lighting-board-close';
  closeButton.textContent = '×';
  closeButton.title = t('lighting.palette.close');
  closeButton.setAttribute('aria-label', t('lighting.palette.close'));
  closeButton.addEventListener('click', () => closeBoard());
  boardHead.append(boardTitle, hexInput, closeButton);

  const sv = document.createElement('div');
  sv.className = 'lighting-sv';
  sv.tabIndex = 0;
  sv.setAttribute('role', 'group');
  sv.setAttribute('aria-label', t('lighting.palette.board'));
  const svThumb = document.createElement('span');
  svThumb.className = 'lighting-sv-thumb';
  sv.append(svThumb);

  const hue = document.createElement('div');
  hue.className = 'lighting-hue';
  hue.tabIndex = 0;
  hue.setAttribute('role', 'slider');
  hue.setAttribute('aria-label', t('lighting.palette.hue'));
  hue.setAttribute('aria-valuemin', '0');
  hue.setAttribute('aria-valuemax', '360');
  const hueThumb = document.createElement('span');
  hueThumb.className = 'lighting-hue-thumb';
  hue.append(hueThumb);

  const status = document.createElement('p');
  status.className = 'lighting-status';
  status.setAttribute('role', 'status');

  board.append(boardHead, sv, hue, status);

  const popover = variant === 'console' ? document.createElement('div') : null;
  if (popover) {
    popover.className = 'lighting-popover';
    popover.hidden = true;
  }
  if (variant === 'advanced') root.append(board);

  // ---- 渲染 ---------------------------------------------------------------
  const clearStatus = (): void => {
    if (statusTimer !== null) {
      window.clearTimeout(statusTimer);
      statusTimer = null;
    }
    status.textContent = '';
    delete status.dataset.level;
  };

  const setStatus = (text: string, level: StatusLevel): void => {
    if (statusTimer !== null) {
      window.clearTimeout(statusTimer);
      statusTimer = null;
    }
    status.textContent = text;
    status.dataset.level = level;
    if (level === 'success') {
      statusTimer = window.setTimeout(() => {
        statusTimer = null;
        if (destroyed) return;
        status.textContent = '';
        delete status.dataset.level;
        if (popover && !popover.hidden) window.requestAnimationFrame(repositionPopover);
      }, STATUS_CLEAR_MS);
    }
    // 浮层的高度随状态文案变化；不重新定位的话成功/错误提示会被视口底边裁掉
    if (popover && !popover.hidden) window.requestAnimationFrame(repositionPopover);
  };

  const renderBoard = (): void => {
    sv.style.setProperty('--hue', String(hsv.h));
    sv.style.setProperty('--s', String(hsv.s));
    sv.style.setProperty('--v', String(hsv.v));
    hue.style.setProperty('--hue-pct', String((hsv.h / 360) * 100));
    hue.setAttribute('aria-valuenow', String(Math.round(hsv.h)));
    customFill.style.background = customColor;
    if (document.activeElement !== hexInput) hexInput.value = customColor.toUpperCase();
  };

  const renderControls = (): void => {
    const locked = busy || store.isParamWriteBlocked('rgb.Mode');
    for (const button of presetButtons) button.disabled = locked;
    customButton.disabled = locked || registers === undefined;
    hexInput.disabled = locked;
    sv.classList.toggle('is-disabled', locked);
    hue.classList.toggle('is-disabled', locked);
  };

  const setHsv = (next: Hsv): void => {
    hsv = {
      h: ((next.h % 360) + 360) % 360,
      s: clamp01(next.s),
      v: clamp01(next.v),
    };
    customColor = rgbToHex(hsvToRgb(hsv));
    colorRevision += 1;
    renderBoard();
  };

  const setCustomColor = (value: string, persist = false, fromDevice = false): void => {
    const hex = normalizeHex(value);
    if (hex === null) return;
    const rgb = hexToRgb(hex);
    if (rgb === null) return;
    customColor = hex;
    hsv = rgbToHsv(rgb);
    if (!fromDevice) colorRevision += 1;
    renderBoard();
    if (persist) saveLightColor(hex);
  };

  const setCustomFromHexInput = (): void => {
    const hex = normalizeHex(hexInput.value);
    if (hex === null) {
      hexInput.value = customColor.toUpperCase();
      return;
    }
    setCustomColor(hex);
    void applyColor(customColor);
  };

  // ---- 设备读写 -----------------------------------------------------------
  const currentMode = (): number => store.get().params['rgb.Mode'] ?? 0;

  const readDeviceColor = async (announce: boolean): Promise<void> => {
    if (!registers || reading || busy) return;
    const target = registers.current();
    if (!registers.ready(target) || target.kind === 'mock') return;
    reading = true;
    const revision = colorRevision;
    try {
      const values = await registers.read(target, RGB_COLOR_ADDRS);
      if (destroyed || target !== registers.current()) return;
      const rgb = RGB_COLOR_ADDRS.map((addr) => {
        const raw = values.get(addr);
        if (raw === undefined || !Number.isInteger(raw) || raw < 0 || raw > 255) {
          throw new RegisterAccessError('invalid');
        }
        return raw;
      });
      // 回读期间用户已经改过色（拖色板 / 输入 HEX / 应用成功），旧回读作废
      if (revision !== colorRevision) return;
      setCustomColor(rgbToHex(rgb as [number, number, number]), true, true);
      colorRevision += 1;
    } catch (error) {
      if (announce && !destroyed && target === registers.current()) {
        setStatus(t('lighting.palette.read.failed', { reason: registerActionError(error) }), 'error');
      }
    } finally {
      reading = false;
    }
  };

  const switchToCustom = async (): Promise<void> => {
    if (currentMode() === RGB_CUSTOM_MODE) return;
    const target = registers?.current();
    if (!registers || !target || !registers.ready(target)) return;
    busy = true;
    const release = store.blockParamWrites(['rgb.Mode']);
    renderControls();
    try {
      await registers.write(target, [{ addr: RGB_MODE_ADDR, raw: RGB_CUSTOM_MODE }]);
    } catch (error) {
      if (!destroyed && target === registers.current()) {
        setStatus(t('lighting.palette.apply.failed', { reason: registerActionError(error) }), 'error');
      }
    } finally {
      busy = false;
      release();
      renderControls();
    }
  };

  const applyColor = async (value: string): Promise<void> => {
    if (busy) return;
    const target = registers?.current();
    if (!registers || !target) {
      setStatus(t('lighting.palette.apply.failed', { reason: t('register.error.unavailable') }), 'error');
      return;
    }
    if (!registers.ready(target)) {
      setStatus(t('lighting.palette.apply.failed', { reason: t('register.error.unavailable') }), 'error');
      return;
    }
    const rgb = hexToRgb(value);
    const hex = normalizeHex(value);
    if (rgb === null || hex === null) return;

    busy = true;
    const release = store.blockParamWrites(['rgb.Mode']);
    setStatus(t('register.busy'), 'neutral');
    renderControls();
    try {
      await registers.write(
        target,
        RGB_COLOR_ADDRS.map((addr, index) => ({ addr, raw: rgb[index] })),
      );
      // 颜色确认落盘后再切模式：旧固件拒绝 0x2076–0x2078 时保留用户原来的预设
      if (currentMode() !== RGB_CUSTOM_MODE) {
        await registers.write(target, [{ addr: RGB_MODE_ADDR, raw: RGB_CUSTOM_MODE }]);
      }
      customColor = hex;
      hsv = rgbToHsv(rgb);
      colorRevision += 1;
      saveLightColor(hex);
      if (!destroyed && target === registers.current()) {
        renderBoard();
        setStatus(t('lighting.palette.apply.done'), 'success');
      }
    } catch (error) {
      if (!destroyed && target === registers.current()) {
        setStatus(t('lighting.palette.apply.failed', { reason: registerActionError(error) }), 'error');
      }
    } finally {
      busy = false;
      release();
      renderControls();
    }
  };

  const scheduleCommit = (): void => {
    if (commitTimer !== null) window.clearTimeout(commitTimer);
    commitTimer = window.setTimeout(() => {
      commitTimer = null;
      void applyColor(customColor);
    }, COMMIT_DEBOUNCE_MS);
  };

  // ---- 选择 ---------------------------------------------------------------
  const selectPreset = (mode: number): void => {
    if (busy || store.isParamWriteBlocked('rgb.Mode')) return;
    closeBoard();
    store.setParam('rgb.Mode', mode);
  };

  const selectCustom = (): void => {
    if (busy || store.isParamWriteBlocked('rgb.Mode') || !registers) return;
    openBoard();
    // 先读设备上的自定义色，再切模式：读请求会和写请求在 ParamSession 里排队，
    // 不会因为 switchToCustom 先把 busy 置真而丢掉这次回读
    void readDeviceColor(true);
    void switchToCustom();
  };

  // ---- 色板交互 -----------------------------------------------------------
  const eventInBoard = (event: PointerEvent): boolean =>
    event.target instanceof Node && (board.contains(event.target) || (popover?.contains(event.target) ?? false));

  const updateFromSv = (event: PointerEvent): void => {
    const rect = sv.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const s = clamp01((event.clientX - rect.left) / rect.width);
    const v = 1 - clamp01((event.clientY - rect.top) / rect.height);
    setHsv({ h: hsv.h, s, v });
  };

  const updateFromHue = (event: PointerEvent): void => {
    const rect = hue.getBoundingClientRect();
    if (rect.width <= 0) return;
    const h = clamp01((event.clientX - rect.left) / rect.width) * 360;
    setHsv({ h, s: hsv.s, v: hsv.v });
  };

  const canDrag = (): boolean => !busy && !store.isParamWriteBlocked('rgb.Mode');

  const beginDrag = (target: DragTarget, event: PointerEvent): void => {
    if (!canDrag()) return;
    event.preventDefault();
    dragging = target;
    dragPointer = event.pointerId;
    if (target === 'sv') updateFromSv(event);
    else updateFromHue(event);
    const node = event.currentTarget as HTMLElement;
    if (typeof node.setPointerCapture === 'function') {
      try {
        node.setPointerCapture(event.pointerId);
      } catch {
        // Chromium 在 pointer 已释放时会抛 NotFoundError；不影响后续 pointermove
      }
    }
  };

  const moveDrag = (event: PointerEvent): void => {
    if (dragging === null || event.pointerId !== dragPointer) return;
    if (dragging === 'sv') updateFromSv(event);
    else updateFromHue(event);
  };

  const endDrag = (event: PointerEvent): void => {
    if (dragging === null || event.pointerId !== dragPointer) return;
    dragging = null;
    dragPointer = -1;
    void applyColor(customColor);
  };

  sv.addEventListener('pointerdown', (event) => beginDrag('sv', event));
  sv.addEventListener('pointermove', (event) => moveDrag(event));
  sv.addEventListener('pointerup', (event) => endDrag(event));
  sv.addEventListener('pointercancel', (event) => endDrag(event));
  hue.addEventListener('pointerdown', (event) => beginDrag('hue', event));
  hue.addEventListener('pointermove', (event) => moveDrag(event));
  hue.addEventListener('pointerup', (event) => endDrag(event));
  hue.addEventListener('pointercancel', (event) => endDrag(event));

  sv.addEventListener('keydown', (event) => {
    if (!canDrag()) return;
    const step = event.shiftKey ? 0.1 : 0.02;
    if (event.key === 'ArrowLeft') setHsv({ h: hsv.h, s: hsv.s - step, v: hsv.v });
    else if (event.key === 'ArrowRight') setHsv({ h: hsv.h, s: hsv.s + step, v: hsv.v });
    else if (event.key === 'ArrowUp') setHsv({ h: hsv.h, s: hsv.s, v: hsv.v + step });
    else if (event.key === 'ArrowDown') setHsv({ h: hsv.h, s: hsv.s, v: hsv.v - step });
    else return;
    event.preventDefault();
    scheduleCommit();
  });

  hue.addEventListener('keydown', (event) => {
    if (!canDrag()) return;
    const step = event.shiftKey ? 10 : 2;
    if (event.key === 'ArrowLeft') setHsv({ h: hsv.h - step, s: hsv.s, v: hsv.v });
    else if (event.key === 'ArrowRight') setHsv({ h: hsv.h + step, s: hsv.s, v: hsv.v });
    else return;
    event.preventDefault();
    scheduleCommit();
  });

  hexInput.addEventListener('change', () => {
    if (busy || store.isParamWriteBlocked('rgb.Mode')) return;
    setCustomFromHexInput();
  });

  // ---- 色板浮层（主界面） -------------------------------------------------
  function repositionPopover(): void {
    if (destroyed || !popover || popover.hidden) return;
    const anchor = customButton.getBoundingClientRect();
    const rect = popover.getBoundingClientRect();
    const width = rect.width > 0 ? rect.width : 252;
    const height = rect.height > 0 ? rect.height : 260;
    const maxLeft = Math.max(8, window.innerWidth - width - 8);
    const maxTop = Math.max(8, window.innerHeight - height - 8);
    // 优先贴在色块右侧：主界面色板是 4×2，向上弹会把自己的色块盖住
    let left = anchor.right + POPOVER_GAP;
    let top = anchor.top;
    if (left + width > window.innerWidth - 8) {
      left = anchor.left - width - POPOVER_GAP;
    }
    if (left < 8 || left > maxLeft) {
      // 两侧都放不下（窄窗口）才回到上方 / 下方，并把横向对齐到色块
      left = Math.min(Math.max(8, anchor.right - width), maxLeft);
      top = anchor.bottom + POPOVER_GAP;
      if (top + height > window.innerHeight - 8) top = anchor.top - height - POPOVER_GAP;
    }
    left = Math.min(Math.max(8, left), maxLeft);
    top = Math.min(Math.max(8, top), maxTop);
    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
  }

  const onDocumentPointerDown = (event: PointerEvent): void => {
    if (!popover || popover.hidden) return;
    if (eventInBoard(event)) return;
    if (event.target instanceof Node && customButton.contains(event.target)) return;
    closeBoard();
  };

  const onDocumentKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || !boardOpen) return;
    event.stopPropagation();
    closeBoard();
  };

  const onWindowResize = (): void => repositionPopover();
  const onDocumentScroll = (): void => repositionPopover();

  const detachPopover = (): void => {
    document.removeEventListener('pointerdown', onDocumentPointerDown, true);
    document.removeEventListener('keydown', onDocumentKeyDown, true);
    document.removeEventListener('scroll', onDocumentScroll, true);
    window.removeEventListener('resize', onWindowResize);
  };

  const openBoard = (): void => {
    if (boardOpen) return;
    boardOpen = true;
    board.hidden = false;
    if (popover) {
      if (popover.parentElement === null) document.body.append(popover);
      if (board.parentElement !== popover) popover.append(board);
      popover.hidden = false;
      document.addEventListener('pointerdown', onDocumentPointerDown, true);
      document.addEventListener('keydown', onDocumentKeyDown, true);
      document.addEventListener('scroll', onDocumentScroll, true);
      window.addEventListener('resize', onWindowResize);
      repositionPopover();
      window.requestAnimationFrame(repositionPopover);
    } else {
      document.addEventListener('keydown', onDocumentKeyDown, true);
      // 高级参数是长抽屉：色板展开后可能落在视口下方，滚到能看见为止
      window.requestAnimationFrame(() => {
        if (destroyed || !boardOpen) return;
        if (typeof board.scrollIntoView === 'function') board.scrollIntoView({ block: 'nearest' });
      });
    }
    renderBoard();
  };

  const closeBoard = (): void => {
    if (!boardOpen) return;
    boardOpen = false;
    clearStatus();
    if (commitTimer !== null) {
      window.clearTimeout(commitTimer);
      commitTimer = null;
    }
    if (popover) {
      popover.hidden = true;
      detachPopover();
    } else {
      board.hidden = true;
      document.removeEventListener('keydown', onDocumentKeyDown, true);
    }
    dragging = null;
    dragPointer = -1;
  };

  // ---- 同步 ---------------------------------------------------------------
  const sync = (state: AppState): void => {
    if (destroyed) return;
    // 换设备 / 刚同步完时读一次设备上的自定义色；读失败不打扰用户，保留本地记忆
    if (registers) {
      const target = registers.current();
      const ready = registers.ready(target);
      if (target !== readTarget || ready !== readReady) {
        readTarget = target;
        readReady = ready;
        if (ready && target.kind !== 'mock') void readDeviceColor(false);
      }
    }

    const mode = state.params['rgb.Mode'] ?? 0;
    const active = mode === RGB_CUSTOM_MODE ? RGB_CUSTOM_MODE : Math.min(6, Math.max(0, mode));
    const previous = lastActive;
    presetButtons.forEach((button, index) => {
      const on = active === index;
      button.classList.toggle('is-active', on);
      button.setAttribute('aria-pressed', String(on));
    });
    const customOn = active === RGB_CUSTOM_MODE;
    customButton.classList.toggle('is-active', customOn);
    customButton.setAttribute('aria-pressed', String(customOn));

    // 自定义色板开着时，如果模式被外部改回预设（复位 / 语音），把色板收起来
    if (boardOpen && active !== RGB_CUSTOM_MODE && previous !== active) closeBoard();
    lastActive = active;

    // 从预设切到自定义（语音也会走到这里）时补读一次设备色；连续 sync 不重复读
    if (customOn && previous !== RGB_CUSTOM_MODE && registers && registers.ready(registers.current()) && registers.current().kind !== 'mock') {
      void readDeviceColor(false);
    }

    renderControls();
  };

  renderBoard();
  renderControls();
  sync(store.get());

  return {
    root,
    sync,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      if (statusTimer !== null) window.clearTimeout(statusTimer);
      if (commitTimer !== null) window.clearTimeout(commitTimer);
      detachPopover();
      document.removeEventListener('keydown', onDocumentKeyDown, true);
      dragging = null;
      popover?.remove();
    },
  };
}
