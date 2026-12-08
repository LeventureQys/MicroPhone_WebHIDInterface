// 截图用：真机启用 ENC 调试并停在「已互斥」状态，截图后由 v15-restore-defaults.py 收尾
//   electron.exe . --screenshot=artifacts/v15/enc-debug-interlocked-real.png --exec-file=scripts/probes/v15-enc-shot.js --no-sandbox
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const syncReady = () => Boolean(document.querySelector('.state-pill--sync.state-pill--ready'));
  let waited = 0;
  while (!syncReady() && waited < 25000) {
    await sleep(250);
    waited += 250;
  }
  window.__micstudioGo('advanced');
  await sleep(700);
  const section = document.querySelector('.advanced-section[data-section="enc-debug"]');
  const button = Array.from(section?.querySelectorAll('button') ?? []).find((node) => node.textContent === '启用调试');
  button?.click();
  await sleep(2600);
  section.scrollIntoView({ block: 'start' });
  await sleep(400);
  return JSON.stringify({
    waitedMs: waited,
    link: Array.from(document.querySelectorAll('.state-text')).map((node) => node.textContent).join(' | '),
    interlock: Array.from(section.querySelectorAll('[role="status"]'))
      .filter((node) => !node.hidden)
      .map((node) => node.textContent),
    fields: {
      useAdj: section.querySelector('[data-register="ENC_use_adj"] input')?.checked ?? null,
      overSub: section.querySelector('[data-register="ENC_over_sub"]')?.value ?? null,
      minGain: section.querySelector('[data-register="ENC_min_gain"]')?.value ?? null,
    },
  });
})()
