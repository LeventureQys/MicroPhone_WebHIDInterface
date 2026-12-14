/**
 * 界面图标：全部是内联 SVG 路径（24×24 视框、1.75 描边、currentColor），
 * 不引图标字体与网络资源，离线可用；颜色由所在元素的 `color` 决定。
 */
const PATHS = {
  chevronRight: '<path d="M9 6l6 6-6 6"/>',
  chevronDown: '<path d="M6 9l6 6 6-6"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  sliders:
    '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
  lightingRainbow:
    '<path d="M2.5 17a9.5 9.5 0 0 1 19 0"/><path d="M6 17a6 6 0 0 1 12 0"/><path d="M9.5 17a2.5 2.5 0 0 1 5 0"/>',
  lightingRipple:
    '<path d="M3 9.5c3 0 3-4 6-4s3 4 6 4 3-4 6-4"/><path d="M3 17c3 0 3-4 6-4s3 4 6 4 3-4 6-4"/>',
  lightingCustom:
    '<path d="m9 8 7 7m-5.8-5.7 5.3-5.3a2.8 2.8 0 0 1 4 4l-5.3 5.3m-3.6-3.6-5.1 5.1v3.1h3.1l5.1-5.1"/><circle class="lighting-color-drop" cx="4.5" cy="21" r="1.7"/>',
  gear:
    '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  game:
    '<path d="M8 8h8a5 5 0 0 1 4.9 3.9l.8 3.5a2.6 2.6 0 0 1-4.7 2.2L15.6 16h-7.2l-1.4 1.6a2.6 2.6 0 0 1-4.7-2.2l.8-3.5A5 5 0 0 1 8 8z"/><path d="M7.5 11v3M6 12.5h3M15.5 11.5h.01M17.5 13.5h.01"/>',
  reset: '<path d="M4 12a8 8 0 1 0 2.6-5.9"/><path d="M4 4v4.6h4.6"/>',
  podcast:
    '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7"/>',
  sing: '<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
  quiet: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',
  upload: '<path d="M12 15V4M7.5 8.5L12 4l4.5 4.5"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>',
  alert: '<path d="M12 3.5l9.5 16.5h-19z"/><path d="M12 10v4.5M12 17.5h.01"/>',
  chip: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2.5v3.5M15 2.5v3.5M9 18v3.5M15 18v3.5M2.5 9H6M2.5 15H6M18 9h3.5M18 15h3.5"/>',
  usb: '<path d="M12 21V5M12 5l-2.5 3M12 5l2.5 3"/><path d="M12 16l-4-2.5V10M12 13.5l4-2.5V8.5"/><circle cx="12" cy="20" r="1.4"/><rect x="6.8" y="8.5" width="2.4" height="1.8" rx=".3"/><circle cx="16" cy="7.5" r="1.1"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
} as const;

export type IconName = keyof typeof PATHS;

export function icon(name: IconName, size = 16): HTMLElement {
  const host = document.createElement('span');
  host.className = `icon icon--${name}`;
  host.setAttribute('aria-hidden', 'true');
  host.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${PATHS[name]}</svg>`;
  return host;
}
