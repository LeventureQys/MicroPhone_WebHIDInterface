import { beforeEach, describe, expect, it } from 'vitest';
import {
  LIGHT_DEFAULT_COLOR,
  LIGHT_PRESETS,
  hexToRgb,
  hsvToRgb,
  loadLightColor,
  normalizeHex,
  rgbToHex,
  rgbToHsv,
  saveLightColor,
} from '../../src/renderer/src/domain/lighting';

describe('lighting colors', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('normalizes short and long hex forms', () => {
    expect(normalizeHex('#ABC')).toBe('#aabbcc');
    expect(normalizeHex('AABBCC')).toBe('#aabbcc');
    expect(normalizeHex('  #1279ab ')).toBe('#1279ab');
    expect(normalizeHex('#12345')).toBeNull();
    expect(normalizeHex('zzzzzz')).toBeNull();
  });

  it('converts hex, RGB and HSV both ways', () => {
    expect(hexToRgb('#1279ab')).toEqual([18, 121, 171]);
    expect(hexToRgb('#abc')).toEqual([170, 187, 204]);
    expect(hexToRgb('nope')).toBeNull();
    expect(rgbToHex([18, 121, 171])).toBe('#1279ab');
    expect(rgbToHex([300, -4, 12.6])).toBe('#ff000d');

    for (const hex of ['#ff4d4f', '#ffd60a', '#30d158', '#0a84ff', '#ffffff', '#000000', '#7f7f7f']) {
      const rgb = hexToRgb(hex)!;
      expect(rgbToHex(hsvToRgb(rgbToHsv(rgb)))).toBe(hex);
    }
    expect(rgbToHsv([255, 0, 0])).toEqual({ h: 0, s: 1, v: 1 });
    expect(rgbToHsv([0, 255, 0]).h).toBe(120);
    expect(rgbToHsv([0, 0, 255]).h).toBe(240);
    expect(hsvToRgb({ h: 120, s: 1, v: 1 })).toEqual([0, 255, 0]);
  });

  it('ships two animated presets and five valid solid previews plus a white custom default', () => {
    expect(LIGHT_PRESETS.map(({ preview }) => preview)).toEqual([
      'rainbow', 'ripple', 'solid', 'solid', 'solid', 'solid', 'solid',
    ]);
    for (const preset of LIGHT_PRESETS) {
      if (preset.preview === 'solid') expect(normalizeHex(preset.color)).toBe(preset.color);
    }
    expect(LIGHT_DEFAULT_COLOR).toBe('#ffffff');
  });

  it('remembers the custom color and falls back to white on bad storage', () => {
    expect(loadLightColor()).toBe(LIGHT_DEFAULT_COLOR);
    saveLightColor('#1279AB');
    expect(localStorage.getItem('micstudio.lightColor')).toBe('#1279ab');
    expect(loadLightColor()).toBe('#1279ab');
    localStorage.setItem('micstudio.lightColor', 'not-a-color');
    expect(loadLightColor()).toBe(LIGHT_DEFAULT_COLOR);
    saveLightColor('nope');
    expect(loadLightColor()).toBe(LIGHT_DEFAULT_COLOR);
  });
});
