/**
 * Hardware monitoring chips read straight from /sys/class/hwmon: the same files
 * libsensors (`sensors`) reads, without starting a process every poll.
 *
 * Reading ids are `sensors/<chip>/<feature>/<subfeature>`, matching what
 * `sensors -j` would print: <chip> is libsensors' chip name with its
 * runtime-assigned parts removed (see stableChipNames), <feature> the
 * feature's label ("Package id 0") or name ("fan2"), and <subfeature> the
 * sysfs file ("temp1_input").
 *
 * libsensors' config (/etc/sensors3.conf, /etc/sensors.d/*) is honoured for
 * `label`, `ignore` and `compute` statements, so labels and scaled voltages
 * match `sensors`.
 *
 * A full scan happens for the sensor list, at first use, and when a wanted id
 * can't be found (rate limited). Polls then read just the wanted files.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { DataSource, Reading, Want } from './types';
import { format, readTrim } from './util';

const HWMON = '/sys/class/hwmon';
const RESCAN_MIN_INTERVAL_MS = 10_000;

interface Kind {
    file: RegExp;
    unit: string;
    decimals: number;
    /** sysfs value / divisor = value in `unit`. */
    divisor: number;
}

const KINDS: Kind[] = [
    { file: /^(temp\d+)_input$/, unit: '°C', decimals: 1, divisor: 1e3 },
    { file: /^(fan\d+)_input$/, unit: 'RPM', decimals: 0, divisor: 1 },
    { file: /^(in\d+)_input$/, unit: 'V', decimals: 3, divisor: 1e3 },
    { file: /^(power\d+)_(?:input|average)$/, unit: 'W', decimals: 1, divisor: 1e6 },
    { file: /^(curr\d+)_input$/, unit: 'A', decimals: 2, divisor: 1e3 },
    { file: /^(energy\d+)_input$/, unit: 'J', decimals: 0, divisor: 1e6 },
    { file: /^(humidity\d+)_input$/, unit: '%', decimals: 1, divisor: 1e3 },
    { file: /^(pwm\d+)$/, unit: '%', decimals: 0, divisor: 2.55 }, // 0-255 duty cycle -> percent
];

// ---------------------------------------------------------------- chip names (libsensors compatible)

async function subsystemOf(dir: string): Promise<string | null> {
    try {
        return path.basename(await fs.realpath(`${dir}/subsystem`));
    } catch {
        return null;
    }
}

const hex = (n: number, pad = 0) => n.toString(16).padStart(pad, '0');

/** libsensors' "<name>-<bus>-<address>" for one hwmon directory. */
async function chipName(hwmonDir: string, name: string): Promise<string> {
    let dev: string;
    try {
        dev = await fs.realpath(`${hwmonDir}/device`);
    } catch {
        return `${name}-virtual-0`;
    }
    if (dev.startsWith('/sys/devices/virtual/')) return `${name}-virtual-0`;
    // Walk up to the first ancestor on a bus libsensors knows (e.g. nvme0 -> its PCI device).
    for (let p = dev; p.startsWith('/sys/devices/') && p !== '/sys/devices'; p = path.dirname(p)) {
        const chip = busChipName(name, await subsystemOf(p), path.basename(p));
        if (chip) return chip;
    }
    return `${name}-virtual-0`;
}

/**
 * libsensors' chip name for a device directory `base` ("0000:01:00.0",
 * "7-0053") on bus `subsystem`, or null if libsensors doesn't name chips
 * by that bus or the directory name doesn't fit it.
 */
export function busChipName(name: string, subsystem: string | null, base: string): string | null {
    switch (subsystem) {
        case 'i2c': {
            const m = /^(\d+)-([0-9a-f]+)$/i.exec(base);
            return m ? `${name}-i2c-${+m[1]}-${hex(parseInt(m[2], 16))}` : null;
        }
        case 'spi': {
            const m = /^spi(\d+)\.(\d+)$/.exec(base);
            return m ? `${name}-spi-${+m[1]}-${hex(+m[2])}` : null;
        }
        case 'pci': {
            const m = /^([0-9a-f]+):([0-9a-f]+):([0-9a-f]+)\.([0-9a-f]+)$/i.exec(base);
            if (!m) return null;
            const [dom, bus, slot, fn] = m.slice(1).map((x) => parseInt(x, 16));
            return `${name}-pci-${hex(dom * 65536 + (bus << 8) + (slot << 3) + fn, 4)}`;
        }
        case 'platform':
        case 'of_platform': {
            const m = /^[a-z0-9_-]+\.(\d+)$/i.exec(base);
            return `${name}-isa-${hex(m ? +m[1] : 0, 4)}`;
        }
        case 'acpi':
            return `${name}-acpi-0`;
        case 'hid': {
            const m = /^([0-9a-f]+):[0-9a-f]+:[0-9a-f]+\.([0-9a-f]+)$/i.exec(base);
            return m ? `${name}-hid-${parseInt(m[1], 16)}-${hex(parseInt(m[2], 16))}` : null;
        }
        case 'mdio_bus': {
            const m = /:([0-9a-f]+)$/i.exec(base);
            return `${name}-mdio-${hex(m ? parseInt(m[1], 16) : 0)}`;
        }
        case 'scsi': {
            const m = /^(\d+):\d+:\d+:([0-9a-f]+)$/i.exec(base);
            return m ? `${name}-scsi-${+m[1]}-${hex(parseInt(m[2], 16))}` : null;
        }
        default:
            return null;
    }
}

