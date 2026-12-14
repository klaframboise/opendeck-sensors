/** Helpers shared by data sources. */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import type { Reading, Want } from './types';

const EXEC_TIMEOUT_MS = 3000;

/**
 * Run a program once and resolve with its stdout. Prefer files or sockets;
 * use this only where no such interface exists, and cache the result.
 */
export function run(cmd: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
            if (stdout?.trim()) return resolve(stdout);
            if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
                return reject(new Error(`\`${cmd}\` is not installed`));
            }
            reject(err ?? new Error(`${cmd} produced no output`));
        });
    });
}

/** "43.0 °C": value with fixed decimals and an optional unit. */
export function format(value: number, decimals: number, unit = ''): string {
    const num = value.toFixed(decimals);
    return unit ? `${num} ${unit}` : num;
}

/** "850 Kbps", "1.24 Gbps": bits per second with a unit sized to the number. */
export function formatBps(bps: number): string {
    const units: [number, string][] = [
        [1e9, 'Gbps'],
        [1e6, 'Mbps'],
        [1e3, 'Kbps'],
    ];
    const [div, unit] = units.find(([d]) => bps >= d) ?? [1, 'bps'];
    const v = bps / div;
    return `${v.toFixed(div === 1 ? 0 : v < 10 ? 2 : v < 100 ? 1 : 0)} ${unit}`;
}

/** "244 GiB", "1.42 TiB". */
export function formatSize(bytes: number): string {
    const gib = bytes / 2 ** 30;
    return gib >= 1000 ? `${(gib / 1024).toFixed(2)} TiB` : `${gib.toFixed(gib >= 100 ? 0 : 1)} GiB`;
}

/**
 * Build a numeric reading, or return null when `value` isn't a finite number
 * (so callers can skip "N/A" values with `if (r) readings.push(r)`).
 */
export function reading(
    id: string,
    label: string,
    value: number,
    unit: string,
    decimals: number,
    extra: { text?: string; aliases?: string[] } = {},
): Reading | null {
    if (!Number.isFinite(value)) return null;
    return { id, label, value, unit, text: extra.text ?? format(value, decimals, unit), aliases: extra.aliases };
}

export const readText = (file: string): Promise<string> => fs.readFile(file, 'utf8');

/** File contents trimmed, or '' if it can't be read. */
export const readTrim = (file: string): Promise<string> =>
    fs.readFile(file, 'utf8').then(
        (t) => t.trim(),
        () => '',
    );

/**
 * Turn a running counter (bytes, jiffies, ...) into per-second rates.
 *
 * Rates are the change between two samples. The poll and the property
 * inspector's sensor list may sample at almost the same moment, so a call
 * that comes too soon after the previous one returns the previous result
 * instead of measuring a near-zero interval.
 *
 * `compute(cur, prev, seconds)` gets `prev = null` on the first call; it
 * should then treat counters as zero, which gives the average since boot.
 */
const MIN_SAMPLE_INTERVAL_MS = 500;

export function deltaSampler<T, R>(compute: (cur: T, prev: T | null, seconds: number) => R): (cur: T, now: number, bootTime: number) => R {
    let prev: T | null = null;
    let prevTime = 0;
    let last: { result: R } | null = null;
    return (cur, now, bootTime) => {
        if (last && now - prevTime < MIN_SAMPLE_INTERVAL_MS) return last.result;
        const result = compute(cur, prev, (now - (prev ? prevTime : bootTime)) / 1000);
        last = { result };
        prev = cur;
        prevTime = now;
        return result;
    };
}

let bootTime: number | null = null;

/** Boot time in ms since the epoch; read once, as it doesn't change. */
export async function bootTimeMs(): Promise<number> {
    if (bootTime === null) {
        const uptime = parseFloat(await readText('/proc/uptime'));
        bootTime = Date.now() - uptime * 1000;
    }
    return bootTime;
}

/** True when listing everything, or when some wanted id starts with `prefix`. */
export function wants(want: Want, prefix: string): boolean {
    if (!want) return true;
    for (const id of want) if (id.startsWith(prefix)) return true;
    return false;
}

/** The wanted ids that start with `prefix`, with the prefix removed. */
export function wantedSuffixes(want: Want, prefix: string): string[] {
    const out: string[] = [];
    if (want) for (const id of want) if (id.startsWith(prefix)) out.push(id.slice(prefix.length));
    return out;
}
