/** CPU, memory and load from /proc: the data `top`, `free` and `uptime` show. */

import type { DataSource, Reading, Want } from './types';
import { deltaSampler, format, readText, wants } from './util';

interface CpuTimes {
    idle: number;
    total: number;
}

export function parseProcStat(text: string): Map<string, CpuTimes> {
    const cpus = new Map<string, CpuTimes>();
    for (const line of text.split('\n')) {
        const m = /^(cpu\d*)\s+(.*)$/.exec(line);
        if (!m) continue;
        // user nice system idle iowait irq softirq steal (guest time is already in user/nice)
        const f = m[2].trim().split(/\s+/).slice(0, 8).map(Number);
        const idle = f[3] + (f[4] || 0);
        const total = f.reduce((a, b) => a + b, 0);
        cpus.set(m[1], { idle, total });
    }
    return cpus;
}

const cpuReadings = deltaSampler((cpus: Map<string, CpuTimes>, prevCpus: Map<string, CpuTimes> | null) => {
    const readings: Reading[] = [];
    for (const [name, cur] of cpus) {
        const prev = prevCpus?.get(name) ?? { idle: 0, total: 0 };
        const dTotal = cur.total - prev.total;
        if (dTotal <= 0) continue;
        const value = Math.min(Math.max(100 * (1 - (cur.idle - prev.idle) / dTotal), 0), 100);
        const total = name === 'cpu';
        readings.push({
            id: `system/cpu/${total ? 'total' : name.slice(3)}`,
            label: total ? 'CPU / Total Usage' : `CPU / Thread ${name.slice(3)} Usage`,
            value,
            unit: '%',
            text: format(value, 0, '%'),
        });
    }
    // Keep the total first and threads in numeric order.
    const threadNo = (r: Reading) => parseInt(r.id.split('/').pop() ?? '', 10);
    return readings.sort((a, b) => (a.id.endsWith('/total') ? -1 : b.id.endsWith('/total') ? 1 : threadNo(a) - threadNo(b)));
});

export function parseMeminfo(text: string): Reading[] {
    const kb: Record<string, number> = {};
    for (const line of text.split('\n')) {
        const m = /^(\w+):\s+(\d+)/.exec(line);
        if (m) kb[m[1]] = Number(m[2]);
    }
    const gib = (k: number) => k / (1024 * 1024);
    const readings: Reading[] = [];
    const add = (id: string, label: string, value: number, unit: string, decimals: number) =>
        readings.push({ id: `system/${id}`, label, value, unit, text: format(value, decimals, unit) });

    if (kb.MemTotal) {
        // Same definition as `free`: used = total - available.
        const available = kb.MemAvailable ?? kb.MemFree;
        const used = kb.MemTotal - available;
        add('memory/percent', 'Memory / Used %', (100 * used) / kb.MemTotal, '%', 0);
        add('memory/used', 'Memory / Used', gib(used), 'GiB', 1);
        add('memory/available', 'Memory / Available', gib(available), 'GiB', 1);
        add('memory/total', 'Memory / Total', gib(kb.MemTotal), 'GiB', 1);
    }
    if (kb.SwapTotal) {
        const used = kb.SwapTotal - kb.SwapFree;
        add('swap/percent', 'Swap / Used %', (100 * used) / kb.SwapTotal, '%', 0);
        add('swap/used', 'Swap / Used', gib(used), 'GiB', 2);
    }
    return readings;
}

export function parseLoadavg(text: string): Reading[] {
    const [l1, l5, l15] = text.trim().split(/\s+/).map(Number);
    return (
        [
            ['1', l1],
            ['5', l5],
            ['15', l15],
        ] as const
    )
        .filter(([, v]) => Number.isFinite(v))
        .map(([m, v]) => ({ id: `system/load/${m}`, label: `Load Average / ${m} min`, value: v, unit: '', text: format(v, 2) }));
}

export function parseCpuFreq(text: string): Reading[] {
    const mhz = [...text.matchAll(/^cpu MHz\s*:\s*([\d.]+)/gm)].map((m) => Number(m[1]));
    if (!mhz.length) return [];
    const avg = mhz.reduce((a, b) => a + b, 0) / mhz.length;
    const max = Math.max(...mhz);
    return [
        { id: 'system/cpu/mhz-avg', label: 'CPU / Average Clock', value: avg, unit: 'MHz', text: format(avg, 0, 'MHz') },
        { id: 'system/cpu/mhz-max', label: 'CPU / Fastest Core Clock', value: max, unit: 'MHz', text: format(max, 0, 'MHz') },
    ];
}

/** Read only the /proc files behind the wanted readings. */
async function fetch(want: Want): Promise<Reading[]> {
    const wantFreq = wants(want, 'system/cpu/mhz-');
    let wantUsage = !want;
    if (want) {
        for (const id of want) if (id.startsWith('system/cpu/') && !id.startsWith('system/cpu/mhz-')) wantUsage = true;
    }
    const wantLoad = wants(want, 'system/load/');
    const wantMem = wants(want, 'system/memory/') || wants(want, 'system/swap/');

    const [stat, cpuinfo, loadavg, meminfo] = await Promise.all([
        wantUsage ? readText('/proc/stat') : null,
        wantFreq ? readText('/proc/cpuinfo').catch(() => '') : null,
        wantLoad ? readText('/proc/loadavg') : null,
        wantMem ? readText('/proc/meminfo') : null,
    ]);
    return [
        ...(stat ? cpuReadings(parseProcStat(stat), Date.now(), 0) : []), // jiffies: time is unused
        ...(cpuinfo ? parseCpuFreq(cpuinfo) : []),
        ...(loadavg ? parseLoadavg(loadavg) : []),
        ...(meminfo ? parseMeminfo(meminfo) : []),
    ];
}

const system: DataSource = { id: 'system', label: 'System (CPU, memory, load)', fetch };
export default system;
