import { fromRaw, toRaw } from '../../device/registers';
import { ENC_DEBUG_REGISTERS, type EncDebug } from '../../domain/enc-debug';
import { t } from '../../i18n';
import { setSwitchChecked, switchControl } from '../controls';
import { registerActionError } from './register-feedback';

export function createEncDebugView(debug: EncDebug): HTMLElement {
  const panel = document.createElement('div');
  panel.className = 'card enc-debug-card';
  const body = document.createElement('div');
  body.className = 'card-body';
  panel.append(body);

  const status = document.createElement('p');
  status.className = 'register-status';
  status.setAttribute('role', 'status');

  const fields = document.createElement('fieldset');
  fields.className = 'register-fields';
  const switchSpec = ENC_DEBUG_REGISTERS[0];
  const useAdj = switchControl({
    label: t('encDebug.useAdj'),
    checked: debug.values[0] === 1,
    onChange: () => undefined,
  });
  useAdj.dataset.register = switchSpec.field;
  const useAdjInput = useAdj.querySelector<HTMLInputElement>('input')!;
  fields.append(useAdj);

  const numeric = ENC_DEBUG_REGISTERS.slice(1).map((spec) => {
    const label = document.createElement('label');
    label.className = 'register-field';
    const labelText = document.createElement('span');
    labelText.className = 'pfield-label';
    labelText.textContent = t(`encDebug.${spec.field}`);
    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'device-input';
    input.dataset.register = spec.field;
    input.min = String(spec.min);
    input.max = String(spec.max);
    input.step = String(spec.step);
    input.required = true;
    label.append(labelText, input);
    fields.append(label);
    return { spec, input };
  });

  const actions = document.createElement('div');
  actions.className = 'register-actions';
  const button = (key: string, handler: () => void, primary = false): HTMLButtonElement => {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = primary ? 'btn btn--primary btn--small' : 'btn btn--ghost btn--small';
    node.textContent = t(key);
    node.addEventListener('click', handler);
    actions.append(node);
    return node;
  };

  const enable = button('encDebug.enable', () => void debug.enable(), true);
  const read = button('encDebug.read', () => void debug.read());
  const apply = button('encDebug.apply', () => {
    const values = [useAdjInput.checked ? 1 : 0];
    for (const { spec, input } of numeric) {
      const value = input.valueAsNumber;
      if (!Number.isFinite(value) || value < spec.min || value > spec.max) {
        input.reportValidity();
        return;
      }
      values.push(toRaw(spec, value));
    }
    void debug.apply(values);
  }, true);
  const restore = button('encDebug.restore', () => void debug.restore());

  const interlock = document.createElement('p');
  interlock.className = 'register-status';
  interlock.setAttribute('role', 'status');
  body.append(interlock, fields, actions, status);

  let renderedValues: readonly number[] | undefined;
  const sync = (): void => {
    if (renderedValues !== debug.values) {
      setSwitchChecked(useAdj, debug.values[0] === 1);
      numeric.forEach(({ spec, input }, index) => {
        input.value = String(fromRaw(spec, debug.values[index + 1]));
      });
      renderedValues = debug.values;
    }
    const unavailable = debug.busy || !debug.ready;
    enable.hidden = debug.active;
    apply.hidden = !debug.active;
    restore.hidden = !debug.active;
    enable.disabled = unavailable;
    read.disabled = unavailable;
    apply.disabled = unavailable || !debug.interlocked;
    restore.disabled = unavailable;
    fields.disabled = apply.disabled;

    interlock.hidden = !debug.active;
    interlock.textContent = t(debug.interlocked ? 'encDebug.interlocked' : 'encDebug.interlockPending');
    interlock.dataset.level = debug.interlocked ? 'success' : 'warning';
    const feedback = debug.feedback;
    status.dataset.level = feedback?.error ? 'error' : 'neutral';
    if (debug.busy) status.textContent = t('register.busy');
    else if (debug.connectionChanged) status.textContent = t('encDebug.connectionChanged');
    else if (feedback?.error) {
      status.textContent = t(`encDebug.${feedback.action}.failed`, { reason: registerActionError(feedback.error) });
    } else if (feedback) status.textContent = t(`encDebug.${feedback.action}.done`);
    else status.textContent = debug.ready ? '' : t('register.error.unavailable');
  };
  sync();
  (panel as HTMLElement & { destroy?: () => void }).destroy = debug.onChange(sync);
  return panel;
}
