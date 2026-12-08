// v1.5.0 · 真机验证「降噪档位」0–14 滑杆（主界面 + 高级参数），最后把值留在 10 交给裸 HID 复核
//   electron.exe . --screenshot=artifacts/v15/enc-level-slider.png --exec-file=scripts/probes/v15-level-ui.js --no-sandbox
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const syncReady = () => Boolean(document.querySelector('.state-pill--sync.state-pill--ready'));
  const stateText = () =>
    Array.from(document.querySelectorAll('.state-text')).map((node) => node.textContent).join(' | ');
  let waited = 0;
  while (!syncReady() && waited < 25000) {
    await sleep(250);
    waited += 250;
  }
  const result = { waitedMs: waited, link: stateText() };

  const consoleLevel = () => document.querySelector('.switch-item [data-param="enc.Level"]');
  const consoleRange = () => consoleLevel()?.querySelector('input[type="range"]');
  const consoleReadout = () => consoleLevel()?.querySelector('.switch-range-value')?.textContent ?? null;

  result.consoleBefore = {
    min: consoleRange()?.min ?? null,
    max: consoleRange()?.max ?? null,
    value: consoleRange()?.value ?? null,
    readout: consoleReadout(),
    segments: consoleLevel()?.querySelectorAll('.seg-btn').length ?? null,
  };

  // 主界面：拖到 14
  const range = consoleRange();
  range.value = '14';
  range.dispatchEvent(new Event('input', { bubbles: true }));
  await sleep(1400);
  result.consoleAfter = { value: consoleRange()?.value ?? null, readout: consoleReadout(), link: stateText() };

  // 高级参数：数字框改成 10（同一个参数）
  window.__micstudioGo('advanced');
  await sleep(700);
  const levelField = document.querySelector('.advanced-section[data-section="input"] [data-param="enc.Level"]');
  const number = levelField?.querySelector('input[type="number"]');
  result.advancedBefore = {
    number: number?.value ?? null,
    min: number?.min ?? null,
    max: number?.max ?? null,
    rangeValue: levelField?.querySelector('input[type="range"]')?.value ?? null,
    segments: levelField?.querySelectorAll('.seg-btn').length ?? null,
  };
  number.value = '10';
  number.dispatchEvent(new Event('change', { bubbles: true }));
  await sleep(1400);
  result.advancedAfter = {
    number: number?.value ?? null,
    rangeValue: levelField?.querySelector('input[type="range"]')?.value ?? null,
    link: stateText(),
  };

  // 回主界面截图：主界面滑杆应回填 10
  window.__micstudioGo('close');
  await sleep(800);
  result.consoleBackfilled = { value: consoleRange()?.value ?? null, readout: consoleReadout() };
  await sleep(500);
  return JSON.stringify(result);
})()
