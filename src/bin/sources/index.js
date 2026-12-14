'use strict';

/**
 * Sensor data sources. Every source returns a flat list of readings:
 *   { id, label, value, unit, text, aliases? }
 * where `id` is the key stored in the action's settings (its first path segment
 * names the source), `value` is a number and `text` is the formatted value
 * shown on the key.
 *
 * Devices are always discovered at runtime, and ids are built from identifiers
 * that survive reboots and replugging (serial numbers, UUIDs, PCI addresses),
 * never from names the kernel hands out in enumeration order (nvme0n1, hiddev2,
 * GPU index, I2C bus number, HID sequence number). `aliases` lists ids older
 * versions used for the same reading so saved keys can be migrated.
 *
 * Cost: sources read kernel files (/proc, /sys) or talk to a local socket.
 * Only nvidia-smi (one long-running process while needed) and upower (at most
 * every 30 s) and iw (Wi-Fi bitrate only, at most every 5 s) run programs.
 * Each source reads only what the requested ids need.
 */

const SOURCES = {
    system: require('./system'),
    disk: require('./disk'),
    net: require('./net'),
    sensors: require('./hwmon'),
    'nvidia-smi': require('./nvidia'),
    upower: require('./upower'),
    nut: require('./nut'),
};

function sourceOf(id) {
    return id ? id.split('/', 1)[0] : '';
}

/**
 * Fetch readings.
 *   want: Set of sensor ids the keys show; only their sources are queried and
 *         only the data behind them is read. Omit (null) to list everything,
 *         as the property inspector's sensor list does.
 * A source that fails (not installed, driver not loaded, ...) contributes no
 * readings instead of failing the whole fetch; its error is returned alongside.
 */
async function fetchAll(want = null) {
    let names = Object.keys(SOURCES);
    if (want) {
        const used = new Set([...want].map(sourceOf));
        names = names.filter((n) => used.has(n));
    }
    const results = await Promise.allSettled(names.map((n) => SOURCES[n].fetch(want)));
    const readings = [];
    const errors = {};
    results.forEach((r, i) => {
        if (r.status === 'fulfilled') readings.push(...r.value);
        else errors[names[i]] = String((r.reason && r.reason.message) || r.reason);
    });
    return { readings, errors };
}

/** Display names of the sources, for the property inspector. */
const sourceLabels = Object.fromEntries(Object.entries(SOURCES).map(([k, s]) => [k, s.label]));

module.exports = { fetchAll, sourceOf, sourceLabels };
