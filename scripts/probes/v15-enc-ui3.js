// v1.5.0 · 真机（固件 0.0.8 已支持 0x2079–0x207B）走完整 ENC 调试闭环
//   electron.exe . --screenshot=artifacts/v15/enc-debug-real-v008.png --exec-file=scripts/probes/v15-enc-ui3.js --no-sandbox
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const syncReady = () => Boolean(document.querySelector('.state-pill--sync.state-pill--ready'));
  const stateText = () =>
    Array.from(document.querySelectorAll('.state-text')).map((node) => node.textContent).join(' | ');

  let waited = 0;
  while (!syncReady() && waited < 25000) {
    await sleep(250);
    waited += 250;
  }
  const result = { link: stateText(), waitedMs: waited };

  if (typeof window.__micstudioGo === 'function') window.__micstudioGo('advanced');
  await sleep(600);
  const section = document.querySelector('.advanced-section[data-section="enc-debug"]');
  if (!section) return JSON.stringify({ ...result, error: 'no enc-debug section' });
  const card = section.querySelector('.enc-debug-card');
  const statuses = () =>
    Array.from(card.querySelectorAll('[role="status"]')).map((node) => ({
      text: node.textContent,
      hidden: node.hidden,
      level: node.dataset.level ?? null,
    }));
  const feedback = () => {
    const list = statuses().filter((node) => !node.hidden);
    return list.length > 0 ? list[list.length - 1].text : null;
  };
  const interlock = () => statuses().find((node) => !node.hidden && node.level === 'success')?.text ?? null;
  const fields = () => ({
    useAdj: card.querySelector('[data-register="ENC_use_adj"] input')?.checked ?? null,
    overSub: card.querySelector('[data-register="ENC_over_sub"]')?.value ?? null,
    minGain: card.querySelector('[data-register="ENC_min_gain"]')?.value ?? null,
    disabled: card.querySelector('fieldset')?.disabled ?? null,
  });
  const buttons = () =>
    Array.from(section.querySelectorAll('button')).map((node) => ({
      text: node.textContent, hidden: node.hidden, disabled: node.disabled,
    }));
  const click = (label) => {
    const button = Array.from(section.querySelectorAll('button')).find((node) => node.textContent === label);
    if (!button || button.hidden || button.disabled) return false;
    button.click();
    return true;
  };
  const legacy = () => {
    const inputSection = document.querySelector('.advanced-section[data-section="input"]');
    return {
      encOnOff: inputSection?.querySelector('[data-param="enc.OnOff"] input')?.checked ?? null,
      noiseGate: inputSection?.querySelector('[data-param="noisegate.Enable"] input')?.checked ?? null,
      disabled: {
        encOnOff: inputSection?.querySelector('[data-param="enc.OnOff"] input')?.disabled ?? null,
        noiseGate: inputSection?.querySelector('[data-param="noisegate.Enable"] input')?.disabled ?? null,
      },
    };
  };

  result.before = { fields: fields(), switches: legacy(), buttons: buttons() };

  result.clickedRead = click('读取参数');
  await sleep(1500);
  result.afterRead = { feedback: feedback(), fields: fields() };

  result.clickedEnable = click('启用调试');
  await sleep(2500);
  result.afterEnable = {
    feedback: feedback(),
    interlock: interlock(),
    fields: fields(),
    switches: legacy(),
    buttons: buttons(),
    link: stateText(),
  };
  section.scrollIntoView({ block: 'start' });
  await sleep(300);

  // 写入一组非默认值：关掉 use_adj，过减因子 0.6，最小增益 2.0
  card.querySelector('[data-register="ENC_use_adj"] input').checked = false;
  card.querySelector('[data-register="ENC_over_sub"]').value = '0.6';
  card.querySelector('[data-register="ENC_min_gain"]').value = '2';
  result.clickedApply = click('写入参数');
  await sleep(2500);
  result.afterApply = { feedback: feedback(), fields: fields(), link: stateText() };

  // 关掉抽屉再打开：还原记录要还在
  window.__micstudioGo('close');
  await sleep(500);
  window.__micstudioGo('advanced');
  await sleep(700);
  const reopened = document.querySelector('.advanced-section[data-section="enc-debug"]');
  result.reopenedSection = Boolean(reopened);
  result.afterReopen = {
    feedback: (() => {
      const list = Array.from(reopened.querySelectorAll('.enc-debug-card [role="status"]')).filter((node) => !node.hidden);
      return list.length > 0 ? list[list.length - 1].textContent : null;
    })(),
    buttons: Array.from(reopened.querySelectorAll('button')).map((node) => ({
      text: node.textContent, hidden: node.hidden, disabled: node.disabled,
    })),
  };

  const restoreButton = Array.from(reopened.querySelectorAll('button')).find((node) => node.textContent === '还原');
  result.clickedRestore = Boolean(restoreButton) && !restoreButton.hidden && !restoreButton.disabled;
  restoreButton?.click();
  await sleep(2500);
  result.afterRestore = {
    feedback: (() => {
      const list = Array.from(reopened.querySelectorAll('.enc-debug-card [role="status"]')).filter((node) => !node.hidden);
      return list.length > 0 ? list[list.length - 1].textContent : null;
    })(),
    fields: {
      useAdj: reopened.querySelector('[data-register="ENC_use_adj"] input')?.checked ?? null,
      overSub: reopened.querySelector('[data-register="ENC_over_sub"]')?.value ?? null,
      minGain: reopened.querySelector('[data-register="ENC_min_gain"]')?.value ?? null,
      disabled: reopened.querySelector('fieldset')?.disabled ?? null,
    },
    switches: (() => {
      const inputSection = document.querySelector('.advanced-section[data-section="input"]');
      return {
        encOnOff: inputSection?.querySelector('[data-param="enc.OnOff"] input')?.checked ?? null,
        noiseGate: inputSection?.querySelector('[data-param="noisegate.Enable"] input')?.checked ?? null,
        disabled: {
          encOnOff: inputSection?.querySelector('[data-param="enc.OnOff"] input')?.disabled ?? null,
          noiseGate: inputSection?.querySelector('[data-param="noisegate.Enable"] input')?.disabled ?? null,
        },
      };
    })(),
    link: stateText(),
  };

  reopened.scrollIntoView({ block: 'start' });
  await sleep(300);
  return JSON.stringify(result);
})()
