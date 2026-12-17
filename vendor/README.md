# Files from the original plugin

Everything in this directory is carried over **unchanged** from
[atcurtis/streamdeck-ohs](https://github.com/atcurtis/streamdeck-ohs), the Stream Deck plugin
for Open Hardware Monitor by Antony T Curtis (Xiphis) and contributors, which this project is a
port of. The full upstream history is kept in this repository's git log.

`scripts/build.mjs` copies them into the plugin bundle at the paths shown.

| Path | What it is | Origin | In the bundle |
|---|---|---|---|
| `icons/*.png` | Plugin and action icons | streamdeck-ohs | `action/images/` |
| `icons/images.sketch` | Sketch source for those icons | streamdeck-ohs | not bundled |
| `sdpi/` | `sdpi.css` and its images: the standard Stream Deck property inspector styles | Elgato's Stream Deck plugin template, as shipped in streamdeck-ohs | `propertyinspector/css/` |

These files are under the MIT License in [`../LICENSE`](../LICENSE): Copyright 2018 Corsair
Memory, Inc (Elgato's plugin template) and Copyright 2022 Xiphis, A T Curtis (streamdeck-ohs).

Files that were rewritten for this port, and so live in `src/` and `plugin/`, but still follow
the original's design:

- `src/render/classic.ts` and the helpers in `src/render/svg.ts`: the Text, Line and Fill renderers are ports of the canvas drawing in
  streamdeck-ohs's `js/app.js`; the Dial imitates the look of the
  [pureknob](https://github.com/andrepxx/pure-knob) control it used.
- `src/plugin.ts`: the per-key settings (colours, min/max, display type) and their
  defaults come from `js/app.js`.
- `plugin/propertyinspector/index.html`, `plugin/manifest.json`, `plugin/en.json`: based on the
  originals' layout and fields.
