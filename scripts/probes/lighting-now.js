// 截图取证：打开高级参数并滚到「灯效」，确认没有数字 chip、没有原生取色器
(() => {
  const section = document.querySelector('.advanced-section[data-section="lighting"]');
  section?.scrollIntoView({ block: 'start' });
  const swatches = Array.from(section?.querySelectorAll('.lighting-swatch') ?? []);
  return JSON.stringify({
    swatches: swatches.map((button) => ({
      mode: button.dataset.mode,
      active: button.classList.contains('is-active'),
    })),
    numericChips: section?.querySelectorAll('.seg-btn').length ?? 0,
    nativePicker: !!section?.querySelector('input[type="color"]'),
    colorInput: !!section?.querySelector('.lighting-hex'),
    text: (section?.querySelector('.lighting-palette')?.textContent ?? '').trim(),
  });
})();
