// 高级参数 → 灯效：色板几何、是否还有数字 chip、打开自定义色板后是否溢出卡片
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const section = document.querySelector('.advanced-section[data-section="lighting"]');
  section?.scrollIntoView({ block: 'start' });
  await sleep(400);
  const card = section?.querySelector('.card');
  const palette = section?.querySelector('.lighting-palette');
  const swatches = Array.from(section?.querySelectorAll('.lighting-swatch') ?? []);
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
  const overflowOf = (node) =>
    node && card ? Math.round(node.getBoundingClientRect().right - card.getBoundingClientRect().right) : null;
  const before = {
    card: rect(card),
    palette: rect(palette),
    paletteOverflow: overflowOf(palette),
    swatches: swatches.map((button) => ({
      mode: button.dataset.mode,
      active: button.classList.contains('is-active'),
      disabled: button.disabled,
    })),
    numericChips: section?.querySelectorAll('.seg-btn').length ?? 0,
    paletteText: (palette?.textContent ?? '').trim(),
  };
  // 打开自定义色板（会切到自定义模式并回读设备颜色）
  swatches[swatches.length - 1]?.click();
  await sleep(900);
  const board = section?.querySelector('.lighting-board');
  const sv = section?.querySelector('.lighting-sv');
  const after = {
    boardHidden: board?.hidden ?? null,
    board: rect(board),
    boardOverflow: overflowOf(board),
    sv: rect(sv),
    hex: section?.querySelector('.lighting-hex')?.value ?? null,
    status: (section?.querySelector('.lighting-status')?.textContent ?? '').trim(),
    active: swatches.find((button) => button.classList.contains('is-active'))?.dataset.mode ?? null,
    scrollWidth: document.querySelector('.modal-body')?.scrollWidth ?? null,
    clientWidth: document.querySelector('.modal-body')?.clientWidth ?? null,
  };
  return JSON.stringify({ before, after });
})();
