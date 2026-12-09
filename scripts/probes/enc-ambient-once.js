// 单次环境声测量：不做任何参数写入，只录 8 s，返回 dB 与频段
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const out = { errors: [] };
  const round = (value) => Math.round(value * 10) / 10;
  try {
    const first = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    const devices = await navigator.mediaDevices.enumerateDevices();
    first.getTracks().forEach((track) => track.stop());
    const mic = devices.find((d) => d.kind === 'audioinput' && /USB Audio Device|JYM001|M001/i.test(d.label));
    if (!mic) throw new Error('未找到 M001 麦克风');
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: { exact: mic.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    const track = stream.getAudioTracks()[0];
    out.mic = mic.label;
    out.settings = track.getSettings();
    const ctx = new AudioContext();
    await ctx.resume();
    const source = ctx.createMediaStreamSource(new MediaStream([track]));
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0;
    source.connect(analyser);
    const edges = [20, 100, 250, 500, 1000, 2000, 4000, 8000, 16000];
    const binCount = analyser.frequencyBinCount;
    const binHz = ctx.sampleRate / 2 / binCount;
    const ranges = edges.map((low, index) => {
      const high = edges[index + 1] ?? ctx.sampleRate / 2;
      return [Math.max(1, Math.ceil(low / binHz)), Math.min(binCount, Math.floor(high / binHz))];
    });
    const timeBuf = new Float32Array(analyser.fftSize);
    const freqBuf = new Float32Array(binCount);
    await sleep(1500);
    const started = performance.now();
    let sumSq = 0;
    let frames = 0;
    const bands = new Array(ranges.length).fill(0);
    while (performance.now() - started < 8000) {
      analyser.getFloatTimeDomainData(timeBuf);
      let s = 0;
      for (let i = 0; i < timeBuf.length; i += 1) s += timeBuf[i] * timeBuf[i];
      sumSq += s / timeBuf.length;
      frames += 1;
      analyser.getFloatFrequencyData(freqBuf);
      for (let b = 0; b < ranges.length; b += 1) {
        const [from, to] = ranges[b];
        let power = 0;
        for (let k = from; k < to; k += 1) power += Math.pow(10, freqBuf[k] / 10);
        bands[b] += to > from ? power / (to - from) : 0;
      }
      await sleep(40);
    }
    out.db = round(10 * Math.log10(sumSq / Math.max(frames, 1) + 1e-20));
    out.bands = bands.map((sum) => round(10 * Math.log10(sum / Math.max(frames, 1) + 1e-20)));
    track.stop();
    await ctx.close();
  } catch (error) {
    out.errors.push(String(error && error.stack ? error.stack : error));
  }
  return JSON.stringify(out);
})()
