// 真机点一下色板：验证 SV 方块 pointerdown/up 会改色并写设备，随后还原
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await sleep(3000);
  const section = document.querySelector('.advanced-section[data-section="lighting"]');
  section?.scrollIntoView({ block: 'start' });
  await sleep(300);
  const custom = section?.querySelector('.lighting-swatch[data-mode="7"]');
  const preset0 = section?.querySelector('.lighting-swatch[data-mode="0"]');
  const hex = section?.querySelector('.lighting-hex');
  const status = section?.querySelector('.lighting-status');
  if (!section?.querySelector('.lighting-board:not([hidden])')) {
    custom?.click();
    await sleep(1200);
  }
  const sv = section?.querySelector('.lighting-sv');
  const rect = sv?.getBoundingClientRect();
  const out = [];
  if (rect && rect.width > 0) {
    const x = rect.left + rect.width * 0.72;
    const y = rect.top + rect.height * 0.28;
    const opts = { bubbles: true, clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    sv.dispatchEvent(new PointerEvent('pointerdown', opts));
    await sleep(30);
    sv.dispatchEvent(new PointerEvent('pointerup', opts));
    await sleep(1800);
  }
  out.push({
    tag: 'after-sv-click',
    active: section?.querySelector('.lighting-swatch.is-active')?.dataset.mode ?? null,
    hex: hex?.value ?? null,
    status: (status?.textContent ?? '').trim(),
  });
  // 还原白色 + 预设 0
  if (hex) {
    hex.value = '#FFFFFF';
    hex.dispatchEvent(new Event('change', { bubbles: true }));
  }
  await sleep(1800);
  preset0?.click();
  await sleep(800);
  out.push({
    tag: 'restored',
    active: section?.querySelector('.lighting-swatch.is-active')?.dataset.mode ?? null,
    hex: hex?.value ?? null,
  });
  return JSON.stringify(out);
})();
