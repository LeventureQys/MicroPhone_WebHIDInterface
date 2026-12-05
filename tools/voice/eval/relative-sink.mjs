import { createInterface } from 'node:readline';
import { createExecutor } from '../executor.mjs';
import { createVDeviceSink } from '../sinks/vdevice.mjs';
import { delay, startVDevice } from '../../vdevice/run.mjs';

// 每次评测启动自己的 M001，无需占用用户调试中的虚拟设备。
const device = await startVDevice({ port: Number(process.argv[3]), controlPort: Number(process.argv[4]), stdio: 'ignore' });
const sink = createVDeviceSink({ url: device.controlUrl });
const { server } = createExecutor({ sinkInstance: sink, logDir: process.argv[2] });
try {
  for (let attempt = 0; ; attempt++) {
    try { await sink.readState(); break; }
    catch (error) { if (attempt >= 100) throw error; await delay(100); }
  }
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  console.log(server.address().port);
  for await (const line of createInterface({ input: process.stdin })) {
    const params = JSON.parse(line);
    await sink.write({ writes: Object.entries(params).map(([param, value]) => ({ param, value })) });
    console.log('ready');
  }
} finally {
  server.closeAllConnections();
  if (server.listening) server.close();
  device.cleanup();
}
