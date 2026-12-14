'use strict';

/** Disk throughput from /proc/diskstats (like `iostat`) and filesystem space via statfs (like `df`). */

const fs = require('fs/promises');
const { format, formatSize, readText, deltaSampler, bootTimeMs, wantedSuffixes } = require('./util');

const SECTOR_BYTES = 512; // diskstats always counts 512-byte sectors
const SKIP_DISKS = /^(loop|ram|zram|sr|fd)\d*/;
const MOUNT_PREFIX = 'disk/mount:';
const DISK_LIST_TTL_MS = 30_000;

/** Whole disks from /proc/diskstats, keyed by kernel name. */
function parseDiskstats(text, wholeDisks) {
    const disks = new Map();
    for (const line of text.split('\n')) {
        const f = line.trim().split(/\s+/);
        if (f.length < 14) continue;
        const name = f[2];
        if (!wholeDisks.has(name) || SKIP_DISKS.test(name)) continue;
        const n = f.slice(3).map(Number);
        disks.set(name, {
            reads: n[0], readSectors: n[2], readMs: n[3],
            writes: n[4], writeSectors: n[6], writeMs: n[7],
            ioMs: n[9], weightedMs: n[10],
        });
    }
    return disks;
}

const diskReadings = deltaSampler((cur, prev, seconds) => {
    const { disks, labels } = cur;
    const readings = [];
    if (seconds <= 0) return readings;
    for (const [name, c] of disks) {
        const p = (prev && prev.disks.get(name)) || {};
        const d = (k) => Math.max(c[k] - (p[k] || 0), 0);
        const { label, stableId } = labels.get(name) || { label: name, stableId: name };
        const add = (key, what, value, unit, decimals) => readings.push({
            id: `disk/${stableId}/${key}`,
            label: `${label} / ${what}`,
            value,
            unit,
            text: format(value, decimals, unit),
            aliases: stableId !== name ? [`disk/${name}/${key}`] : undefined,
        });
        const readMB = (d('readSectors') * SECTOR_BYTES) / 1e6 / seconds;
        const writeMB = (d('writeSectors') * SECTOR_BYTES) / 1e6 / seconds;
        add('read-mbps', 'Read', readMB, 'MB/s', 1);
        add('write-mbps', 'Write', writeMB, 'MB/s', 1);
        add('total-mbps', 'Read + Write', readMB + writeMB, 'MB/s', 1);
        add('read-iops', 'Read IOPS', d('reads') / seconds, 'IO/s', 0);
        add('write-iops', 'Write IOPS', d('writes') / seconds, 'IO/s', 0);
        add('util', 'Utilization', Math.min((100 * d('ioMs')) / (seconds * 1000), 100), '%', 0);
        add('read-latency', 'Read Latency', d('reads') ? d('readMs') / d('reads') : 0, 'ms', 2);
        add('write-latency', 'Write Latency', d('writes') ? d('writeMs') / d('writes') : 0, 'ms', 2);
        add('queue', 'Queue Depth', d('weightedMs') / (seconds * 1000), '', 2);
    }
    return readings;
});

/**
 * Kernel disk names (nvme0n1, sda) follow probe order and can swap between
 * boots. udev's /dev/disk/by-id names are model + serial number, so ids use
 * those: "ata-CT1000MX500SSD1_1748E1076B88", "nvme-Samsung_SSD_980_PRO_500GB_S5NY...".
 * Falls back to the WWN/EUI, then to the kernel name if udev has nothing.
 */
async function diskByIdNames() {
    const byDisk = new Map();
    const dir = '/dev/disk/by-id';
    const entries = await fs.readdir(dir).catch(() => []);
    await Promise.all(entries.map(async (entry) => {
        if (/-part\d+$/.test(entry)) return;
        const target = await fs.readlink(`${dir}/${entry}`).catch(() => null);
        if (!target) return;
        const name = target.split('/').pop();
        if (!byDisk.has(name)) byDisk.set(name, []);
        byDisk.get(name).push(entry);
    }));
    const rank = (e) => (/^(nvme-eui\.|nvme-nvme\.|wwn-)/.test(e) ? 2 : /_\d+$/.test(e) ? 1 : 0);
    for (const list of byDisk.values()) list.sort((a, b) => rank(a) - rank(b) || a.length - b.length || a.localeCompare(b));
    return byDisk;
}

