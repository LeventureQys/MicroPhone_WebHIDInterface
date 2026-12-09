// v1.5.0 · 灯效色板自定义色（0x2076–0x2078 → 0x2073=7）真机取证，结束还原原色与原模式
//   electron.exe . --screenshot=artifacts/v15/light-custom-real.png --exec-file=scripts/probes/v15-light-ui.js --no-sandbox
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const syncReady = () => Boolean(document.querySelector('.state-pill--sync.state-pill--ready'));
  let waited = 0;
  while (!syncReady() && waited < 25000) {
    await sleep(250);
    waited += 250;
  }
  const result = { waitedMs: waited };
  if (typeof window.__micstudioGo === 'function') window.__micstudioGo('advanced');
  await sleep(600);
  const section = document.querySelector('.advanced-section[data-section="lighting"]');
  if (!section) return JSON.stringify({ ...result, error: 'no lighting section' });
  const statuses = () =>
    Array.from(section.querySelectorAll('[role="status"]')).map((node) => ({
      text: node.textContent,
      level: node.dataset.level ?? null,
    }));
  const hexInput = section.querySelector('.lighting-hex');
  const activeMode = () =>
    section.querySelector('[data-param="rgb.Mode"] .lighting-swatch.is-active')?.dataset.mode ?? null;

  result.before = { color: hexInput?.value ?? null, mode: activeMode(), statuses: statuses() };
  const originalColor = result.before.color;
  const originalMode = result.before.mode;

  // 打开自定义色板（会切到自定义模式并回读设备颜色）
  section.querySelector('.lighting-swatch[data-mode="7"]')?.click();
  await sleep(1800);
  result.afterOpen = { color: hexInput?.value ?? null, mode: activeMode(), statuses: statuses() };

  if (hexInput) {
    hexInput.value = '#123456';
    hexInput.dispatchEvent(new Event('change', { bubbles: true }));
  }
  await sleep(2500);
  result.afterApply = { color: hexInput?.value ?? null, mode: activeMode(), statuses: statuses() };

  // 还原测试前的自定义色与模式，别把设备留在测试色
  if (hexInput && originalColor) {
    hexInput.value = originalColor;
    hexInput.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(1800);
  }
  if (originalMode !== null) {
    section.querySelector(`.lighting-swatch[data-mode="${originalMode}"]`)?.click();
    await sleep(1200);
  }
  result.restored = { color: hexInput?.value ?? null, mode: activeMode(), statuses: statuses() };

  section.scrollIntoView({ block: 'start' });
  await sleep(300);
  return JSON.stringify(result);
})()
