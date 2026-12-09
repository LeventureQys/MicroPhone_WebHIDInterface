// 先验证"听得见 DSP"：关/开噪声门，看麦克风采集电平是否跟着变
// 这一步不涉及 ENC；如果门全关时采集还是原样，说明我们采到的是 DSP 之后的信号（或反之），
// 后面的 ENC A/B 才有意义。
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const out = { errors: [], steps: [] };
  try {
    const first = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    const devices = await navigator.mediaDevices.enumerateDevices();
    first.getTracks().forEach((track) => track.stop());
    const mic = devices.find((d) => d.kind === 'audioinput' && /USB Audio Device|JYM001|M001/i.test(d.label));
    out.mic = mic?.label ?? null;
    if (!mic) throw new Error('未找到 M001 麦克风');
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: { exact: mic.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    const track = stream.getAudioTracks()[0];
    out.settings = track.getSettings();

    const ctx = new AudioContext();
    await ctx.resume();
    const source = ctx.createMediaStreamSource(new MediaStream([track]));
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0;
    source.connect(analyser);
    const timeBuf = new Float32Array(analyser.fftSize);
    const measure = async (ms) => {
      const started = performance.now();
      let sumSq = 0;
      let frames = 0;
      while (performance.now() - started < ms) {
        analyser.getFloatTimeDomainData(timeBuf);
        let s = 0;
        for (let i = 0; i < timeBuf.length; i += 1) s += timeBuf[i] * timeBuf[i];
        sumSq += s / timeBuf.length;
        frames += 1;
        await sleep(40);
      }
      return Math.round(10 * Math.log10(sumSq / Math.max(frames, 1) + 1e-20) * 10) / 10;
    };

    // 打开高级参数 → 输入与降噪，拿到噪声门阈值 / 使能
    window.__micstudioGo('advanced');
    await sleep(700);
    const input = document.querySelector('.advanced-section[data-section="input"]');
    const threshold = input?.querySelector('[data-param="noisegate.threshold_db"] input[type="number"]');
    const enable = input?.querySelector('[data-param="noisegate.Enable"] input[type="checkbox"]');
    if (!threshold) throw new Error('没有噪声门阈值控件');
    out.gateEnabled = enable?.checked ?? null;
    const setThreshold = async (value) => {
      threshold.value = String(value);
      threshold.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(1800);
      return threshold.value;
    };

    // 环境声基准
    out.ambient = await measure(2500);

    for (let round = 1; round <= 3; round += 1) {
      const open = await setThreshold(-91);
      const openDb = await measure(3000);
      const closed = await setThreshold(0);
      const closedDb = await measure(3000);
      out.steps.push({ round, open, openDb, closed, closedDb, delta: Math.round((closedDb - openDb) * 10) / 10 });
    }

    await setThreshold(-91);
    await sleep(500);
    out.restored = threshold.value;
    track.stop();
    await ctx.close();
  } catch (error) {
    out.errors.push(String(error && error.stack ? error.stack : error));
  }
  return JSON.stringify(out);
})()
