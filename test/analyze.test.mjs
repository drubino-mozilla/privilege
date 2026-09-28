import test from "node:test";
import assert from "node:assert/strict";

import {
  MIN_VISIBLE_INK,
  TARGET_CONTRAST,
  contrastRatio,
  evaluate,
  measure,
  relativeLuminance,
} from "../src/features/icon-contrast/analyze.js";

const DARK_TOOLBAR = { r: 28, g: 27, b: 34 };
const LIGHT_TOOLBAR = { r: 249, g: 249, b: 251 };
const BLACK = { r: 0, g: 0, b: 0 };
const WHITE = { r: 255, g: 255, b: 255 };

function parseHex(css) {
  const n = parseInt(css.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function luminanceOf({ r, g, b }) {
  return relativeLuminance(r, g, b);
}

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

test("a black glyph on a dark toolbar gets the dimmest backdrop that works", () => {
  const result = evaluate(glyph(BLACK), DARK_TOOLBAR);
  assert.equal(result.verdict, "remediated");
  assert.ok(result.remediatedRatio >= MIN_VISIBLE_INK);

  const backdrop = parseHex(result.backdrop);
  assert.ok(luminanceOf(backdrop) > luminanceOf(DARK_TOOLBAR), "brightened");
  assert.notEqual(result.backdrop, "#ffffff");
  // Just past the target, not all the way to white (which would be 21:1).
  const achieved = contrastRatio(BLACK, backdrop);
  assert.ok(
    achieved >= TARGET_CONTRAST && achieved < TARGET_CONTRAST + 0.5,
    `expected just over ${TARGET_CONTRAST}:1, got ${achieved}`
  );
});

test("the same glyph on a light toolbar is left alone", () => {
  const result = evaluate(glyph({ r: 0, g: 0, b: 0 }), LIGHT_TOOLBAR);
  assert.equal(result.verdict, "ok");
  assert.equal(result.visibleRatio, 1);
});

test("a white glyph on a light toolbar gets the lightest backdrop that works", () => {
  const result = evaluate(glyph(WHITE), LIGHT_TOOLBAR);
  assert.equal(result.verdict, "remediated");

  const backdrop = parseHex(result.backdrop);
  assert.ok(luminanceOf(backdrop) < luminanceOf(LIGHT_TOOLBAR), "darkened");
  assert.notEqual(result.backdrop, "#1c1b22");
  const achieved = contrastRatio(WHITE, backdrop);
  assert.ok(
    achieved >= TARGET_CONTRAST && achieved < TARGET_CONTRAST + 0.5,
    `expected just over ${TARGET_CONTRAST}:1, got ${achieved}`
  );
});

test("when both directions work, the one closer to the toolbar wins", () => {
  // Grey 125 is one of the few tones both gradients can take to 4:1: it
  // needs nearly white or nearly #1c1b22. Which one wins depends on which
  // side of it the toolbar sits.
  const ink = glyph({ r: 125, g: 125, b: 125 });
  for (const [value, darker] of [
    [110, true],
    [200, false],
  ]) {
    const toolbar = { r: value, g: value, b: value };
    const result = evaluate(ink, toolbar);
    assert.equal(result.verdict, "remediated");
    assert.equal(
      luminanceOf(parseHex(result.backdrop)) < luminanceOf(toolbar),
      darker,
      `toolbar ${value} should get a ${darker ? "darker" : "lighter"} patch`
    );
  }
});

test("semi-transparent ink is judged as composited, not as authored", () => {
  // 50% black over a dark toolbar is even less visible than solid black.
  const result = evaluate(glyph({ r: 0, g: 0, b: 0 }, 0.5), DARK_TOOLBAR);
  assert.equal(result.verdict, "remediated");
});

test("the two gradients between them rescue any single-colour glyph", () => {
  // Every luminance clears 3:1 against white, or against #1c1b22, or both:
  // the bands overlap, so the pair leaves no gap. This is why
  // BACKDROP_ENDPOINTS holds exactly these two.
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

test("a split-tone icon is lifted to the bar, not maximised", () => {
  // Half the ink is rescued only by lighter backdrops and half only by darker
  // ones, so no backdrop gets past 50%. Reaching MIN_VISIBLE_INK is enough.
  const result = evaluate(
    tones([
      [0, 128],
      [188, 95],
      [160, 33],
    ]),
    { r: 85, g: 85, b: 85 }
  );
  assert.equal(result.verdict, "remediated");
  assert.ok(result.remediatedRatio >= MIN_VISIBLE_INK);
});

test("an icon no backdrop can rescue is reported rather than decorated", () => {
  // Ink this faint composites almost entirely to whatever is behind it.
  const result = evaluate(glyph(BLACK, 0.15), DARK_TOOLBAR);
  assert.equal(result.verdict, "unfixable");
});

test("an empty icon is skipped", () => {
  const result = evaluate(new Uint8ClampedArray(32 * 32 * 4), DARK_TOOLBAR);
  assert.equal(result.verdict, "skipped");
});
