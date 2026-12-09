// ENC 参数 A/B（面板驱动，含声学回路自检与可逆性）
// 1) 先交替开关噪声播放，确认麦克风确实听得到放出来的声音
// 2) 启用 ENC 调试 → 逐个写参数 → 每档稳定 8 s 后测 4 s
// 3) 写完再写回默认，检查电平是否回来
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const out = { errors: [], checks: [], measurements: [] };
  try {
    const first = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    const devices = await navigator.mediaDevices.enumerateDevices();
    first.getTracks().forEach((track) => track.stop());
    const mic = devices.find((d) => d.kind === 'audioinput' && /USB Audio Device|JYM001|M001/i.test(d.label));
    const headphone = devices.find((d) => d.kind === 'audiooutput' && /USB Audio Device|0a67:0010/i.test(d.label) && !/^Communications -/.test(d.label) && !/^Default -/.test(d.label))
      ?? devices.find((d) => d.kind === 'audiooutput' && /USB Audio Device|0a67:0010/i.test(d.label));
    if (!mic || !headphone) throw new Error('未找到 M001 麦克风/耳机口');
    out.mic = mic.label;
    out.output = headphone.label;

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: { exact: mic.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    const track = stream.getAudioTracks()[0];
    out.settings = track.getSettings();

    const ctx = new AudioContext();
    await ctx.resume();
    await ctx.setSinkId(headphone.deviceId);
    out.sink = 'ok';

    const source = ctx.createMediaStreamSource(new MediaStream([track]));
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0;
    source.connect(analyser);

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
      data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.05;
      b6 = white * 0.115926;
    }
    const player = ctx.createBufferSource();
    player.buffer = buffer;
    player.loop = true;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    player.connect(gain).connect(ctx.destination);
    player.start();

    const edges = [20, 100, 250, 500, 1000, 2000, 4000, 8000, 16000];
    const binCount = analyser.frequencyBinCount;
    const binHz = ctx.sampleRate / 2 / binCount;
    const ranges = edges.map((low, index) => {
      const high = edges[index + 1] ?? ctx.sampleRate / 2;
      return [Math.max(1, Math.ceil(low / binHz)), Math.min(binCount, Math.floor(high / binHz))];
    });
    const timeBuf = new Float32Array(analyser.fftSize);
    const freqBuf = new Float32Array(binCount);

    const measure = async (ms) => {
      const started = performance.now();
      let sumSq = 0;
      let frames = 0;
      const bands = new Array(ranges.length).fill(0);
      while (performance.now() - started < ms) {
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
      const round = (value) => Math.round(value * 10) / 10;
      return {
        db: round(10 * Math.log10(sumSq / Math.max(frames, 1) + 1e-20)),
        bands: bands.map((sum) => round(10 * Math.log10(sum / Math.max(frames, 1) + 1e-20))),
        frames,
      };
    };

    // --- 声学回路自检：噪声开 / 关各 3 s，交替两轮
    for (const on of [true, false, true, false]) {
      gain.gain.value = on ? 0.3 : 0;
      await sleep(500);
      const value = await measure(1800);
      out.checks.push({ noise: on ? 'on' : 'off', ...value });
    }

    // --- 打开 ENC 调试面板
    window.__micstudioGo('advanced');
    await sleep(700);
    const section = document.querySelector('.advanced-section[data-section="enc-debug"]');
    if (!section) throw new Error('没有 ENC 调试分区');
    const card = section.querySelector('.enc-debug-card');
    const status = () => {
      const list = Array.from(card.querySelectorAll('[role="status"]')).filter((node) => !node.hidden);
      return list.length > 0 ? list[list.length - 1].textContent ?? '' : '';
    };
    const click = (label) => {
      const button = Array.from(section.querySelectorAll('button')).find((node) => node.textContent === label);
      if (!button || button.hidden || button.disabled) return false;
      button.click();
      return true;
    };
    const fields = (values) => {
      if (values.useAdj !== undefined) card.querySelector('[data-register="ENC_use_adj"] input').checked = values.useAdj;
      if (values.overSub !== undefined) card.querySelector('[data-register="ENC_over_sub"]').value = String(values.overSub);
      if (values.minGain !== undefined) card.querySelector('[data-register="ENC_min_gain"]').value = String(values.minGain);
    };
    const waitStatus = async (ms = 6000) => {
      const started = performance.now();
      while (performance.now() - started < ms) {
        if (/已写入 ENC 参数并核对回读值|失败/.test(status())) return status();
        await sleep(120);
      }
      return status();
    };
    const apply = async (name, values) => {
      fields(values);
      const clicked = click('写入参数');
      const result = clicked ? await waitStatus() : '按钮不可点';
      gain.gain.value = 0.2;
      await sleep(8000); // 等算法稳定
      const measured = await measure(4000);
      out.measurements.push({ name, values, status: result, ...measured });
      return measured;
    };

    gain.gain.value = 0.2;
    await sleep(2000);
    out.measurements.push({ name: '写入前（设备当前值）', values: null, status: '-', ...(await measure(3000)) });

    out.enableStatus = click('启用调试') ? await waitStatus() : '按钮不可点';
    await sleep(1500);

    await apply('默认 1 / 1.000 / 0.250', { useAdj: true, overSub: 1, minGain: 0.25 });
    await apply('强抑制：1 / 5.000 / 0.001', { useAdj: true, overSub: 5, minGain: 0.001 });
    await apply('回到默认：1 / 1.000 / 0.250', { useAdj: true, overSub: 1, minGain: 0.25 });
    await apply('关调节：0 / 1.000 / 0.250', { useAdj: false, overSub: 1, minGain: 0.25 });
    await apply('弱抑制：1 / 0.001 / 5.000', { useAdj: true, overSub: 0.001, minGain: 5 });
    await apply('再回默认：1 / 1.000 / 0.250', { useAdj: true, overSub: 1, minGain: 0.25 });

    out.restoreClicked = click('还原');
    out.restoreStatus = out.restoreClicked ? await waitStatus() : '按钮不可点';
    await sleep(1500);
    const after = await measure(3000);
    out.measurements.push({ name: '还原后', values: null, status: out.restoreStatus, ...after });

    player.stop();
    track.stop();
    await ctx.close();
  } catch (error) {
    out.errors.push(String(error && error.stack ? error.stack : error));
  }
  return JSON.stringify(out);
})()
