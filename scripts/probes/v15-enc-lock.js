// v1.5.0 · ENC 调试启用后，降噪开关/降噪档位是否都被锁写（0x2025 会连带改三项 ENC）
//   electron.exe . --screenshot=artifacts/v15/enc-debug-lock.png --exec-file=scripts/probes/v15-enc-lock.js --no-sandbox
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const syncReady = () => Boolean(document.querySelector('.state-pill--sync.state-pill--ready'));
  let waited = 0;
  while (!syncReady() && waited < 25000) {
    await sleep(250);
    waited += 250;
  }
  const result = { waitedMs: waited };
  const consoleLevel = () => document.querySelector('.switch-item [data-param="enc.Level"]');
  const consoleRange = () => consoleLevel()?.querySelector('input[type="range"]');
  const advancedLevel = () => document.querySelector('.advanced-section[data-section="input"] [data-param="enc.Level"]');
  const snap = () => ({
    console: {
      value: consoleRange()?.value ?? null,
      disabled: consoleRange()?.disabled ?? null,
    },
    advancedNumberDisabled: advancedLevel()?.querySelector('input[type="number"]')?.disabled ?? null,
    advancedNumber: advancedLevel()?.querySelector('input[type="number"]')?.value ?? null,
  });

  result.before = snap();

  window.__micstudioGo('advanced');
  await sleep(700);
  const section = document.querySelector('.advanced-section[data-section="enc-debug"]');
  const click = (label) => {
    const button = Array.from(section?.querySelectorAll('button') ?? []).find((node) => node.textContent === label);
    if (!button || button.hidden || button.disabled) return false;
    button.click();
    return true;
  };
  result.clickedEnable = click('启用调试');
  await sleep(2500);
  result.afterEnable = snap();
  const statuses = Array.from(section.querySelectorAll('[role="status"]'))
    .filter((node) => !node.hidden)
    .map((node) => node.textContent);
  result.statuses = statuses;

  // 试着拖主界面滑杆：disabled 的 range 上派发 input 不应改 store
  const range = consoleRange();
  if (range) {
    range.value = '9';
    range.dispatchEvent(new Event('input', { bubbles: true }));
  }
  await sleep(1200);
  result.afterAttempt = snap();

  result.clickedRestore = click('还原');
  await sleep(2500);
  result.afterRestore = snap();

  window.__micstudioGo('close');
  await sleep(600);
  section.scrollIntoView?.({ block: 'start' });
  return JSON.stringify(result);
})()
