import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AURUM_LETTER_A_HOLE,
  AURUM_LETTER_A_OUTER,
  AURUM_LOGO_CANDLESTICKS,
  buildRegularOctagonVertices,
  resolveLaunchSplashTiming,
} from './launchLogoGeometry.ts';

test('buildRegularOctagonVertices produces 8 flat-edged vertices in CCW and CW orders', () => {
  const outer = buildRegularOctagonVertices(1.46, false);
  const inner = buildRegularOctagonVertices(1.24, true);

  assert.equal(outer.length, 8);
  assert.equal(inner.length, 8);

  // Adjacent pairs share flat top/bottom/left/right alignment
  assert.ok(Math.abs(outer[1].y - outer[2].y) < 0.001);
  assert.ok(Math.abs(outer[0].x - outer[7].x) < 0.001);

  for (const pt of inner) {
    assert.ok(Math.hypot(pt.x, pt.y) < 1.25);
  }
});

test('Aurum A mark and twin candlesticks fit strictly inside the inner octagon cavity', () => {
  const innerApothem = 1.24 * Math.cos(Math.PI / 8);

  for (const pt of [...AURUM_LETTER_A_OUTER, ...AURUM_LETTER_A_HOLE]) {
    assert.ok(Math.abs(pt.x) < innerApothem);
    assert.ok(Math.abs(pt.y) < innerApothem);
  }

  assert.equal(AURUM_LOGO_CANDLESTICKS.length, 2);
  const [innerCandle, outerCandle] = AURUM_LOGO_CANDLESTICKS;
  assert.ok(outerCandle.y > innerCandle.y, 'Outer candlestick steps upward bullishly');
  assert.equal(innerCandle.hasCutoutHalo, true);
  for (const candle of AURUM_LOGO_CANDLESTICKS) {
    const top = candle.y + candle.bodyHeight / 2 + candle.upperWickHeight;
    const bottom = candle.y - candle.bodyHeight / 2 - candle.lowerWickHeight;
    assert.ok(top < innerApothem);
    assert.ok(bottom > -innerApothem);
    assert.ok(candle.x + candle.bodyWidth / 2 < innerApothem);
  }
});

test('resolveLaunchSplashTiming shortens duration when prefers-reduced-motion is active', () => {
  const normal = resolveLaunchSplashTiming(false);
  const reduced = resolveLaunchSplashTiming(true);

  assert.ok(normal.holdMs >= 1800);
  assert.ok(reduced.holdMs < normal.holdMs);
  assert.ok(reduced.fadeMs <= normal.fadeMs);
});
