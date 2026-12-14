import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RegisterAccess } from '../../src/renderer/src/device/register-access';
import { AppStore } from '../../src/renderer/src/domain/state';
import { setLang } from '../../src/renderer/src/i18n';
import { createConsoleView, type ConsoleApi } from '../../src/renderer/src/ui/views/console-view';
import { FakeTransport } from './helpers/fake-transport';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const NO_API: ConsoleApi = { openDevice: () => undefined, openAdvanced: () => undefined };

function mount(api: ConsoleApi = NO_API, registers?: RegisterAccess) {
  const transport = new FakeTransport('mock');
  const store = new AppStore(transport, { lang: 'zh' });
  const view = createConsoleView(store, transport, api, undefined, registers);
  document.body.append(view);
  const destroy = (view as HTMLElement & { destroy?: () => void }).destroy;
  return { store, view, transport, destroy };
}

/** 只记写入；写 0x2073 时像真机回读一样回填 store */
function fakeRegisters(transport: FakeTransport, store: AppStore) {
  const writes: Array<Array<{ addr: number; raw: number }>> = [];
  const registers: RegisterAccess = {
    current: () => transport,
    ready: () => true,
    read: async (_target, addresses) => new Map(addresses.map((addr) => [addr, 255])),
    write: async (_target, entries) => {
      writes.push(entries.map((entry) => ({ addr: entry.addr, raw: entry.raw })));
      for (const entry of entries) {
        if (entry.addr === 0x2073) store.applyEcho('rgb.Mode', entry.raw);
      }
    },
  };
  return { registers, writes };
}

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const text = (node: Element | null): string => node?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

