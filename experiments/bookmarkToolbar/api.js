"use strict";

/* globals ExtensionAPI, ExtensionCommon, Services, ChromeUtils */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  PlacesUtils: "resource://gre/modules/PlacesUtils.sys.mjs",
});

const BROWSER_WINDOW_TYPE = "navigator:browser";
const TOOLBAR_ITEMS_ID = "PlacesToolbarItems";
const SCAN_DEBOUNCE_MS = 250;
const ICON_TTL_MS = 15 * 60 * 1000;
const DECORATED_ATTR = "privilege-contrast-backdrop";

// Used only when a theme paints the toolbar with an image and leaves every
// background-color in the ancestor chain translucent.
const FALLBACK_LIGHT = { r: 249, g: 249, b: 251 };
const FALLBACK_DARK = { r: 28, g: 27, b: 34 };

/** @type {Map<string, {key: string, dataUrl: string, expires: number}>} */
const iconCache = new Map();

function parseColor(value) {
  if (typeof value != "string" || !value.startsWith("rgb")) {
    return null;
  }
  const parts = value.match(/[\d.]+/g);
  if (!parts || parts.length < 3) {
    return null;
  }
  return {
    r: parseFloat(parts[0]),
    g: parseFloat(parts[1]),
    b: parseFloat(parts[2]),
    a: parts.length > 3 ? parseFloat(parts[3]) : 1,
  };
}

function composite(over, under) {
  const a = over.a;
  return {
    r: over.r * a + under.r * (1 - a),
    g: over.g * a + under.g * (1 - a),
    b: over.b * a + under.b * (1 - a),
    a: 1,
  };
}

async function getIconInfo(url) {
  const cached = iconCache.get(url);
  if (cached && cached.expires > Date.now()) {
    return cached;
  }
  let uri;
  try {
    uri = Services.io.newURI(url);
  } catch (e) {
    return null;
  }
  let favicon;
  try {
    favicon = await lazy.PlacesUtils.favicons.getFaviconForPage(uri);
  } catch (e) {
    return null;
  }
  if (!favicon) {
    return null;
  }
  const dataUrl = favicon.dataURI.spec;
  const info = {
    // Deliberately avoids favicon.rawData, which marshals the whole buffer.
    key: `${favicon.uri.spec}|${favicon.width}|${dataUrl.length}`,
    dataUrl,
    expires: Date.now() + ICON_TTL_MS,
  };
  iconCache.set(url, info);
  return info;
}

class TrackedWindow {
  constructor(id, win, onChanged) {
    this.id = id;
    this.win = win;
    this.onChanged = onChanged;
    this.root = win.document.getElementById(TOOLBAR_ITEMS_ID);
    /** @type {Map<string, string>} guid -> CSS color */
    this.decorations = new Map();
    this.debounceTimer = null;
    this.destroyed = false;

    this.handleEvent = this.handleEvent.bind(this);
    this.schedule = this.schedule.bind(this);

    this.observer = new win.MutationObserver(() => {
      // Re-apply synchronously so rebuilt buttons never paint undecorated,
      // then let the add-on re-evaluate on its own schedule.
      this.applyDecorations();
      this.schedule();
    });
    this.observer.observe(this.root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["image"],
    });

