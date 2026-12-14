/**
 * NVIDIA GPUs via nvidia-smi. The proprietary driver exposes these values only
 * through NVML, which Node can't call without a native module, so the plugin
 * runs nvidia-smi, but once: in loop mode it keeps NVML open and prints a line
 * per GPU every second, far cheaper than starting it every poll (driver
 * initialisation dominates its cost). The process is stopped a few seconds
 * after the last request.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import type { DataSource, Reading } from './types';
import { format } from './util';

const INTERVAL_MS = 1000;
const IDLE_STOP_MS = 5000;
const FIRST_DATA_TIMEOUT_MS = 4000;
const STALE_MS = 10_000;
const RETRY_AFTER_FAILURE_MS = 30_000;

/** [query field, label, unit, decimals] */
const FIELDS: [string, string, string, number][] = [
    ['temperature.gpu', 'GPU Temperature', '°C', 0],
    ['temperature.memory', 'Memory Temperature', '°C', 0],
    ['utilization.gpu', 'GPU Load', '%', 0],
    ['utilization.memory', 'Memory Controller Load', '%', 0],
    ['utilization.encoder', 'Video Encoder Load', '%', 0],
    ['utilization.decoder', 'Video Decoder Load', '%', 0],
    ['memory.used', 'Memory Used', 'MiB', 0],
    ['memory.free', 'Memory Free', 'MiB', 0],
    ['memory.total', 'Memory Total', 'MiB', 0],
    ['power.draw', 'Power Draw', 'W', 1],
    ['power.limit', 'Power Limit', 'W', 0],
    ['fan.speed', 'Fan Speed', '%', 0],
    ['clocks.gr', 'Graphics Clock', 'MHz', 0],
    ['clocks.sm', 'SM Clock', 'MHz', 0],
    ['clocks.mem', 'Memory Clock', 'MHz', 0],
    ['clocks.video', 'Video Clock', 'MHz', 0],
];

/** One CSV line (index, uuid, name, fields...) -> readings. */
export function parseLine(line: string): Reading[] {
    const cols = line.split(',').map((c) => c.trim());
    if (cols.length < 3 + FIELDS.length) return [];
    // The index follows PCI enumeration and can change when GPUs are added or
    // moved; the UUID is burned into the card.
    const [index, uuid, name, ...values] = cols;
    const readings: Reading[] = [];
    const add = (field: string, label: string, value: number, unit: string, decimals: number) =>
        readings.push({
            id: `nvidia-smi/${uuid}/${field}`,
            label: `GPU ${index} ${name} / ${label}`,
            value,
            unit,
            text: format(value, decimals, unit),
            aliases: [`nvidia-smi/${index}/${field}`],
        });
    FIELDS.forEach(([field, label, unit, decimals], i) => {
        const value = parseFloat(values[i]);
        if (Number.isFinite(value)) add(field, label, value, unit, decimals); // skips "N/A", "[Not Supported]"
    });
    const used = parseFloat(values[FIELDS.findIndex(([f]) => f === 'memory.used')]);
    const total = parseFloat(values[FIELDS.findIndex(([f]) => f === 'memory.total')]);
    if (Number.isFinite(used) && Number.isFinite(total) && total > 0) {
        add('memory.percent', 'Memory Used %', (100 * used) / total, '%', 0);
    }
    return readings;
}

interface Waiter {
    resolve: () => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
}

let proc: ChildProcess | null = null;
let latest = new Map<string, { time: number; readings: Reading[] }>(); // by GPU UUID
let waiters: Waiter[] = [];
let lastUsed = 0;
let failedAt = 0;
let failure: Error | null = null;
let idleTimer: NodeJS.Timeout | null = null;

function settleWaiters(err?: Error) {
    const w = waiters;
    waiters = [];
    for (const { resolve, reject, timer } of w) {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
    }
}

function stop() {
    proc?.kill();
    proc = null;
    latest = new Map();
    if (idleTimer) clearInterval(idleTimer);
    idleTimer = null;
}

function fail(err: Error) {
    failure = err;
    failedAt = Date.now();
    settleWaiters(err);
}

function start() {
    const query = ['index', 'uuid', 'name', ...FIELDS.map(([f]) => f)].join(',');
    const child = spawn('nvidia-smi', [`--query-gpu=${query}`, '--format=csv,noheader,nounits', `--loop-ms=${INTERVAL_MS}`], {
        stdio: ['ignore', 'pipe', 'ignore'],
    });
    proc = child;
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        const now = Date.now();
        for (const line of lines) {
            const readings = parseLine(line);
            const uuid = line.split(',')[1]?.trim();
            if (readings.length && uuid) latest.set(uuid, { time: now, readings });
        }
        if (latest.size) settleWaiters();
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
        if (proc === child) stop();
        fail(err.code === 'ENOENT' ? new Error('`nvidia-smi` is not installed') : err);
    });
    child.on('exit', () => {
        if (proc !== child) return;
        proc = null;
        if (!latest.size) fail(failure ?? new Error('nvidia-smi exited without output'));
    });
    if (!idleTimer) {
        idleTimer = setInterval(() => {
            if (Date.now() - lastUsed > IDLE_STOP_MS) stop();
        }, 1000);
        idleTimer.unref();
    }
}

function waitForData(): Promise<void> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('nvidia-smi did not respond')), FIRST_DATA_TIMEOUT_MS);
        waiters.push({ resolve, reject, timer });
    });
}

async function fetch(): Promise<Reading[]> {
    lastUsed = Date.now();
    if (!proc) {
        if (failure && Date.now() - failedAt < RETRY_AFTER_FAILURE_MS) throw failure;
        failure = null;
        start();
    }
    if (!latest.size) await waitForData();
    const now = Date.now();
    const fresh = [...latest.values()].filter((g) => now - g.time < STALE_MS);
    if (!fresh.length) {
        stop(); // hung: restart on the next poll
        throw new Error('nvidia-smi stopped reporting');
    }
    return fresh.flatMap((g) => g.readings);
}

const nvidia: DataSource = { id: 'nvidia-smi', label: 'NVIDIA (nvidia-smi)', fetch, dispose: stop };
export default nvidia;
