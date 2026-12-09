// ENC 对环境降噪是否有效：全部走上位机自己的写入通道（不用裸 HID），配对 A/B 测量环境声
// 1) 门控对照（证明采集反映 DSP）
// 2) 旧降噪开关（0x2024） 3) 档位 1 vs 3（固件预设自带三项） 4) 三项默认 vs 强抑制 5) use_adj
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const out = { errors: [], segments: [], pairs: [] };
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
      return {
        db: round(10 * Math.log10(sumSq / Math.max(frames, 1) + 1e-20)),
        bands: bands.map((sum) => round(10 * Math.log10(sum / Math.max(frames, 1) + 1e-20))),
      };
    };
    const record = async (name, waitMs = 1200, measureMs = 4000) => {
      await sleep(waitMs);
      const value = await measure(measureMs);
      out.segments.push({ name, ...value });
      return value;
    };

    // ---- 控件定位 ----
    window.__micstudioGo('advanced');
    await sleep(700);
    const inputSection = document.querySelector('.advanced-section[data-section="input"]');
    const gateThreshold = inputSection?.querySelector('[data-param="noisegate.threshold_db"] input[type="number"]');
    if (!gateThreshold) throw new Error('没有噪声门阈值控件');
    gateThreshold.value = '-91';
    gateThreshold.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(1200);

    const consoleHost = () => document.querySelector('.console-host');
    const encSwitch = () => consoleHost()?.querySelector('[data-param="enc.OnOff"] input');
    const encLevel = () => consoleHost()?.querySelector('[data-param="enc.Level"] input[type="range"]');
    const setSwitch = async (on) => {
      const input = encSwitch();
      if (!input) throw new Error('没有降噪开关');
      if (input.checked !== on) input.click();
      await sleep(1200);
      return encSwitch()?.checked;
    };
    const setLevel = async (value) => {
      const range = encLevel();
      if (!range) throw new Error('没有档位滑杆');
      range.value = String(value);
      range.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(1200);
      return encLevel()?.value;
    };
    const closeDrawer = async () => {
      window.__micstudioGo('close');
      await sleep(500);
    };
    const openAdvanced = async () => {
      window.__micstudioGo('advanced');
      await sleep(600);
    };
    const pushPair = (name, left, right) => {
      out.pairs.push({
        pair: name,
        a: left.db,
        b: right.db,
        delta: round(right.db - left.db),
        aBands: left.bands,
        bBands: right.bands,
      });
    };

    // ---- 1) 门控对照 ----
    await openAdvanced();
    const gatePairs = [];
    for (let cycle = 1; cycle <= 2; cycle += 1) {
      gateThreshold.value = '-91';
      gateThreshold.dispatchEvent(new Event('change', { bubbles: true }));
      const open = await record(`门开 ${cycle}`, 1500, 3000);
      gateThreshold.value = '0';
      gateThreshold.dispatchEvent(new Event('change', { bubbles: true }));
      const closed = await record(`门关 ${cycle}`, 1500, 3000);
      gatePairs.push({ open, closed });
      pushPair(`门控对照 ${cycle}`, open, closed);
    }
    gateThreshold.value = '-91';
    gateThreshold.dispatchEvent(new Event('change', { bubbles: true }));

    // ---- 2) 旧降噪开关（档位 3）----
    await closeDrawer();
    await setLevel(3);
    for (let cycle = 1; cycle <= 3; cycle += 1) {
      await setSwitch(false);
      const off = await record(`旧降噪关 ${cycle}`);
      await setSwitch(true);
      const on = await record(`旧降噪开 ${cycle}`);
      pushPair(`旧降噪 关→开 ${cycle}`, off, on);
    }

    // ---- 3) 档位 1 vs 3（旧降噪开）----
    for (let cycle = 1; cycle <= 3; cycle += 1) {
      await setLevel(1);
      const level1 = await record(`档位1 ${cycle}`);
      await setLevel(3);
      const level3 = await record(`档位3 ${cycle}`);
      pushPair(`档位 1→3 ${cycle}`, level1, level3);
    }

    // ---- 4) ENC 三项：默认 vs 强抑制（面板；会关掉旧降噪与噪声门）----
    await openAdvanced();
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
    const setFields = (values) => {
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
    const applyEnc = async (values) => {
      setFields(values);
      if (!click('写入参数')) throw new Error('写入按钮不可点');
      return waitStatus();
    };

    out.enableStatus = click('启用调试') ? await waitStatus() : '按钮不可点';
    await sleep(1200);
    const A = { useAdj: true, overSub: 1, minGain: 0.25 };
    const B = { useAdj: true, overSub: 5, minGain: 0.001 };
    for (let cycle = 1; cycle <= 3; cycle += 1) {
      out.applyDefault = await applyEnc(A);
      const base = await record(`三项默认 ${cycle}`);
      out.applyStrong = await applyEnc(B);
      const strong = await record(`三项强抑制 ${cycle}`);
      pushPair(`三项 默认→强抑制 ${cycle}`, base, strong);
    }

    // ---- 5) use_adj 1 vs 0 ----
    for (let cycle = 1; cycle <= 2; cycle += 1) {
      out.applyUseAdj1 = await applyEnc({ ...A, useAdj: true });
      const on = await record(`use_adj=1 ${cycle}`);
      out.applyUseAdj0 = await applyEnc({ ...A, useAdj: false });
      const off = await record(`use_adj=0 ${cycle}`);
      pushPair(`use_adj 1→0 ${cycle}`, on, off);
    }

    out.restoreStatus = click('还原') ? await waitStatus() : '按钮不可点';
    await sleep(1500);

    // 收尾：旧降噪关、档位 0、门开
    await closeDrawer();
    await setSwitch(false);
    await setLevel(0);

    track.stop();
    await ctx.close();
  } catch (error) {
    out.errors.push(String(error && error.stack ? error.stack : error));
  }
  return JSON.stringify(out);
})()
