import { RegisterAccessError, type RegisterAccess } from '../../device/register-access';
import { RGB_COLOR_ADDRS, RGB_CUSTOM_MODE, RGB_MODE_ADDR, findRegister } from '../../device/registers';
import type { Transport } from '../../device/transport';
import { paramsOf } from '../../domain/params';
import type { AppState, AppStore } from '../../domain/state';
import { t } from '../../i18n';
import { card, resetControl, segmented, setResetDisabled, setSegmentedValue } from '../controls';
import { createParamFields } from './param-list';
import { registerActionError } from './register-feedback';

export function createLightingView(store: AppStore, registers?: RegisterAccess): HTMLElement {
  const root = document.createElement('div');
  const grid = document.createElement('div');
  grid.className = 'panel-grid';

  const rgbCard = card({ title: t('module.rgb'), desc: t('module.rgb.desc') });
  const fields = createParamFields(store, paramsOf('rgb').filter(({ id }) => id !== 'rgb.Mode'));
  const modeHead = document.createElement('div');
  modeHead.className = 'pfield-head';
  const modeLabel = document.createElement('span');
  modeLabel.className = 'pfield-label';
  const modes = segmented({
    // 模式取值 0…RGB_CUSTOM_MODE（7 = 自定义），chip 数是上限加一
    options: Array.from({ length: RGB_CUSTOM_MODE + 1 }, (_, value) => ({ value, label: String(value) })),
    value: store.get().params['rgb.Mode'] ?? 0,
    onChange: (value) => store.setParam('rgb.Mode', value),
  });
  modes.dataset.param = 'rgb.Mode';
  modes.setAttribute('aria-label', t('param.rgb.Mode.label'));
  modeHead.append(modeLabel, resetControl({ onClick: () => store.restoreParam('rgb.Mode') }));
  const hint = document.createElement('p');
  hint.className = 'macro-hint';
  hint.textContent = t('module.rgb.hint');
  rgbCard.body.append(...fields.nodes, modeHead, modes, hint);
  const custom = registers && createCustomColor(store, registers);
  if (custom) rgbCard.body.append(custom.root);

  grid.append(rgbCard.root);
  root.append(grid);

  const sync = (next: AppState): void => {
    fields.sync(next);
    const mode = next.params['rgb.Mode'] ?? 0;
    setSegmentedValue(modes, mode);
    modeLabel.textContent = mode === RGB_CUSTOM_MODE ? t('lighting.custom.active') : t('param.rgb.Mode.label');
    const locked = store.isParamWriteBlocked('rgb.Mode');
    setResetDisabled(modeHead, locked || store.isParamAtSceneTarget('rgb.Mode'));
    for (const button of modes.querySelectorAll<HTMLButtonElement>('button')) button.disabled = locked;
    custom?.sync();
  };

  sync(store.get());
  const unsubscribe = store.onChange(sync);
  if (store.get().params['rgb.Mode'] === RGB_CUSTOM_MODE) custom?.readColor();

  (root as HTMLElement & { destroy?: () => void }).destroy = () => unsubscribe();

  return root;
}

function createCustomColor(store: AppStore, registers: RegisterAccess) {
  const root = document.createElement('div');
  root.className = 'rgb-custom';
  const label = document.createElement('label');
  label.className = 'register-field';
  const text = document.createElement('span');
  text.className = 'pfield-label';
  text.textContent = t('lighting.custom.color');
  const picker = document.createElement('input');
  picker.type = 'color';
  picker.dataset.param = 'rgb.Custom';
  const hex = document.createElement('output');
  const setColor = (value: string): void => {
    picker.value = value;
    hex.textContent = value.toUpperCase();
  };
  const specs = RGB_COLOR_ADDRS.map((addr) => findRegister(addr)!);
  const asHex = (raw: readonly number[]): string =>
    `#${raw.map((value) => value.toString(16).padStart(2, '0')).join('')}`;
  const defaultColor = asHex(specs.map(({ defaultRaw }) => defaultRaw));
  setColor(defaultColor);
  picker.addEventListener('input', () => setColor(picker.value));
  label.append(text, picker, hex);

  const actions = document.createElement('div');
  actions.className = 'register-actions';
  const read = document.createElement('button');
  read.type = 'button';
  read.className = 'btn btn--ghost btn--small';
  read.textContent = t('lighting.custom.read');
  const apply = document.createElement('button');
  apply.type = 'button';
  apply.className = 'btn btn--primary btn--small';
  apply.textContent = t('lighting.custom.apply');
  actions.append(read, apply);
  const status = document.createElement('p');
  status.className = 'register-status';
  status.setAttribute('role', 'status');
  root.append(label, actions, status);

  let target = registers.current();
  let busy = false;
  const sync = (): void => {
    if (target !== registers.current()) {
      target = registers.current();
      setColor(defaultColor);
      status.textContent = '';
    }
    const disabled = busy || !registers.ready(target) || store.isParamWriteBlocked('rgb.Mode');
    picker.disabled = disabled;
    read.disabled = disabled;
    apply.disabled = disabled;
  };

  const run = async (action: 'read' | 'apply', operation: (device: Transport) => Promise<void>): Promise<void> => {
    if (busy || !registers.ready(target)) return;
    const device = target;
    busy = true;
    const release = store.blockParamWrites(['rgb.Mode']);
    status.dataset.level = 'neutral';
    status.textContent = t('register.busy');
    sync();
    try {
      await operation(device);
      if (device === target) status.textContent = t(`lighting.custom.${action}.done`);
    } catch (error) {
      if (device === target) {
        status.dataset.level = 'error';
        status.textContent = t(`lighting.custom.${action}.failed`, { reason: registerActionError(error) });
      }
    } finally {
      busy = false;
      release();
      sync();
    }
  };

  const readColor = (): void => void run('read', async (device) => {
    const values = await registers.read(device, RGB_COLOR_ADDRS);
    if (device !== registers.current()) return;
    const rgb = specs.map(({ addr, min, max }) => {
      const raw = values.get(addr);
      if (raw === undefined || raw < min || raw > max) throw new RegisterAccessError('invalid');
      return raw;
    });
    setColor(asHex(rgb));
  });
  read.addEventListener('click', readColor);
  apply.addEventListener('click', () => {
    const color = picker.value.slice(1);
    void run('apply', async (device) => {
      await registers.write(device, RGB_COLOR_ADDRS.map((addr, i) => ({
        addr, raw: Number.parseInt(color.slice(i * 2, i * 2 + 2), 16),
      })));
      // 先确认三个分量落到了设备，旧固件拒绝配色时就保留它当前的灯效模式。
      if (store.get().params['rgb.Mode'] !== RGB_CUSTOM_MODE) {
        await registers.write(device, [{ addr: RGB_MODE_ADDR, raw: RGB_CUSTOM_MODE }]);
      }
    });
  });
  return { root, sync, readColor };
}
