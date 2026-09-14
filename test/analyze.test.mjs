import test from "node:test";
import assert from "node:assert/strict";

import {
  contrastRatio,
  evaluate,
  measure,
  relativeLuminance,
} from "../src/features/icon-contrast/analyze.js";

const DARK_TOOLBAR = { r: 28, g: 27, b: 34 };
const LIGHT_TOOLBAR = { r: 249, g: 249, b: 251 };

const INK_PIXELS = 16 * 16;

/**
 * Builds a 32x32 RGBA buffer with a centred 16x16 block of ink and nothing
 * else, standing in for the "solid glyph on a transparent background" favicon
 * shape. `next` is called once per ink pixel.
 */
function paint(next) {
  const pixels = new Uint8ClampedArray(32 * 32 * 4);
  for (let y = 8; y < 24; y++) {
    for (let x = 8; x < 24; x++) {
      const { color, alpha } = next();
      const i = (y * 32 + x) * 4;
      pixels[i] = color.r;
      pixels[i + 1] = color.g;
      pixels[i + 2] = color.b;
      pixels[i + 3] = Math.round(alpha * 255);
    }
  }
  return pixels;
}

function glyph(color, alpha = 1) {
  return paint(() => ({ color, alpha }));
}

/** A multi-tone glyph, from a run-length list of `[grey, count]` pairs. */
function tones(spec) {
  const flat = [];
  for (const [value, count] of spec) {
    for (let i = 0; i < count; i++) {
      flat.push(value);
    }
  }
  let n = 0;
  return paint(() => {
    const value = flat[n++];
    return { color: { r: value, g: value, b: value }, alpha: 1 };
  });
}

test("relative luminance matches the WCAG anchors", () => {
  assert.equal(relativeLuminance(0, 0, 0), 0);
  assert.equal(relativeLuminance(255, 255, 255), 1);
});

test("black on white is the maximum 21:1", () => {
  const ratio = contrastRatio({ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 });
  assert.ok(Math.abs(ratio - 21) < 0.001, `expected 21, got ${ratio}`);
});

test("transparent pixels are excluded from the ink count", () => {
  const { ink, transparency } = measure(
    glyph({ r: 0, g: 0, b: 0 }),
    LIGHT_TOOLBAR
  );
  assert.equal(ink, INK_PIXELS);
  assert.ok(Math.abs(transparency - (1 - INK_PIXELS / 1024)) < 0.001);
});

test("a black glyph on a dark toolbar is flagged and gets a light backdrop", () => {
  const result = evaluate(glyph({ r: 0, g: 0, b: 0 }), DARK_TOOLBAR);
  assert.equal(result.verdict, "remediated");
  assert.equal(result.backdrop, "#ffffff");
  assert.ok(result.remediatedRatio > result.visibleRatio);
});

test("the same glyph on a light toolbar is left alone", () => {
  const result = evaluate(glyph({ r: 0, g: 0, b: 0 }), LIGHT_TOOLBAR);
  assert.equal(result.verdict, "ok");
  assert.equal(result.visibleRatio, 1);
});

test("a white glyph on a light toolbar gets a dark backdrop", () => {
  const result = evaluate(glyph({ r: 255, g: 255, b: 255 }), LIGHT_TOOLBAR);
  assert.equal(result.verdict, "remediated");
  assert.equal(result.backdrop, "#1c1b22");
});

test("semi-transparent ink is judged as composited, not as authored", () => {
  // 50% black over a dark toolbar is even less visible than solid black.
  const result = evaluate(glyph({ r: 0, g: 0, b: 0 }, 0.5), DARK_TOOLBAR);
  assert.equal(result.verdict, "remediated");
});

test("the two backdrops between them rescue any single-colour glyph", () => {
  // Every luminance clears 3:1 against white, or against #1c1b22, or both:
  // the bands overlap, so the pair leaves no gap. This is why BACKDROPS holds
  // exactly these two, and why "unfixable" is nearly unreachable in practice.
  for (let value = 0; value <= 255; value += 5) {
    for (let background = 0; background <= 255; background += 5) {
      const result = evaluate(glyph({ r: value, g: value, b: value }), {
        r: background,
        g: background,
        b: background,
      });
      assert.notEqual(
        result.verdict,
        "unfixable",
        `grey ${value} on ${background} was left unremediated`
      );
    }
  }
});

test("a marginal improvement is reported rather than decorated", () => {
  // Contrived to sit in the narrow band the guard exists for: half the ink is
  // rescued only by the light backdrop and half only by the dark one, so
  // neither candidate gets past 50% while 37% is already visible.
  const result = evaluate(
    tones([
      [0, 128],
      [188, 95],
      [160, 33],
    ]),
    { r: 85, g: 85, b: 85 }
  );
  assert.equal(result.verdict, "unfixable");
});

test("an empty icon is skipped", () => {
  const result = evaluate(new Uint8ClampedArray(32 * 32 * 4), DARK_TOOLBAR);
  assert.equal(result.verdict, "skipped");
});
