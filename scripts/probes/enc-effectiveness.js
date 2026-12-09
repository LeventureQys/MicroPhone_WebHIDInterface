// ENC 效果实测（真机 + 面板驱动）：环境降噪到底有没有改变 USB 录音信号。
//
// 由 enc-effectiveness-run.mjs 通过 CDP 注入执行，返回值就是测量结果 JSON。
// 流程：
//   1) 枚举端点 → 打开 M001 麦克风（关掉浏览器的 EC/NS/AGC）→ 用粉噪激励并做声学回路自检
//   2) 基准：ENC 关（0x2024=0 / 0x2025=0）→ 现有降噪：开 + 档位 14 → 再关（可逆性）
//   3) 高级参数 → ENC 调试 → 启用调试 → 逐组写参数（默认 / 强 / 弱 / 关调节 / 回默认），每组测 5 s
//   4) 还原 → 再测一组「还原后」，确认回到基准
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const round = (value) => Math.round(value * 10) / 10;
  const out = { startedAt: new Date().toISOString(), errors: [], checks: [], blocks: [], devices: {} };

  try {
    // 先要一次权限，enumerateDevices 才有 label
    await navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then((stream) => stream.getTracks().forEach((track) => track.stop()))
      .catch(() => undefined);
    const devices = await navigator.mediaDevices.enumerateDevices();
    out.devices.inputs = devices.filter((d) => d.kind === 'audioinput').map((d) => d.label);
    out.devices.outputs = devices.filter((d) => d.kind === 'audiooutput').map((d) => d.label);

    // 「Default - / Communications - 」是别名，setSinkId 不认，也会让采集选错端点
    const isAlias = (label) => /^Default - |^Communications - /i.test(label);
    const mic =
      devices.find(
        (d) => d.kind === 'audioinput' && /USB Audio Device|M001|JYM001/i.test(d.label) && !isAlias(d.label),
      ) ??
      devices.find((d) => d.kind === 'audioinput' && /USB Audio Device|M001|JYM001/i.test(d.label)) ??
      null;
    if (!mic) throw new Error(`没找到 M001 麦克风端点：${out.devices.inputs.join(' / ')}`);
    out.mic = mic.label;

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
    out.trackSettings = track.getSettings();

    const ctx = new AudioContext();
    await ctx.resume();

    const source = ctx.createMediaStreamSource(new MediaStream([track]));
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0;
    source.connect(analyser);

    // 粉噪激励（与 enc-audio-ab.js 同一组滤波系数）
    const buffer = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const noise = buffer.getChannelData(0);
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let b5 = 0;
    let b6 = 0;
    for (let i = 0; i < noise.length; i += 1) {
      const white = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.969 * b2 + white * 0.153852;
      b3 = 0.8665 * b3 + white * 0.3104856;
      b4 = 0.55 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.016898;
      noise[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.05;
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
      let framesAbove = 0;
      const bands = new Array(ranges.length).fill(0);
      while (performance.now() - started < ms) {
        analyser.getFloatTimeDomainData(timeBuf);
        let sum = 0;
        for (let i = 0; i < timeBuf.length; i += 1) sum += timeBuf[i] * timeBuf[i];
        const rms = Math.sqrt(sum / timeBuf.length);
        if (rms > 1e-4) framesAbove += 1;
        sumSq += rms * rms;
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
      return {
        db: round(10 * Math.log10(sumSq / Math.max(frames, 1) + 1e-20)),
        bands: bands.map((value) => round(10 * Math.log10(value / Math.max(frames, 1) + 1e-20))),
        frames,
        activeFraction: Math.round((framesAbove / Math.max(frames, 1)) * 100) / 100,
      };
    };

    // 先确认麦克风不是全 0：设备卡死时（HID 写入超时）USB 音频只会送零，
    // 这时候测出来的任何差值都是假的，直接报错比跑完 8 组更诚实
    const silence = await measure(1000);
    out.checks.push({ step: '麦克风自检', ...silence });
    if (silence.db <= -180) {
      throw new Error('麦克风端点是全 0（设备可能卡死或静音），先拔插一次 M001 再测');
    }

    // ---- 声学激励：优先系统扬声器（M001 自己的耳机口听不到），逐个试到有明显耦合
    const outputs = devices.filter(
      (d) => d.kind === 'audiooutput' && !isAlias(d.label) && !/USB Audio Device|0a67/i.test(d.label),
    );
    const preferred = [
      ...outputs.filter((d) => /扬声器|Speakers|Realtek/i.test(d.label)),
      ...outputs.filter((d) => !/扬声器|Speakers|Realtek|NVIDIA|HDMI|G4Q/i.test(d.label)),
      ...outputs.filter((d) => /NVIDIA|HDMI|G4Q/i.test(d.label)),
    ];
    gain.gain.value = 0;
    await sleep(500);
    const quiet = await measure(1500);
    out.checks.push({ step: '环境底噪（未放噪声）', ...quiet });

    let stimulus = null;
    for (const candidate of preferred) {
      try {
        await ctx.setSinkId(candidate.deviceId);
        out.sink = candidate.label;
      } catch (error) {
        out.checks.push({ step: `切到 ${candidate.label} 失败`, error: String(error) });
        continue;
      }
      gain.gain.value = 0.25;
      await sleep(900);
      const loud = await measure(1500);
      const delta = round(loud.db - quiet.db);
      out.checks.push({ step: `激励自检 ${candidate.label}`, deltaDb: delta, ...loud });
      if (delta >= 6) {
        stimulus = candidate;
        break;
      }
    }
    if (!stimulus) {
      gain.gain.value = 0;
      out.checks.push({ step: '没有端点能把噪声送进 M001 麦克风，按环境底噪继续（激励关）' });
    }
    out.stimulus = stimulus ? stimulus.label : null;
    const setNoise = (on) => {
      gain.gain.value = on && stimulus ? 0.25 : 0;
    };

    // ---- 面板外的基准（主界面控件）
    // 只动开关、不动 0x2025 档位：固件写 0x2025=0 会连带改写三项 ENC，
    // 而面板的基线是在「启用调试」那一刻采的，档位一动基线就失真。
    const host = () => document.querySelector('.console-host');
    const encSwitch = () => host()?.querySelector('[data-param="enc.OnOff"] input');
    const consoleState = () => ({
      switchOn: Boolean(encSwitch()?.checked),
      level: host()?.querySelector('[data-param="enc.Level"] input[type="range"]')?.value ?? null,
    });
    const setConsole = async (on) => {
      const toggle = encSwitch();
      if (!toggle) throw new Error('主界面没有降噪开关');
      if (toggle.checked !== on) toggle.click();
      await sleep(2400);
    };

    const block = async (name, note) => {
      await sleep(1500);
      const measured = await measure(5000);
      out.blocks.push({ name, note, console: consoleState(), ...measured });
      return measured;
    };

    out.consoleBefore = consoleState();
    await setConsole(false);
    await block('ENC 关（基准）', '0x2024=0，档位与三项不动，噪声门开');
    await setConsole(true);
    await block('ENC 开（现状）', '0x2024=1，恢复调试前状态');

    // ---- 面板：逐组写参数
    window.__micstudioGo('advanced');
    await sleep(900);
    const section = document.querySelector('.advanced-section[data-section="enc-debug"]');
    if (!section) throw new Error('没有 ENC 调试分区');
    const card = section.querySelector('.enc-debug-card');
    const statusText = () => {
      const list = Array.from(card.querySelectorAll('[role="status"]')).filter((node) => !node.hidden);
      return list.length > 0 ? list[list.length - 1].textContent ?? '' : '';
    };
    const click = (label) => {
      const button = Array.from(section.querySelectorAll('button')).find((node) => node.textContent === label);
      if (!button || button.hidden || button.disabled) return false;
      button.click();
      return true;
    };
    const waitStatus = async (pattern, ms = 15000) => {
      const started = performance.now();
      while (performance.now() - started < ms) {
        if (pattern.test(statusText())) return statusText();
        await sleep(120);
      }
      return statusText();
    };
    const setFields = (values) => {
      if (values.useAdj !== undefined) card.querySelector('[data-register="ENC_use_adj"] input').checked = values.useAdj;
      if (values.overSub !== undefined) {
        card.querySelector('[data-register="ENC_over_sub"]').value = String(values.overSub);
      }
      if (values.minGain !== undefined) {
        card.querySelector('[data-register="ENC_min_gain"]').value = String(values.minGain);
      }
    };

    const enabled = click('启用调试');
    out.enableStatus = enabled ? await waitStatus(/已保存调试前的设置|失败/) : '按钮不可点';
    if (!enabled) throw new Error('启用调试点不动');
    await sleep(1200);
    out.interlock = statusText();

    const applyEnc = async (name, values) => {
      setFields(values);
      const clicked = click('写入参数');
      const status = clicked ? await waitStatus(/已写入 ENC 参数并核对回读值|失败/) : '按钮不可点';
      out.blocks.push({ name, note: status, console: null, raw: {
        useAdj: values.useAdj,
        overSub: Math.round(values.overSub * 1000),
        minGain: Math.round(values.minGain * 1000),
      } });
      const index = out.blocks.length - 1;
      const measured = await (async () => {
        await sleep(1500);
        return measure(5000);
      })();
      Object.assign(out.blocks[index], measured, { note: status });
      return measured;
    };

    await applyEnc('面板·默认 1 / 1.000 / 0.250', { useAdj: true, overSub: 1, minGain: 0.25 });
    await applyEnc('面板·强抑制 1 / 5.000 / 0.001', { useAdj: true, overSub: 5, minGain: 0.001 });
    await applyEnc('面板·弱抑制 1 / 0.001 / 5.000', { useAdj: true, overSub: 0.001, minGain: 5 });
    await applyEnc('面板·关调节（use_adj=0）', { useAdj: false, overSub: 1, minGain: 0.25 });
    await applyEnc('面板·回默认（复测）', { useAdj: true, overSub: 1, minGain: 0.25 });

    const restored = click('还原');
    out.restoreStatus = restored ? await waitStatus(/已还原调试前的|失败/) : '按钮不可点';
    await sleep(1500);
    window.__micstudioGo('close');
    await sleep(600);
    await block('还原后', '确认三项与开关都回到调试前');

    out.consoleAfter = consoleState();
    setNoise(false);
    player.stop();
    track.stop();
    await ctx.close();
  } catch (error) {
    out.errors.push(String(error && error.stack ? error.stack : error));
  }
  out.endedAt = new Date().toISOString();
  return JSON.stringify(out);
})()