    this.win.addEventListener("windowlwthemeupdate", this.schedule);
    this.colorSchemeQuery = win.matchMedia("(prefers-color-scheme: dark)");
    this.colorSchemeQuery.addEventListener("change", this.schedule);
    this.win.addEventListener("unload", this.handleEvent, { once: true });
  }

  handleEvent() {
    this.onChanged(this, { closed: true });
  }

  schedule() {
    if (this.destroyed) {
      return;
    }
    if (this.debounceTimer) {
      this.win.clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = this.win.setTimeout(() => {
      this.debounceTimer = null;
      this.onChanged(this, { closed: false });
    }, SCAN_DEBOUNCE_MS);
  }

  /**
   * Walks up from the toolbar looking for something opaque to paint on, then
   * composites every translucent layer above it back down. Returns what the
   * user actually sees behind a favicon.
   */
  resolveBackground() {
    const layers = [];
    let base = null;
    let node = this.root;
    while (node) {
      const color = parseColor(this.win.getComputedStyle(node).backgroundColor);
      if (color && color.a > 0) {
        if (color.a >= 1) {
          base = color;
          break;
        }
        layers.push(color);
      }
      node = node.parentElement;
    }
    if (!base) {
      base = this.colorSchemeQuery.matches
        ? { ...FALLBACK_DARK, a: 1 }
        : { ...FALLBACK_LIGHT, a: 1 };
    }
    for (let i = layers.length - 1; i >= 0; i--) {
      base = composite(layers[i], base);
    }
    return {
      r: Math.round(base.r),
      g: Math.round(base.g),
      b: Math.round(base.b),
    };
  }

  *visibleItems() {
    for (const child of this.root.children) {
      const node = child._placesNode;
      if (!node || !lazy.PlacesUtils.nodeIsURI(node)) {
        continue;
      }
      // _applyChildVisibility hides everything past the overflow point.
      if (child.style.visibility == "hidden") {
        continue;
      }
      yield { child, node };
    }
  }

  async collect() {
    const items = [];
    // Snapshot before awaiting: this.root.children is live, and the toolbar
    // rebuilds itself freely while we are off reading Places.
    for (const { node } of [...this.visibleItems()]) {
      const icon = await getIconInfo(node.uri);
      if (this.destroyed) {
        return null;
      }
      // No stored icon means the default favicon, which is a chrome SVG that
      // already follows the theme.
      if (!icon) {
        continue;
      }
      items.push({
        guid: node.bookmarkGuid,
        url: node.uri,
        iconKey: icon.key,
      });
    }
    return {
      windowId: this.id,
      background: this.resolveBackground(),
      items,
    };
  }

  setDecorations(decorations) {
    this.decorations.clear();
    for (const { guid, backdrop } of decorations) {
      if (guid && backdrop) {
        this.decorations.set(guid, backdrop);
      }
    }
    this.applyDecorations();
  }

  applyDecorations() {
    if (this.destroyed) {
      return;
    }
    for (const child of this.root.children) {
      const guid = child._placesNode?.bookmarkGuid;
      const backdrop = guid ? this.decorations.get(guid) : null;
      const wasDecorated = child.hasAttribute(DECORATED_ATTR);
      if (!backdrop && !wasDecorated) {
        continue;
      }
      const icon = child.querySelector(".toolbarbutton-icon");
      if (!icon) {
        continue;
      }
      if (backdrop) {
        icon.style.backgroundColor = backdrop;
        icon.style.borderRadius = "3px";
        // A spread-only shadow extends the patch past the 16x16 icon box
        // without disturbing toolbar layout or the overflow calculation.
        icon.style.boxShadow = `0 0 0 2px ${backdrop}`;
        child.setAttribute(DECORATED_ATTR, backdrop);
      } else {
        icon.style.removeProperty("background-color");
        icon.style.removeProperty("border-radius");
        icon.style.removeProperty("box-shadow");
        child.removeAttribute(DECORATED_ATTR);
      }
    }
  }

  destroy() {
    if (this.destroyed) {
      return;
    }
    this.decorations.clear();
    try {
      this.applyDecorations();
    } catch (e) {
      // The window may already be tearing down.
    }
    this.destroyed = true;
    if (this.debounceTimer) {
      this.win.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.observer.disconnect();
    this.win.removeEventListener("windowlwthemeupdate", this.schedule);
    this.colorSchemeQuery.removeEventListener("change", this.schedule);
    this.win.removeEventListener("unload", this.handleEvent);
  }
}

class ToolbarWatcher {
  constructor() {
    /** @type {Map<number, TrackedWindow>} */
    this.windows = new Map();
    this.listeners = new Set();
    this.nextId = 1;
    this.running = false;

    this.onWindowChanged = this.onWindowChanged.bind(this);
    this.windowListener = {
      onOpenWindow: appWindow => {
        const win = appWindow.docShell.domWindow;
        win.addEventListener("load", () => this.track(win), { once: true });
      },
      onCloseWindow: () => {},
    };
    this.faviconObserver = () => {
      iconCache.clear();
      this.rescan();
    };
  }

  start() {
    if (this.running) {
      return;
    }
    this.running = true;
    for (const win of Services.wm.getEnumerator(BROWSER_WINDOW_TYPE)) {
      this.track(win);
    }
    Services.wm.addListener(this.windowListener);
    Services.obs.addObserver(this.faviconObserver, "places-favicons-expired");
  }

  stop() {
    if (!this.running) {
      return;
    }
    this.running = false;
    Services.wm.removeListener(this.windowListener);
    Services.obs.removeObserver(this.faviconObserver, "places-favicons-expired");
    for (const tracked of this.windows.values()) {
      tracked.destroy();
    }
    this.windows.clear();
    iconCache.clear();
  }

  track(win) {
    if (!this.running || win.closed) {
      return;
    }
    const type = win.document.documentElement?.getAttribute("windowtype");
    if (type != BROWSER_WINDOW_TYPE) {
      return;
    }
    for (const tracked of this.windows.values()) {
      if (tracked.win === win) {
        return;
      }
    }
    if (!win.document.getElementById(TOOLBAR_ITEMS_ID)) {
      return;
    }
    const id = this.nextId++;
    const tracked = new TrackedWindow(id, win, this.onWindowChanged);
    this.windows.set(id, tracked);
    tracked.schedule();
  }

  onWindowChanged(tracked, { closed }) {
    if (closed) {
      tracked.destroy();
      this.windows.delete(tracked.id);
      return;
    }
    this.emit(tracked).catch(console.error);
  }

  async emit(tracked) {
    if (!this.listeners.size) {
      return;
    }
    let context;
    try {
      context = await tracked.collect();
    } catch (e) {
      // Most likely the window went away mid-scan.
      console.error(e);
      return;
    }
    if (!context) {
      return;
    }
    for (const listener of this.listeners) {
      try {
        listener(context);
      } catch (e) {
        console.error(e);
      }
    }
  }

  rescan() {
    for (const tracked of this.windows.values()) {
      tracked.schedule();
    }
  }

  addListener(listener) {
    this.listeners.add(listener);
    this.rescan();
  }

  removeListener(listener) {
    this.listeners.delete(listener);
  }
}

const watcher = new ToolbarWatcher();

this.bookmarkToolbar = class extends ExtensionAPI {
  onStartup() {
    watcher.start();
  }

  onShutdown() {
    watcher.stop();
  }

  getAPI(context) {
    // start() is idempotent; onStartup only runs for the "startup" event
    // registration, and the background page can beat it on a cold start.
    watcher.start();

    return {
      bookmarkToolbar: {
        onScanNeeded: new ExtensionCommon.EventManager({
          context,
          name: "bookmarkToolbar.onScanNeeded",
          register: fire => {
            const listener = scanContext => fire.async(scanContext);
            watcher.addListener(listener);
            return () => watcher.removeListener(listener);
          },
        }).api(),

        async getIconDataUrl(url) {
          const info = await getIconInfo(url);
          return info ? info.dataUrl : null;
        },

        async applyDecorations(windowId, decorations) {
          watcher.windows.get(windowId)?.setDecorations(decorations);
        },

        async rescan() {
          watcher.rescan();
        },
      },
    };
  }
};
