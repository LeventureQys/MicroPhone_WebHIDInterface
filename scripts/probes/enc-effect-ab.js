// ENC 参数对收音有无效果：同一路环境声下做 A/B/A/B 配对测量
// A = 默认 1 / 1.000 / 0.250，B = 强抑制 1 / 5.000 / 0.001，C = 关调节 0 / 1.000 / 0.250，D = 弱抑制 1 / 0.001 / 5.000
// 另外测旧降噪开关 0x2024 + 档位 3（固件里最激进的一档）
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

    // 噪声门保持在最灵敏（-91 dB），避免门把环境声掐掉
    window.__micstudioGo('advanced');
    await sleep(700);
    const input = document.querySelector('.advanced-section[data-section="input"]');
    const gateThreshold = input?.querySelector('[data-param="noisegate.threshold_db"] input[type="number"]');
    if (!gateThreshold) throw new Error('没有噪声门阈值控件');
    gateThreshold.value = '-91';
    gateThreshold.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(1500);

    const record = async (name, waitMs = 1500, measureMs = 4000) => {
      await sleep(waitMs);
      const value = await measure(measureMs);
      out.segments.push({ name, ...value });
      return value;
    };

    out.ambientBefore = await record('环境声基准（门开）', 500, 3000);

    // ---- ENC 面板 ----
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
    const applyEnc = async (label, values) => {
      setFields(values);
      const ok = click('写入参数');
      const settle = ok ? await waitStatus() : '写入按钮不可点';
      out.segments.push({ name: `写入 ${label}`, status: settle, db: null, bands: null });
      return record(label, 1500, 4000);
    };

    out.enableStatus = click('启用调试') ? await waitStatus() : '按钮不可点';
    await sleep(1200);
    const A = { useAdj: true, overSub: 1, minGain: 0.25 };
    const B = { useAdj: true, overSub: 5, minGain: 0.001 };
    const C = { useAdj: false, overSub: 1, minGain: 0.25 };
    const D = { useAdj: true, overSub: 0.001, minGain: 5 };

    const sequence = [
      ['A', A], ['B', B], ['A', A], ['B', B],
      ['A', A], ['C', C], ['A', A], ['C', C],
      ['A', A], ['D', D], ['A', A], ['D', D],
    ];
    const measured = [];
    for (const [label, values] of sequence) {
      const value = await applyEnc(label, values);
      measured.push({ label, ...value });
    }
    out.panelPairs = [];
    for (let index = 0; index + 1 < measured.length; index += 2) {
      const left = measured[index];
      const right = measured[index + 1];
      out.panelPairs.push({
        pair: `${left.label} vs ${right.label}`,
        leftDb: left.db,
        rightDb: right.db,
        deltaDb: round(right.db - left.db),
        leftBands: left.bands,
        rightBands: right.bands,
      });
    }

    out.restoreStatus = click('还原') ? await waitStatus() : '按钮不可点';
    out.ambientAfter = await record('还原后环境声', 1500, 3000);

    // ---- 旧降噪：0x2024 + 档位 ----
    const consoleHost = document.querySelector('.console-host');
    const encSwitch = consoleHost?.querySelector('[data-param="enc.OnOff"] input');
    const encLevel = consoleHost?.querySelector('[data-param="enc.Level"] input[type="range"]');
    if (encSwitch && encLevel) {
      const setLevel = async (value) => {
        encLevel.value = String(value);
        encLevel.dispatchEvent(new Event('input', { bubbles: true }));
        await sleep(1200);
      };
      await setLevel(0);
      await sleep(800);
      const legacy = [];
      for (let round = 1; round <= 2; round += 1) {
        if (encSwitch.checked) encSwitch.click();
        await sleep(1200);
        legacy.push({ name: `旧降噪关（第 ${round} 轮）`, ...(await record('旧降噪关', 800, 3500)) });
        encSwitch.click();
        await setLevel(3);
        await sleep(1000);
        legacy.push({ name: `旧降噪开/档位3（第 ${round} 轮）`, ...(await record('旧降噪开档位3', 800, 3500)) });
      }
      out.legacySegments = legacy;
      // 复原：关降噪、档位 0
      if (encSwitch.checked) encSwitch.click();
      await setLevel(0);
      out.legacyRestored = { switch: encSwitch.checked, level: encLevel.value };
    } else {
      out.legacyError = '主界面没有找到降噪开关/档位控件';
    }

    track.stop();
    await ctx.close();
  } catch (error) {
    out.errors.push(String(error && error.stack ? error.stack : error));
  }
  return JSON.stringify(out);
})()
