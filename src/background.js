/**
 * Privilege bootstraps each customization independently, so one broken feature
 * cannot take the rest of the add-on down with it.
 */

import * as iconContrast from "./features/icon-contrast/index.js";
import * as bookmarkAppearance from "./features/bookmark-appearance/index.js";

const features = [
  { id: "icon-contrast", module: iconContrast },
  { id: "bookmark-appearance", module: bookmarkAppearance },
];

const started = {};

for (const { id, module } of features) {
  try {
    module.start();
    started[id] = module;
  } catch (error) {
    console.error(`Privilege: failed to start "${id}"`, error);
  }
}

// Inspect from about:debugging -> Privilege -> Inspect, e.g.
//   [...privilege["icon-contrast"].report.values()]
globalThis.privilege = started;
