/**
 * Pure pixel math for the icon-contrast feature. No browser APIs here, so this
 * module can be exercised on its own.
 *
 * The model is deliberately literal: composite the favicon onto whatever color
 * the toolbar actually paints, then ask how much of the icon's ink survives as
 * something the eye can separate from that background.
 */

// WCAG 2.1 SC 1.4.11 asks for 3:1 between a graphical object and its adjacent
// color. Text thresholds (4.5, 7) are not the right bar for a 16px glyph.
export const MIN_CONTRAST = 3;

// Below this alpha a pixel contributes nothing a person would notice.
const ALPHA_FLOOR = 0.12;

// An icon is flagged when less than this share of its ink clears MIN_CONTRAST.
export const MIN_VISIBLE_INK = 0.4;

// A backdrop has to buy at least this much extra visible ink to be worth
// painting; otherwise we leave the icon alone rather than add chrome for
// nothing.
const MIN_IMPROVEMENT = 0.15;

// Icons that are blank or near-blank after decoding are not worth judging.
const MIN_INK = 8;

export const BACKDROPS = [
  { css: "#ffffff", rgb: { r: 255, g: 255, b: 255 } },
  { css: "#1c1b22", rgb: { r: 28, g: 27, b: 34 } },
];

function srgbToLinear(channel) {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(r, g, b) {
  return (
    0.2126 * srgbToLinear(r) +
    0.7152 * srgbToLinear(g) +
    0.0722 * srgbToLinear(b)
  );
}

function ratio(luminanceA, luminanceB) {
  return (
    (Math.max(luminanceA, luminanceB) + 0.05) /
    (Math.min(luminanceA, luminanceB) + 0.05)
  );
}

export function contrastRatio(a, b) {
  return ratio(
    relativeLuminance(a.r, a.g, a.b),
    relativeLuminance(b.r, b.g, b.b)
  );
}

/**
 * @param {Uint8ClampedArray} pixels RGBA, as returned by getImageData.
 * @param {{r: number, g: number, b: number}} background
 * @returns {{ink: number, visibleRatio: number, transparency: number}}
 *   `ink` is alpha-weighted pixel count, so faint antialiasing counts for
 *   less than solid coverage. `visibleRatio` is the share of that ink which
 *   clears MIN_CONTRAST once composited onto `background`.
 */
export function measure(pixels, background) {
  const backgroundLuminance = relativeLuminance(
    background.r,
    background.g,
    background.b
  );
  let ink = 0;
  let visibleInk = 0;
  let transparent = 0;

  for (let i = 0; i < pixels.length; i += 4) {
    const alpha = pixels[i + 3] / 255;
    if (alpha < ALPHA_FLOOR) {
      transparent++;
      continue;
    }
    const r = pixels[i] * alpha + background.r * (1 - alpha);
    const g = pixels[i + 1] * alpha + background.g * (1 - alpha);
    const b = pixels[i + 2] * alpha + background.b * (1 - alpha);
    ink += alpha;
    if (ratio(relativeLuminance(r, g, b), backgroundLuminance) >= MIN_CONTRAST) {
      visibleInk += alpha;
    }
  }

  return {
    ink,
    visibleRatio: ink > 0 ? visibleInk / ink : 0,
    transparency: transparent / (pixels.length / 4),
  };
}

/**
 * Decides whether an icon needs help against a given toolbar color, and which
 * backdrop would help most. Candidate backdrops are scored with the same
 * measure() the problem was detected with, so the fix is judged on the same
 * terms as the diagnosis.
 */
export function evaluate(pixels, background) {
  const current = measure(pixels, background);

  if (current.ink < MIN_INK) {
    return { verdict: "skipped", visibleRatio: current.visibleRatio };
  }
  if (current.visibleRatio >= MIN_VISIBLE_INK) {
    return { verdict: "ok", visibleRatio: current.visibleRatio };
  }

  let best = null;
  for (const candidate of BACKDROPS) {
    const result = measure(pixels, candidate.rgb);
    if (!best || result.visibleRatio > best.visibleRatio) {
      best = { backdrop: candidate.css, visibleRatio: result.visibleRatio };
    }
  }

  if (best.visibleRatio < current.visibleRatio + MIN_IMPROVEMENT) {
    return { verdict: "unfixable", visibleRatio: current.visibleRatio };
  }

  return {
    verdict: "remediated",
    backdrop: best.backdrop,
    visibleRatio: current.visibleRatio,
    remediatedRatio: best.visibleRatio,
  };
}
