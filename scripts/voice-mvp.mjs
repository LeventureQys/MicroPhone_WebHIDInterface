import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createExecutor } from '../tools/voice/executor.mjs';
import { ensureServer, sleep, stopServer, STUDENT_GGUF } from '../tools/voice/eval/server.mjs';
import { startVDevice } from '../tools/vdevice/run.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const host = '127.0.0.1';
const python = path.join(root, 'runtime', 'python', 'python.exe');
const logDir = path.join(root, 'artifacts', 'voice');
const sample = path.join(root, 'demo', 'sample.wav');

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function choosePorts() {
  const reservations = [net.createServer(), net.createServer(), net.createServer()];
  try {
    return await Promise.all(reservations.map((server) => listen(server)));
  } finally {
    await Promise.all(reservations.map(close));
  }
}

async function waitForRegisters(device, signal) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (device.sidecar.exitCode !== null) break;
    try {
      const response = await fetch(`${device.controlUrl}/control/registers`, { signal: AbortSignal.timeout(500) });
      if (response.ok && (await response.json()).ok) return;
    } catch {
      // 控制面可能还在等待桥接握手。
    }
    await sleep(150);
  }
  throw new Error('虚拟 M001 控制面未就绪');
}

function runPipeline(args, { executorPort, modelPort, options, signal }) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(python, [
      '-E', '-s', '-B', '-u', 'tools/voice/pipeline.py', '--sink', 'vdevice',
      '--executor', `http://${host}:${executorPort}`, '--llm', `http://${host}:${modelPort}`,
      ...(options['no-tts'] ? ['--no-tts'] : []),
      ...args,
    ], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, signal });
    child.stdout.pipe(process.stdout, { end: false });
    child.stderr.pipe(process.stderr, { end: false });
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
}

async function main() {
  const { values: options } = parseArgs({ options: {
    text: { type: 'string' }, loop: { type: 'boolean' }, sample: { type: 'boolean' },
    device: { type: 'string' }, 'no-tts': { type: 'boolean' },
  } });
  const modes = [options.text !== undefined, options.loop, options.sample].filter(Boolean);
  if (modes.length > 1) throw new Error('请选择一种试用方式');
  if (!existsSync(python)) throw new Error('缺少内置 Python，请完整解压 ZIP 后运行');

  process.chdir(root);
  delete process.env.PYTHONHOME;
  process.env.PYTHONNOUSERSITE = '1';
  process.env.PYTHONDONTWRITEBYTECODE = '1';
  const abort = new AbortController();
  const { signal } = abort;
  const stop = () => abort.abort();
  const input = modes.length ? null : createInterface({ input: process.stdin, output: process.stdout });
  input?.on('SIGINT', stop);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  let model;
  let device;
  let executor;
  let modelPort;
  try {
    let mode = options.text !== undefined ? 'text' : options.loop ? 'loop' : options.sample ? 'sample' : '';
    if (input) {
      console.log('\nMIC STUDIO · 小唐语音调音 MVP\n');
      console.log('1  输入文字\n2  用麦克风试用\n3  回放内置语音样例\n');
      const choice = (await input.question('请选择 [1]：', { signal })).trim();
      mode = ['', '1'].includes(choice) ? 'text' : choice === '2' ? 'loop' : choice === '3' ? 'sample' : '';
      if (!mode) throw new Error('请输入 1、2 或 3');
    }
    console.log('正在加载离线模型与虚拟 M001…');
    const [bridgePort, controlPort, llmPort] = await choosePorts();
    modelPort = llmPort;
    model = await ensureServer({ gguf: STUDENT_GGUF, port: modelPort, logDir, tag: 'mvp-model' });
    signal.throwIfAborted();
    device = await startVDevice({ python, port: bridgePort, controlPort, stdio: 'ignore' });
    await waitForRegisters(device, signal);
    ({ server: executor } = createExecutor({ sink: 'vdevice', url: device.controlUrl }));
    const executorPort = await listen(executor);
    const context = { executorPort, modelPort, options, signal };
    console.log('已就绪。调音动作在虚拟 M001 上执行并回读。\n');

    if (mode === 'loop') {
      input?.close();
      console.log('看到 LISTEN 后，请说「小唐小唐」，听到提示音后说「声音调明亮一点」。按 Ctrl+C 结束。');
      return await runPipeline(['--loop', ...(options.device ? ['--device', options.device] : [])], context);
    }
    if (mode === 'sample') {
      input?.close();
      return await runPipeline(['--once', '--wav', sample], context);
    }
    if (!input) return await runPipeline(['--text', options.text], context);

    console.log('示例：声音调性感一点 / 调明亮一点 / 先不执行，我只想问人声为什么会有齿音 / 撤销');
    for (;;) {
      const text = (await input.question('\n输入指令（回车退出）：', { signal })).trim();
      if (!text) return 0;
      await runPipeline(['--text', text], context);
    }
  } catch (error) {
    if (signal.aborted) return 130;
    throw error;
  } finally {
    input?.close();
    if (executor?.listening) await close(executor);
    device?.cleanup();
    if (model?.child) await stopServer(model.child, modelPort);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`[MIC STUDIO] ${error.message}`);
  process.exitCode = 1;
}
