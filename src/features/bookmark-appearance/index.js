/**
 * bookmark-appearance: per-bookmark toolbar customizations — collapse a
 * bookmark's label while keeping its name, and replace its icon with an image
 * of your own. Both bookmarks and folders are supported.
 *
 * Storage is deliberately split across two areas. Hidden-label flags are a
 * handful of bytes per bookmark and go in storage.sync, so the setting follows
 * you across devices (bookmark guids sync, so the keys line up). Icons go in
 * storage.local: storage.sync allows 102400 bytes in total and 8192 per item,
 * which a few dozen icons would blow straight through.
 */

const ICON_SIZE = 64;
const LABELS_KEY = "hiddenLabels";
const ICONS_KEY = "customIcons";

/** Set while we are writing, so our own writes don't re-enter via onChanged. */
let writing = false;

async function load() {
  const [sync, local] = await Promise.all([
    browser.storage.sync.get(LABELS_KEY),
    browser.storage.local.get(ICONS_KEY),
  ]);
  return {
    labels: sync[LABELS_KEY] || {},
    icons: local[ICONS_KEY] || {},
  };
}

async function save(state) {
  writing = true;
  try {
    await Promise.all([
      browser.storage.sync.set({ [LABELS_KEY]: state.labels }),
      browser.storage.local.set({ [ICONS_KEY]: state.icons }),
    ]);
  } finally {
    writing = false;
  }
}

function toRecords({ labels, icons }) {
  const guids = new Set([...Object.keys(labels), ...Object.keys(icons)]);
  return [...guids].map(guid => ({
    guid,
    hideLabel: !!labels[guid],
    icon: icons[guid] || null,
  }));
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/**
 * Redraws a chosen image at a fixed size, preserving aspect ratio so wide
 * logos are letterboxed rather than squashed. Also normalises every format the
 * file picker accepts (including SVG) down to a single PNG.
 */
async function normalizeIcon(dataUrl) {
  const image = new Image();
  image.width = ICON_SIZE;
  image.height = ICON_SIZE;

  await new Promise((resolve, reject) => {
    image.onload = resolve;
    image.onerror = () => reject(new Error("could not decode the chosen image"));
    image.src = dataUrl;
  });

  const sourceWidth = image.naturalWidth || ICON_SIZE;
  const sourceHeight = image.naturalHeight || ICON_SIZE;
  const scale = Math.min(ICON_SIZE / sourceWidth, ICON_SIZE / sourceHeight);
  const width = sourceWidth * scale;
  const height = sourceHeight * scale;

  const canvas = new OffscreenCanvas(ICON_SIZE, ICON_SIZE);
  const context = canvas.getContext("2d");
  context.clearRect(0, 0, ICON_SIZE, ICON_SIZE);
  context.drawImage(
    image,
    (ICON_SIZE - width) / 2,
    (ICON_SIZE - height) / 2,
    width,
    height
  );

  return blobToDataUrl(await canvas.convertToBlob({ type: "image/png" }));
}

async function push(state) {
  await browser.bookmarkToolbar.setAppearance(toRecords(state));
}

async function onAppearanceChanged(record) {
  const state = await load();

  if (record.hideLabel) {
    state.labels[record.guid] = true;
  } else {
    delete state.labels[record.guid];
  }

  if (record.icon) {
    try {
      state.icons[record.guid] = await normalizeIcon(record.icon);
    } catch (error) {
      console.error("Privilege: could not use the chosen image", error);
      // The privileged side already applied the raw image optimistically, so
      // push the stored state back to undo it.
      await push(state);
      return;
    }
  } else {
    delete state.icons[record.guid];
  }

  await save(state);
  await push(state);
}

/**
 * Drops records for bookmarks that no longer exist. onRemoved does not fire for
 * the descendants of a removed folder, so a sweep at startup is the reliable
 * way to keep this from accumulating.
 */
async function reconcile() {
  const state = await load();
  const guids = [...new Set([...Object.keys(state.labels), ...Object.keys(state.icons)])];
  if (!guids.length) {
    return state;
  }

  const alive = await Promise.all(
    guids.map(guid =>
      browser.bookmarks.get(guid).then(
        () => guid,
        () => null
      )
    )
  );
  const missing = guids.filter((guid, i) => alive[i] === null);
  if (!missing.length) {
    return state;
  }

  for (const guid of missing) {
    delete state.labels[guid];
    delete state.icons[guid];
  }
  await save(state);
  return state;
}

export function start() {
  browser.bookmarkToolbar.onAppearanceChanged.addListener(record => {
    onAppearanceChanged(record).catch(error =>
      console.error("Privilege: could not save appearance", error)
    );
  });

  browser.bookmarks.onRemoved.addListener(guid => {
    load()
      .then(async state => {
        if (!(guid in state.labels) && !(guid in state.icons)) {
          return;
        }
        delete state.labels[guid];
        delete state.icons[guid];
        await save(state);
        await push(state);
      })
      .catch(console.error);
  });

  browser.storage.onChanged.addListener((changes, area) => {
    if (writing) {
      return;
    }
    const relevant =
      (area === "sync" && LABELS_KEY in changes) ||
      (area === "local" && ICONS_KEY in changes);
    if (relevant) {
      load().then(push).catch(console.error);
    }
  });

  reconcile()
    .then(push)
    .catch(error =>
      console.error("Privilege: could not restore appearance", error)
    );
}
