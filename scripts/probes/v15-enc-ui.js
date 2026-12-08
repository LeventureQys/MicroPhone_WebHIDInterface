// v1.5.0 ENC 调试面板 · 真机取证（当前固件还没有 0x2079–0x207B）
//   electron.exe . --screenshot=artifacts/v15/enc-debug-real.png --exec-file=scripts/probes/v15-enc-ui.js --no-sandbox
// 流程：等自动连接 → 打开高级参数 → ENC 调试分区 → 读取参数（设备不回）→ 启用调试（也不该动旧开关）
//       → 再点一次普通参数确认链路还活着 → 滚到 ENC 分区交给截图。
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const pill = (selector) => document.querySelector(selector);
  const syncReady = () => Boolean(pill('.state-pill--sync.state-pill--ready'));
  const stateText = () =>
    Array.from(document.querySelectorAll('.state-text')).map((node) => node.textContent).join(' | ');

  let waited = 0;
  while (!syncReady() && waited < 20000) {
    await sleep(250);
    waited += 250;
  }
  const result = { linkAfterWait: stateText(), waitedMs: waited };

  if (typeof window.__micstudioGo === 'function') window.__micstudioGo('advanced');
  await sleep(500);

  const section = document.querySelector('.advanced-section[data-section="enc-debug"]');
  if (!section) return JSON.stringify({ ...result, error: 'no enc-debug section' });
  const card = section.querySelector('.enc-debug-card');
  const statusText = () => card?.querySelector('[role="status"]')?.textContent ?? '';
  const findButton = (label) =>
    Array.from(section.querySelectorAll('button')).find((node) => node.textContent === label);
  const legacySwitch = (id) =>
    document.querySelector(`.advanced-section[data-section="input"] [data-param="${id}"] input`)?.checked;

  result.sectionTitle = section.querySelector('.advanced-section-title')?.textContent;
  result.buttons = Array.from(section.querySelectorAll('button')).map((node) => ({
    text: node.textContent,
    hidden: node.hidden,
    disabled: node.disabled,
  }));
  result.initialStatus = statusText();
  result.switchesBefore = { encOnOff: legacySwitch('enc.OnOff'), noiseGate: legacySwitch('noisegate.Enable') };

  findButton('读取参数')?.click();
  await sleep(3000);
  result.afterRead = statusText();
  result.buttonsAfterRead = Array.from(section.querySelectorAll('button')).map((node) => ({
    text: node.textContent,
    hidden: node.hidden,
    disabled: node.disabled,
  }));

  findButton('启用调试')?.click();
  await sleep(3500);
  result.afterEnable = statusText();
  result.interlockText = Array.from(section.querySelectorAll('[role="status"]')).map((n) => n.textContent);
  result.switchesAfterEnable = {
    encOnOff: legacySwitch('enc.OnOff'),
    noiseGate: legacySwitch('noisegate.Enable'),
  };
  result.linkAfterEnable = stateText();

  // 链路还活着吗：点一下 MIC 静音再点回来（写入要 ACK + 回读）
  const mute = document.querySelector('.console-host [data-param="mic.mute"] input');
  if (mute) {
    mute.click();
    await sleep(900);
    mute.click();
    await sleep(900);
  }
  result.linkAfterToggle = stateText();

  section.scrollIntoView({ block: 'start' });
  await sleep(200);
  return JSON.stringify(result);
})()
