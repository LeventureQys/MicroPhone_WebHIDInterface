// 主界面浮层：应用颜色后状态出现，浮层是否仍在视口内；结束还原白色与预设 0
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await sleep(3000);
  const group = document.querySelector('.switch-item--light');
  const swatches = Array.from(group?.querySelectorAll('.lighting-swatch') ?? []);
  const custom = swatches[swatches.length - 1];
  const preset0 = swatches[0];
  if (!group?.querySelector('.lighting-popover:not([hidden])')) {
    custom?.click();
    await sleep(1200);
  }
  const popover = document.querySelector('.lighting-popover');
  const hex = popover?.querySelector('.lighting-hex');
  const status = popover?.querySelector('.lighting-status');
  const measure = () => {
    if (!popover) return null;
    const r = popover.getBoundingClientRect();
    return {
      x: Math.round(r.x),
      y: Math.round(r.y),
      w: Math.round(r.width),
      h: Math.round(r.height),
      inViewport: r.x >= 0 && r.y >= 0 && r.x + r.width <= innerWidth && r.y + r.height <= innerHeight,
    };
  };
  const out = [];
  if (hex) {
    hex.value = '#1279AB';
    hex.dispatchEvent(new Event('change', { bubbles: true }));
  }
  await sleep(1800);
  out.push({ tag: 'applied', status: (status?.textContent ?? '').trim(), popover: measure() });
  // 还原
  if (hex) {
    hex.value = '#FFFFFF';
    hex.dispatchEvent(new Event('change', { bubbles: true }));
  }
  await sleep(1800);
  preset0?.click();
  await sleep(600);
  out.push({ tag: 'restored', active: group?.querySelector('.lighting-swatch.is-active')?.dataset.mode ?? null });
  return JSON.stringify(out);
})();
