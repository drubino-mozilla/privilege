"use strict";

/* globals ExtensionAPI, ExtensionCommon, Services, ChromeUtils, Cc, Ci, IOUtils */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  PlacesUtils: "resource://gre/modules/PlacesUtils.sys.mjs",
});

const BROWSER_WINDOW_TYPE = "navigator:browser";
const TOOLBAR_ITEMS_ID = "PlacesToolbarItems";
const PANEL_CONTENT_ID = "editBookmarkPanelContent";
const BOOKMARK_PROPERTIES_URI =
  "chrome://browser/content/places/bookmarkProperties.xhtml";
const HTML_NS = "http://www.w3.org/1999/xhtml";

const SCAN_DEBOUNCE_MS = 250;
const ICON_TTL_MS = 15 * 60 * 1000;
const MAX_ICON_BYTES = 2 * 1024 * 1024;
const PREVIEW_SIZE = 16;

const STYLED_ATTR = "privilege-styled";
const ROW_CLASS = "privilege-appearance-row";
const ICON_SELECTOR = ".toolbarbutton-icon";
const ICON_IMAGE_SELECTOR = ".toolbarbutton-icon-image";
const TEXT_SELECTOR = ".toolbarbutton-text";

// Used only when a theme paints the toolbar with an image and leaves every
// background-color in the ancestor chain translucent.
const FALLBACK_LIGHT = { r: 249, g: 249, b: 251 };
const FALLBACK_DARK = { r: 28, g: 27, b: 34 };

const IMAGE_TYPES = {
  png: "image/png",
  gif: "image/gif",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  svg: "image/svg+xml",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
};

/** @type {Map<string, {key: string, dataUrl: string, expires: number}>} */
const iconCache = new Map();

/** Per-bookmark customizations, keyed by guid. Owned by the add-on's storage. */
const appearance = new Map();

// ---------------------------------------------------------------------------
// Colour
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Icons
// ---------------------------------------------------------------------------

function cssUrl(dataUrl) {
  return `url("${dataUrl.replace(/[\\"]/g, "\\$&")}")`;
}

