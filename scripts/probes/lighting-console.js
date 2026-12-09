// 主界面灯效色板：8 个色块、无数字 chip；点自定义后浮层是否在视口内、是否盖住卡片边界
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const group = document.querySelector('.switch-item--light');
  const palette = group?.querySelector('.lighting-palette');
  const swatches = Array.from(palette?.querySelectorAll('.lighting-swatch') ?? []);
  // 上一轮探针可能把设备留在自定义模式：先回预设 0，截一张干净的初始态
  if (swatches[swatches.length - 1]?.classList.contains('is-active')) {
    swatches[0]?.click();
    await sleep(700);
  }
  const rect = (node) => {
    if (!node) return null;
    const r = node.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  };
  const before = {
    group: rect(group),
    palette: rect(palette),
    swatches: swatches.map((button) => ({
      mode: button.dataset.mode,
      w: Math.round(button.getBoundingClientRect().width),
      active: button.classList.contains('is-active'),
    })),
    numericChips: group?.querySelectorAll('.seg-btn').length ?? 0,
    text: (palette?.textContent ?? '').trim(),
  };
  swatches[swatches.length - 1]?.click();
  await sleep(900);
  const popover = document.querySelector('.lighting-popover');
  const popRect = rect(popover);
  const after = {
    active: swatches.find((button) => button.classList.contains('is-active'))?.dataset.mode ?? null,
    popover: popRect,
    inViewport:
      popRect !== null &&
      popRect.x >= 0 &&
      popRect.y >= 0 &&
      popRect.x + popRect.w <= window.innerWidth &&
      popRect.y + popRect.h <= window.innerHeight,
    hex: popover?.querySelector('.lighting-hex')?.value ?? null,
    sv: rect(popover?.querySelector('.lighting-sv')),
  };
  return JSON.stringify({ before, after, viewport: { w: window.innerWidth, h: window.innerHeight } });
})();
