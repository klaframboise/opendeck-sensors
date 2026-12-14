'use strict';

const { execFile } = require('child_process');
const fs = require('fs/promises');

const EXEC_TIMEOUT_MS = 3000;

/** Run a command once and resolve with its stdout. Only used where no file or socket interface exists. */
function run(cmd, args) {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
            if (stdout && stdout.trim()) return resolve(stdout);
            if (err && err.code === 'ENOENT') return reject(new Error(`\`${cmd}\` is not installed`));
            reject(err || new Error(`${cmd} produced no output`));
        });
    });
}

function format(value, decimals, unit) {
    const num = value.toFixed(decimals);
    return unit ? `${num} ${unit}` : num;
}

/** "850 Kbps", "1.24 Gbps": bits per second with a unit sized to the number. */
function formatBps(bps) {
    const units = [[1e9, 'Gbps'], [1e6, 'Mbps'], [1e3, 'Kbps']];
    const [div, unit] = units.find(([d]) => bps >= d) || [1, 'bps'];
    const v = bps / div;
    return `${v.toFixed(div === 1 ? 0 : v < 10 ? 2 : v < 100 ? 1 : 0)} ${unit}`;
}

function formatSize(bytes) {
    const gib = bytes / 2 ** 30;
    return gib >= 1000 ? `${(gib / 1024).toFixed(2)} TiB` : `${gib.toFixed(gib >= 100 ? 0 : 1)} GiB`;
}

const readText = (file) => fs.readFile(file, 'utf8');
const readTrim = (file) => fs.readFile(file, 'utf8').then((t) => t.trim()).catch(() => '');

/**
 * Rates (CPU usage, disk and network throughput) are the change between two
 * samples of a kernel counter. The poll and the property inspector's sensor
 * list may both sample at nearly the same moment, so a call that comes too soon
 * after the last one reuses its result instead of measuring a near-zero interval.
 *
 * compute(cur, prev, seconds) gets prev = null on the first call; it should then
 * use zeroed counters, which gives the average since boot.
 */
const MIN_SAMPLE_INTERVAL_MS = 500;

function deltaSampler(compute) {
    let prev = null;
    let prevTime = 0;
    let last = null;
    return (cur, now, bootTime) => {
        if (last && now - prevTime < MIN_SAMPLE_INTERVAL_MS) return last;
        last = compute(cur, prev, (now - (prev ? prevTime : bootTime)) / 1000);
        prev = cur;
        prevTime = now;
        return last;
    };
}

let bootTime = null;
/** Boot time in ms since the epoch; read once, it doesn't change. */
async function bootTimeMs() {
    if (bootTime === null) {
        const uptime = parseFloat(await readText('/proc/uptime'));
        bootTime = Date.now() - uptime * 1000;
    }
    return bootTime;
}

/**
 * Which readings a poll needs. `null` means "everything" (the property
 * inspector's sensor list); otherwise a Set of saved sensor ids, which may
 * include legacy ids that only match a reading's aliases.
 */
function wants(want, prefix) {
    if (!want) return true;
    for (const id of want) if (id.startsWith(prefix)) return true;
    return false;
}

/** Ids in `want` under `prefix`, with the prefix removed. */
function wantedSuffixes(want, prefix) {
    const out = [];
    if (want) for (const id of want) if (id.startsWith(prefix)) out.push(id.slice(prefix.length));
    return out;
}

module.exports = {
    run, format, formatBps, formatSize, readText, readTrim, deltaSampler, bootTimeMs, wants, wantedSuffixes,
};
