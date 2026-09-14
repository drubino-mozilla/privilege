/**
 * icon-contrast: finds bookmarks-toolbar favicons that disappear into the
 * toolbar (a black glyph on a transparent background over a dark toolbar being
 * the canonical case) and paints a backdrop behind them.
 *
 * Entirely passive. The privileged half only enumerates the toolbar, reads
 * favicons out of Places, and sets inline styles; all of the judgement happens
 * here, in an ordinary extension page.
 */

import { evaluate } from "./analyze.js";

const SAMPLE_SIZE = 32;
const MAX_CACHE_ENTRIES = 256;

/** @type {Map<string, Uint8ClampedArray>} iconKey -> decoded pixels */
const pixelCache = new Map();
/** @type {Map<string, object>} `${iconKey}|${backgroundKey}` -> verdict */
const verdictCache = new Map();
/** windowId -> token of the most recently started scan */
const activeScans = new Map();

let scanCounter = 0;

/** Last verdict per bookmark, for inspection from the background page console. */
export const report = new Map();

function remember(cache, key, value) {
  cache.set(key, value);
  if (cache.size > MAX_CACHE_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
  return value;
}

async function decode(dataUrl) {
  const image = new Image();
  // SVG favicons are stored without intrinsic dimensions; seeding a size keeps
  // them from decoding to a zero-sized image.
  image.width = SAMPLE_SIZE;
  image.height = SAMPLE_SIZE;

  await new Promise((resolve, reject) => {
    image.onload = resolve;
    image.onerror = () => reject(new Error("favicon failed to decode"));
    image.src = dataUrl;
  });

  const canvas = new OffscreenCanvas(SAMPLE_SIZE, SAMPLE_SIZE);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.clearRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
  context.drawImage(image, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
  return context.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data;
}

async function pixelsFor(item) {
  const cached = pixelCache.get(item.iconKey);
  if (cached) {
    return cached;
  }
  const dataUrl = await browser.bookmarkToolbar.getIconDataUrl(
    item.guid,
    item.url
  );
  if (!dataUrl) {
    return null;
  }
  return remember(pixelCache, item.iconKey, await decode(dataUrl));
}

async function verdictFor(item, background, backgroundKey) {
  const cacheKey = `${item.iconKey}|${backgroundKey}`;
  const cached = verdictCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  const pixels = await pixelsFor(item);
  if (!pixels) {
    return null;
  }
  return remember(verdictCache, cacheKey, evaluate(pixels, background));
}

async function onScanNeeded({ windowId, background, items }) {
  const token = ++scanCounter;
  activeScans.set(windowId, token);

  const backgroundKey = `${background.r},${background.g},${background.b}`;
  const decorations = [];

  for (const item of items) {
    let verdict;
    try {
      verdict = await verdictFor(item, background, backgroundKey);
    } catch (error) {
      console.warn(`Privilege: could not evaluate ${item.url}`, error);
      continue;
    }
    if (!verdict) {
      continue;
    }
    report.set(item.guid, { url: item.url, background: backgroundKey, ...verdict });
    if (verdict.verdict === "remediated") {
      decorations.push({ guid: item.guid, backdrop: verdict.backdrop });
    }
  }

  // A newer scan for this window started while we were decoding.
  if (activeScans.get(windowId) !== token) {
    return;
  }
  activeScans.delete(windowId);

  await browser.bookmarkToolbar.applyDecorations(windowId, decorations);
}

export function start() {
  browser.bookmarkToolbar.onScanNeeded.addListener(context => {
    onScanNeeded(context).catch(error =>
      console.error("Privilege: icon-contrast scan failed", error)
    );
  });
}
