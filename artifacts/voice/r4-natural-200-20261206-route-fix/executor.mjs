import {createServer} from 'node:http';
import {createExecutor} from '../../../tools/voice/executor.mjs';
import {createDrySink} from '../../../tools/voice/sinks/dry.mjs';

const raw = createDrySink();
let writes = [];
const sink = {...raw, async write(cmd) {
  writes.push(...(cmd.writes ?? []).map(w => w.param),
    ...(cmd.bandWrites ?? []).map(w => `eq.band${w.band}.${w.field}`));
  return raw.write(cmd);
}};
const {server} = createExecutor({sink: 'dry', sinkInstance: sink, logDir: process.argv[2]});
const fixture = createServer(async (req,res) => {
  try {
    if (req.method === 'POST') {
      const buffers = [];
      for await(const block of req) buffers.push(block);
      const state = JSON.parse(Buffer.concat(buffers));
      raw.reset();
      await raw.write({writes:Object.entries(state).map(([param,value])=>({param,value}))});
      writes = [];
    }
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({state:(await raw.readState()).params,writes}));
  } catch(e) {
    res.statusCode=500;
    res.end(JSON.stringify({error:String(e)}));
  }
});
for(const s of [server,fixture]) await new Promise(resolve=>s.listen(0,'127.0.0.1',resolve));
console.log(JSON.stringify({app:server.address().port,fixture:fixture.address().port}));
