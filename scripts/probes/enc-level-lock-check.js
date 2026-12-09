// 检查「ENC 调试启用时，降噪档位 0x2025 是否被互斥锁住」——主界面 / 高级参数 / 场景按钮三条路径
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const out = { errors: [], checks: [] };
  try {
    const syncPill = () => document.querySelector('.state-pill--sync');
    let waited = 0;
    while (!syncPill()?.className.includes('state-pill--ready') && waited < 25000) {
      await sleep(250);
      waited += 250;
    }
    out.waitedMs = waited;
    const consoleHost = () => document.querySelector('.console-host');
    const consoleLevel = () => consoleHost()?.querySelector('[data-param="enc.Level"] input[type="range"]');
    const consoleReadout = () => consoleHost()?.querySelector('[data-param="enc.Level"] .switch-range-value')?.textContent ?? null;
    const consoleSwitch = () => consoleHost()?.querySelector('[data-param="enc.OnOff"] input');
    const advLevel = () => document.querySelector('.advanced-section[data-section="input"] [data-param="enc.Level"]');
    const advSwitch = () => document.querySelector('.advanced-section[data-section="input"] [data-param="enc.OnOff"] input');

    const snapshot = (tag) => ({
      tag,
      consoleLevel: { value: consoleLevel()?.value ?? null, disabled: consoleLevel()?.disabled ?? null, readout: consoleReadout() },
      consoleSwitchDisabled: consoleSwitch()?.disabled ?? null,
      advLevel: {
        number: advLevel()?.querySelector('input[type="number"]')?.value ?? null,
        numberDisabled: advLevel()?.querySelector('input[type="number"]')?.disabled ?? null,
        rangeDisabled: advLevel()?.querySelector('input[type="range"]')?.disabled ?? null,
      },
      advSwitchDisabled: advSwitch()?.disabled ?? null,
    });

    out.before = snapshot('启用调试前');

    window.__micstudioGo('advanced');
    await sleep(700);
    const section = document.querySelector('.advanced-section[data-section="enc-debug"]');
    const click = (label) => {
      const button = Array.from(section?.querySelectorAll('button') ?? []).find((node) => node.textContent === label);
      if (!button || button.hidden || button.disabled) return false;
      button.click();
      return true;
    };
    out.enabled = click('启用调试');
    await sleep(2500);
    out.afterEnable = snapshot('启用调试后');

    // 路径 1：直接在主界面档位滑杆上派发 input（模拟用户拖动）
    window.__micstudioGo('close');
    await sleep(600);
    const range = consoleLevel();
    if (range) {
      range.value = '9';
      range.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(1200);
    }
    out.afterConsoleDrag = snapshot('主界面滑杆拖动后');

    // 路径 2：点场景「播客」（场景本身带 encLevel=1）
    const scene = document.querySelector('.scene-btn[data-scene="podcast"]');
    scene?.click();
    await sleep(2000);
    out.afterScene = snapshot('点播客场景后');
    out.sceneActive = document.querySelector('.scene-btn[data-scene="podcast"]')?.className ?? null;

    // 路径 3：高级参数里的档位数字框
    window.__micstudioGo('advanced');
    await sleep(700);
    const number = document.querySelector('.advanced-section[data-section="input"] [data-param="enc.Level"] input[type="number"]');
    if (number) {
      const before = number.value;
      number.value = '7';
      number.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(1200);
      out.afterAdvancedNumber = { before, after: number.value, ...snapshot('高级参数数字框写入后') };
    }

    // 还原并检查控件恢复
    out.restored = click('还原');
    await sleep(2500);
    out.afterRestore = snapshot('还原后');
  } catch (error) {
    out.errors.push(String(error && error.stack ? error.stack : error));
  }
  return JSON.stringify(out);
})()