describe('console view', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    // 场景与自定义曲线会落到 localStorage：用例之间不能互相污染
    localStorage.clear();
    setLang('zh');
    document.body.innerHTML = '';
  });

  it('orders the five scenes and hides the old music tone', () => {
    const { view, destroy } = mount();
    expect(Array.from(view.querySelectorAll('.scene-btn')).map((node) => node.getAttribute('data-scene'))).toEqual([
      'quiet',
      'game',
      'podcast',
      'sing',
      'custom',
    ]);
    const tones = Array.from(view.querySelectorAll('.tone-chip')).map((node) => text(node));
    expect(tones).toEqual(['原声', '人声增强', '温暖', '明亮', '自定义']);
    expect(tones).not.toContain('音乐');
    destroy?.();
  });

  it('starts in the custom tone and highlights the custom scene (buglist 2026-11-22 #8)', () => {
    const { store, view, destroy } = mount();
    expect(store.get().tone).toBe('custom');
    expect(view.querySelector('.tone-chip[data-tone="custom"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(view.querySelector('.scene-btn[data-scene="custom"]')?.getAttribute('aria-pressed')).toBe('true');
    // 「自定义」是唯一能拖曲线的音色，一进来就该可用
    expect(view.querySelector<HTMLButtonElement>('.console-eq-reset')?.disabled).toBe(false);
    destroy?.();
  });

  it('shows noise-gate and compressor thresholds directly in dB', () => {
    const { view, destroy } = mount();
    const macros = Array.from(view.querySelectorAll('[data-macro]'));
    expect(text(macros[0].querySelector('.pfield-label'))).toBe('噪声门阈值');
    expect(text(macros[0].querySelector('.pfield-value'))).toMatch(/dB$/);
    expect(text(macros[1].querySelector('.pfield-label'))).toBe('压缩器阈值');
    expect(text(macros[1].querySelector('.pfield-value'))).toMatch(/dB$/);
    destroy?.();
  });

  it('moves the three input switches onto the main screen', () => {
    const { store, view, destroy } = mount();
    const switches = view.querySelectorAll('.tune-switch-grid [data-param]');
    expect(Array.from(switches).map((node) => node.getAttribute('data-param'))).toEqual([
      'mic.mute',
      'hp.OnOff',
      'mic.sigMute',
    ]);
    const hp = view.querySelector<HTMLInputElement>('[data-param="hp.OnOff"] input');
    expect(hp?.checked).toBe(true);
    hp?.click();
    expect(store.get().params['hp.OnOff']).toBe(0);
    destroy?.();
  });

  it('keeps the explicit custom tone selected even when its curve is flat', () => {
    const { store, view, destroy } = mount();
    const custom = view.querySelector<HTMLElement>('.tone-chip[data-tone="custom"]');
    custom?.click();
    expect(store.get().tone).toBe('custom');
    expect(custom?.getAttribute('aria-pressed')).toBe('true');
    destroy?.();
  });

  it('applies the custom scene with neutral processing and highlights it', () => {
    const { store, view, destroy } = mount();
    view.querySelector<HTMLElement>('.scene-btn[data-scene="custom"]')?.click();
    expect(store.get().tone).toBe('custom');
    expect(store.get().params['noisegate.threshold_db']).toBe(-91);
    expect(store.get().params['comp.Threshold']).toBe(-60);
    expect(view.querySelector('.scene-btn[data-scene="custom"]')?.getAttribute('aria-pressed')).toBe('true');
    destroy?.();
  });

  it('keeps the selected scene as a restore context and confirms the total restore', () => {
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const { store, view, destroy } = mount({ ...NO_API, confirm });

    view.querySelector<HTMLElement>('.scene-btn[data-scene="game"]')?.click();
    const sceneButton = view.querySelector<HTMLElement>('.scene-btn[data-scene="game"]');
    const sceneRestore = view.querySelector<HTMLButtonElement>('.scene-reset');
    expect(sceneButton?.getAttribute('aria-pressed')).toBe('true');
    expect(sceneRestore?.disabled).toBe(true);

    store.setParam('noisegate.threshold_db', -20);
    expect(sceneButton?.classList.contains('is-dirty')).toBe(true);
    expect(sceneRestore?.disabled).toBe(false);

    // 每个参数自己的恢复动作不需要确认，并回到当前场景的出厂值。
    const fieldRestore = view.querySelector<HTMLButtonElement>(
      '[data-reset-param="noisegate.threshold_db"]',
    );
    expect(fieldRestore?.disabled).toBe(false);
    fieldRestore?.click();
    expect(store.get().params['noisegate.threshold_db']).toBe(-41);
    expect(sceneRestore?.disabled).toBe(true);

    // 总复位先询问；取消不会覆盖用户修改，确认后才清掉这个场景保存的值。
    store.setParam('noisegate.threshold_db', -20);
    sceneRestore?.click();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(store.get().params['noisegate.threshold_db']).toBe(-20);
    sceneRestore?.click();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(store.get().params['noisegate.threshold_db']).toBe(-41);
    expect(sceneRestore?.disabled).toBe(true);
    destroy?.();
  });

  it('gives every quick-tuning threshold its own module switch (buglist 2026-11-21 #3/#4)', () => {
    const { view, destroy } = mount();
    const rows = [
      { key: 'denoise', label: '噪声门阈值', enable: 'noisegate.Enable' },
      { key: 'evenness', label: '压缩器阈值', enable: 'comp.Enable' },
      // 主界面沿用产品叫法「防爆音」（高级参数里才是「限幅器」），别改回「限幅器阈值」
      { key: 'limiter', label: '防爆音', enable: 'limit.Enable' },
    ];
    for (const row of rows) {
      const node = view.querySelector<HTMLElement>(`[data-macro="${row.key}"]`);
      expect(node).not.toBeNull();
      expect(text(node?.querySelector('.pfield-label') ?? null)).toBe(row.label);
      expect(text(node?.querySelector('.pfield-value') ?? null)).toMatch(/dB$/);
      const toggle = node?.querySelector<HTMLElement>(`.macro-toggle[data-param="${row.enable}"]`);
      expect(toggle).not.toBeNull();
      // 开关本体在标题行里，视觉上跟读数同一排
      expect(toggle?.closest('.pfield-head')).not.toBeNull();
      expect(node?.querySelector('.macro-toggle input[type="checkbox"]')).not.toBeNull();
    }
    // 一个模块只有一个开关：限幅器不再同时出现在「快捷开关」里
    expect(view.querySelectorAll('[data-param="limit.Enable"]')).toHaveLength(1);
    destroy?.();
  });

  it('writes the module enable bit from the quick-tuning switch', () => {
    const { store, view, destroy } = mount();
    const gate = view.querySelector<HTMLInputElement>('[data-param="noisegate.Enable"] input');
    const before = store.get().params['noisegate.Enable'];
    gate?.click();
    expect(store.get().params['noisegate.Enable']).toBe(before === 1 ? 0 : 1);
    const comp = view.querySelector<HTMLInputElement>('[data-param="comp.Enable"] input');
    comp?.click();
    expect(store.get().params['comp.Enable']).toBe(1);
    destroy?.();
  });

  it('reflects enable-bit changes coming from the advanced drawer (same parameter)', () => {
    const { store, view, destroy } = mount();
    store.setParam('comp.Enable', 1);
    const comp = view.querySelector<HTMLInputElement>('[data-param="comp.Enable"] input');
    expect(comp?.checked).toBe(true);
    store.setParam('comp.Enable', 0);
    expect(comp?.checked).toBe(false);
    destroy?.();
  });

  it('keeps every threshold toggle right after the label so it never jumps (buglist 2026-11-22 #1)', () => {
    const { view, destroy } = mount();
    for (const key of ['denoise', 'evenness', 'limiter']) {
      const head = view.querySelector(`[data-macro="${key}"] .pfield-head`);
      const order = Array.from(head?.children ?? []).map((node) => node.className);
      // 标题 → 开关 → 读数：开关宽度固定、读数靠右，读数变宽也不会把开关推走
      expect(order[0]).toContain('pfield-label');
      expect(order[1]).toContain('macro-toggle');
      expect(order[2]).toContain('pfield-value');
    }
    destroy?.();
  });

  it('reflects the scene value changes made from the quick switches', () => {
    const { store, view, destroy } = mount();
    // 主界面直接改压缩器阈值：改动落进 store，高级参数与场景都读同一个参数
    const range = view.querySelector<HTMLInputElement>('[data-macro="evenness"] input[type="range"]');
    range!.value = '-24';
    range!.dispatchEvent(new Event('input', { bubbles: true }));
    expect(store.get().params['comp.Threshold']).toBe(-24);
    destroy?.();
  });

  it('keeps the limiter threshold writable and leaves one switch per module', () => {
    const { store, view, destroy } = mount();
    // 「快捷开关」卡：环境降噪 + 灯效（灯效 2026-11-22 上主页），限幅器只有一个开关（在快速调音里）
    const quickLabels = Array.from(
      view.querySelectorAll('.console-middle > .card:last-child .switch-label'),
    ).map((node) => text(node));
    expect(quickLabels).toEqual(['环境降噪', '灯效']);
    expect(view.querySelectorAll('[data-param="limit.Enable"]')).toHaveLength(1);
    const range = view.querySelector<HTMLInputElement>('[data-macro="limiter"] input[type="range"]');
    expect(range).not.toBeNull();
    range!.value = '-12';
    range!.dispatchEvent(new Event('input', { bubbles: true }));
    expect(store.get().params['limit.Threshold']).toBe(-12);
    destroy?.();
  });

  it('groups lighting choices by effect and color while preserving firmware mode order', () => {
    const { store, view, destroy } = mount();
    const lightSwitch = view.querySelector<HTMLElement>('.switch-item--light [data-param="rgb.OnOff"]');
    expect(text(lightSwitch?.querySelector('.switch-label') ?? null)).toBe('灯效');
    const swatches = view.querySelectorAll<HTMLElement>('.switch-item--light [data-param="rgb.Mode"] .lighting-swatch');
    expect(Array.from(swatches).map((node) => node.dataset.mode)).toEqual(['0', '1', '2', '3', '4', '5', '6', '7']);
    expect(Array.from(swatches, (node) => node.getAttribute('aria-label'))).toEqual([
      '彩虹色滚动', '波纹呼吸', '紫色', '蓝色', '黄色', '绿色', '深蓝色', '自定义颜色',
    ]);
    const motion = view.querySelector('.switch-item--light .lighting-group[aria-label="动态灯效"]');
    const colors = view.querySelector('.switch-item--light .lighting-group[aria-label="固定颜色"]');
    expect(motion?.querySelectorAll('.lighting-swatch')).toHaveLength(2);
    expect(colors?.querySelectorAll('.lighting-swatch')).toHaveLength(6);
    expect(colors?.contains(swatches[7])).toBe(true);

    // 与高级参数里的灯效是同一个参数 id：主界面改 → store 变 → 高级参数回填
    lightSwitch?.querySelector<HTMLInputElement>('input')?.click();
    expect(store.get().params['rgb.OnOff']).toBe(0);
    swatches[5].click();
    expect(store.get().params['rgb.Mode']).toBe(5);
    expect(swatches[5].getAttribute('aria-pressed')).toBe('true');
    // 反向：外部（高级参数）改动回填主界面
    store.setParam('rgb.Mode', 2);
    expect(
      view.querySelector('.switch-item--light [data-param="rgb.Mode"] .lighting-swatch.is-active')?.getAttribute('data-mode'),
    ).toBe('2');
    destroy?.();
  });

  it('lets the main screen pick a custom color and keeps preset/custom exclusive', async () => {
    const transport = new FakeTransport('mock');
    const store = new AppStore(transport, { lang: 'zh' });
    const { registers, writes } = fakeRegisters(transport, store);
    const view = createConsoleView(store, transport, NO_API, undefined, registers);
    document.body.append(view);
    const destroy = (view as HTMLElement & { destroy?: () => void }).destroy;

    const custom = view.querySelector<HTMLButtonElement>('.switch-item--light .lighting-swatch--custom');
    expect(custom?.disabled).toBe(false);
    custom!.click();
    await flush();
    expect(store.get().params['rgb.Mode']).toBe(7);
    expect(custom!.getAttribute('aria-pressed')).toBe('true');
    // 选自定义只切模式，不先写一份颜色
    expect(writes).toEqual([[{ addr: 0x2073, raw: 7 }]]);

    const popover = document.querySelector<HTMLElement>('.lighting-popover');
    expect(popover?.hidden).toBe(false);
    const hex = popover!.querySelector<HTMLInputElement>('.lighting-hex')!;
    hex.value = '#1279ab';
    hex.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(writes).toEqual([
      [{ addr: 0x2073, raw: 7 }],
      [
        { addr: 0x2076, raw: 18 },
        { addr: 0x2077, raw: 121 },
        { addr: 0x2078, raw: 171 },
      ],
    ]);
    expect(document.querySelector('.lighting-popover .lighting-status')?.textContent).toBe('已应用颜色。');

    // 互斥：点预设后模式换回去，自定义浮层收起、自定义格子不再选中
    view.querySelector<HTMLElement>('.switch-item--light .lighting-swatch[data-mode="2"]')!.click();
    expect(store.get().params['rgb.Mode']).toBe(2);
    expect(popover?.hidden).toBe(true);
    expect(custom!.getAttribute('aria-pressed')).toBe('false');

    // 用户不需要知道「第 7 个点是自定义」：界面上没有任何模式编号文案
    expect(view.textContent).not.toContain('模式 7');
    destroy?.();
  });

  it('uses twelve ENC levels and displays older readbacks within the current range', () => {
    const { store, view, destroy } = mount();
    const level = view.querySelector<HTMLElement>('[data-param="enc.Level"]');
    const range = level?.querySelector<HTMLInputElement>('input[type="range"]');
    const readout = level?.querySelector<Element>('.switch-range-value');
    expect(level?.querySelector('.seg-btn')).toBeNull();
    expect(range?.min).toBe('0');
    expect(range?.max).toBe('11');
    expect(range?.step).toBe('1');
    expect(text(readout ?? null)).toBe('0');

    range!.value = '9';
    range!.dispatchEvent(new Event('input'));
    expect(store.get().params['enc.Level']).toBe(9);
    expect(text(readout ?? null)).toBe('9');

    store.applyEcho('enc.Level', 14);
    expect(range?.value).toBe('11');
    expect(text(readout ?? null)).toBe('11');
    destroy?.();
  });

  it('keeps the EQ on the main screen without a fine-tune jump button', () => {
    const { view, destroy } = mount();
    expect(view.querySelector('.console-eq-actions .console-link:not(.console-link--plain)')).toBeNull();
    expect(text(view.querySelector('.console-eq-actions'))).not.toContain('逐段精调');
    destroy?.();
  });

  it('resets the equalizer to the current tone default for every tone', () => {
    const { store, view, destroy } = mount();
    const reset = view.querySelector<HTMLButtonElement>('.console-eq-reset');
    expect(reset).not.toBeNull();
    // 任何音色都可编辑 / 可恢复，不再只在「自定义」下可用
    expect(reset?.disabled).toBe(false);

    // 原声：默认增益全 0，Q 回产品默认（不再统一 0.7）
    view.querySelector<HTMLElement>('.tone-chip[data-tone="flat"]')?.click();
    store.setBands(
      store.get().bands.map((band, index) => ({ ...band, gain: index === 2 ? 6 : band.gain, q: 2 })),
    );
    reset?.click();
    let bands = store.get().bands;
    expect(bands.slice(0, 7).map((band) => band.gain)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(bands.slice(0, 7).map((band) => band.q)).toEqual(Array(7).fill(0.7));
    expect(bands.slice(0, 7).map((band) => band.freq)).toEqual([50, 20000, 63, 250, 1000, 4000, 12500]);

    // 人声增强：默认曲线是音色表那条，不是平坦；前两段是 HPF / LPF，没有增益恒为 0
    view.querySelector<HTMLElement>('.tone-chip[data-tone="vocal"]')?.click();
    store.setBands(store.get().bands.map((band, index) => ({ ...band, gain: index === 2 ? 6 : band.gain })));
    reset?.click();
    bands = store.get().bands;
    expect(bands.slice(0, 7).map((band) => band.gain)).toEqual([0, 0, -1, 1, 3, 2, 0]);

    // 自定义：默认是平坦，并且自定义曲线一起复位
    view.querySelector<HTMLElement>('.tone-chip[data-tone="custom"]')?.click();
    store.setBands(
      store.get().bands.map((band, index) => ({ ...band, gain: index === 2 ? 6 : band.gain, q: 2 })),
    );
    reset?.click();
    bands = store.get().bands;
    expect(bands.slice(0, 7).map((band) => band.gain)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(store.get().customEq).toEqual([0, 0, 0, 0, 0, 0, 0]);
    destroy?.();
  });

  it('labels the headphone readout as volume instead of gain (buglist 2026-11-21 #1)', () => {
    const { view, destroy } = mount();
    const labels = Array.from(view.querySelectorAll('.console-gain-label > span:first-child')).map((node) => text(node));
    expect(labels).toEqual(['麦克风增益', '耳机音量']);
    destroy?.();
  });

  it('saves per-scene tweaks and resets only the selected scene (buglist 2026-11-22 #9)', () => {
    const { store, view, destroy } = mount({ ...NO_API, confirm: () => true });
    const scene = (id: string): HTMLElement | null => view.querySelector<HTMLElement>(`.scene-btn[data-scene="${id}"]`);

    scene('game')?.click();
    expect(store.get().params['noisegate.threshold_db']).toBe(-41);
    expect(store.get().params['comp.Threshold']).toBe(-36);

    // 微调压缩器阈值：算「游戏」场景的改动，自动保存
    const range = view.querySelector<HTMLInputElement>('[data-macro="evenness"] input[type="range"]');
    range!.value = '-28';
    range!.dispatchEvent(new Event('input', { bubbles: true }));
    expect(store.get().params['comp.Threshold']).toBe(-28);

    // 切别的场景再切回来：微调还在
    scene('podcast')?.click();
    expect(store.get().params['comp.Threshold']).toBe(-42);
    scene('game')?.click();
    expect(store.get().params['comp.Threshold']).toBe(-28);

    // 复位：只把当前场景恢复出厂预设
    const reset = view.querySelector<HTMLButtonElement>('.scene-reset');
    expect(reset?.disabled).toBe(false);
    reset?.click();
    expect(store.get().params['comp.Threshold']).toBe(-36);
    expect(store.get().params['noisegate.threshold_db']).toBe(-41);
    destroy?.();
  });

  it('lights the scene reset when only the limiter threshold changed (2026-11-25)', () => {
    const { store, view, destroy } = mount({ ...NO_API, confirm: () => true });
    view.querySelector<HTMLElement>('.scene-btn[data-scene="podcast"]')?.click();
    const baseline = store.get().params['limit.Threshold'];
    const reset = view.querySelector<HTMLButtonElement>('.scene-reset');
    const rowReset = view.querySelector<HTMLButtonElement>('[data-macro="limiter"] .param-reset');
    expect(reset?.disabled).toBe(true);

    // 防爆音阈值不在场景预设里（R-19），但它就在快速调音第三行：只改它也要点亮场景复位
    const range = view.querySelector<HTMLInputElement>('[data-macro="limiter"] input[type="range"]');
    range!.value = String(baseline - 6);
    range!.dispatchEvent(new Event('input', { bubbles: true }));
    expect(store.get().params['limit.Threshold']).toBe(baseline - 6);
    expect(reset?.disabled).toBe(false);
    expect(rowReset?.disabled).toBe(false);

    // 复位：防爆音阈值退回「应用场景时」的值（不是参数表默认），按钮转灰
    reset?.click();
    expect(store.get().params['limit.Threshold']).toBe(baseline);
    expect(reset?.disabled).toBe(true);
    expect(rowReset?.disabled).toBe(true);
    destroy?.();
  });

  it('keeps the limiter threshold across scene switches (R-19)', () => {
    const { store, view, destroy } = mount();
    view.querySelector<HTMLElement>('.scene-btn[data-scene="podcast"]')?.click();
    const baseline = store.get().params['limit.Threshold'];
    const range = view.querySelector<HTMLInputElement>('[data-macro="limiter"] input[type="range"]');
    range!.value = String(baseline - 6);
    range!.dispatchEvent(new Event('input', { bubbles: true }));
    // 场景不写 limit.Threshold：切场景不该悄悄换掉用户调好的阈值
    view.querySelector<HTMLElement>('.scene-btn[data-scene="quiet"]')?.click();
    expect(store.get().params['limit.Threshold']).toBe(baseline - 6);
    destroy?.();
  });

  it('lights the scene reset when only the compressor switch changed (2026-11-25)', () => {
    const { store, view, destroy } = mount({ ...NO_API, confirm: () => true });
    view.querySelector<HTMLElement>('.scene-btn[data-scene="podcast"]')?.click();
    const baseline = store.get().params['comp.Enable'];
    const reset = view.querySelector<HTMLButtonElement>('.scene-reset');
    expect(reset?.disabled).toBe(true);

    // 压缩器开关不在场景预设里（场景只写阈值），但它在快速调音第二行：只拨它也要点亮复位
    const toggle = view.querySelector<HTMLInputElement>('[data-macro="evenness"] .macro-toggle input');
    toggle!.click();
    expect(store.get().params['comp.Enable']).toBe(baseline === 1 ? 0 : 1);
    expect(reset?.disabled).toBe(false);

    // 复位：开关退回「应用场景时」的值
    reset?.click();
    expect(store.get().params['comp.Enable']).toBe(baseline);
    expect(reset?.disabled).toBe(true);
    destroy?.();
  });

  it('drops the dirty flag when the factory tone of the scene is chosen again (2026-11-25)', () => {
    const { view, destroy } = mount();
    // 游戏场景的出厂音色是「人声增强」
    view.querySelector<HTMLElement>('.scene-btn[data-scene="game"]')?.click();
    const reset = view.querySelector<HTMLButtonElement>('.scene-reset');
    expect(reset?.disabled).toBe(true);

    view.querySelector<HTMLElement>('.tone-chip[data-tone="bright"]')?.click();
    expect(reset?.disabled).toBe(false);

    // 换回出厂音色：参数、曲线、音色都回到基准，不该再算「脏」
    view.querySelector<HTMLElement>('.tone-chip[data-tone="vocal"]')?.click();
    expect(reset?.disabled).toBe(true);
    destroy?.();
  });

  it('keeps the scene baseline when the workbench is rebuilt (language switch, 2026-11-25)', () => {
    const transport = new FakeTransport('mock');
    const store = new AppStore(transport, { lang: 'zh' });
    const first = createConsoleView(store, transport, { ...NO_API, confirm: () => true });
    document.body.append(first);
    first.querySelector<HTMLElement>('.scene-btn[data-scene="podcast"]')?.click();
    const baseline = store.get().params['limit.Threshold'];
    const range = first.querySelector<HTMLInputElement>('[data-macro="limiter"] input[type="range"]');
    range!.value = String(baseline - 6);
    range!.dispatchEvent(new Event('input', { bubbles: true }));
    expect(first.querySelector<HTMLButtonElement>('.scene-reset')?.disabled).toBe(false);

    // 语言切换 = 销毁工作台后用同一个 store 重建：基准属于会话，不能被挪到当前值
    (first as HTMLElement & { destroy?: () => void }).destroy?.();
    document.body.innerHTML = '';
    const second = createConsoleView(store, transport, { ...NO_API, confirm: () => true });
    document.body.append(second);
    expect(second.querySelector<HTMLButtonElement>('.scene-reset')?.disabled).toBe(false);
    second.querySelector<HTMLButtonElement>('.scene-reset')?.click();
    expect(store.get().params['limit.Threshold']).toBe(baseline);
    (second as HTMLElement & { destroy?: () => void }).destroy?.();
  });

  it('remembers per-scene tweaks across a remount', () => {
    const first = mount();
    first.view.querySelector<HTMLElement>('.scene-btn[data-scene="sing"]')?.click();
    const range = first.view.querySelector<HTMLInputElement>('[data-macro="denoise"] input[type="range"]');
    range!.value = '-66';
    range!.dispatchEvent(new Event('input', { bubbles: true }));
    expect(first.store.get().params['noisegate.threshold_db']).toBe(-66);
    first.destroy?.();
    document.body.innerHTML = '';

    const second = mount();
    second.view.querySelector<HTMLElement>('.scene-btn[data-scene="sing"]')?.click();
    expect(second.store.get().params['noisegate.threshold_db']).toBe(-66);
    second.destroy?.();
  });

  it('keeps the scene selected when the tone is changed and remembers it', () => {
    const { store, view, destroy } = mount();
    view.querySelector<HTMLElement>('.scene-btn[data-scene="quiet"]')?.click();
    expect(view.querySelector('.scene-btn[data-scene="quiet"]')?.getAttribute('aria-pressed')).toBe('true');
    view.querySelector<HTMLElement>('.tone-chip[data-tone="bright"]')?.click();
    expect(store.get().tone).toBe('bright');
    // 换音色是场景内的微调：场景仍然选中，并且标记为改动过
    expect(view.querySelector('.scene-btn[data-scene="quiet"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(view.querySelector('.scene-btn[data-scene="quiet"]')?.classList.contains('is-dirty')).toBe(true);
    // 切走再切回：场景记住了换过的音色
    view.querySelector<HTMLElement>('.scene-btn[data-scene="game"]')?.click();
    view.querySelector<HTMLElement>('.scene-btn[data-scene="quiet"]')?.click();
    expect(store.get().tone).toBe('bright');
    destroy?.();
  });

  it('starts with every restore grey and no scene marked dirty', () => {
    const { view, destroy } = mount();
    expect(view.querySelector<HTMLButtonElement>('.scene-reset')?.disabled).toBe(true);
    expect(view.querySelectorAll('.scene-btn.is-dirty')).toHaveLength(0);
    // 一行一个恢复，且开局都应该是灰的（当前值就是基准值）
    for (const button of view.querySelectorAll<HTMLButtonElement>('.param-reset')) {
      expect(button.disabled).toBe(true);
    }
    destroy?.();
  });

  it('keeps one restore per module row and restores both values', () => {
    const { store, view, destroy } = mount();
    for (const key of ['denoise', 'evenness', 'limiter']) {
      expect(view.querySelectorAll(`[data-macro="${key}"] .param-reset`)).toHaveLength(1);
    }
    const baseline = store.sceneBaseline();
    const gateBefore = baseline?.params['noisegate.threshold_db'];
    const enableBefore = baseline?.params['noisegate.Enable'];

    store.setParam('noisegate.threshold_db', -70);
    view.querySelector<HTMLInputElement>('[data-param="noisegate.Enable"] input')?.click();
    const reset = view.querySelector<HTMLButtonElement>('[data-macro="denoise"] .param-reset');
    expect(reset?.disabled).toBe(false);

    reset?.click();
    expect(store.get().params['noisegate.threshold_db']).toBe(gateBefore);
    expect(store.get().params['noisegate.Enable']).toBe(enableBefore);
    expect(reset?.disabled).toBe(true);
    destroy?.();
  });

  it('does not treat a device readback as a scene edit', () => {
    const { store, view, destroy } = mount();
    const customBefore = [...store.get().customEq];
    const bands = store.get().bands.map((band, index) =>
      index === 2 ? { ...band, gain: 6 } : { ...band },
    );
    // 设备回读 / 主动上报：不是用户拖的曲线
    store.applyBands(bands);
    expect(store.get().customEq).toEqual(customBefore);
    expect(view.querySelector<HTMLButtonElement>('.scene-reset')?.disabled).toBe(true);
    expect(view.querySelectorAll('.scene-btn.is-dirty')).toHaveLength(0);
    destroy?.();
  });

  it('does not mark the scene dirty when clicking the already-active tone', () => {
    const { store, view, destroy } = mount();
    view.querySelector<HTMLElement>('.scene-btn[data-scene="game"]')?.click();
    expect(store.get().tone).toBe('vocal');
    view.querySelector<HTMLElement>('.tone-chip[data-tone="vocal"]')?.click();
    expect(store.get().tone).toBe('vocal');
    expect(view.querySelectorAll('.scene-btn.is-dirty')).toHaveLength(0);
    expect(view.querySelector<HTMLButtonElement>('.scene-reset')?.disabled).toBe(true);
    destroy?.();
  });

  it('keeps global switches out of the scene scope', () => {
    const { store, view, destroy } = mount();
    view.querySelector<HTMLElement>('.scene-btn[data-scene="game"]')?.click();
    store.setParam('mic.mute', 1);
    // 全局开关不记进场景，也不该让场景复位亮起来
    expect(view.querySelector<HTMLButtonElement>('.scene-reset')?.disabled).toBe(true);
    expect(view.querySelectorAll('.scene-btn.is-dirty')).toHaveLength(0);
    // 切到别的场景再切回来：全局开关保持自己的值，不被场景改回去
    view.querySelector<HTMLElement>('.scene-btn[data-scene="podcast"]')?.click();
    expect(store.get().params['mic.mute']).toBe(1);
    view.querySelector<HTMLElement>('.scene-btn[data-scene="game"]')?.click();
    expect(store.get().params['mic.mute']).toBe(1);
    destroy?.();
  });

  it('restores a field to the applied scene value, not the factory value', () => {
    const { store, view, destroy } = mount();
    view.querySelector<HTMLElement>('.scene-btn[data-scene="game"]')?.click();
    store.setParam('comp.Threshold', -30);
    // 切走再切回：场景保存的 -30 被重新应用，恢复基准也应该是 -30
    view.querySelector<HTMLElement>('.scene-btn[data-scene="podcast"]')?.click();
    view.querySelector<HTMLElement>('.scene-btn[data-scene="game"]')?.click();
    expect(store.get().params['comp.Threshold']).toBe(-30);

    store.setParam('comp.Threshold', -20);
    const reset = view.querySelector<HTMLButtonElement>('[data-reset-param="comp.Threshold"]');
    expect(reset?.disabled).toBe(false);
    reset?.click();
    expect(store.get().params['comp.Threshold']).toBe(-30);
    expect(reset?.disabled).toBe(true);
    destroy?.();
  });
});
