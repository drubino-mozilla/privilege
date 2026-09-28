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

// Backdrops aim past the bar, since a patch that only just clears 3:1 still
// reads as faint. MIN_CONTRAST remains the fallback when this is out of reach.
export const TARGET_CONTRAST = 4;

// Below this alpha a pixel contributes nothing a person would notice.
const ALPHA_FLOOR = 0.12;

// An icon is flagged when less than this share of its ink clears MIN_CONTRAST,
// and a backdrop has to lift at least this share past the contrast it aims for.
export const MIN_VISIBLE_INK = 0.4;

// When no backdrop can lift an icon to MIN_VISIBLE_INK, the best one has to buy
// at least this much extra visible ink to be worth painting; otherwise we leave
// the icon alone rather than add chrome for nothing.
const MIN_IMPROVEMENT = 0.15;

// Icons that are blank or near-blank after decoding are not worth judging.
const MIN_INK = 8;

// Backdrops are graded from the toolbar color toward one of these, stopping at
// the first shade that makes the icon legible, so the patch departs from the
// toolbar no further than it has to.
export const BACKDROP_ENDPOINTS = [
  { r: 255, g: 255, b: 255 },
  { r: 28, g: 27, b: 34 },
];

const BACKDROP_STEPS = 64;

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

function mix(from, to, t) {
  return {
    r: Math.round(from.r + (to.r - from.r) * t),
    g: Math.round(from.g + (to.g - from.g) * t),
    b: Math.round(from.b + (to.b - from.b) * t),
  };
}

export function toCss({ r, g, b }) {
  return "#" + [r, g, b].map(c => c.toString(16).padStart(2, "0")).join("");
}

/**
 * @param {Uint8ClampedArray} pixels RGBA, as returned by getImageData.
 * @param {{r: number, g: number, b: number}} background
 * @param {number} [minContrast]
 * @returns {{ink: number, visibleRatio: number, transparency: number}}
 *   `ink` is alpha-weighted pixel count, so faint antialiasing counts for
 *   less than solid coverage. `visibleRatio` is the share of that ink which
 *   clears `minContrast` once composited onto `background`.
 */
export function measure(pixels, background, minContrast = MIN_CONTRAST) {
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
    if (ratio(relativeLuminance(r, g, b), backgroundLuminance) >= minContrast) {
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
 * Walks from the toolbar color toward each backdrop endpoint, scoring every
 * shade at `minContrast`. Visibility is not monotonic along a gradient (ink
 * lighter than the toolbar fades out before it comes back), so each direction
 * is walked step by step rather than bisected.
 *
 * `gentlest` is, of the shades that lift the icon to MIN_VISIBLE_INK, the one
 * with the least contrast against the toolbar itself. `strongest` is the shade
 * with the most visible ink, whether or not it reaches the bar.
 */
function searchBackdrops(pixels, background, minContrast) {
  let gentlest = null;
  let strongest = null;
  for (const endpoint of BACKDROP_ENDPOINTS) {
    for (let step = 1; step <= BACKDROP_STEPS; step++) {
      const rgb = mix(background, endpoint, step / BACKDROP_STEPS);
      const { visibleRatio } = measure(pixels, rgb, minContrast);
      if (!strongest || visibleRatio > strongest.visibleRatio) {
        strongest = { rgb, visibleRatio };
      }
      if (visibleRatio >= MIN_VISIBLE_INK) {
        const departure = contrastRatio(rgb, background);
        if (!gentlest || departure < gentlest.departure) {
          gentlest = { rgb, visibleRatio, departure };
        }
        break;
      }
    }
  }
  return { gentlest, strongest };
}

/**
 * Decides whether an icon needs help against a given toolbar color, and which
 * backdrop to give it. Candidate backdrops are scored with the same measure()
 * the problem was detected with, so the fix is judged on the same terms as the
 * diagnosis.
 *
 * The preferred fix is the gentlest backdrop that makes the icon legible at
 * TARGET_CONTRAST, then at MIN_CONTRAST if the target is out of reach.
 */
export function evaluate(pixels, background) {
  const current = measure(pixels, background);

  if (current.ink < MIN_INK) {
    return { verdict: "skipped", visibleRatio: current.visibleRatio };
  }
  if (current.visibleRatio >= MIN_VISIBLE_INK) {
    return { verdict: "ok", visibleRatio: current.visibleRatio };
  }

  const remediated = chosen => ({
    verdict: "remediated",
    backdrop: toCss(chosen.rgb),
    visibleRatio: current.visibleRatio,
    remediatedRatio: chosen.visibleRatio,
  });

  const target = searchBackdrops(pixels, background, TARGET_CONTRAST);
  if (target.gentlest) {
    return remediated(target.gentlest);
  }
  const fallback = searchBackdrops(pixels, background, MIN_CONTRAST);
  if (fallback.gentlest) {
    return remediated(fallback.gentlest);
  }

  // No shade reaches the bar, so settle for whichever helps most, provided it
  // helps enough to be worth painting.
  if (fallback.strongest.visibleRatio < current.visibleRatio + MIN_IMPROVEMENT) {
    return { verdict: "unfixable", visibleRatio: current.visibleRatio };
  }
  return remediated(fallback.strongest);
}
