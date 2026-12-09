// 检查第二个实例能否并行连上真机（用户那个实例可能开着）
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const syncPill = () => document.querySelector('.state-pill--sync');
  let waited = 0;
  while (!syncPill()?.className.includes('state-pill--ready') && waited < 25000) {
    await sleep(250);
    waited += 250;
  }
  return JSON.stringify({
    waitedMs: waited,
    link: Array.from(document.querySelectorAll('.state-text')).map((n) => n.textContent).join(' | '),
    syncClass: syncPill()?.className ?? null,
  });
})()
