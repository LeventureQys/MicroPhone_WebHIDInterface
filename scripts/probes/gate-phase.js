// 门禁取证：按时间采样 `[data-gate]` 的相位，确认"没设备时停在提示页、有设备时放行"。
//
//   electron.exe . --screenshot=artifacts/gate-phase.png --no-mock --exec-file=scripts/probes/gate-phase.js --no-sandbox
//
// `--no-mock` 是必须的：`--screenshot` / `--exec-file` 默认按调试入口带 `?mock=1`，
// 那会跳过门禁直接进演示数据（见 src/main/index.ts 的 debugMockBoot）。
(async () => {
  const samples = [];
  for (let i = 0; i < 12; i += 1) {
    const gate = document.querySelector('[data-gate="1"]');
    const status = document.querySelector('[data-field="status"]');
    const console_ = document.querySelector('.console-host > *');
    samples.push({
      at: i * 250,
      phase: gate ? gate.dataset.gatePhase : 'no-gate',
      status: status ? status.textContent : null,
      console: console_ ? console_.className : null,
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return JSON.stringify({ samples });
})();
