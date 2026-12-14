import type { RegisterAccess } from '../../device/register-access';
import { paramsOf } from '../../domain/params';
import type { AppState, AppStore } from '../../domain/state';
import { t } from '../../i18n';
import { card, resetControl, setResetDisabled } from '../controls';
import { createLightingPalette } from '../lighting-palette';
import { createParamFields } from './param-list';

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

  rgbCard.body.append(...fields.nodes, colorHead, palette.root);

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
