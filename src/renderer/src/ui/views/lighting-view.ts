import type { RegisterAccess } from '../../device/register-access';
import { paramsOf } from '../../domain/params';
import type { AppState, AppStore } from '../../domain/state';
import { t } from '../../i18n';
import { card, resetControl, setResetDisabled } from '../controls';
import { createLightingPalette } from '../lighting-palette';
import { createParamFields } from './param-list';

/**
 * 高级参数 → 灯效：开关 + 颜色色板。
 *
 * 预设颜色就是 `0x2073` 的 0…6，自定义颜色是 7；界面上不再出现模式编号，
 * 点色块即时生效，自定义格子展开 HSV 色板。开关与颜色项都直接读写寄存器。
 */
export function createLightingView(store: AppStore, registers?: RegisterAccess): HTMLElement {
  const root = document.createElement('div');
  const grid = document.createElement('div');
  grid.className = 'panel-grid';

  const rgbCard = card({ title: t('module.rgb'), desc: t('module.rgb.desc') });
  const fields = createParamFields(store, paramsOf('rgb').filter(({ id }) => id !== 'rgb.Mode'));

  const colorHead = document.createElement('div');
  colorHead.className = 'pfield-head lighting-field-head';
  const colorLabel = document.createElement('span');
  colorLabel.className = 'pfield-label';
  colorLabel.textContent = t('lighting.palette.label');
  colorHead.append(colorLabel, resetControl({ onClick: () => store.restoreParam('rgb.Mode') }));

  const palette = createLightingPalette({ store, registers, variant: 'advanced' });
  palette.root.classList.add('lighting-field');

  const hint = document.createElement('p');
  hint.className = 'macro-hint';
  hint.textContent = t('module.rgb.hint');

  rgbCard.body.append(...fields.nodes, colorHead, palette.root, hint);

  grid.append(rgbCard.root);
  root.append(grid);

  const sync = (next: AppState): void => {
    fields.sync(next);
    const locked = store.isParamWriteBlocked('rgb.Mode');
    setResetDisabled(colorHead, locked || store.isParamAtSceneTarget('rgb.Mode'));
    palette.sync(next);
  };

  sync(store.get());
  const unsubscribe = store.onChange(sync);

  (root as HTMLElement & { destroy?: () => void }).destroy = () => {
    unsubscribe();
    palette.destroy();
  };

  return root;
}
