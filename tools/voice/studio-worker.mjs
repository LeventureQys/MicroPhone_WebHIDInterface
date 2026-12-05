import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { createExecutor } from './executor.mjs';
import { httpJson, sleep, startServer, stopServer, STUDENT_GGUF } from './eval/server.mjs';

const host = '127.0.0.1';
const root = process.cwd();
const logDir = path.join(root, 'artifacts', 'voice');
const abort = new AbortController();
const pending = new Map();
let nextId = 0;
let model;
let modelPort;
let executor;

function send(message) {
  if (process.connected) process.send(message, () => {});
}

process.on('message', ({ type, id, ok, state, error }) => {
  if (type !== 'reply') return;
  const request = pending.get(id);
  if (!request) return;
  pending.delete(id);
  if (ok) request.resolve(state);
  else if (error === 'E_STATE_CHANGED') request.reject(Object.assign(new Error('参数已被修改，请重说一次'), { code: error }));
  else request.reject(new Error(`E_SINK_UNAVAILABLE: ${error}`));
});

function stop() {
  abort.abort();
  for (const item of pending.values()) item.reject(new Error('E_SINK_UNAVAILABLE: 助手已关闭'));
  pending.clear();
}

process.on('disconnect', stop);
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

function request(operation) {
  abort.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    send({ type: 'request', id, operation: { v: 1, ...operation } });
  });
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
}

function onLines(stream, callback) {
  createInterface({ input: stream }).on('line', callback);
}

async function startModel() {
  const reservation = net.createServer();
  modelPort = await listen(reservation);
  await close(reservation);
  abort.signal.throwIfAborted();
  model = startServer({
    gguf: STUDENT_GGUF, port: modelPort, logDir, tag: 'studio-model',
  });
  let launchError;
  model.child.on('error', (error) => { launchError = error; });
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    abort.signal.throwIfAborted();
    if (launchError) throw launchError;
    if (model.child.exitCode !== null) break;
    const health = await httpJson({ port: modelPort, path: '/health', timeoutMs: 500 }).catch(() => null);
    if (health?.status === 200) return;
    await sleep(200);
  }
  throw new Error('Qwen 未能启动');
}

async function main() {
  const python = [process.env.MICSTUDIO_VOICE_PYTHON,
    path.join(root, 'runtime', 'python', 'python.exe'),
    path.join(root, 'tools', 'voice', '.venv', 'Scripts', 'python.exe')].find((item) => item && existsSync(item));
  if (!python) throw new Error('缺少语音 Python 环境。');
  await startModel();
  const token = randomBytes(32).toString('hex');
  ({ server: executor } = createExecutor({
    token, logDir, sinkInstance: {
      name: 'studio',
      readState: () => request({ op: 'read' }),
      write: ({ writes, bandWrites }, target, basis) => request({
        op: 'write', target, basis, writes: writes.map(({ param, value }) => ({ id: param, value })), bands: bandWrites,
      }),
    },
  }));
  const port = await listen(executor);
  abort.signal.throwIfAborted();
  const input = process.argv.slice(2);
  const [mode, value] = input;
  const args = mode === '--text' ? [mode, value, '--no-tts'] :
    mode === '--wav' ? ['--once', mode, value, '--no-tts'] : ['--loop'];
  const child = spawn(python, ['-E', '-s', '-B', '-u', 'tools/voice/pipeline.py', ...args,
    '--sink', 'studio', '--executor', `http://${host}:${port}`, '--llm', `http://${host}:${modelPort}`,
  ], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal: abort.signal,
    env: { ...process.env, MICSTUDIO_VOICE_UI: '1', MICSTUDIO_VOICE_EXECUTOR_TOKEN: token },
  });
  const pipelineLog = createWriteStream(path.join(logDir, 'studio-pipeline.log'));
  pipelineLog.on('error', (error) => console.error(error.message));
  onLines(child.stdout, (line) => {
    if (line.startsWith('VOICE_EVENT ')) {
      const { diagnostic, ...event } = JSON.parse(line.slice('VOICE_EVENT '.length));
      send(diagnostic ? { type: 'diagnostic', event: diagnostic } : { type: 'state', ...event });
    }
  });
  child.stderr.pipe(pipelineLog);
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
  } finally {
    pipelineLog.end();
  }
  if (code !== 0 || !mode) throw new Error(`语音进程已退出（${code ?? 'signal'}）`);
  send({ type: 'state', phase: 'waiting', level: 0 });
}

try {
  await main();
} catch (error) {
  if (!abort.signal.aborted) {
    console.error(error.message);
    send({ type: 'state', phase: 'error', level: 0 });
    process.exitCode = 1;
  }
} finally {
  stop();
  if (executor?.listening) await close(executor);
  if (model?.child.pid) await stopServer(model.child, modelPort);
  if (process.connected) process.disconnect();
}
