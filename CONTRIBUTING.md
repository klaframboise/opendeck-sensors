# Contributing

## Setup

Requires Node.js 26 or newer.

```sh
npm install              # TypeScript and Node type definitions (dev only; the plugin has no runtime dependencies)
npm test                 # compile, then run unit tests and the source contract test against this machine
npm run typecheck        # type-check only
npm run lint             # Biome: lint, formatting and import order
npm run format           # apply Biome's formatting and safe fixes
npm run install-plugin   # build and copy into ~/.config/opendeck/plugins/, then restart OpenDeck
```

The code is TypeScript in `src/`, compiled to CommonJS. `scripts/build.mjs` puts the compiled
code in the plugin bundle's `bin/` folder; see the Layout section of the README.

## Adding a data source

A data source is one module in `src/sources/` that exports a `DataSource` (from
[`src/sources/types.ts`](src/sources/types.ts)):

```ts
interface DataSource {
    readonly id: string;     // first segment of every reading id: "system", "nut", ...
    readonly label: string;  // group heading in the property inspector's sensor list
    fetch(want: Want): Promise<Reading[]>;
    dispose?(): void;        // close processes or sockets kept open between fetches
}

interface Reading {
    id: string;          // "<source id>/<anything>", saved in key settings
    label: string;       // "<device> / <what>", shown in the sensor list
    value: number;       // drives dials and graphs
    unit: string;        // unit of value; Minimum/Maximum are entered in it
    text: string;        // what the key shows: "43.0 °C"
    aliases?: string[];  // ids earlier versions used; saved keys are migrated
}
```

### 1. Write the module

`src/sources/uptime.ts`, a minimal example:

```ts
/** How long the system has been running, from /proc/uptime. */

import type { DataSource, Reading } from './types';
import { readText, reading } from './util';

export function parseUptime(text: string): Reading[] {
    const r = reading('uptime/system', 'System / Uptime', parseFloat(text) / 3600, 'h', 1);
    return r ? [r] : [];
}

async function fetch(): Promise<Reading[]> {
    return parseUptime(await readText('/proc/uptime'));
}

const uptime: DataSource = { id: 'uptime', label: 'Uptime', fetch };
export default uptime;
```

Keep parsing in exported functions that take text, so it can be tested without the hardware.

### 2. Register it

Add it to `SOURCES` in [`src/sources/registry.ts`](src/sources/registry.ts). The order of that
list is the order of the groups in the sensor list.

### 3. Test it

Add a test with sample input from a real device to [`test/parsers.test.ts`](test/parsers.test.ts):

```ts
it('parses /proc/uptime', () => {
    assert.equal(parseUptime('7200.00 14000.00\n')[0].text, '2.0 h');
});
```

`npm test` also runs [`test/sources.test.ts`](test/sources.test.ts) against your machine for
every registered source. It checks that:

- every reading's id and aliases start with the source's id
- ids are unique
- values are finite numbers
- labels and texts aren't empty
- fetching an id (or one of its aliases) returns it

A source that isn't available on the machine (no hardware, tool not installed) passes as long
as it rejects with an `Error`.

Then run `npm run install-plugin`, restart OpenDeck, and pick the new sensor on a key.

## Rules for sources

These keep users' keys working and the plugin cheap to run.

**Ids are forever.** Key settings store reading ids. Changing an id breaks every key using it,
unless the old id is listed in the new reading's `aliases`.

- Build ids from identifiers that survive reboots, replugging and hardware changes: serial
  numbers, UUIDs, PCI addresses, udev by-id names, mount points.
- Never use names the kernel hands out in probe order: `nvme0n1`, `hwmon3`, `hiddev2`, an
  I2C bus number, a GPU index.
- Don't hard-code devices. Discover them at runtime.

**Do only what the keys need.** `fetch` runs every second while a visible key shows one of
the source's readings, and once when a property inspector opens.

- `want` is the set of this source's ids that keys show, or `null` for the full sensor list.
  Read only what those ids need. Returning extra readings is harmless.
- Prefer files (`/proc`, `/sys`) and sockets to running programs. If a program is the only
  way, cache its output, or keep one long-running process (see `nvidia.ts`) and stop it when
  idle. Implement `dispose` to close it.
- Nothing runs while no key uses the source: the plugin doesn't call `fetch` then. Don't
  start timers or background work at import time.

**Failure is normal.**

- Reject with a clear `Error` when the source can't work here. `run()` in `util.ts` already
  turns a missing program into "`cmd` is not installed". The message appears in the
  property inspector.
- Leave out readings that can't be read right now, rather than returning 0 or NaN.

**Rates** (anything per second) need two samples. Use `deltaSampler` from `util.ts`. It also
handles the poll and the sensor list sampling at nearly the same moment.

## Style

- TypeScript `strict`. No runtime dependencies: the plugin ships without `node_modules`.
- Formatting and lint rules are [Biome](https://biomejs.dev)'s, configured in `biome.json`.
  Run `npm run format` rather than formatting by hand.
- Comments explain why, especially where the data comes from and what its quirks are.
- CI runs `npm run lint`, `npm run typecheck` and `npm test` on every pull request; run them
  before pushing.

## Releasing

1. Set the new version in both `package.json` and `plugin/manifest.json`, and commit.
2. Tag and push: `git tag v1.0.1 && git push origin main v1.0.1`.

The release workflow checks that the tag matches both versions, runs the checks, and publishes
a GitHub Release with the `.streamDeckPlugin` file. Its notes list the commits since the
previous release tag, so write commit subjects that read well in a changelog. Preview them with
`node scripts/release-notes.mjs v1.0.1` after tagging locally.

To regenerate an existing release's notes, run the Release workflow by hand from the Actions
tab with the tag. Give "since" to start after a commit other than the previous release tag.
