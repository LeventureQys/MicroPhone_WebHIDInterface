/**
 * v1.5.0 ENC 调试面板 · 虚拟下位机（固件已是 V0.5 参数表）下的完整交互取证。
 *
 * 前置：另一个终端跑 `pnpm run vdevice`（桥 8765 / 控制面 8766）。
 *   node scripts/probes/v15-enc-vdevice.mjs
 *
 * 走真实界面：切虚拟通道 → 连接 → 打开 mic-m001 → 高级参数 → ENC 调试
 * → 读取 → 启用（互斥两项旧开关）→ 写入（0.5/2.5）→ 关闭抽屉重开 → 还原，
 * 每步都用控制面 /control/registers 核对设备侧真值，最后截图。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const repo = 'D:\\WorkShop\\MicroPhone_WebHIDInterface';
const electron = path.join(repo, 'node_modules', 'electron', 'dist', 'electron.exe');
const profile = 'D:\\Temp\\micstudio-v15-enc';
const outDir = path.join(repo, 'artifacts', 'v15');
const port = Number(process.env.V15_CDP_PORT ?? 9381);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

mkdirSync(outDir, { recursive: true });
rmSync(profile, { recursive: true, force: true });
mkdirSync(profile, { recursive: true });

async function control(pathname, body) {
  const options =
    body === undefined
      ? { method: 'GET' }
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const response = await fetch(`http://127.0.0.1:8766${pathname}`, options);
  if (!response.ok) throw new Error(`control ${pathname} -> ${response.status}`);
  return response.json();
}

async function deviceRegisters(addrs) {
  const { registers } = await control('/control/registers');
  return Object.fromEntries(addrs.map((addr) => {
    const key = `0x${addr.toString(16).toUpperCase().padStart(4, '0')}`;
    return [key, registers[key]];
  }));
}

class Cdp {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
  }

  async open() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error('cdp socket error')), { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
    await this.send('Page.enable');
    await this.send('Runtime.enable');
  }

  send(method, params = {}, timeoutMs = 60_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`cdp timeout: ${method}`));
      }, timeoutMs);
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result?.value;
  }

  async shot(name) {
    const result = await this.send('Page.captureScreenshot', { format: 'png' }, 20_000);
    writeFileSync(path.join(outDir, name), Buffer.from(result.data, 'base64'));
  }
}

async function findTarget() {
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = targets.find((item) => item.type === 'page' && (item.url ?? '').includes('index.html'));
      if (page?.webSocketDebuggerUrl) return page;
    } catch {
      // 端口还没起来
    }
    await wait(300);
  }
  throw new Error('devtools page target not found');
}

// 面板读数：ENC 分区里第二个 [role=status] 才是动作反馈（第一个是互斥提示）
const READ_STATE = `(() => {
  const section = document.querySelector('.advanced-section[data-section="enc-debug"]');
  const card = section?.querySelector('.enc-debug-card');
  const statuses = Array.from(card?.querySelectorAll('[role="status"]') ?? []);
  const feedback = statuses[statuses.length - 1];
  const interlock = statuses.find((node) => node.hidden === false && node !== feedback);
  const inputSection = document.querySelector('.advanced-section[data-section="input"]');
  const legacy = (id) => inputSection?.querySelector('[data-param="' + id + '"] input');
  return {
    buttons: Array.from(section?.querySelectorAll('button') ?? []).map((node) => ({
      text: node.textContent, hidden: node.hidden, disabled: node.disabled,
    })),
    fields: {
      useAdj: card?.querySelector('[data-register="ENC_use_adj"] input')?.checked ?? null,
      overSub: card?.querySelector('[data-register="ENC_over_sub"]')?.value ?? null,
      minGain: card?.querySelector('[data-register="ENC_min_gain"]')?.value ?? null,
      disabled: card?.querySelector('fieldset')?.disabled ?? null,
    },
    feedback: feedback?.textContent ?? null,
    feedbackLevel: feedback?.dataset.level ?? null,
    interlock: interlock?.textContent ?? null,
    interlockVisible: interlock ? interlock.hidden === false : false,
    legacyDisabled: {
      encOnOff: legacy('enc.OnOff')?.disabled ?? null,
      noiseGate: legacy('noisegate.Enable')?.disabled ?? null,
    },
    sync: document.querySelector('.state-pill--sync.state-text')?.textContent
      ?? Array.from(document.querySelectorAll('.state-text')).map((node) => node.textContent).join(' | '),
  };
})()`;

async function clickButton(cdp, label) {
  const clicked = await cdp.evaluate(`(() => {
    const section = document.querySelector('.advanced-section[data-section="enc-debug"]');
    const button = Array.from(section?.querySelectorAll('button') ?? []).find((node) => node.textContent === ${JSON.stringify(label)});
    if (!button || button.hidden || button.disabled) return false;
    button.click();
    return true;
  })()`);
  if (!clicked) throw new Error(`button not clickable: ${label}`);
}

async function main() {
  if (!existsSync(electron)) throw new Error(`electron not found: ${electron}`);
  await control('/control/reset', {});
  const before = await deviceRegisters([0x2024, 0x2074, 0x2079, 0x207a, 0x207b]);

  const env = { ...process.env, MICSTUDIO_USER_DATA: profile };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = spawn(
    electron,
    ['.', '--no-sandbox', `--remote-debugging-port=${port}`, '--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
    { cwd: repo, env, stdio: 'ignore', windowsHide: false },
  );

  const result = { before, steps: [] };
  let cdp = null;
  try {
    const target = await findTarget();
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Page.bringToFront', {}, 5_000).catch(() => undefined);

    const readyDeadline = Date.now() + 30_000;
    while (Date.now() < readyDeadline) {
      if (await cdp.evaluate(`typeof window.__micstudioGo === 'function'`)) break;
      await wait(300);
    }

    // 切虚拟通道、关自动连接（别先连真机），reload 生效
    await cdp.evaluate(`(() => {
      localStorage.setItem('micstudio.channel', 'virtual');
      localStorage.setItem('micstudio.autoConnect', '0');
      localStorage.setItem('micstudio.bridgeUrl', 'ws://127.0.0.1:8765/ws');
      location.reload();
      return true;
    })()`);
    await wait(2000);
    const reloadDeadline = Date.now() + 30_000;
    while (Date.now() < reloadDeadline) {
      if (await cdp.evaluate(`typeof window.__micstudioGo === 'function'`)) break;
      await wait(300);
    }

    await cdp.evaluate(`window.__micstudioGo('device'); true`);
    await wait(900);
    await cdp.evaluate(`document.querySelector('.device-actions .btn')?.click(); true`);
    await wait(2500);
    result.rows = await cdp.evaluate(`document.querySelectorAll('.device-row').length`);
    await cdp.evaluate(`document.querySelectorAll('.device-row .btn')[0]?.click(); true`);
    const syncDeadline = Date.now() + 30_000;
    let synced = false;
    while (Date.now() < syncDeadline) {
      synced = await cdp.evaluate(`Boolean(document.querySelector('.state-pill--sync.state-pill--ready'))`);
      if (synced) break;
      await wait(400);
    }
    result.synced = synced;
    if (!synced) throw new Error('virtual device did not reach ready');
    await wait(700);

    await cdp.evaluate(`window.__micstudioGo('advanced'); true`);
    await wait(700);
    result.initial = await cdp.evaluate(READ_STATE);

    await clickButton(cdp, '读取参数');
    await wait(1200);
    result.afterRead = await cdp.evaluate(READ_STATE);
    result.steps.push(['read', result.afterRead.feedbackLevel, result.afterRead.feedback]);

    await clickButton(cdp, '启用调试');
    await wait(1800);
    result.afterEnable = await cdp.evaluate(READ_STATE);
    result.afterEnableRegisters = await deviceRegisters([0x2024, 0x2074, 0x2079, 0x207a, 0x207b]);
    result.steps.push(['enable', result.afterEnable.feedbackLevel, result.afterEnable.feedback]);
    await cdp.evaluate(`document.querySelector('.advanced-section[data-section="enc-debug"]').scrollIntoView({ block: 'start' }); true`);
    await wait(400);
    await cdp.shot('enc-debug-vdevice-interlocked.png');

    // 写入 0.5 / 2.5 / use_adj=0
    await cdp.evaluate(`(() => {
      const card = document.querySelector('.advanced-section[data-section="enc-debug"] .enc-debug-card');
      card.querySelector('[data-register="ENC_use_adj"] input').checked = false;
      card.querySelector('[data-register="ENC_over_sub"]').value = '2.5';
      card.querySelector('[data-register="ENC_min_gain"]').value = '0.5';
      return true;
    })()`);
    await clickButton(cdp, '写入参数');
    await wait(1800);
    result.afterApply = await cdp.evaluate(READ_STATE);
    result.afterApplyRegisters = await deviceRegisters([0x2024, 0x2074, 0x2079, 0x207a, 0x207b]);
    result.steps.push(['apply', result.afterApply.feedbackLevel, result.afterApply.feedback]);

    // 关掉抽屉再打开：还原能力要跟着实例活下来
    await cdp.evaluate(`window.__micstudioGo('close'); true`);
    await wait(500);
    await cdp.evaluate(`window.__micstudioGo('advanced'); true`);
    await wait(700);
    result.afterReopen = await cdp.evaluate(READ_STATE);

    await clickButton(cdp, '还原');
    await wait(1800);
    result.afterRestore = await cdp.evaluate(READ_STATE);
    result.afterRestoreRegisters = await deviceRegisters([0x2024, 0x2074, 0x2079, 0x207a, 0x207b]);
    result.steps.push(['restore', result.afterRestore.feedbackLevel, result.afterRestore.feedback]);
    result.controlStats = await control('/control/stats');

    const section = `document.querySelector('.advanced-section[data-section="enc-debug"]')`;
    await cdp.evaluate(`(${section}).scrollIntoView({ block: 'start' }); true`);
    await wait(400);
    await cdp.shot('enc-debug-vdevice.png');
    result.screenshots = [
      path.join(outDir, 'enc-debug-vdevice-interlocked.png'),
      path.join(outDir, 'enc-debug-vdevice.png'),
    ];
  } finally {
    try {
      cdp?.ws?.close();
    } catch {
      // 已关闭
    }
    app.kill();
  }

  const failed = result.steps.filter(([, level]) => level === 'error');
  const out = path.join(outDir, 'enc-debug-vdevice.json');
  writeFileSync(out, JSON.stringify(result, null, 2), 'utf8');
  console.log(JSON.stringify({
    synced: result.synced,
    rows: result.rows,
    initial: result.initial?.fields,
    afterRead: result.afterRead?.feedback,
    afterEnable: [result.afterEnable?.feedback, result.afterEnable?.interlock, result.afterEnableRegisters],
    afterApply: [result.afterApply?.feedback, result.afterApply?.fields, result.afterApplyRegisters],
    afterReopen: [result.afterReopen?.feedback, result.afterReopen?.buttons],
    afterRestore: [result.afterRestore?.feedback, result.afterRestore?.fields, result.afterRestoreRegisters],
    controlFrames: result.controlStats && { framesIn: result.controlStats.framesIn, framesOut: result.controlStats.framesOut, rejectedRange: result.controlStats.rejectedRange },
    screenshots: result.screenshots,
    steps: result.steps,
    json: out,
  }, null, 2));
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('[v15] failed:', error);
  process.exitCode = 1;
});
