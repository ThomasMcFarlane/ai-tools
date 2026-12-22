export interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface ContrastResult {
  foreground: string;
  background: string;
  ratio: number;
  largeText: boolean;
  threshold: number;
  passAA: boolean;
  passAAA: boolean;
  pass: boolean;
}

const NAMED_COLORS: Readonly<Record<string, RgbaColor>> = {
  black: { r: 0, g: 0, b: 0, a: 1 },
  white: { r: 255, g: 255, b: 255, a: 1 },
  red: { r: 255, g: 0, b: 0, a: 1 },
  green: { r: 0, g: 128, b: 0, a: 1 },
  blue: { r: 0, g: 0, b: 255, a: 1 },
  yellow: { r: 255, g: 255, b: 0, a: 1 },
  cyan: { r: 0, g: 255, b: 255, a: 1 },
  magenta: { r: 255, g: 0, b: 255, a: 1 },
  gray: { r: 128, g: 128, b: 128, a: 1 },
  grey: { r: 128, g: 128, b: 128, a: 1 },
  silver: { r: 192, g: 192, b: 192, a: 1 },
  navy: { r: 0, g: 0, b: 128, a: 1 },
  teal: { r: 0, g: 128, b: 128, a: 1 },
  orange: { r: 255, g: 165, b: 0, a: 1 },
  purple: { r: 128, g: 0, b: 128, a: 1 },
  transparent: { r: 0, g: 0, b: 0, a: 0 },
};

function clampChannel(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function clampAlpha(value: number): number {
  return Math.max(0, Math.min(1, value));
}

const STRICT_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

function parseAlpha(raw: string): number {
  const trimmed = raw.trim();
  if (trimmed.endsWith('%')) {
    const numericPart = trimmed.slice(0, -1);
    if (!STRICT_NUMBER_RE.test(numericPart)) throw new Error(`invalid alpha value: ${raw}`);
    return clampAlpha(Number(numericPart) / 100);
  }
  if (!STRICT_NUMBER_RE.test(trimmed)) throw new Error(`invalid alpha value: ${raw}`);
  return clampAlpha(Number(trimmed));
}

function parseChannel(raw: string): number {
  const trimmed = raw.trim();
  if (trimmed.endsWith('%')) {
    const numericPart = trimmed.slice(0, -1);
    if (!STRICT_NUMBER_RE.test(numericPart)) throw new Error(`invalid colour channel: ${raw}`);
    return clampChannel((Number(numericPart) / 100) * 255);
  }
  if (!STRICT_NUMBER_RE.test(trimmed)) throw new Error(`invalid colour channel: ${raw}`);
  return clampChannel(Number(trimmed));
}

export function parseColor(input: string): RgbaColor {
  const trimmed = input.trim().toLowerCase();
  if (trimmed === '') {
    throw new Error('colour string cannot be empty');
  }

  const named = NAMED_COLORS[trimmed];
  if (named !== undefined) {
    return { ...named };
  }

  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (/^[0-9a-f]{3}$/.test(hex)) {
      return {
        r: Number.parseInt(hex[0]! + hex[0]!, 16),
        g: Number.parseInt(hex[1]! + hex[1]!, 16),
        b: Number.parseInt(hex[2]! + hex[2]!, 16),
        a: 1,
      };
    }
    if (/^[0-9a-f]{4}$/.test(hex)) {
      return {
        r: Number.parseInt(hex[0]! + hex[0]!, 16),
        g: Number.parseInt(hex[1]! + hex[1]!, 16),
        b: Number.parseInt(hex[2]! + hex[2]!, 16),
        a: Number.parseInt(hex[3]! + hex[3]!, 16) / 255,
      };
    }
    if (/^[0-9a-f]{6}$/.test(hex)) {
      return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
        a: 1,
      };
    }
    if (/^[0-9a-f]{8}$/.test(hex)) {
      return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
        a: Number.parseInt(hex.slice(6, 8), 16) / 255,
      };
    }
    throw new Error(`invalid hex colour: ${input}`);
  }

  const rgbMatch = /^rgba?\(\s*([^)]+)\s*\)$/.exec(trimmed);
  if (rgbMatch !== null) {
    const inner = rgbMatch[1]!.trim();
    if (inner.includes(',')) {
      const parts = inner.split(',').map((part) => part.trim());
      if (parts.length !== 3 && parts.length !== 4) {
        throw new Error(`invalid rgb colour: ${input}`);
      }
      return {
        r: parseChannel(parts[0]!),
        g: parseChannel(parts[1]!),
        b: parseChannel(parts[2]!),
        a: parts.length === 4 ? parseAlpha(parts[3]!) : 1,
      };
    }
    const slashParts = inner.split('/');
    if (slashParts.length > 2) {
      throw new Error(`invalid rgb colour: ${input}`);
    }
    const rgbPart = slashParts[0]!.trim();
    const alphaPart = slashParts[1]?.trim();
    const channels = rgbPart.split(/\s+/).filter(Boolean);
    if (channels.length !== 3) {
      throw new Error(`invalid rgb colour: ${input}`);
    }
    if (slashParts.length === 2 && (alphaPart === undefined || alphaPart === '')) {
      throw new Error(`invalid rgb colour: ${input}`);
    }
    return {
      r: parseChannel(channels[0]!),
      g: parseChannel(channels[1]!),
      b: parseChannel(channels[2]!),
      a: slashParts.length === 2 ? parseAlpha(alphaPart!) : 1,
    };
  }

  throw new Error(`unsupported colour format: ${input}`);
}

export function compositeOver(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  if (fg.a >= 1) return { r: fg.r, g: fg.g, b: fg.b, a: 1 };
  const alpha = fg.a + bg.a * (1 - fg.a);
  if (alpha <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: clampChannel((fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / alpha),
    g: clampChannel((fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / alpha),
    b: clampChannel((fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / alpha),
    a: alpha,
  };
}

function lineariseChannel(channel255: number): number {
  const s = channel255 / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(color: RgbaColor): number {
  const r = lineariseChannel(color.r);
  const g = lineariseChannel(color.g);
  const b = lineariseChannel(color.b);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function rawContrastRatio(foreground: RgbaColor, background: RgbaColor): number {
  const opaqueBg = background.a < 1 ? compositeOver(background, NAMED_COLORS.white!) : background;
  const effectiveFg = foreground.a < 1 ? compositeOver(foreground, opaqueBg) : foreground;
  const l1 = relativeLuminance(effectiveFg);
  const l2 = relativeLuminance(opaqueBg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function contrastRatio(foreground: RgbaColor, background: RgbaColor): number {
  return Number(rawContrastRatio(foreground, background).toFixed(2));
}

export function isLargeText(fontSizePx: number, fontWeight = 400): boolean {
  return fontSizePx >= 24 || (fontSizePx >= 18.66 && fontWeight >= 700);
}

export function evaluateContrast(
  foreground: string,
  background: string,
  opts: { large?: boolean } = {},
): ContrastResult {
  const fg = parseColor(foreground);
  const bg = parseColor(background);
  const rawRatio = rawContrastRatio(fg, bg);
  const ratio = Number(rawRatio.toFixed(2));
  const largeText = opts.large === true;
  const threshold = largeText ? 3.0 : 4.5;
  const aaaThreshold = largeText ? 4.5 : 7.0;
  const passAA = rawRatio >= threshold;
  const passAAA = rawRatio >= aaaThreshold;

  return {
    foreground,
    background,
    ratio,
    largeText,
    threshold,
    passAA,
    passAAA,
    pass: passAA,
  };
}
