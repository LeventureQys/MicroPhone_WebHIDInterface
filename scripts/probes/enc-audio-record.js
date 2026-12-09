// ENC 参数 A/B：把粉红噪声放到 M001 耳机口，用 M001 麦克风录音并记录电平时序
// 与 enc-audio-sweep.py 同时跑；两边都用绝对时间戳，事后按时间片对齐。
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const result = { errors: [], samples: [], bands: [20, 100, 250, 500, 1000, 2000, 4000, 8000, 16000] };
  const startedAt = Date.now();
  try {
    const first = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    const devices = await navigator.mediaDevices.enumerateDevices();
    first.getTracks().forEach((track) => track.stop());
    const mic = devices.find((d) => d.kind === 'audioinput' && /USB Audio Device|JYM001|M001/i.test(d.label));
    const outputs = devices.filter((d) => d.kind === 'audiooutput');
    const headphone = outputs.find((d) => /USB Audio Device|0a67:0010/i.test(d.label) && !/^Communications -/.test(d.label) && !/^Default -/.test(d.label))
      ?? outputs.find((d) => /USB Audio Device|0a67:0010/i.test(d.label));
    result.mic = mic?.label ?? null;
    result.output = headphone?.label ?? null;
    if (!mic || !headphone) throw new Error('未找到 M001 麦克风或耳机口');

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: { exact: mic.deviceId },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
    });
    const track = stream.getAudioTracks()[0];
    result.trackSettings = track.getSettings();

    const ctx = new AudioContext();
    await ctx.resume();
    result.sampleRate = ctx.sampleRate;
    try {
      await ctx.setSinkId(headphone.deviceId);
      result.sink = 'ok';
    } catch (error) {
      result.sink = String(error);
    }

    const source = ctx.createMediaStreamSource(new MediaStream([track]));
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0;
    source.connect(analyser);

    // 粉红噪声（Paul Kellet 近似）
    const buffer = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < data.length; i += 1) {
      const white = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.969 * b2 + white * 0.153852;
      b3 = 0.8665 * b3 + white * 0.3104856;
      b4 = 0.55 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.016898;
      data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.04;
      b6 = white * 0.115926;
    }
    const player = ctx.createBufferSource();
    player.buffer = buffer;
    player.loop = true;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    player.connect(gain).connect(ctx.destination);
    player.start();

    const binCount = analyser.frequencyBinCount;
    const binHz = ctx.sampleRate / 2 / binCount;
    const bandRanges = result.bands.map((low, index) => {
      const high = result.bands[index + 1] ?? ctx.sampleRate / 2;
      return [Math.max(1, Math.ceil(low / binHz)), Math.min(binCount, Math.floor(high / binHz))];
    });

    const timeBuf = new Float32Array(analyser.fftSize);
    const freqBuf = new Float32Array(binCount);
    let bucket = { start: Date.now(), sumSq: 0, frames: 0, bands: new Array(bandRanges.length).fill(0), bandFrames: 0 };

    const flush = () => {
      if (bucket.frames === 0) return;
      const row = {
        t: Math.round((bucket.start + Date.now()) / 2),
        db: Math.round(10 * Math.log10(bucket.sumSq / bucket.frames + 1e-20) * 10) / 10,
        bands: bucket.bands.map((sum) => Math.round(10 * Math.log10(sum / Math.max(bucket.bandFrames, 1) + 1e-20) * 10) / 10),
      };
      result.samples.push(row);
      bucket = { start: Date.now(), sumSq: 0, frames: 0, bands: new Array(bandRanges.length).fill(0), bandFrames: 0 };
    };

    // 前 3 s 静音基准，然后持续放噪声，总共录 65 s
    const noiseOnAt = startedAt + 3000;
    const endAt = startedAt + 65000;
    while (Date.now() < endAt) {
      if (Date.now() >= noiseOnAt && gain.gain.value === 0) gain.gain.value = 0.2;
      analyser.getFloatTimeDomainData(timeBuf);
      let sum = 0;
      for (let i = 0; i < timeBuf.length; i += 1) sum += timeBuf[i] * timeBuf[i];
      bucket.sumSq += sum / timeBuf.length;
      bucket.frames += 1;
      analyser.getFloatFrequencyData(freqBuf);
      for (let band = 0; band < bandRanges.length; band += 1) {
        const [from, to] = bandRanges[band];
        let power = 0;
        for (let k = from; k < to; k += 1) power += Math.pow(10, freqBuf[k] / 10);
        bucket.bands[band] += to > from ? power / (to - from) : 0;
      }
      bucket.bandFrames += 1;
      if (Date.now() - bucket.start >= 500) flush();
      await sleep(40);
    }
    flush();
    player.stop();
    track.stop();
    await ctx.close();
  } catch (error) {
    result.errors.push(String(error && error.stack ? error.stack : error));
  }
  result.startedAt = startedAt;
  result.endedAt = Date.now();
  result.sampleCount = result.samples.length;
  return JSON.stringify(result);
})()
