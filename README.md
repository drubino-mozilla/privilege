# Privilege

A workshop of privileged Firefox customizations — things the browser does not let
you change today, built as a privileged WebExtension so they can be lived with,
argued about, and eventually proposed for the product itself.

Each customization is a self-contained feature. Features fail independently: if
one throws at startup, the others still run.

## Features

### icon-contrast

Finds bookmarks-toolbar favicons that disappear into the toolbar and paints a
backdrop behind them. Entirely passive — nothing to configure.

The canonical case is a black glyph on a transparent background sitting on a
dark toolbar, which renders as an unreadable smudge. Firefox has no handling for
this today.

How it decides:

1. Resolve the color the toolbar *actually* paints behind the favicon, walking
   up the ancestor chain for something opaque and compositing any translucent
   layers back down. This follows the theme and the OS light/dark setting.
2. Decode the favicon from Places at 32x32 and composite it onto that color —
   including partially transparent pixels, which is what the eye really sees.
3. Score the share of the icon's ink (alpha-weighted, so antialiasing counts for
   less) that clears a 3:1 contrast ratio against the background. 3:1 is
   WCAG 2.1 SC 1.4.11, the non-text threshold; the 4.5:1 text bar is the wrong
   standard for a 16px glyph.
4. If less than 40% of the ink is distinguishable, grade a backdrop from the
   toolbar color toward white and, separately, toward dark, stopping each at
   the first shade where over 40% of the ink clears 4:1. Aiming past 3:1 keeps
   the patch from looking borderline. Keep whichever of the two sits closer to
   the toolbar, so the patch is as subtle as it can be while still working.
   If 4:1 is out of reach, settle for 3:1; if even that fails and no shade is a
   meaningful improvement, leave the icon alone rather than add decoration for
   nothing.

The backdrop is applied as `background-color` plus a spread-only `box-shadow` on
the 16x16 icon box, which extends the patch past the icon without disturbing
toolbar layout or the overflow/chevron calculation.

Scoring the candidate fixes with the same function that detected the problem
means a fix is only applied when it measurably helps, on the same terms.

Re-evaluated when the toolbar contents change, when a favicon changes, when the
theme changes (`windowlwthemeupdate`), and when the OS color scheme flips.

**Scope:** the bookmarks toolbar only. The bookmarks menu, sidebar, and Library
are separate views and are not touched.

**To verify what it decided**, open `about:debugging#/runtime/this-firefox`,
Inspect the Privilege add-on, and run:

```js
[...privilege["icon-contrast"].report.values()]
```

Each entry carries a verdict of `ok`, `remediated`, `unfixable`, or `skipped`,
along with the measured visible-ink ratio.

### bookmark-appearance

Per-bookmark toolbar customizations, for bookmarks and folders alike:

- **Hide the label** while keeping the bookmark's name, so tooltips, search and
  Sync still work. The label is collapsed to zero width rather than removed,
  because `BookmarksEventHandler.fillInBHTooltip` only shows a folder's tooltip
  when its label is visually cropped — `display: none` zeroes both `scrollWidth`
  and `clientWidth` and would leave unlabelled folders unidentifiable.
- **Replace the icon** with an image of your own, normalized to 64x64 PNG with
  aspect ratio preserved. Applied via `content: url(...)`, which outranks the
  `src` the toolbar inherits from the item's `image` attribute and so survives
  every rebuild path (`_applyChildVisibility`, `nodeIconChanged`,
  `nodeInserted`).

Custom icons are run through `icon-contrast` like any other icon, so a
low-contrast choice gets the same backdrop treatment. Changes apply immediately
with no Save step, which makes the toolbar itself the live preview.

**Where to find it:** open *Edit Bookmark…* or *Edit Folder…* by any route —
the Appearance section is added to the existing panel rather than living in a
dialog of its own. It shows up both in the star panel and in the bookmark
properties dialog.

**Storage is split deliberately.** Hidden-label flags are a few bytes each and
live in `storage.sync`, so the setting follows you across devices — bookmark
guids sync, so the keys line up. Icons live in `storage.local`, because
`storage.sync` caps out at 102400 bytes total and 8192 per item, which a few
dozen icons would blow straight through. Records for deleted bookmarks are swept
at startup, since `bookmarks.onRemoved` does not fire for the descendants of a
removed folder.

**Scope:** styling applies to the bookmarks toolbar only. The bookmarks menu,
sidebar, and Library are separate views and are not touched.

## Requirements

`experiment_apis` is gated on `ExtensionData.canUseAPIExperiment()`, which
requires either a Mozilla-issued privileged signature or
`AddonSettings.EXPERIMENTS_ENABLED` — and that constant is hard-coded to `false`
on release builds. So this needs **Nightly, Developer Edition, or an unbranded
build**.

## Installing

`extensions.experiments.enabled` already defaults to `true` on Nightly and
Developer Edition, so there is normally nothing to set for the experiment API
itself. On an unbranded build you will need to turn it on yourself.

### Permanently

1. Run `npm run build`. This packages the last commit (not uncommitted edits)
   into `privilege.xpi`.
2. In `about:config`, set `xpinstall.signatures.required` to `false`, since the
   XPI is unsigned.
3. In `about:addons`, open the gear menu, choose **Install Add-on From File…**,
   and pick `privilege.xpi`.

Installing a newer build over it keeps your customizations, because storage is
keyed to the add-on's fixed ID.

### Temporarily, while iterating

1. Go to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and pick this directory's `manifest.json`.

Temporary add-ons are removed on restart, and pick up source edits with a
single **Reload**.

## Tests

The pixel math has no browser dependencies, so it runs under plain Node:

```
npm test
```

## Layout

```
manifest.json
src/
  background.html          feature registry; starts each feature in isolation
  background.js
  features/
    icon-contrast/
      index.js             controller: caching, scheduling, decoding
      analyze.js           pure pixel math, no browser APIs
    bookmark-appearance/
      index.js             persistence, icon normalization, orphan sweeping
experiments/
  bookmarkToolbar/
    api.js                 privileged parent: window tracking, Places, styling,
                           file picking, Edit Bookmark panel and context menu
    schema.json
```

The split is deliberate. The privileged surface stays as small and as boring as
possible — enumerate, read, decorate — and every decision lives in ordinary
extension code that can be read and tested without chrome privileges.

## Roadmap

- **Bulk label hiding.** The Edit Bookmark panel already supports multi-selection
  (`editBMPanel_selectionCount`), which is the natural path for stripping labels
  off a whole folder's worth of bookmarks at once. Wiring it needs the Library
  window tracked as well, since it is a separate window type.
- **Other views.** Styling currently stops at the bookmarks toolbar.

## License

MPL-2.0
