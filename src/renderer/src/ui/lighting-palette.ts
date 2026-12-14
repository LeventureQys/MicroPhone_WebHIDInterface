import { RGB_COLOR_ADDRS, RGB_CUSTOM_MODE, RGB_MODE_ADDR } from '../device/registers';
import { RegisterAccessError, type RegisterAccess } from '../device/register-access';
import type { AppState, AppStore } from '../domain/state';
import {
  LIGHT_PRESETS,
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
import { icon } from './icons';
import { registerActionError } from './views/register-feedback';

export interface LightingPaletteOptions {
  store: AppStore;
  /**
   * 预设灯效只写 `0x2073`，自定义色还要读写 `0x2076`–`0x2078`。
   */
  registers?: RegisterAccess;
  /** 主界面用紧凑预览与浮层色板，高级参数用带名称的按钮与内嵌色板。 */
  variant: 'console' | 'advanced';
}

export interface LightingPaletteHandle {
  readonly root: HTMLElement;
  sync(state: AppState): void;
  destroy(): void;
}

type StatusLevel = 'neutral' | 'success' | 'error';
type DragTarget = 'sv' | 'hue' | null;
type LightPreview = (typeof LIGHT_PRESETS)[number]['preview'] | 'custom';

const PREVIEW_ICONS = {
  rainbow: 'lightingRainbow',
  ripple: 'lightingRipple',
  custom: 'lightingCustom',
} as const;

const STATUS_CLEAR_MS = 2600;
const COMMIT_DEBOUNCE_MS = 160;
const POPOVER_GAP = 8;

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));

