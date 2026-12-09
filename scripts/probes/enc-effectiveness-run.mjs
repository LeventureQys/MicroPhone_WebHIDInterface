/**
 * ENC 效果实测 · 真机跑分器
 *
 * 前置：插上 M001（VID 0x0A67 / PID 0x0010）、关掉其它 MIC STUDIO 实例（HID 互斥）。
 *   node scripts/probes/enc-effectiveness-run.mjs
 *
 * 默认用打包产物解包后的 MicStudio.exe（D:\Temp\micstudio-pkg\win-unpacked），
 * 可用 ENC_APP_EXE 指定别的 exe；没有打包产物时退回 node_modules 里的 electron。
 *
 * 做三件事：切 native 通道 → 等自动连上并同步 → 注入 enc-effectiveness.js 跑完 8 组测量，
 * 结果写到 artifacts/enc/enc-effectiveness-<时间>.json，并打印一张对照表。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const repo = 'D:\\WorkShop\\MicroPhone_WebHIDInterface';
const packaged = 'D:\\Temp\\micstudio-pkg\\win-unpacked\\MicStudio.exe';
const fallback = path.join(repo, 'node_modules', 'electron', 'dist', 'electron.exe');
const usePackaged = process.env.ENC_APP_EXE || existsSync(packaged);
const exe = process.env.ENC_APP_EXE ?? (usePackaged ? packaged : fallback);
const args = [
  ...(process.env.ENC_APP_EXE || usePackaged ? [] : ['.']),
  '--no-sandbox',
  `--remote-debugging-port=${Number(process.env.ENC_CDP_PORT ?? 9394)}`,
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
];
const profile = 'D:\\Temp\\micstudio-enc-measure';
const outDir = path.join(repo, 'artifacts', 'enc');
const probeFile = process.env.ENC_PROBE ?? path.join(repo, 'scripts', 'probes', 'enc-effectiveness.js');
const port = Number(process.env.ENC_CDP_PORT ?? 9394);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

mkdirSync(outDir, { recursive: true });
rmSync(profile, { recursive: true, force: true });
mkdirSync(profile, { recursive: true });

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

  async evaluate(expression, timeoutMs = 60_000) {
    const result = await this.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true, userGesture: true },
      timeoutMs,
    );
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result?.value;
  }

  async shot(name) {
    const result = await this.send('Page.captureScreenshot', { format: 'png' }, 25_000);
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

function printTable(result) {
  const rows = result.blocks.map((block) => ({
    name: block.name,
    db: block.db,
    active: block.activeFraction,
    bands: block.bands,
  }));
  const header = ['组', '总电平 dB', '有声占比', '125Hz', '355Hz', '707Hz', '1.4k', '2.8k', '5.7k', '11k'];
  console.log(header.join(' | '));
  for (const row of rows) {
    console.log(
      [`${row.name}`, row.db, row.active, ...row.bands.slice(1).map((value) => value)].join(' | '),
    );
  }
}

async function main() {
  if (!existsSync(exe)) throw new Error(`app not found: ${exe}`);
  if (!existsSync(probeFile)) throw new Error(`probe not found: ${probeFile}`);
  const code = readFileSync(probeFile, 'utf8');

  const env = { ...process.env, MICSTUDIO_USER_DATA: profile };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = spawn(exe, args, { cwd: repo, env, stdio: 'ignore', windowsHide: false });
  let cdp = null;
  let result = null;
  try {
    const target = await findTarget();
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Page.bringToFront', {}, 5_000).catch(() => undefined);

    for (let i = 0; i < 100; i += 1) {
      if (await cdp.evaluate(`typeof window.__micstudioGo === 'function'`)) break;
      await wait(300);
    }

    // 真机通道 + 自动连接，reload 后生效（用标记位确认真的换了文档）
    await cdp.evaluate(`(() => {
      window.__encReloadMark = 1;
      localStorage.setItem('micstudio.channel', 'native');
      localStorage.setItem('micstudio.autoConnect', '1');
      location.reload();
      return true;
    })()`);
    await wait(1200);
    for (let i = 0; i < 100; i += 1) {
      const reloaded = await cdp
        .evaluate(`typeof window.__encReloadMark === 'undefined' && typeof window.__micstudioGo === 'function'`)
        .catch(() => false);
      if (reloaded) break;
      await wait(300);
    }
    await wait(800);
    const channelNow = await cdp.evaluate(
      `JSON.stringify({ stored: localStorage.getItem('micstudio.channel'),
        pill: Array.from(document.querySelectorAll('.state-text')).map((n) => n.textContent).join(' | ') })`,
    );
    console.log(`[enc] channel after reload: ${channelNow}`);

    const deadline = Date.now() + 90_000;
    let ready = false;
    let status = '';
    while (Date.now() < deadline) {
      status = await cdp.evaluate(
        `Array.from(document.querySelectorAll('.state-text')).map((node) => node.textContent).join(' | ')`,
      );
      // 门禁模式下 Mock 也会报「已同步」，所以必须看数据来源变成「已连接」
      ready = String(status).startsWith('已连接');
      if (ready) break;
      await wait(700);
    }
    console.log(`[enc] connected=${ready} state="${status}"`);
    if (!ready) {
      throw new Error(`设备没连上（顶栏：${status}）。看 <userData>\\startup.log 里的 [auto-connect] 日志；HID 写超时说明设备卡死，需要拔插一次`);
    }

    console.log('[enc] 开始测量（约 2 分钟：声学自检 + 8 组，每组稳定 1.5 s + 测 5 s）');
    const raw = await cdp.evaluate(code, 480_000);
    result = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const file = path.join(outDir, `enc-effectiveness-${stamp}.json`);
    writeFileSync(file, JSON.stringify(result, null, 2), 'utf8');
    console.log(`[enc] mic="${result.mic}" stimulus=${result.stimulus} coupling=${result.couplingDb ?? '-'}`);
    console.log(`[enc] enable="${result.enableStatus}" interlock="${result.interlock}" restore="${result.restoreStatus}"`);
    for (const check of result.checks) console.log(`[check] ${JSON.stringify(check)}`);
    printTable(result);
    if (result.errors.length > 0) console.log(`[enc] errors: ${result.errors.join(' | ')}`);
    console.log(`[enc] json: ${file}`);
    try {
      await cdp.shot(`enc-effectiveness-${stamp}.png`);
    } catch (error) {
      console.log(`[enc] screenshot skipped: ${error.message}`);
    }
  } finally {
    try {
      cdp?.ws?.close();
    } catch {
      // 已关闭
    }
    app.kill();
  }
  if (result?.errors?.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error('[enc] failed:', error.message);
  process.exitCode = 1;
});
