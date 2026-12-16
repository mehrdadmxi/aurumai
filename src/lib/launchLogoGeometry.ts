export interface Point2D {
  x: number;
  y: number;
}

export interface Candlestick3DSpec {
  id: string;
  x: number;
  y: number;
  zOffset: number;
  bodyWidth: number;
  bodyHeight: number;
  upperWickHeight: number;
  lowerWickHeight: number;
  hasCutoutHalo: boolean;
}

export interface LaunchSplashTiming {
  holdMs: number;
  fadeMs: number;
}

/**
 * Generates vertices for a flat-top / flat-side regular octagon (rotated by PI/8)
 * matching the octagonal gold frame of Aurum AI's emblem.
 */
export function buildRegularOctagonVertices(
  radius: number,
  clockwise = false
): Point2D[] {
  const vertices: Point2D[] = [];
  const step = (Math.PI * 2) / 8;
  const phase = Math.PI / 8;

  for (let i = 0; i < 8; i++) {
    const idx = clockwise ? (8 - i) % 8 : i;
    const angle = phase + idx * step;
    vertices.push({
      x: Number((Math.cos(angle) * radius).toFixed(4)),
      y: Number((Math.sin(angle) * radius).toFixed(4)),
    });
  }
  return vertices;
}

/**
 * Outer silhouette and inner triangular negative-space cutout of the Aurum "A" mark,
 * offset slightly left so the A + twin candlesticks sit optically balanced inside the octagon.
 */
export const AURUM_LETTER_A_OUTER: readonly Point2D[] = [
  { x: -0.09, y: 0.72 },
  { x: -0.64, y: -0.54 },
  { x: -0.40, y: -0.54 },
  { x: -0.27, y: -0.24 },
  { x: 0.09, y: -0.24 },
  { x: 0.22, y: -0.54 },
  { x: 0.45, y: -0.54 },
];

export const AURUM_LETTER_A_HOLE: readonly Point2D[] = [
  { x: -0.09, y: 0.34 },
  { x: 0.03, y: -0.04 },
  { x: -0.21, y: -0.04 },
];

/**
 * Twin bullish candlestick bars perched on the right leg of the "A",
 * matching the exact step-up rhythm of /public/aurum-logo.png.
 */
export const AURUM_LOGO_CANDLESTICKS: readonly Candlestick3DSpec[] = [
  {
    id: 'candle-inner',
    x: 0.22,
    y: -0.06,
    zOffset: 0.08,
    bodyWidth: 0.145,
    bodyHeight: 0.34,
    upperWickHeight: 0.14,
    lowerWickHeight: 0.14,
    hasCutoutHalo: true,
  },
  {
    id: 'candle-outer',
    x: 0.46,
    y: 0.22,
    zOffset: 0.1,
    bodyWidth: 0.145,
    bodyHeight: 0.38,
    upperWickHeight: 0.15,
    lowerWickHeight: 0.14,
    hasCutoutHalo: false,
  },
];

export function resolveLaunchSplashTiming(prefersReducedMotion: boolean): LaunchSplashTiming {
  if (prefersReducedMotion) {
    return { holdMs: 650, fadeMs: 250 };
  }
  return { holdMs: 2500, fadeMs: 420 };
}
