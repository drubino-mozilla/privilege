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
4. If less than 40% of the ink is distinguishable, try each candidate backdrop
   and keep the one that recovers the most ink. If no candidate is a meaningful
   improvement, leave the icon alone rather than add decoration for nothing.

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

## Requirements

`experiment_apis` is gated on `ExtensionData.canUseAPIExperiment()`, which
requires either a Mozilla-issued privileged signature or
`AddonSettings.EXPERIMENTS_ENABLED` — and that constant is hard-coded to `false`
on release builds. So this needs **Nightly, Developer Edition, or an unbranded
build**.

## Installing

1. Go to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and pick this directory's `manifest.json`.

`extensions.experiments.enabled` already defaults to `true` on Nightly and
Developer Edition, so there is normally nothing to set in `about:config`. On an
unbranded build you will need to turn it on yourself.

Temporary add-ons are removed on restart, which is what you want while
iterating.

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
experiments/
  bookmarkToolbar/
    api.js                 privileged parent: window tracking, Places, styling
    schema.json
```

The split is deliberate. The privileged surface stays as small and as boring as
possible — enumerate, read, decorate — and every decision lives in ordinary
extension code that can be read and tested without chrome privileges.

## Roadmap

Two more bookmarks-toolbar customizations are designed but not built, both
pending a decision on how they should be configured:

- **Icon-only mode.** Hide bookmark labels in the toolbar while keeping the
  names, so tooltips, search, and Sync still work. Firefox forces labels on with
  an `!important` author rule, so this needs a user-origin stylesheet. Note that
  hiding labels with `display: none` silently kills folder tooltips, because
  `BookmarksEventHandler.fillInBHTooltip` only shows a container's tooltip when
  its label is visually cropped.
- **Custom icons** for any bookmark or folder. Folders have no icon at the
  Places layer at all (`nsNavHistoryResultNode::GetIcon` returns nothing for
  containers), so they and URL bookmarks need different mechanisms.

## License

MPL-2.0