export function createLightingPalette(options: LightingPaletteOptions): LightingPaletteHandle {
  const { store, registers, variant } = options;
  const root = document.createElement('div');
  root.className = `lighting-palette lighting-palette--${variant}`;
  root.dataset.param = 'rgb.Mode';
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', t('lighting.palette.label'));

  let customColor = loadLightColor();
  let hsv = rgbToHsv(hexToRgb(customColor) ?? [255, 255, 255]);
  let busy = false;
  let boardOpen = false;
  let dragging: DragTarget = null;
  let dragPointer = -1;
  let destroyed = false;
  let statusTimer: number | null = null;
  let commitTimer: number | null = null;
  let lastActive: number | null = null;

  const addGroup = (kind: 'motion' | 'color'): HTMLElement => {
    const group = document.createElement('div');
    group.className = `lighting-group lighting-group--${kind}`;
    const title = t(`lighting.group.${kind}`);
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', title);
    const label = document.createElement('span');
    label.className = 'lighting-group-label';
    label.textContent = variant === 'console' ? t(`lighting.group.${kind}.short`) : title;
    label.setAttribute('aria-hidden', 'true');
    const choices = document.createElement('div');
    choices.className = 'lighting-choices';
    group.append(label, choices);
    root.append(group);
    return choices;
  };

  const motionChoices = addGroup('motion');
  const colorChoices = addGroup('color');

  const addChoice = (mode: number, title: string, preview: LightPreview): HTMLButtonElement => {
    const isMotion = preview === 'rainbow' || preview === 'ripple';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'lighting-swatch';
    button.dataset.mode = String(mode);
    button.dataset.preview = preview;
    button.title = title;
    button.setAttribute('aria-label', title);
    button.setAttribute('aria-pressed', 'false');
    const fill = document.createElement('span');
    fill.className = 'lighting-swatch-fill';
    fill.setAttribute('aria-hidden', 'true');
    if (preview !== 'solid') fill.append(icon(PREVIEW_ICONS[preview], 19));
    const label = document.createElement('span');
    label.className = 'lighting-swatch-label';
    label.textContent = title;
    if (variant === 'console' && isMotion) label.textContent = t(`lighting.preset.${preview}.short`);
    if (preview === 'custom') label.textContent = t('lighting.palette.custom.short');
    button.append(fill, label);
    (isMotion ? motionChoices : colorChoices).append(button);
    return button;
  };

  const presetButtons = LIGHT_PRESETS.map((preset, mode) => {
    const button = addChoice(mode, t(`lighting.preset.${preset.name}`), preset.preview);
    if (preset.preview === 'solid') button.style.setProperty('--swatch', preset.color);
    button.addEventListener('click', () => selectPreset(mode));
    return button;
  });

  const customButton = addChoice(RGB_CUSTOM_MODE, t('lighting.palette.custom'), 'custom');
  customButton.classList.add('lighting-swatch--custom');
  customButton.setAttribute('aria-expanded', 'false');
  customButton.addEventListener('click', () => void selectCustom());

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
    customButton.style.setProperty('--swatch', customColor);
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
    renderBoard();
  };

  const setCustomColor = (value: string, persist = false): void => {
    const hex = normalizeHex(value);
    if (hex === null) return;
    const rgb = hexToRgb(hex);
    if (rgb === null) return;
    customColor = hex;
    hsv = rgbToHsv(rgb);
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
        { verifyOnTimeout: true },
      );
      // 颜色确认落盘后再切模式：旧固件拒绝 0x2076–0x2078 时保留用户原来的预设
      if (currentMode() !== RGB_CUSTOM_MODE) {
        await registers.write(target, [{ addr: RGB_MODE_ADDR, raw: RGB_CUSTOM_MODE }], { verifyOnTimeout: true });
      }
      customColor = hex;
      hsv = rgbToHsv(rgb);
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

  const selectCustom = async (): Promise<void> => {
    if (busy || store.isParamWriteBlocked('rgb.Mode') || !registers) return;
    openBoard();
    const target = registers.current();
    if (!registers.ready(target)) return;
    busy = true;
    const release = store.blockParamWrites(['rgb.Mode']);
    renderControls();
    setStatus(t('register.busy'), 'neutral');
    let errorKey: 'lighting.palette.read.failed' | 'lighting.palette.apply.failed' = 'lighting.palette.read.failed';
    try {
      if (target.kind !== 'mock') {
        const values = await registers.read(target, RGB_COLOR_ADDRS, { checkConnectionOnTimeout: true });
        const rgb = RGB_COLOR_ADDRS.map((addr) => values.get(addr) ?? NaN);
        if (rgb.some((raw) => !Number.isInteger(raw) || raw < 0 || raw > 255)) {
          throw new RegisterAccessError('invalid');
        }
        if (destroyed || !boardOpen || !registers.ready(target)) return;
        setCustomColor(rgbToHex(rgb as [number, number, number]), true);
      }
      if (currentMode() !== RGB_CUSTOM_MODE) {
        errorKey = 'lighting.palette.apply.failed';
        await registers.write(target, [{ addr: RGB_MODE_ADDR, raw: RGB_CUSTOM_MODE }], { verifyOnTimeout: true });
      }
      if (!destroyed && boardOpen) clearStatus();
    } catch (error) {
      if (!destroyed && boardOpen && target === registers.current()) {
        setStatus(t(errorKey, { reason: registerActionError(error) }), 'error');
      }
    } finally {
      busy = false;
      release();
      renderControls();
    }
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
    // 优先贴在色块右侧，留出其余灯效选项供切换。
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
    customButton.setAttribute('aria-expanded', 'true');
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
    customButton.setAttribute('aria-expanded', 'false');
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
    const mode = state.params['rgb.Mode'] ?? 0;
    const active = mode === RGB_CUSTOM_MODE ? RGB_CUSTOM_MODE : Math.min(LIGHT_PRESETS.length - 1, Math.max(0, mode));
    const previous = lastActive;
    presetButtons.forEach((button, index) => {
      const on = active === index;
      button.classList.toggle('is-active', on);
      button.setAttribute('aria-pressed', String(on));
    });
    const customOn = active === RGB_CUSTOM_MODE;
    customButton.classList.toggle('is-active', customOn);
    customButton.setAttribute('aria-pressed', String(customOn));
    root.classList.toggle('is-lit', state.params['rgb.OnOff'] === 1);
    // 自定义色板开着时，如果模式被外部改回预设（复位 / 语音），把色板收起来
    if (boardOpen && active !== RGB_CUSTOM_MODE && previous !== active) closeBoard();
    lastActive = active;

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