async function getStoredIconInfo(url) {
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

/**
 * The icon a toolbar item actually renders: a user-chosen one when there is
 * one, otherwise whatever Places has stored. Custom icons are reported the same
 * way as favicons so contrast analysis treats them identically.
 */
async function getEffectiveIconInfo(guid, url) {
  const custom = appearance.get(guid)?.icon;
  if (custom) {
    return { key: `custom|${guid}|${custom.length}`, dataUrl: custom, custom: true };
  }
  const stored = await getStoredIconInfo(url);
  return stored ? { ...stored, custom: false } : null;
}

// ---------------------------------------------------------------------------
// Styling toolbar items
// ---------------------------------------------------------------------------

/**
 * The element that actually draws a toolbar item's icon. Since bug 2084655,
 * .toolbarbutton-icon is a box that keeps the background and radius, and the
 * 16px sizing lives on an inner .toolbarbutton-icon-image. Replacing the box's
 * content would discard that sizing and show a custom icon at full size.
 * Earlier builds have no inner image, so the icon is its own image.
 */
function iconImageOf(icon) {
  return icon?.querySelector(ICON_IMAGE_SELECTOR) ?? icon;
}

function clearItemStyles(child) {
  const icon = child.querySelector(ICON_SELECTOR);
  const text = child.querySelector(TEXT_SELECTOR);
  for (const property of [
    "background-color",
    "border-radius",
    "box-shadow",
    "content",
    "margin-inline-end",
  ]) {
    icon?.style.removeProperty(property);
  }
  iconImageOf(icon)?.style.removeProperty("content");
  for (const property of [
    "width",
    "min-width",
    "max-width",
    "flex",
    "margin",
    "overflow",
  ]) {
    text?.style.removeProperty(property);
  }
  child.removeAttribute(STYLED_ATTR);
}

function applyItemStyles(child, state) {
  if (!state || (!state.backdrop && !state.hideLabel && !state.icon)) {
    if (child.hasAttribute(STYLED_ATTR)) {
      clearItemStyles(child);
    }
    return;
  }

  const icon = child.querySelector(ICON_SELECTOR);
  const text = child.querySelector(TEXT_SELECTOR);

  if (icon) {
    if (state.backdrop) {
      icon.style.setProperty("background-color", state.backdrop, "important");
      icon.style.setProperty("border-radius", "3px", "important");
      // A spread-only shadow extends the patch past the 16x16 icon box without
      // disturbing toolbar layout or the overflow calculation.
      icon.style.setProperty(
        "box-shadow",
        `0 0 0 2px ${state.backdrop}`,
        "important"
      );
    } else {
      icon.style.removeProperty("background-color");
      icon.style.removeProperty("border-radius");
      icon.style.removeProperty("box-shadow");
    }

    const image = iconImageOf(icon);
    if (state.icon) {
      // Element replacement outranks the `src` the toolbar inherits from the
      // item's `image` attribute, so this survives every rebuild path.
      image.style.setProperty("content", cssUrl(state.icon), "important");
    } else {
      image.style.removeProperty("content");
    }

    // The 4px gap after the icon keys off the label *attribute*, not whether
    // the label is visible, so it has to be zeroed separately.
    if (state.hideLabel) {
      icon.style.setProperty("margin-inline-end", "0", "important");
    } else {
      icon.style.removeProperty("margin-inline-end");
    }
  }

  if (text) {
    if (state.hideLabel) {
      // Collapse rather than remove. fillInBHTooltip only shows a folder's
      // tooltip when scrollWidth > clientWidth, and display:none zeroes both,
      // which would leave unlabelled folders unidentifiable.
      text.style.setProperty("width", "0", "important");
      text.style.setProperty("min-width", "0", "important");
      text.style.setProperty("max-width", "0", "important");
      text.style.setProperty("flex", "0 0 0", "important");
      text.style.setProperty("margin", "0", "important");
      text.style.setProperty("overflow", "hidden", "important");
    } else {
      for (const property of [
        "width",
        "min-width",
        "max-width",
        "flex",
        "margin",
        "overflow",
      ]) {
        text.style.removeProperty(property);
      }
    }
  }

  child.setAttribute(STYLED_ATTR, "");
}

// ---------------------------------------------------------------------------
// Toolbar tracking
// ---------------------------------------------------------------------------

class TrackedWindow {
  constructor(id, win, onChanged) {
    this.id = id;
    this.win = win;
    this.onChanged = onChanged;
    this.root = win.document.getElementById(TOOLBAR_ITEMS_ID);
    /** @type {Map<string, string>} guid -> backdrop colour */
    this.decorations = new Map();
    this.debounceTimer = null;
    this.destroyed = false;

    this.handleEvent = this.handleEvent.bind(this);
    this.schedule = this.schedule.bind(this);

    // #editBookmarkPanel lives in a lazily-instantiated <html:template>, so it
    // does not exist at window load. By the time it is being shown it does.
    this.onPopupShowing = event => {
      if (event.target.id == "editBookmarkPanel") {
        this.onChanged(this, { editPanelReady: true });
      }
    };
    win.document.addEventListener("popupshowing", this.onPopupShowing, true);

    this.observer = new win.MutationObserver(() => {
      // Re-apply synchronously so rebuilt buttons never paint unstyled, then
      // let the add-on re-evaluate on its own schedule.
      this.applyStyles();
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
   * user actually sees behind an icon.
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
      const guid = node.bookmarkGuid;
      const icon = await getEffectiveIconInfo(guid, node.uri);
      if (this.destroyed) {
        return null;
      }
      // No icon at all means the default favicon, which is a chrome SVG that
      // already follows the theme.
      if (!icon) {
        continue;
      }
      items.push({
        guid,
        url: node.uri,
        iconKey: icon.key,
        custom: icon.custom,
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
    this.applyStyles();
  }

  applyStyles() {
    if (this.destroyed) {
      return;
    }
    for (const child of this.root.children) {
      const guid = child._placesNode?.bookmarkGuid;
      if (!guid) {
        if (child.hasAttribute(STYLED_ATTR)) {
          clearItemStyles(child);
        }
        continue;
      }
      const record = appearance.get(guid);
      applyItemStyles(child, {
        backdrop: this.decorations.get(guid) || null,
        hideLabel: !!record?.hideLabel,
        icon: record?.icon || null,
      });
    }
  }

  destroy() {
    if (this.destroyed) {
      return;
    }
    this.decorations.clear();
    try {
      for (const child of this.root.children) {
        if (child.hasAttribute(STYLED_ATTR)) {
          clearItemStyles(child);
        }
      }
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
    this.win.document.removeEventListener(
      "popupshowing",
      this.onPopupShowing,
      true
    );
  }
}

// ---------------------------------------------------------------------------
// File picking
// ---------------------------------------------------------------------------

async function pickIconDataUrl(win) {
  const picker = Cc["@mozilla.org/filepicker;1"].createInstance(
    Ci.nsIFilePicker
  );
  picker.init(win.browsingContext, "Choose a bookmark icon", Ci.nsIFilePicker.modeOpen);
  picker.appendFilters(Ci.nsIFilePicker.filterImages);

  const result = await new Promise(resolve =>
    picker.open(status => resolve(status))
  );
  if (result != Ci.nsIFilePicker.returnOK || !picker.file) {
    return null;
  }

  const path = picker.file.path;
  const { size } = await IOUtils.stat(path);
  if (size > MAX_ICON_BYTES) {
    throw new Error(`Image is too large (${size} bytes)`);
  }

  const extension = path.split(".").pop().toLowerCase();
  const mimeType = IMAGE_TYPES[extension];
  if (!mimeType) {
    throw new Error(`Unsupported image type: .${extension}`);
  }

  const bytes = await IOUtils.read(path);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  // The add-on normalises this to a fixed size before storing it; this is just
  // the handoff.
  return `data:${mimeType};base64,${win.btoa(binary)}`;
}

// ---------------------------------------------------------------------------
// Edit Bookmark panel
// ---------------------------------------------------------------------------

/**
 * Appends an Appearance section to a document's Edit Bookmark panel. Both the
 * star panel in browser.xhtml and the bookmarkProperties dialog include the
 * same markup and drive the same gEditItemOverlay, so one implementation
 * serves both.
 */
class AppearancePanel {
  constructor(doc, host) {
    this.doc = doc;
    this.win = doc.defaultView;
    this.host = host;
    this.guid = null;
    this.destroyed = false;
    this.rows = [];

    this.content = doc.getElementById(PANEL_CONTENT_ID);
    this.overlay = this.win.gEditItemOverlay;

    this.build();
    this.wrapOverlay();
    this.refresh();
  }

  xul(name, attributes = {}) {
    const element = this.doc.createXULElement(name);
    for (const [key, value] of Object.entries(attributes)) {
      element.setAttribute(key, value);
    }
    return element;
  }

  build() {
    const heading = this.xul("label", {
      value: "Appearance",
      control: "privilege-choose-icon",
      class: ROW_CLASS,
    });

    const iconRow = this.xul("hbox", { class: ROW_CLASS, align: "center" });

    // Built-in chrome:// icons. These paint with context-fill, which is black
    // without -moz-context-properties, and that can't be set from script
    // because CSSOM only accepts properties enabled for web content. Using the
    // icon as a mask over currentColor gets the same result with standard CSS.
    this.preview = this.doc.createElementNS(HTML_NS, "div");
    this.preview.className = "privilege-icon-preview";
    this.preview.style.backgroundColor = "currentColor";
    this.preview.style.maskPosition = "center";
    this.preview.style.maskSize = "contain";
    this.preview.style.maskRepeat = "no-repeat";

    // Everything else. bookmarkProperties.xhtml has a `default-src chrome:`
    // CSP, which blocks data: and page-icon: images outright, so those are
    // decoded in a browser window and drawn here instead.
    this.previewCanvas = this.doc.createElementNS(HTML_NS, "canvas");

    for (const element of [this.preview, this.previewCanvas]) {
      element.style.width = `${PREVIEW_SIZE}px`;
      element.style.height = `${PREVIEW_SIZE}px`;
      element.style.marginInlineEnd = "8px";
    }

    this.chooseButton = this.xul("button", {
      id: "privilege-choose-icon",
      label: "Choose Image\u2026",
    });
    this.resetButton = this.xul("button", {
      id: "privilege-reset-icon",
      label: "Use Default",
    });
    this.resetButton.style.marginInlineStart = "4px";

    iconRow.append(
      this.preview,
      this.previewCanvas,
      this.chooseButton,
      this.resetButton
    );

    this.hideLabelCheckbox = this.xul("checkbox", {
      id: "privilege-hide-label",
      class: ROW_CLASS,
      label: "Hide label in the bookmarks toolbar",
    });

    this.caption = this.xul("label", {
      class: `${ROW_CLASS} caption-label`,
      value: "Appearance applies wherever this item shows in the bookmarks toolbar.",
    });

    this.rows = [heading, iconRow, this.hideLabelCheckbox, this.caption];
    this.content.append(...this.rows);

    this.chooseButton.addEventListener("command", () =>
      this.onChooseIcon().catch(console.error)
    );
    this.resetButton.addEventListener("command", () => this.onResetIcon());
    this.hideLabelCheckbox.addEventListener("command", () =>
      this.onToggleLabel()
    );
  }

  wrapOverlay() {
    const overlay = this.overlay;
    if (!overlay || overlay._privilegeWrapped) {
      return;
    }
    const panel = this;
    const originalInit = overlay.initPanel;
    const originalUninit = overlay.uninitPanel;

    overlay.initPanel = async function (...args) {
      const result = await originalInit.apply(this, args);
      try {
        panel.refresh();
      } catch (e) {
        console.error(e);
      }
      return result;
    };
    overlay.uninitPanel = function (...args) {
      const result = originalUninit.apply(this, args);
      try {
        panel.refresh();
      } catch (e) {
        console.error(e);
      }
      return result;
    };

    overlay._privilegeWrapped = { originalInit, originalUninit };
  }

  unwrapOverlay() {
    const wrapped = this.overlay?._privilegeWrapped;
    if (!wrapped) {
      return;
    }
    this.overlay.initPanel = wrapped.originalInit;
    this.overlay.uninitPanel = wrapped.originalUninit;
    delete this.overlay._privilegeWrapped;
  }

  /** The item currently loaded in the panel, or null if it takes no styling. */
  currentTarget() {
    const info = this.overlay?._paneInfo;
    if (!info || !info.isItem || info.bulkTagging || info.isTag) {
      return null;
    }
    if (!info.itemGuid || info.isFolderShortcut) {
      return null;
    }
    return { guid: info.itemGuid, uri: info.isURI ? info.uri?.spec : null };
  }

  refresh() {
    if (this.destroyed) {
      return;
    }
    const target = this.currentTarget();
    this.guid = target?.guid ?? null;
    this.uri = target?.uri ?? null;

    for (const row of this.rows) {
      row.hidden = !target;
    }
    if (!target) {
      return;
    }

    const record = appearance.get(this.guid);
    this.hideLabelCheckbox.checked = !!record?.hideLabel;
    this.resetButton.disabled = !record?.icon;
    this.showPreview(
      record?.icon || (this.uri ? `page-icon:${this.uri}` : null)
    ).catch(console.error);
  }

  showBuiltinPreview() {
    const src = this.uri
      ? "chrome://global/skin/icons/defaultFavicon.svg"
      : "chrome://global/skin/icons/folder.svg";
    this.preview.style.maskImage = `url("${src}")`;
    this.preview.hidden = false;
    this.previewCanvas.hidden = true;
  }

  async showPreview(src) {
    const token = (this.previewToken = {});
    if (!src) {
      this.showBuiltinPreview();
      return;
    }

    const host =
      Services.wm.getMostRecentWindow(BROWSER_WINDOW_TYPE) ??
      Services.appShell.hiddenDOMWindow;
    const image = new host.Image();
    image.src = src;
    try {
      await image.decode();
    } catch (e) {
      if (token == this.previewToken && !this.destroyed) {
        this.showBuiltinPreview();
      }
      return;
    }
    if (token != this.previewToken || this.destroyed) {
      return;
    }

    const canvas = this.previewCanvas;
    const pixels = Math.round(PREVIEW_SIZE * this.win.devicePixelRatio);
    canvas.width = pixels;
    canvas.height = pixels;
    const context = canvas.getContext("2d");
    context.clearRect(0, 0, pixels, pixels);
    context.drawImage(image, 0, 0, pixels, pixels);
    canvas.hidden = false;
    this.preview.hidden = true;
  }

  async onChooseIcon() {
    // The star panel is a popup, so the native file picker can close it and
    // uninit the overlay before the user has chosen anything.
    const guid = this.guid;
    if (!guid) {
      return;
    }
    const dataUrl = await pickIconDataUrl(this.win);
    if (!dataUrl) {
      return;
    }
    this.host.updateAppearance(guid, { icon: dataUrl });
    this.refresh();
  }

  onResetIcon() {
    if (!this.guid) {
      return;
    }
    this.host.updateAppearance(this.guid, { icon: null });
    this.refresh();
  }

  onToggleLabel() {
    if (!this.guid) {
      return;
    }
    this.host.updateAppearance(this.guid, {
      hideLabel: this.hideLabelCheckbox.checked,
    });
  }

  destroy() {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.unwrapOverlay();
    for (const row of this.rows) {
      row.remove();
    }
    this.rows = [];
  }
}

// ---------------------------------------------------------------------------
// Watcher
// ---------------------------------------------------------------------------

class ToolbarWatcher {
  constructor() {
    /** @type {Map<number, TrackedWindow>} */
    this.windows = new Map();
    /** @type {Set<AppearancePanel>} */
    this.panels = new Set();
    this.scanListeners = new Set();
    this.appearanceListeners = new Set();
    this.nextId = 1;
    this.running = false;

    this.onWindowChanged = this.onWindowChanged.bind(this);

    // Waiting for delayed startup rather than "load" also covers the cold-start
    // case: the add-on can start while the first window is still loading, so
    // it is already enumerable but not yet trackable, and it will never fire a
    // window-opened notification.
    this.windowReadyObserver = win => {
      if (win) {
        this.track(win);
      }
    };

    this.faviconObserver = () => {
      iconCache.clear();
      this.rescan();
    };

    // bookmarkProperties.xhtml loads as a SubDialog inside the browser window
    // (or a standalone dialog from the Library), so it needs its own hook.
    this.documentObserver = subject => {
      const doc = subject;
      if (doc?.documentURI != BOOKMARK_PROPERTIES_URI) {
        return;
      }
      const win = doc.defaultView;
      if (!win) {
        return;
      }
      win.addEventListener(
        "DOMContentLoaded",
        () => this.attachPanel(doc),
        { once: true }
      );
    };
  }

  start() {
    if (this.running) {
      return;
    }
    this.running = true;
    // Registered before enumerating so a window finishing startup in between
    // is not missed; track() ignores windows it already has.
    Services.obs.addObserver(
      this.windowReadyObserver,
      "browser-delayed-startup-finished"
    );
    for (const win of Services.wm.getEnumerator(BROWSER_WINDOW_TYPE)) {
      if (win.gBrowserInit?.delayedStartupFinished) {
        this.track(win);
      }
    }
    Services.obs.addObserver(this.faviconObserver, "places-favicons-expired");
    Services.obs.addObserver(this.documentObserver, "document-element-inserted");
  }

  stop() {
    if (!this.running) {
      return;
    }
    this.running = false;
    Services.obs.removeObserver(
      this.windowReadyObserver,
      "browser-delayed-startup-finished"
    );
    Services.obs.removeObserver(this.faviconObserver, "places-favicons-expired");
    Services.obs.removeObserver(
      this.documentObserver,
      "document-element-inserted"
    );
    for (const panel of this.panels) {
      panel.destroy();
    }
    this.panels.clear();
    for (const tracked of this.windows.values()) {
      tracked.destroy();
    }
    this.windows.clear();
    iconCache.clear();
    appearance.clear();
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
    tracked.applyStyles();
    tracked.schedule();
  }

  attachPanel(doc) {
    if (!this.running || !doc?.getElementById(PANEL_CONTENT_ID)) {
      return;
    }
    if (!doc.defaultView?.gEditItemOverlay) {
      return;
    }
    for (const existing of this.panels) {
      if (existing.doc === doc) {
        return;
      }
    }
    let panel;
    try {
      panel = new AppearancePanel(doc, this);
    } catch (e) {
      console.error(e);
      return;
    }
    this.panels.add(panel);
    doc.defaultView.addEventListener(
      "unload",
      () => {
        panel.destroy();
        this.panels.delete(panel);
      },
      { once: true }
    );
  }

  /** Applies an edit everywhere immediately, then tells the add-on to persist. */
  updateAppearance(guid, changes) {
    const record = { ...(appearance.get(guid) || {}), ...changes };
    if (!record.hideLabel && !record.icon) {
      appearance.delete(guid);
    } else {
      appearance.set(guid, record);
    }
    this.restyleAll();
    this.rescan();

    const payload = {
      guid,
      hideLabel: !!record.hideLabel,
      icon: record.icon || null,
    };
    for (const listener of this.appearanceListeners) {
      try {
        listener(payload);
      } catch (e) {
        console.error(e);
      }
    }
  }

  setAppearance(records) {
    appearance.clear();
    for (const record of records) {
      if (record.guid && (record.hideLabel || record.icon)) {
        appearance.set(record.guid, {
          hideLabel: !!record.hideLabel,
          icon: record.icon || null,
        });
      }
    }
    this.restyleAll();
    this.rescan();
    for (const panel of this.panels) {
      panel.refresh();
    }
  }

  restyleAll() {
    for (const tracked of this.windows.values()) {
      tracked.applyStyles();
    }
  }

  onWindowChanged(tracked, { closed, editPanelReady }) {
    if (closed) {
      tracked.destroy();
      this.windows.delete(tracked.id);
      return;
    }
    if (editPanelReady) {
      this.attachPanel(tracked.win.document);
      return;
    }
    this.emit(tracked).catch(console.error);
  }

  async emit(tracked) {
    if (!this.scanListeners.size) {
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
    for (const listener of this.scanListeners) {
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
            watcher.scanListeners.add(listener);
            watcher.rescan();
            return () => watcher.scanListeners.delete(listener);
          },
        }).api(),

        onAppearanceChanged: new ExtensionCommon.EventManager({
          context,
          name: "bookmarkToolbar.onAppearanceChanged",
          register: fire => {
            const listener = record => fire.async(record);
            watcher.appearanceListeners.add(listener);
            return () => watcher.appearanceListeners.delete(listener);
          },
        }).api(),

        async getIconDataUrl(guid, url) {
          const info = await getEffectiveIconInfo(guid, url);
          return info ? info.dataUrl : null;
        },

        async applyDecorations(windowId, decorations) {
          watcher.windows.get(windowId)?.setDecorations(decorations);
        },

        async setAppearance(records) {
          watcher.setAppearance(records);
        },

        async rescan() {
          watcher.rescan();
        },
      },
    };
  }
};
