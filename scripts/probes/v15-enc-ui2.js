// v1.5.0 · ENC 调试面板「读取参数」与灯效配色在旧固件上的表现（只读，不写设备）
//   electron.exe . --screenshot=artifacts/v15/enc-debug-read.png --exec-file=scripts/probes/v15-enc-ui2.js --no-sandbox
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const syncReady = () => Boolean(document.querySelector('.state-pill--sync.state-pill--ready'));
  const stateText = () =>
    Array.from(document.querySelectorAll('.state-text')).map((node) => node.textContent).join(' | ');

  let waited = 0;
  while (!syncReady() && waited < 20000) {
    await sleep(250);
    waited += 250;
  }
  const result = { link: stateText(), waitedMs: waited };

  if (typeof window.__micstudioGo === 'function') window.__micstudioGo('advanced');
  await sleep(500);
  const section = document.querySelector('.advanced-section[data-section="enc-debug"]');
  if (!section) return JSON.stringify({ ...result, error: 'no enc-debug section' });
  const card = section.querySelector('.enc-debug-card');
  const statuses = () => Array.from(card.querySelectorAll('[role="status"]')).map((node) => ({
    text: node.textContent,
    hidden: node.hidden,
    level: node.dataset.level ?? null,
  }));
  const button = (label) =>
    Array.from(section.querySelectorAll('button')).find((node) => node.textContent === label);
  const fieldValues = () => ({
    useAdj: card.querySelector('[data-register="ENC_use_adj"] input')?.checked,
    overSub: card.querySelector('[data-register="ENC_over_sub"]')?.value,
    minGain: card.querySelector('[data-register="ENC_min_gain"]')?.value,
    fieldsDisabled: card.querySelector('fieldset')?.disabled,
  });

  result.before = { statuses: statuses(), fields: fieldValues() };
  button('读取参数')?.click();
  await sleep(2200);
  result.afterRead = { statuses: statuses(), fields: fieldValues() };
  result.buttons = Array.from(section.querySelectorAll('button')).map((node) => ({
    text: node.textContent,
    hidden: node.hidden,
    disabled: node.disabled,
  }));
  result.linkAfterRead = stateText();

  // 灯效分区：自定义配色读取（0x2076–0x2078）在旧固件同样被拒
  const lighting = document.querySelector('.advanced-section[data-section="lighting"]');
  const colorButton = Array.from(lighting?.querySelectorAll('button') ?? []).find(
    (node) => node.textContent === '读取配色',
  );
  result.lightingCustomButton = colorButton?.textContent ?? null;
  colorButton?.click();
  await sleep(2200);
  result.lightingStatus = Array.from(lighting?.querySelectorAll('[role="status"]') ?? []).map((node) => ({
    text: node.textContent,
    level: node.dataset.level ?? null,
  }));
  result.lightingColor = lighting?.querySelector('input[type="color"]')?.value ?? null;
  result.linkAfterLighting = stateText();

  section.scrollIntoView({ block: 'start' });
  await sleep(200);
  return JSON.stringify(result);
})()