/**
 * libsensors chip names end in a bus address. For ISA, PCI, platform and the
 * like that address is fixed, but two parts are handed out at runtime:
 *   i2c: "spd5118-i2c-7-53"  bus number 7 depends on probe order -> "spd5118-i2c-53"
 *   hid: "x53-hid-3-a"       "a" is the HID device sequence number, which grows
 *                            with every replug                     -> "x53-hid"
 * Chips that still collide after that (two identical USB devices) get "#2",
 * "#3" in the order given.
 */
export function stableChipNames(chips: string[]): string[] {
    const base = chips.map((chip) => {
        let m = /^(.*)-i2c-\d+-([0-9a-f]+)$/.exec(chip);
        if (m) return `${m[1]}-i2c-${m[2]}`;
        m = /^(.*)-hid-\d+-[0-9a-f]+$/.exec(chip);
        if (m) return `${m[1]}-hid`;
        return chip;
    });
    const seen: Record<string, number> = {};
    return base.map((b) => {
        seen[b] = (seen[b] ?? 0) + 1;
        return seen[b] > 1 ? `${b}#${seen[b]}` : b;
    });
}

// ---------------------------------------------------------------- sensors.conf

/** Evaluate a libsensors compute expression with @ = raw value. NaN if unsupported. */
export function evalCompute(expr: string, at: number): number {
    const tokens = expr.match(/\d+\.?\d*|\.\d+|[@+\-*/()^`]|[A-Za-z_]\w*|\S/g) ?? [];
    let i = 0;
    const peek = () => tokens[i];
    const next = () => tokens[i++];
    function factor(): number {
        const t = next();
        if (t === '-') return -factor();
        if (t === '^') return Math.exp(factor());
        if (t === '`') return Math.log(factor());
        if (t === '(') {
            const v = sum();
            return next() === ')' ? v : NaN;
        }
        if (t === '@') return at;
        if (t !== undefined && /^[\d.]/.test(t)) return parseFloat(t);
        return NaN; // references to other features are not supported
    }
    function product(): number {
        let v = factor();
        while (peek() === '*' || peek() === '/') v = next() === '*' ? v * factor() : v / factor();
        return v;
    }
    function sum(): number {
        let v = product();
        while (peek() === '+' || peek() === '-') v = next() === '+' ? v + product() : v - product();
        return v;
    }
    const v = sum();
    return i === tokens.length ? v : NaN;
}

interface ConfBlock {
    patterns: RegExp[];
    labels: Record<string, string>;
    computes: Record<string, string>;
    ignores: Set<string>;
}

function globToRegExp(glob: string): RegExp {
    return new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
}

/** Parse sensors.conf text into chip blocks. */
export function parseSensorsConf(text: string): ConfBlock[] {
    const blocks: ConfBlock[] = [];
    let cur: ConfBlock | null = null;
    for (const raw of text.replace(/\\\n/g, ' ').split('\n')) {
        const line = raw.replace(/#.*/, '').trim();
        if (!line) continue;
        const words = line.match(/"[^"]*"|\S+/g) ?? [];
        const unq = (w: string) => (w.startsWith('"') ? w.slice(1, -1) : w);
        const [kw, arg] = words;
        if (kw === 'chip') {
            cur = { patterns: words.slice(1).map((w) => globToRegExp(unq(w))), labels: {}, computes: {}, ignores: new Set() };
            blocks.push(cur);
        } else if (cur && arg !== undefined) {
            if (kw === 'label' && words.length >= 3) {
                cur.labels[unq(arg)] = unq(words.slice(2).join(' '));
            } else if (kw === 'compute' && words.length >= 3) {
                cur.computes[unq(arg)] = line
                    .slice(line.indexOf(arg) + arg.length)
                    .split(',')[0]
                    .trim();
            } else if (kw === 'ignore') {
                cur.ignores.add(unq(arg));
            }
        }
    }
    return blocks;
}

async function loadSensorsConf(): Promise<ConfBlock[]> {
    const extra = await fs.readdir('/etc/sensors.d').catch((): string[] => []);
    const files = [
        '/etc/sensors3.conf',
        ...extra
            .filter((f) => !f.startsWith('.'))
            .sort()
            .map((f) => `/etc/sensors.d/${f}`),
    ];
    const texts = await Promise.all(files.map((f) => fs.readFile(f, 'utf8').catch(() => '')));
    return texts.flatMap(parseSensorsConf);
}

/** Merge every config block that matches the chip; later files and blocks win. */
function confFor(blocks: ConfBlock[], chip: string) {
    const out = { labels: {} as Record<string, string>, computes: {} as Record<string, string>, ignores: new Set<string>() };
    for (const b of blocks) {
        if (!b.patterns.some((re) => re.test(chip))) continue;
        Object.assign(out.labels, b.labels);
        Object.assign(out.computes, b.computes);
        for (const ig of b.ignores) out.ignores.add(ig);
    }
    return out;
}

// ---------------------------------------------------------------- scanning and reading

interface Entry {
    id: string;
    aliases?: string[];
    file: string;
    label: string;
    unit: string;
    decimals: number;
    divisor: number;
    compute?: string;
}

interface Index {
    time: number;
    entries: Map<string, Entry>;
    /** legacy id -> id */
    aliases: Map<string, string>;
}

let index: Index | null = null;
let scanning: Promise<Index> | null = null;

async function scan(): Promise<Index> {
    const conf = await loadSensorsConf();
    const dirs = (await fs.readdir(HWMON).catch((): string[] => [])).map((d) => `${HWMON}/${d}`);
    const chips: { dir: string; chip: string; files: string[] }[] = [];
    await Promise.all(
        dirs.map(async (dir) => {
            const name = await readTrim(`${dir}/name`);
            if (!name) return;
            const [chip, files] = await Promise.all([chipName(dir, name), fs.readdir(dir).catch((): string[] => [])]);
            chips.push({ dir, chip, files });
        }),
    );
    chips.sort((a, b) => a.chip.localeCompare(b.chip));
    const stable = stableChipNames(chips.map((c) => c.chip));

    const entries = new Map<string, Entry>();
    const aliases = new Map<string, string>();
    await Promise.all(
        chips.map(async ({ dir, chip, files }, ci) => {
            const c = confFor(conf, chip);
            const fileSet = new Set(files);
            await Promise.all(
                files.map(async (file) => {
                    const kind = KINDS.find((k) => k.file.test(file));
                    if (!kind) return;
                    const feature = kind.file.exec(file)?.[1];
                    if (!feature || c.ignores.has(feature)) return;
                    const sysLabel = fileSet.has(`${feature}_label`) ? await readTrim(`${dir}/${feature}_label`) : '';
                    const featName = c.labels[feature] || sysLabel || feature;
                    const id = `sensors/${stable[ci]}/${featName}/${file}`;
                    const legacy = `sensors/${chip}/${featName}/${file}`;
                    entries.set(id, {
                        id,
                        aliases: legacy !== id ? [legacy] : undefined,
                        file: `${dir}/${file}`,
                        label: `${stable[ci]} / ${featName}`,
                        unit: kind.unit,
                        decimals: kind.decimals,
                        divisor: kind.divisor,
                        compute: c.computes[feature],
                    });
                    if (legacy !== id) aliases.set(legacy, id);
                }),
            );
        }),
    );
    index = { time: Date.now(), entries, aliases };
    return index;
}

function rescan(): Promise<Index> {
    scanning ??= scan().finally(() => {
        scanning = null;
    });
    return scanning;
}

/** A reading, null if unreadable right now (EIO, ENODATA), or 'gone' if the file vanished. */
async function readEntry(e: Entry): Promise<Reading | null | 'gone'> {
    let raw: string;
    try {
        raw = await fs.readFile(e.file, 'utf8');
    } catch (err) {
        return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : null;
    }
    let value = parseFloat(raw) / e.divisor;
    if (!Number.isFinite(value)) return null;
    if (e.compute) {
        const v = evalCompute(e.compute, value);
        if (Number.isFinite(v)) value = v;
    }
    return { id: e.id, label: e.label, value, unit: e.unit, text: format(value, e.decimals, e.unit), aliases: e.aliases };
}

function resolve(idx: Index, ids: Iterable<string>): { found: Entry[]; missing: boolean } {
    const found = new Set<Entry>();
    let missing = false;
    for (const id of ids) {
        const e = idx.entries.get(id) ?? idx.entries.get(idx.aliases.get(id) ?? '');
        if (e) found.add(e);
        else missing = true;
    }
    return { found: [...found], missing };
}

const isReading = (r: Reading | null | 'gone'): r is Reading => r !== null && r !== 'gone';

async function fetch(want: Want): Promise<Reading[]> {
    if (!want) {
        const idx = await rescan();
        const readings = await Promise.all([...idx.entries.values()].map(readEntry));
        return readings.filter(isReading).sort((a, b) => a.id.localeCompare(b.id));
    }

    let idx = index ?? (await rescan());
    let { found, missing } = resolve(idx, want);
    // A device appeared or was replugged (hwmon numbers move): rescan, but not every poll.
    if (missing && Date.now() - idx.time > RESCAN_MIN_INTERVAL_MS) {
        idx = await rescan();
        ({ found } = resolve(idx, want));
    }
    let readings = await Promise.all(found.map(readEntry));
    if (readings.includes('gone') && Date.now() - idx.time > 1000) {
        idx = await rescan();
        ({ found } = resolve(idx, want));
        readings = await Promise.all(found.map(readEntry));
    }
    return readings.filter(isReading);
}

const hwmon: DataSource = { id: 'sensors', label: 'lm-sensors', fetch };
export default hwmon;
