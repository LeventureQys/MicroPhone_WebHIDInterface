// v1.5.0 · 灯效自定义配色（0x2076–0x2078 → 0x2073=7）真机取证，结束时把模式切回原值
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
  const button = (label) =>
    Array.from(section.querySelectorAll('button')).find((node) => node.textContent === label);
  const picker = section.querySelector('input[type="color"]');
  const activeMode = () =>
    section.querySelector('[data-param="rgb.Mode"] .seg-btn.is-active')?.dataset.value ?? null;

  result.before = {
    color: picker?.value ?? null,
    hex: section.querySelector('.rgb-custom output')?.textContent ?? null,
    mode: activeMode(),
    modeLabel: section.querySelector('.pfield-head .pfield-label')?.textContent ?? null,
    statuses: statuses(),
  };

  button('读取配色')?.click();
  await sleep(1500);
  result.afterRead = {
    color: picker?.value ?? null,
    hex: section.querySelector('.rgb-custom output')?.textContent ?? null,
    statuses: statuses(),
  };

  picker.value = '#123456';
  picker.dispatchEvent(new Event('input', { bubbles: true }));
  await sleep(200);
  result.picked = { color: picker.value, hex: section.querySelector('.rgb-custom output')?.textContent ?? null };
  button('应用配色到模式 7')?.click();
  await sleep(2500);
  result.afterApply = {
    color: picker?.value ?? null,
    hex: section.querySelector('.rgb-custom output')?.textContent ?? null,
    mode: activeMode(),
    modeLabel: section.querySelector('.pfield-head .pfield-label')?.textContent ?? null,
    statuses: statuses(),
  };

  // 切回原来的灯效模式，别把设备留在自定义模式
  const original = result.before.mode;
  if (original !== null) {
    section.querySelector(`[data-param="rgb.Mode"] .seg-btn[data-value="${original}"]`)?.click();
    await sleep(1800);
  }
  result.restored = {
    mode: activeMode(),
    modeLabel: section.querySelector('.pfield-head .pfield-label')?.textContent ?? null,
    statuses: statuses(),
  };

  section.scrollIntoView({ block: 'start' });
  await sleep(300);
  return JSON.stringify(result);
})()
