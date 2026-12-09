// 纯环境声录音（不放任何测试音）：每 0.5 s 记录一次电平/频段，供参数 A/B 对齐
// 与 enc-ambient-sweep.py 同时跑。
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const out = { errors: [], samples: [], bands: [20, 100, 250, 500, 1000, 2000, 4000, 8000, 16000] };
  // 与 enc-ambient-sweep.py 的总时长对齐（lead 8 + 26 段 × 5 s ≈ 138 s）
  const durationMs = 155000;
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
    const edges = out.bands;
    const binCount = analyser.frequencyBinCount;
    const binHz = ctx.sampleRate / 2 / binCount;
    const ranges = edges.map((low, index) => {
      const high = edges[index + 1] ?? ctx.sampleRate / 2;
      return [Math.max(1, Math.ceil(low / binHz)), Math.min(binCount, Math.floor(high / binHz))];
    });
    const timeBuf = new Float32Array(analyser.fftSize);
    const freqBuf = new Float32Array(binCount);
    const round = (value) => Math.round(value * 10) / 10;

    const startedAt = Date.now();
    let bucket = { start: startedAt, sumSq: 0, frames: 0, bands: new Array(ranges.length).fill(0) };
    const flush = () => {
      if (bucket.frames === 0) return;
      out.samples.push({
        t: Math.round((bucket.start + Date.now()) / 2),
        db: round(10 * Math.log10(bucket.sumSq / bucket.frames + 1e-20)),
        bands: bucket.bands.map((sum) => round(10 * Math.log10(sum / bucket.frames + 1e-20))),
      });
      bucket = { start: Date.now(), sumSq: 0, frames: 0, bands: new Array(ranges.length).fill(0) };
    };

    while (Date.now() - startedAt < durationMs) {
      analyser.getFloatTimeDomainData(timeBuf);
      let s = 0;
      for (let i = 0; i < timeBuf.length; i += 1) s += timeBuf[i] * timeBuf[i];
      bucket.sumSq += s / timeBuf.length;
      bucket.frames += 1;
      analyser.getFloatFrequencyData(freqBuf);
      for (let b = 0; b < ranges.length; b += 1) {
        const [from, to] = ranges[b];
        let power = 0;
        for (let k = from; k < to; k += 1) power += Math.pow(10, freqBuf[k] / 10);
        bucket.bands[b] += to > from ? power / (to - from) : 0;
      }
      if (Date.now() - bucket.start >= 500) flush();
      await sleep(40);
    }
    flush();
    out.startedAt = startedAt;
    out.endedAt = Date.now();
    track.stop();
    await ctx.close();
  } catch (error) {
    out.errors.push(String(error && error.stack ? error.stack : error));
  }
  return JSON.stringify(out);
})()
