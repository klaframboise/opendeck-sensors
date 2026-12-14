'use strict';

/**
 * Hardware monitoring chips read straight from /sys/class/hwmon: the same files
 * libsensors (`sensors`) reads, without starting a process every poll.
 *
 * Readings keep the ids the `sensors -j` based version produced:
 *   sensors/<chip>/<feature>/<subfeature>
 * where <chip> is libsensors' chip name with its runtime-assigned parts removed
 * (see stableChipNames), <feature> is the feature's label ("Package id 0") or
 * name ("fan2"), and <subfeature> the sysfs file ("temp1_input").
 *
 * libsensors' config (/etc/sensors3.conf, /etc/sensors.d/*) is honoured for
 * `label`, `ignore` and `compute` statements, so labels and scaled voltages
 * match `sensors`.
 *
 * A full scan happens for the sensor list, at first use, and when a wanted id
 * can't be found (rate limited). Polls then read just the wanted *_input files.
 */

const fs = require('fs/promises');
const path = require('path');
const { format, readTrim } = require('./util');

const HWMON = '/sys/class/hwmon';
const RESCAN_MIN_INTERVAL_MS = 10_000;

const KINDS = [
    // [file regex, feature type, unit, decimals, divisor]
    [/^(temp\d+)_input$/, '°C', 1, 1e3],
    [/^(fan\d+)_input$/, 'RPM', 0, 1],
    [/^(in\d+)_input$/, 'V', 3, 1e3],
    [/^(power\d+)_(?:input|average)$/, 'W', 1, 1e6],
    [/^(curr\d+)_input$/, 'A', 2, 1e3],
    [/^(energy\d+)_input$/, 'J', 0, 1e6],
    [/^(humidity\d+)_input$/, '%', 1, 1e3],
    [/^(pwm\d+)$/, '%', 0, 2.55], // 0-255 duty cycle -> percent
];

// ---------------------------------------------------------------- chip names (libsensors compatible)

async function subsystemOf(dir) {
    try {
        return path.basename(await fs.realpath(`${dir}/subsystem`));
    } catch {
        return null;
    }
}

const hex = (n, pad = 0) => n.toString(16).padStart(pad, '0');

/** libsensors' "<name>-<bus>-<address>" for one hwmon directory. */
async function chipName(hwmonDir, name) {
    let dev;
    try {
        dev = await fs.realpath(`${hwmonDir}/device`);
    } catch {
        return `${name}-virtual-0`;
    }
    if (dev.startsWith('/sys/devices/virtual/')) return `${name}-virtual-0`;
    // Walk up to the first ancestor on a bus libsensors knows (e.g. nvme0 -> its PCI device).
    for (let p = dev; p.startsWith('/sys/devices/') && p !== '/sys/devices'; p = path.dirname(p)) {
        const subsys = await subsystemOf(p);
        const base = path.basename(p);
        let m;
        switch (subsys) {
        case 'i2c':
            if ((m = /^(\d+)-([0-9a-f]+)$/i.exec(base))) return `${name}-i2c-${+m[1]}-${hex(parseInt(m[2], 16))}`;
            break;
        case 'spi':
            if ((m = /^spi(\d+)\.(\d+)$/.exec(base))) return `${name}-spi-${+m[1]}-${hex(+m[2])}`;
            break;
        case 'pci':
            if ((m = /^([0-9a-f]+):([0-9a-f]+):([0-9a-f]+)\.([0-9a-f]+)$/i.exec(base))) {
                const [dom, bus, slot, fn] = m.slice(1).map((x) => parseInt(x, 16));
                return `${name}-pci-${hex(dom * 65536 + (bus << 8) + (slot << 3) + fn, 4)}`;
            }
            break;
        case 'platform':
        case 'of_platform':
            m = /^[a-z0-9_-]+\.(\d+)$/i.exec(base);
            return `${name}-isa-${hex(m ? +m[1] : 0, 4)}`;
        case 'acpi':
            return `${name}-acpi-0`;
        case 'hid':
            if ((m = /^([0-9a-f]+):[0-9a-f]+:[0-9a-f]+\.([0-9a-f]+)$/i.exec(base))) {
                return `${name}-hid-${parseInt(m[1], 16)}-${hex(parseInt(m[2], 16))}`;
            }
            break;
        case 'mdio_bus':
            m = /:([0-9a-f]+)$/i.exec(base);
            return `${name}-mdio-${hex(m ? parseInt(m[1], 16) : 0)}`;
        case 'scsi':
            if ((m = /^(\d+):\d+:\d+:([0-9a-f]+)$/i.exec(base))) return `${name}-scsi-${+m[1]}-${hex(parseInt(m[2], 16))}`;
            break;
        default:
            break;
        }
    }
    return `${name}-virtual-0`;
}

