// ENC 声学回路自检：M001 麦克风能不能听到电脑扬声器放的噪声（为参数 A/B 做准备）
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const result = { steps: [], errors: [] };
  try {
    const first = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    const devices = await navigator.mediaDevices.enumerateDevices();
    first.getTracks().forEach((track) => track.stop());
    const micDevice = devices.find((d) => d.kind === 'audioinput' && /USB Audio Device|JYM001|M001/i.test(d.label));
    const outputs = devices.filter((d) => d.kind === 'audiooutput');
    result.mic = micDevice ? micDevice.label : null;
    result.outputs = outputs.map((d) => d.label);
    if (!micDevice) throw new Error('未找到 M001 麦克风');

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: { exact: micDevice.deviceId },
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
    const source = ctx.createMediaStreamSource(new MediaStream([track]));
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0;
    source.connect(analyser);
    result.sampleRate = ctx.sampleRate;

    // 粉红噪声缓冲（简单 IIR 加权白噪声）
    const seconds = 2;
    const buffer = ctx.createBuffer(1, ctx.sampleRate * seconds, ctx.sampleRate);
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
      data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.05;
      b6 = white * 0.115926;
    }
    const player = ctx.createBufferSource();
    player.buffer = buffer;
    player.loop = true;
    const gain = ctx.createGain();
    gain.gain.value = 0.35;
    player.connect(gain).connect(ctx.destination);
    player.start();

    const rms = async (ms) => {
      const buf = new Float32Array(analyser.fftSize);
      let sum = 0;
      let frames = 0;
      const deadline = performance.now() + ms;
      while (performance.now() < deadline) {
        analyser.getFloatTimeDomainData(buf);
        let s = 0;
        for (let i = 0; i < buf.length; i += 1) s += buf[i] * buf[i];
        sum += s / buf.length;
        frames += 1;
        await sleep(40);
      }
      return Math.round(10 * Math.log10(sum / Math.max(frames, 1) + 1e-20) * 10) / 10;
    };

    gain.gain.value = 0;
    await sleep(400);
    result.silenceDb = await rms(900);

    const trySink = async (sinkId, label) => {
      try {
        if (sinkId) await ctx.setSinkId(sinkId);
        gain.gain.value = 0.35;
        await sleep(300);
        const level = await rms(900);
        return { label, sink: sinkId ? 'set' : 'default', level, error: null };
      } catch (error) {
        return { label, sink: sinkId ? 'set' : 'default', level: null, error: String(error) };
      } finally {
        gain.gain.value = 0;
      }
    };

    result.steps.push(await trySink(null, '默认输出'));
    for (const output of outputs) {
      result.steps.push(await trySink(output.deviceId, output.label));
      await sleep(200);
    }

    player.stop();
    track.stop();
    await ctx.close();
  } catch (error) {
    result.errors.push(String(error && error.stack ? error.stack : error));
  }
  return JSON.stringify(result);
})()
