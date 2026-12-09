// 门禁取证：设备不在线时必须离开工作台、回到提示页。
//
//   1) 先起虚拟下位机：pnpm run vdevice（设备抽屉默认虚拟通道）
//   2) electron.exe . --screenshot=artifacts/gate-unlock.png --no-mock \
//        --exec-file=scripts/probes/gate-unlock.js --no-sandbox
//
// `--no-mock` 必须带上：`--screenshot` / `--exec-file` 默认按调试入口带 `?mock=1`，
// 那会直接跳过门禁（见 src/main/index.ts 的 debugMockBoot）。
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const q = (selector) => document.querySelector(selector);
  const snap = (step) => ({
    step,
    gate: q('[data-gate="1"]')?.dataset.gatePhase ?? null,
    status: q('[data-field="status"]')?.textContent ?? null,
    workspace: q('.console-host > *')?.className ?? null,
    source: q('#source-pill')?.textContent ?? null,
    device: q('.console-device-name')?.textContent ?? null,
  });
  const drawerButtons = () => Array.from(document.querySelectorAll('.device-actions .btn'));
  const closeDrawer = async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await sleep(300);
  };

  const log = [snap('boot')];

  // 真机可能已经自动连着：先手动断开（顺便让自动连接停手），回到提示页
  if (!q('[data-gate="1"]')) {
    q('#connect-btn')?.click();
    await sleep(400);
    drawerButtons()[1]?.click();
    await sleep(700);
    await closeDrawer();
    await sleep(500);
    log.push(snap('after-manual-disconnect'));
  }

  // 门禁 → 设备与设置 → 虚拟通道连接 → 打开设备 → 自动进入工作台
  q('#gate-device')?.click();
  await sleep(400);
  log.push({ step: 'panel', open: Boolean(q('.modal')), title: q('.modal-title')?.textContent ?? null });
  drawerButtons()[0]?.click();
  await sleep(1800);

  const rows = Array.from(document.querySelectorAll('.device-row'));
  log.push({
    step: 'devices',
    rows: rows.length,
    names: rows.map((row) => row.querySelector('.device-row-name')?.textContent ?? null),
  });

  rows[0]?.querySelector('.btn')?.click();
  await sleep(2500);
  log.push(snap('after-open'));
  await sleep(1500);
  log.push(snap('settled'));

  // 设备下线：链接断开的那一刻就该回提示页（工作台必须已经不在）
  drawerButtons()[1]?.click();
  await sleep(1200);
  log.push(snap('after-disconnect'));
  await closeDrawer();
  await sleep(600);
  log.push(snap('after-close-drawer'));

  return JSON.stringify(log);
})();