/**
 * libsensors chip names end in a bus address. For ISA, PCI, platform and the
 * like that address is fixed, but two parts are handed out at runtime:
 *   i2c: "spd5118-i2c-7-53"  bus number 7 depends on probe order -> "spd5118-i2c-53"
 *   hid: "x53-hid-3-a"       "a" is the HID device sequence number, which grows
 *                            with every replug                     -> "x53-hid"
 * Chips that still collide after that (two identical USB devices) get "#2", "#3"
 * in sorted order of their full names.
 */
function stableChipNames(chips) {
    const base = chips.map((chip) => {
        let m = /^(.*)-i2c-\d+-([0-9a-f]+)$/.exec(chip);
        if (m) return `${m[1]}-i2c-${m[2]}`;
        m = /^(.*)-hid-\d+-[0-9a-f]+$/.exec(chip);
        if (m) return `${m[1]}-hid`;
        return chip;
    });
    const seen = {};
    return base.map((b) => {
        seen[b] = (seen[b] || 0) + 1;
        return seen[b] > 1 ? `${b}#${seen[b]}` : b;
    });
}

// ---------------------------------------------------------------- sensors.conf

/** Evaluate a libsensors compute expression with @ = raw value. Returns NaN if unsupported. */
function evalCompute(expr, at) {
    const tokens = expr.match(/\d+\.?\d*|\.\d+|[@+\-*/()^`]|[A-Za-z_]\w*|\S/g) || [];
    let i = 0;
    const peek = () => tokens[i];
    const next = () => tokens[i++];
    function factor() {
        const t = next();
        if (t === '-') return -factor();
        if (t === '^') return Math.exp(factor());
        if (t === '`') return Math.log(factor());
        if (t === '(') {
            const v = sum();
            if (next() !== ')') return NaN;
            return v;
        }
        if (t === '@') return at;
        if (t !== undefined && /^[\d.]/.test(t)) return parseFloat(t);
        return NaN; // references to other features are not supported
    }
    function product() {
        let v = factor();
        while (peek() === '*' || peek() === '/') v = next() === '*' ? v * factor() : v / factor();
        return v;
    }
    function sum() {
        let v = product();
        while (peek() === '+' || peek() === '-') v = next() === '+' ? v + product() : v - product();
        return v;
    }
    const v = sum();
    return i === tokens.length ? v : NaN;
}

function globToRegExp(glob) {
    return new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
}

/** Parse sensors.conf text into chip blocks: { patterns, labels, computes, ignores }. */
function parseSensorsConf(text) {
    const blocks = [];
    let cur = null;
    const lines = text.replace(/\\\n/g, ' ').split('\n');
    for (const raw of lines) {
        const line = raw.replace(/#.*/, '').trim();
        if (!line) continue;
        const words = line.match(/"[^"]*"|\S+/g) || [];
        const unq = (w) => (w && w.startsWith('"') ? w.slice(1, -1) : w);
        const kw = words[0];
        if (kw === 'chip') {
            cur = { patterns: words.slice(1).map((w) => globToRegExp(unq(w))), labels: {}, computes: {}, ignores: new Set() };
            blocks.push(cur);
        } else if (cur && kw === 'label' && words.length >= 3) {
            cur.labels[unq(words[1])] = unq(words.slice(2).join(' '));
        } else if (cur && kw === 'compute' && words.length >= 3) {
            const expr = line.slice(line.indexOf(words[1]) + words[1].length).split(',')[0].trim();
            cur.computes[unq(words[1])] = expr;
        } else if (cur && kw === 'ignore' && words.length >= 2) {
            cur.ignores.add(unq(words[1]));
        }
    }
    return blocks;
}

async function loadSensorsConf() {
    const files = ['/etc/sensors3.conf'];
    const extra = await fs.readdir('/etc/sensors.d').catch(() => []);
    files.push(...extra.filter((f) => !f.startsWith('.')).sort().map((f) => `/etc/sensors.d/${f}`));
    const texts = await Promise.all(files.map((f) => fs.readFile(f, 'utf8').catch(() => '')));
    return texts.flatMap(parseSensorsConf);
}

/** Merge every config block that matches the chip; later files and blocks win. */
function confFor(blocks, chip) {
    const out = { labels: {}, computes: {}, ignores: new Set() };
    for (const b of blocks) {
        if (!b.patterns.some((re) => re.test(chip))) continue;
        Object.assign(out.labels, b.labels);
        Object.assign(out.computes, b.computes);
        for (const ig of b.ignores) out.ignores.add(ig);
    }
    return out;
}

// ---------------------------------------------------------------- scanning and reading

/**
 * index: { time, entries: Map(id -> entry), aliases: Map(legacy id -> id) }
 * entry: { id, aliases, file, label, unit, decimals, divisor, compute }
 */
let index = null;
let scanning = null;

async function scan() {
    const conf = await loadSensorsConf();
    const dirs = (await fs.readdir(HWMON).catch(() => [])).map((d) => `${HWMON}/${d}`);
    const chips = [];
    await Promise.all(dirs.map(async (dir) => {
        const name = await readTrim(`${dir}/name`);
        if (!name) return;
        const [chip, files] = await Promise.all([chipName(dir, name), fs.readdir(dir).catch(() => [])]);
        chips.push({ dir, chip, files });
    }));
    chips.sort((a, b) => a.chip.localeCompare(b.chip));
    const stable = stableChipNames(chips.map((c) => c.chip));

    const entries = new Map();
    const aliases = new Map();
    await Promise.all(chips.map(async ({ dir, chip, files }, ci) => {
        const c = confFor(conf, chip);
        const fileSet = new Set(files);
        await Promise.all(files.map(async (file) => {
            const kind = KINDS.find(([re]) => re.test(file));
            if (!kind) return;
            const [re, unit, decimals, divisor] = kind;
            const feature = re.exec(file)[1];
            if (c.ignores.has(feature)) return;
            const sysLabel = fileSet.has(`${feature}_label`) ? await readTrim(`${dir}/${feature}_label`) : '';
            const featName = c.labels[feature] || sysLabel || feature;
            const id = `sensors/${stable[ci]}/${featName}/${file}`;
            const legacy = `sensors/${chip}/${featName}/${file}`;
            entries.set(id, {
                id,
                aliases: legacy !== id ? [legacy] : undefined,
                file: `${dir}/${file}`,
                label: `${stable[ci]} / ${featName}`,
                unit,
                decimals,
                divisor,
                compute: c.computes[feature],
            });
            if (legacy !== id) aliases.set(legacy, id);
        }));
    }));
    index = { time: Date.now(), entries, aliases };
    return index;
}

function rescan() {
    if (!scanning) scanning = scan().finally(() => { scanning = null; });
    return scanning;
}

async function readEntry(e) {
    let raw;
    try {
        raw = await fs.readFile(e.file, 'utf8');
    } catch (err) {
        return err.code === 'ENOENT' ? 'gone' : null; // EIO/ENODATA: sensor present but not readable now
    }
    let value = parseFloat(raw) / e.divisor;
    if (!Number.isFinite(value)) return null;
    if (e.compute) {
        const v = evalCompute(e.compute, value);
        if (Number.isFinite(v)) value = v;
    }
    return { id: e.id, label: e.label, value, unit: e.unit, text: format(value, e.decimals, e.unit), aliases: e.aliases };
}

function resolve(idx, ids) {
    const found = [];
    let missing = false;
    for (const id of ids) {
        const e = idx.entries.get(id) || idx.entries.get(idx.aliases.get(id));
        if (e) found.push(e);
        else missing = true;
    }
    return { found: [...new Set(found)], missing };
}

async function fetch(want) {
    if (!want) {
        const idx = await rescan();
        const readings = await Promise.all([...idx.entries.values()].map(readEntry));
        return readings.filter((r) => r && r !== 'gone').sort((a, b) => a.id.localeCompare(b.id));
    }

    const ids = [...want].filter((id) => id.startsWith('sensors/'));
    let idx = index || await rescan();
    let { found, missing } = resolve(idx, ids);
    // A device appeared or was replugged (hwmon numbers move): rescan, but not every poll.
    if (missing && Date.now() - idx.time > RESCAN_MIN_INTERVAL_MS) {
        idx = await rescan();
        ({ found } = resolve(idx, ids));
    }
    let readings = await Promise.all(found.map(readEntry));
    if (readings.includes('gone') && Date.now() - idx.time > 1000) {
        idx = await rescan();
        ({ found } = resolve(idx, ids));
        readings = await Promise.all(found.map(readEntry));
    }
    return readings.filter((r) => r && r !== 'gone');
}

module.exports = { fetch, label: 'lm-sensors', stableChipNames, evalCompute, parseSensorsConf };
