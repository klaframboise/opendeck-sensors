# OpenDeck Sensors: hardware sensors for Linux on OpenDeck / Stream Deck

[![CI](https://github.com/klaframboise/opendeck-sensors/actions/workflows/ci.yml/badge.svg)](https://github.com/klaframboise/opendeck-sensors/actions/workflows/ci.yml)

A port of [streamdeck-ohs](https://github.com/atcurtis/streamdeck-ohs) for Linux. Instead of
reading [Open Hardware Monitor](https://openhardwaremonitor.org/)'s HTTP endpoint, each key shows a
live reading from:

- **System** (`/proc`, the same data `top`, `free` and `uptime` show): total and per-thread CPU
  usage, average and fastest core clock, 1/5/15-minute load average, memory and swap usage.
- **lm-sensors** (`/sys/class/hwmon`, the files `sensors` reads, honouring `sensors.conf`
  labels and computes): temperatures, fan speeds, voltages, power, current and fan PWM duty (%)
  for every hardware-monitoring chip the kernel has a driver for.
- **Disks** (`/proc/diskstats`, like `iostat`): per drive read/write MB/s, IOPS, utilization %,
  read/write latency and queue depth; plus used/free space for each mounted filesystem (like `df`).
- **Network** (`/proc/net/dev`, like `ip -s link`): per interface download/upload in bps
  (auto-scaled to Kbps/Mbps/Gbps; graph min/max are entered in Mbit/s), packets/s,
  errors and drops/s, link state, link speed and utilization %; Wi-Fi signal, quality and
  bitrate while connected.
- **UPS / batteries** (`upower -d`, at most every 30 s): charge, runtime left, time to full, state (Charged /
  Charging / On battery), plus power, voltage and temperature where the device reports them.
  USB UPSes such as APC Back-UPS are picked up by UPower with no extra setup.
- **UPS (NUT)** (upsd's network protocol on localhost:3493, like `upsc`): load %, load power (W), battery charge/voltage/runtime, input and
  output voltage/frequency, status. Needs NUT running; `sudo scripts/setup-nut.sh` sets it up
  for a USB UPS. NUT takes the UPS over from UPower, so use one or the other.
- **NVIDIA** (one long-running `nvidia-smi --loop-ms` while a key needs it): GPU and memory temperature, GPU, memory, encoder and
  decoder load, VRAM used/free/total/%, power draw and limit, fan speed, and clocks, for every GPU.

Built for [OpenDeck](https://github.com/nekename/OpenDeck). It should also run on any host that
supports Node.js plugins with the Stream Deck SDK v2 protocol.

## Features

- Multiple keys, each showing a different sensor
- Three tile styles, for any sensor: **Trend** (value above a chart of the last minute),
  **Level** (the tile fills up to the value) and **History** (the fill follows the last minute)

  ![Trend, Level and History tiles](docs/tiles.png)
- Tiles can turn red when the value reaches an upper or lower limit, e.g. a temperature at or
  above 85 or a UPS battery at or below 30
- Four classic styles carried over from the original: **Text**, **Dial**, **Line** graph and **Fill** graph
- Configurable colours and an optional fixed min/max range. With no range set, the plugin uses
  the min and max observed since it started, like OHM's Min/Max columns. On tiles, percentages
  and temperatures default to 0–100, and other Level tiles start at 0.
- An optional caption on each key, with a choice of font, size, colour, top/bottom position and bold
- Pressing a key clears its graph and resets the observed range
- No runtime dependencies: the bundle is plain Node.js
- Light on the system; see [Performance](#performance)

## Requirements

- Linux. For motherboard sensors, the right kernel drivers loaded (`sensors-detect` from
  lm-sensors finds them; the `sensors` program itself isn't needed). For NVIDIA readings, the
  NVIDIA driver with `nvidia-smi`.
- Node.js 26+ on `PATH` (OpenDeck launches the plugin with `node`)

## Build and install

```sh
npm install              # TypeScript, for building (the plugin itself has no dependencies)
npm run build            # compile and assemble dist/io.github.klaframboise.opendeck-sensors.sdPlugin
npm run install-plugin   # build, then copy it into ~/.config/opendeck/plugins/
npm run package          # build, then zip dist/io.github.klaframboise.opendeck-sensors.streamDeckPlugin (needs `zip`)
```

After `install-plugin`, restart OpenDeck and drag
**OpenDeck Sensors → Hardware Sensor** onto a key. If a source fails, the property inspector
lists the error. The `.streamDeckPlugin` file can be installed from OpenDeck's plugin manager.

OpenDeck refuses (HTTP 403) to serve plugin files whose real path is outside its plugins
folder, so install a copy, never a symlink to `dist/`.

## Contributing

New data sources are one TypeScript module implementing a small interface. See
[CONTRIBUTING.md](CONTRIBUTING.md) for a walkthrough and the rules sources follow.

## Layout

```
src/                         plugin code (TypeScript, compiled to CommonJS in build/)
  plugin.ts                  entry point: websocket protocol, per-key state, polling
  render/tiles.ts            SVG renderer for the tile styles
  render/classic.ts          SVG renderers for text/dial/line/fill (from streamdeck-ohs)
  render/svg.ts              types and SVG helpers shared by both
  sources/types.ts           the DataSource and Reading interfaces every source implements
  sources/registry.ts        the list of sources, fetchAll(want)
  sources/util.ts            shared helpers: formatting, rate sampling, running programs
  sources/system.ts          /proc/stat, meminfo, loadavg, cpuinfo
  sources/disk.ts            /proc/diskstats, statfs
  sources/net.ts             /proc/net/dev, /sys/class/net, /proc/net/wireless (iw for bitrate)
  sources/hwmon.ts           /sys/class/hwmon + sensors.conf
  sources/nvidia.ts          long-running nvidia-smi
  sources/upower.ts          upower -d (cached)
  sources/nut.ts             upsd TCP client
test/                        unit tests for parsers; contract test run against every source
plugin/                      static files copied into the bundle as-is
  manifest.json, en.json
  propertyinspector/index.html  settings UI
vendor/                      third-party files kept unmodified; see vendor/README.md
  icons/                     plugin and action icons (from streamdeck-ohs)
  sdpi/                      property inspector styles (Elgato's plugin template)
scripts/build.mjs            build / package / install
scripts/setup-nut.sh         NUT setup for a USB UPS
build/, dist/                compiler and bundle output (not checked in)
```

`scripts/build.mjs` compiles `src/` and assembles the bundle: `plugin/` at its root, the compiled
code as `bin/`,
`vendor/icons/` as `action/images/` and `vendor/sdpi/` as `propertyinspector/css/`. Those bundle
paths are stored by OpenDeck for every placed key, so they stay fixed even if the repository
layout changes.

Devices are discovered at runtime; nothing about a specific machine is hard-coded. The sensor
IDs saved in key settings are built from identifiers that survive reboots and replugging, never
from names the kernel assigns in probe order:

| Source | ID | Stable part |
|---|---|---|
| System | `system/cpu/total`, `system/memory/percent` | fixed names |
| Disks | `disk/id:<by-id name>/read-mbps` | udev `/dev/disk/by-id` model + serial (not `nvme0n1`/`sda`) |
| Filesystems | `disk/mount:<mountpoint>/used-percent` | mount point |
| Network | `net/<interface>/rx-bps` | systemd predictable interface name |
| lm-sensors | `sensors/<chip>/<feature>/<subfeature>` | chip name minus runtime parts: I2C bus number and HID sequence number are dropped (`spd5118-i2c-7-53` → `spd5118-i2c-53`, `x53-hid-3-a` → `x53-hid`) |
| NVIDIA | `nvidia-smi/<GPU UUID>/<query field>` | GPU UUID (not the index) |
| UPower | `upower/<type>:<serial>/percentage` | device serial number (not `ups_hiddev2`) |
| NUT | `nut/<ups name>/ups.load` | UPS name from `ups.conf` |

Keys saved with the older index-based IDs are migrated to these automatically the first time the
plugin sees them.

## Performance

The plugin is meant to cost next to nothing while it runs:

- **Nothing runs unless a key needs it.** Polling (once a second) happens only while a visible
  key shows a sensor, and each poll reads only the files behind the sensors on screen: a CPU
  key reads `/proc/stat`, a coolant key reads one `temp*_input` file. With no sensor keys
  visible the plugin makes no reads at all.
- **Files and sockets, not programs.** System, disk, network and motherboard sensors come
  straight from `/proc` and `/sys`; NUT is queried over its local TCP socket. Programs are run
  only where Linux offers no file interface:
  - `nvidia-smi`: NVIDIA exposes GPU data only through its NVML library, so one `nvidia-smi`
    runs in loop mode while a GPU key is visible and is stopped 5 s after the last one goes.
  - `upower -d`: at most every 30 s (UPower's own refresh period), only for UPower keys.
  - `iw`: only for the Wi-Fi bitrate readings, at most every 5 s.
- **Unchanged images aren't re-sent**, so OpenDeck doesn't re-rasterise a key whose text
  hasn't changed.
- The full scan of every source happens only when the property inspector asks for the sensor
  list.

Measured CPU per one-second poll for two typical keys of each kind, before and after these
changes: lm-sensors 12.3 → 1.3 ms, NVIDIA 41 → 4.6 ms, NUT 8.8 → 1.3 ms; the `/proc` sources
were already 1–2 ms.

## Credits

This is a port of [streamdeck-ohs](https://github.com/atcurtis/streamdeck-ohs), the Open
Hardware Monitor plugin for Stream Deck by Antony T Curtis (Xiphis) and contributors; its
history is kept in this repository's git log. The plugin's icons and the property inspector
stylesheet are theirs (the stylesheet originally from Elgato's plugin template) and are kept
unchanged in [`vendor/`](vendor/README.md), which also lists the files in `src/` and `plugin/`
derived from the original.

The tile styles are this project's own code. Their look was inspired by Maciej Spiechowicz's
[opendeck-system-monitor](https://github.com/MSpiechowicz/opendeck-system-monitor); no code or
artwork from it is used.

Licensed under the MIT License, see [`LICENSE`](LICENSE).

## Differences from the original

- Linux sources (`/proc`, hwmon, disks, network, NVIDIA, UPS) instead of Open Hardware
  Monitor's HTTP endpoint.
- It's a separate plugin with its own ID, `io.github.klaframboise.opendeck-sensors`, so it installs alongside the OHM
  version. Keys set up with the old plugin need to be configured again.
- The backend is Node.js instead of an HTML page: a browser sandbox can't read `/sys` or run
  `nvidia-smi`. Keys are rendered as SVG instead of on a `<canvas>`, so `pureknob.js` is gone,
  and the property inspector no longer needs the Elgato SDK submodule.
- Released bundles are built with `npm run package` rather than checked in.
