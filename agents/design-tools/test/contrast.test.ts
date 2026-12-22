import { describe, expect, it } from 'vitest';
import {
  compositeOver,
  contrastRatio,
  evaluateContrast,
  isLargeText,
  parseColor,
} from '../src/core/contrast.js';

describe('WCAG contrast math', () => {
  it('computes 21:1 for pure black on pure white', () => {
    const result = evaluateContrast('#000000', '#ffffff');
    expect(result.ratio).toBe(21);
    expect(result.passAA).toBe(true);
    expect(result.passAAA).toBe(true);
    expect(result.pass).toBe(true);
  });

  it('supports shorthand hex, rgb/rgba and named colours', () => {
    expect(parseColor('#fff')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseColor('rgb(17, 34, 51)')).toEqual({ r: 17, g: 34, b: 51, a: 1 });
    expect(parseColor('rgba(0, 0, 0, 0.5)')).toEqual({ r: 0, g: 0, b: 0, a: 0.5 });
    expect(parseColor('rgb(255 0 0 / 50%)')).toEqual({ r: 255, g: 0, b: 0, a: 0.5 });
    expect(parseColor('navy')).toEqual({ r: 0, g: 0, b: 128, a: 1 });
  });

  it('evaluates normal vs large text AA thresholds accurately', () => {
    // #767676 on #ffffff is ~4.54:1 (passes normal AA)
    expect(evaluateContrast('#767676', '#ffffff').passAA).toBe(true);

    // #888888 on #ffffff is ~3.54:1 (fails normal AA, passes large AA)
    const normal = evaluateContrast('#888888', '#ffffff');
    expect(normal.ratio).toBeGreaterThanOrEqual(3.0);
    expect(normal.ratio).toBeLessThan(4.5);
    expect(normal.passAA).toBe(false);

    const large = evaluateContrast('#888888', '#ffffff', { large: true });
    expect(large.threshold).toBe(3.0);
    expect(large.passAA).toBe(true);
  });

  it('composites semi-transparent foreground colours over background', () => {
    const blended = compositeOver({ r: 0, g: 0, b: 0, a: 0.5 }, { r: 255, g: 255, b: 255, a: 1 });
    expect(blended.r).toBe(128);
    expect(
      contrastRatio({ r: 0, g: 0, b: 0, a: 0.5 }, { r: 255, g: 255, b: 255, a: 1 }),
    ).toBeLessThan(5);
  });

  it('identifies WCAG large text sizes', () => {
    expect(isLargeText(24, 400)).toBe(true);
    expect(isLargeText(19, 700)).toBe(true);
    expect(isLargeText(16, 400)).toBe(false);
    expect(isLargeText(18, 700)).toBe(false);
  });

  it('throws on invalid colour inputs', () => {
    expect(() => parseColor('not-a-colour')).toThrow(/unsupported colour format/);
    expect(() => parseColor('#12345')).toThrow(/invalid hex colour/);
  });
});
