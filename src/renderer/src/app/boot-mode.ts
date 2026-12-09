/**
 * 启动模式：正常启动必须有真机才进工作台，`?mock=1` 是唯一的"无设备也进"入口。
 *
 * 为什么要有这个开关：界面里的演示数据（MockTransport）只是开发与验收取证用的替身，
 * 用户机上拿它当"已连接"看参数会直接误导操作。所以默认把 Mock 关在门禁后面，
 * 只有代码调试（渲染进程 `?mock=1`，或主进程 `--mock` / `--screenshot` / `--exec-file`）才放行。
 */

/** 调试用查询参数：`?mock=1` */
export const MOCK_BOOT_PARAM = 'mock';

function truthy(value: string | null): boolean {
  if (value === null) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '' || normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

/**
 * 是否以"演示数据"模式启动（跳过设备门禁）。
 *
 * 只认白名单写法：`?mock=1` / `?mock` / `?debug=mock`。
 * 这样粘贴一个带随机参数的地址（如 `?mock=0`）不会把门禁关掉。
 */
export function isDebugMockBoot(search: string): boolean {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search);
  } catch {
    return false;
  }
  if (truthy(params.get(MOCK_BOOT_PARAM))) return true;
  return params.get('debug') === 'mock';
}
