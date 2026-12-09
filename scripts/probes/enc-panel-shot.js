// 打包产物取证：打开「高级参数 → ENC 调试」，点「启用调试」，回读互斥状态与三项读数。
//   MicStudio-1.1.4-portable-novoice.exe --no-sandbox --route=advanced \
//     --exec-file=scripts\probes\enc-panel-shot.js --screenshot=artifacts\enc-panel-package.png
(async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  window.__micstudioGo?.('advanced');
  for (let i = 0; i < 40 && !document.querySelector('.advanced-section[data-section="enc-debug"]'); i += 1) {
    await wait(100);
  }
  const section = document.querySelector('.advanced-section[data-section="enc-debug"]');
  if (!section) return 'no enc-debug section';

  const click = (label) => {
    const button = Array.from(section.querySelectorAll('button')).find((node) => node.textContent === label);
    if (!button || button.hidden || button.disabled) return false;
    button.click();
    return true;
  };
  const statuses = () =>
    Array.from(section.querySelectorAll('[role="status"]'))
      .filter((node) => !node.hidden)
      .map((node) => node.textContent)
      .filter(Boolean);

  const enabled = click('启用调试');
  await wait(1500);
  section.scrollIntoView({ block: 'start' });
  await wait(300);

  const card = section.querySelector('.enc-debug-card');
  const input = document.querySelector('.advanced-section[data-section="input"]');
  const switchState = (id) => {
    const node = input?.querySelector(`[data-param="${id}"] input`);
    return node ? { checked: node.checked, disabled: node.disabled } : null;
  };

  return JSON.stringify({
    enabled,
    statuses: statuses(),
    fields: {
      useAdj: card?.querySelector('[data-register="ENC_use_adj"] input')?.checked ?? null,
      overSub: card?.querySelector('[data-register="ENC_over_sub"]')?.value ?? null,
      minGain: card?.querySelector('[data-register="ENC_min_gain"]')?.value ?? null,
    },
    encSwitch: switchState('enc.OnOff'),
    gateSwitch: switchState('noisegate.Enable'),
    sync: Array.from(document.querySelectorAll('.state-text')).map((node) => node.textContent).join(' | '),
  });
})()
