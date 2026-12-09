/**
 * 设备门禁：什么情况下才允许进入工作台，以及门禁上要提示什么。
 *
 * 规则（2026-12 用户要求：没有设备就不许进模拟数据模式；**任何情况**只要设备不在线就回提示页）：
 * 1. 真机参数链路 `ready` → 进；
 * 2. 升级中 `dfu` → 进（升级流程本身就在工作台里，锁住会把进度条也锁掉）；
 * 3. 其余（未连接 / 正在连接 / 打开失败 / 参数同步失败 / 用户主动断开）→ 一律停在门禁提示上。
 *
 * 参数同步失败但句柄还在（设备停在 Bootloader）也**不再**放进工作台：那是"设备没应答"，
 * 用户看到的是一个改不动的界面加"设备没有应答"的提示。救砖改从门禁的「设备与设置」→
 * 「固件升级」进入，`DeviceLink` 仍然保留裸通道给 DFU 用。
 *
 * 纯函数，不碰 DOM 也不读全局状态，main.ts 与单测共用同一份判定。
 */
import type { LinkStatus } from '../device/link';

export interface WorkspaceState {
  readonly status: LinkStatus;
  /**
   * 链路是否还握着设备句柄（`DeviceLink.transport() !== null`）。
   * 只影响门禁提示里的排水信息（能不能去固件升级），**不再**参与放行判定。
   */
  readonly hasTransport: boolean;
}

/** 是否允许进入工作台：只有真机参数链路就绪、或正在升级 */
export function workspaceAllowed(state: WorkspaceState): boolean {
  return state.status === 'ready' || state.status === 'dfu';
}

/**
 * 门禁提示的相位：
 * - `searching`：还没探测完，正在找设备；
 * - `notFound`：探测完了，系统里没有目标设备；
 * - `detected`：找到了设备，但还没连上（等自动连接或用户点「连接设备」）；
 * - `connecting`：正在打开设备 / 同步参数；
 * - `failed`：设备不在线 / 参数通道没起来（技术原因只进 `detail` 当提示条，不占主文案）。
 */
export type GatePhase = 'searching' | 'notFound' | 'detected' | 'connecting' | 'failed';

export interface GateState {
  readonly phase: GatePhase;
  /** 已翻译的技术原因（只在 `failed` 用得到，做鼠标悬停提示 / 控制台日志，不当主文案） */
  readonly detail?: string | null;
  /** 环境没有原生 WebHID：主按钮不能点，提示换成"环境不支持" */
  readonly unsupported?: boolean;
  /** `notFound` 是因为探测超时（不是"确实没设备"）：提示用户点「重新检测」 */
  readonly timedOut?: boolean;
}

export interface GateInput extends WorkspaceState {
  /** 系统里有没有目标设备（只读探测结果） */
  readonly present: boolean;
  /** 正在探测（还没出结果）：此时不能断言"未检测到设备" */
  readonly probing: boolean;
  /** 上一次探测超时（`getDevices()` 没返回） */
  readonly timedOut?: boolean;
  /** 会话已被用户主动断开（不是掉线）：门禁只说"没设备"，不摆错误原因 */
  readonly dismissed?: boolean;
  /** 链路 / 会话给出的错误文案（已翻译） */
  readonly errorText?: string | null;
  readonly unsupported?: boolean;
}

export function gateStateOf(input: GateInput): GateState {
  if (input.unsupported === true) return { phase: 'failed', unsupported: true };
  if (input.status === 'connecting') return { phase: 'connecting' };
  if (input.status === 'error') {
    // 用户自己点了「断开」：这不是故障，按"还没连设备"提示就行
    if (input.dismissed === true) return { phase: 'notFound' };
    return { phase: 'failed', detail: input.errorText ?? null };
  }
  if (input.present) return { phase: 'detected' };
  if (input.probing) return { phase: 'searching' };
  return input.timedOut === true ? { phase: 'notFound', timedOut: true } : { phase: 'notFound' };
}
