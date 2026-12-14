export type Rgb = readonly [number, number, number];

export interface Hsv {
  /** 0…360 */
  readonly h: number;
  /** 0…1 */
  readonly s: number;
  /** 0…1 */
  readonly v: number;
}

/** 下标对应 `0x2073` 的固件档位。固定灯色的 HEX 仅用于界面预览。 */
export const LIGHT_PRESETS = [
  { name: 'rainbow', preview: 'rainbow' },
  { name: 'ripple', preview: 'ripple' },
  { name: 'purple', preview: 'solid', color: '#bf5af2' },
  { name: 'blue', preview: 'solid', color: '#258aff' },
  { name: 'yellow', preview: 'solid', color: '#ffd60a' },
  { name: 'green', preview: 'solid', color: '#30d158' },
  { name: 'deepBlue', preview: 'solid', color: '#293dbf' },
] as const;

/** 自定义颜色的出厂值（与参数表 `0x2076`–`0x2078` 的默认 255 一致） */
export const LIGHT_DEFAULT_COLOR = '#ffffff';

const STORAGE_KEY = 'micstudio.lightColor';
const HEX3 = /^[0-9a-f]{3}$/i;
const HEX6 = /^[0-9a-f]{6}$/i;

/** 接受 `#abc` / `abc` / `#aabbcc` / `aabbcc`，统一返回小写 `#rrggbb`；非法返回 null */
export function normalizeHex(value: string): string | null {
  const raw = value.trim().replace(/^#/, '');
  if (HEX3.test(raw)) {
    return `#${raw.split('').map((char) => char + char).join('')}`.toLowerCase();
  }
  if (HEX6.test(raw)) return `#${raw.toLowerCase()}`;
  return null;
}

export function hexToRgb(value: string): Rgb | null {
  const hex = normalizeHex(value);
  if (hex === null) return null;
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

export function rgbToHex(rgb: Rgb): string {
  const channel = (value: number): string =>
    Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0');
  return `#${channel(rgb[0])}${channel(rgb[1])}${channel(rgb[2])}`;
}

export function rgbToHsv(rgb: Rgb): Hsv {
  const r = rgb[0] / 255;
  const g = rgb[1] / 255;
  const b = rgb[2] / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  let h = 0;
  if (delta !== 0) {
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : delta / max, v: max };
}

export function hsvToRgb(hsv: Hsv): Rgb {
  const h = ((hsv.h % 360) + 360) % 360;
  const s = Math.max(0, Math.min(1, hsv.s));
  const v = Math.max(0, Math.min(1, hsv.v));
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let rgb: [number, number, number];
  if (h < 60) rgb = [c, x, 0];
  else if (h < 120) rgb = [x, c, 0];
  else if (h < 180) rgb = [0, c, x];
  else if (h < 240) rgb = [0, x, c];
  else if (h < 300) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  return [
    Math.round((rgb[0] + m) * 255),
    Math.round((rgb[1] + m) * 255),
    Math.round((rgb[2] + m) * 255),
  ];
}

/** 上次选中的自定义色；只用于界面记忆，设备回读值优先 */
export function loadLightColor(): string {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return (stored && normalizeHex(stored)) || LIGHT_DEFAULT_COLOR;
  } catch {
    return LIGHT_DEFAULT_COLOR;
  }
}

export function saveLightColor(value: string): void {
  const hex = normalizeHex(value);
  if (hex === null) return;
  try {
    localStorage.setItem(STORAGE_KEY, hex);
  } catch {
    // 隐私模式 / 配额满：记忆失败不影响设备写入，下一次仍从设备回读
  }
}