async function diskLabels(names) {
    const byId = await diskByIdNames();
    const labels = new Map();
    await Promise.all([...names].map(async (name) => {
        const model = await fs.readFile(`/sys/block/${name}/device/model`, 'utf8').catch(() => '');
        const ids = byId.get(name);
        labels.set(name, {
            label: model.trim() ? `${name} ${model.trim()}` : name,
            stableId: ids && ids.length ? `id:${ids[0]}` : name,
        });
    }));
    return labels;
}

/** The list of whole disks and their labels changes only on hotplug: refresh at most every 30 s. */
let diskList = null;

async function getDiskList(force) {
    if (force || !diskList || Date.now() - diskList.time > DISK_LIST_TTL_MS) {
        const names = new Set((await fs.readdir('/sys/block')).filter((n) => !SKIP_DISKS.test(n)));
        const key = [...names].sort().join(',');
        if (!diskList || diskList.key !== key) {
            diskList = { key, names, labels: await diskLabels(names), time: Date.now() };
        } else {
            diskList.time = Date.now();
        }
    }
    return diskList;
}

async function mountReadings(mnt) {
    let st;
    try {
        st = await fs.statfs(mnt);
    } catch {
        return [];
    }
    const used = (st.blocks - st.bfree) * st.bsize;
    const avail = st.bavail * st.bsize;
    if (used + avail <= 0) return [];
    const pct = (100 * used) / (used + avail); // same as df's Use%
    const id = `${MOUNT_PREFIX}${mnt}`;
    return [
        { id: `${id}/used-percent`, label: `${mnt} / Used %`, value: pct, unit: '%', text: `${Math.ceil(pct)} %` }, // df rounds up
        { id: `${id}/used`, label: `${mnt} / Used`, value: used / 2 ** 30, unit: 'GiB', text: formatSize(used) },
        { id: `${id}/free`, label: `${mnt} / Free`, value: avail / 2 ** 30, unit: 'GiB', text: formatSize(avail) },
    ];
}

/** Mount points of block-device filesystems, from /proc/mounts. */
async function listMounts() {
    const seen = new Set();
    const mounts = [];
    for (const line of (await readText('/proc/mounts')).split('\n')) {
        const [dev, mnt] = line.split(' ');
        if (!dev || !dev.startsWith('/dev/') || seen.has(dev) || /^\/dev\/loop/.test(dev)) continue;
        seen.add(dev);
        mounts.push(mnt.replace(/\\040/g, ' ')); // /proc/mounts escapes spaces
    }
    return mounts;
}

async function fetch(want) {
    // Space: statfs only the mount points keys use (the full list only for the sensor list).
    const mounts = want
        ? [...new Set(wantedSuffixes(want, MOUNT_PREFIX).map((s) => s.slice(0, s.lastIndexOf('/'))))]
        : await listMounts();

    let wantRates = !want;
    if (want) for (const id of want) if (id.startsWith('disk/') && !id.startsWith(MOUNT_PREFIX)) wantRates = true;

    const readings = [];
    if (wantRates) {
        const [stats, boot, list] = await Promise.all([readText('/proc/diskstats'), bootTimeMs(), getDiskList(!want)]);
        readings.push(...diskReadings({ disks: parseDiskstats(stats, list.names), labels: list.labels }, Date.now(), boot));
    }
    const space = await Promise.all(mounts.map(mountReadings));
    readings.push(...space.flat().sort((a, b) => a.id.localeCompare(b.id)));
    return readings;
}

module.exports = { fetch, label: 'Disks (throughput, IOPS, space)' };
