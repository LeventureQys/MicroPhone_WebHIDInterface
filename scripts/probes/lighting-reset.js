// 收尾：把设备灯效还原到预设 0（白色自定义色由 UI 应用后再选预设 0 即可）
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await sleep(3000);
  const preset0 = document.querySelector('.switch-item--light .lighting-swatch[data-mode="0"]');
  preset0?.click();
  await sleep(800);
  return JSON.stringify({
    active: document.querySelector('.switch-item--light .lighting-swatch.is-active')?.dataset.mode ?? null,
  });
})();
