/** Network interfaces from /proc/net/dev (like `ip -s link`) and /sys/class/net. */

import fs from 'node:fs/promises';
import type { DataSource, Reading, Want } from './types';
import { bootTimeMs, deltaSampler, format, formatBps, readText, readTrim, run } from './util';

const IW_TTL_MS = 5000;
const RATE_KEYS = ['rx-bps', 'tx-bps', 'total-bps', 'rx-pps', 'tx-pps', 'errors', 'drops', 'util'];

interface IfaceCounters {
    rxBytes: number;
    rxPackets: number;
    rxErrors: number;
    rxDropped: number;
    txBytes: number;
    txPackets: number;
    txErrors: number;
    txDropped: number;
}

interface IfaceRates {
    rxBps: number;
    txBps: number;
    rxPps: number;
    txPps: number;
    errors: number;
    drops: number;
}

export function parseNetDev(text: string): Map<string, IfaceCounters> {
    const ifaces = new Map<string, IfaceCounters>();
    for (const line of text.split('\n')) {
        const m = /^\s*([^:\s]+):\s*(.*)$/.exec(line);
        if (!m) continue;
        const n = m[2].trim().split(/\s+/).map(Number);
        ifaces.set(m[1], {
            rxBytes: n[0],
            rxPackets: n[1],
            rxErrors: n[2],
            rxDropped: n[3],
            txBytes: n[8],
            txPackets: n[9],
            txErrors: n[10],
            txDropped: n[11],
        });
    }
    return ifaces;
}

/** Signal level (dBm) per interface from /proc/net/wireless. */
export function parseWireless(text: string): Map<string, number> {
    const out = new Map<string, number>();
    for (const line of text.split('\n')) {
        // "wlp5s0: 0000   70.  -40.  -256 ..." -> status, link quality, level (dBm), noise
        const m = /^\s*([^:\s]+):\s*\S+\s+\S+\s+(-?[\d.]+)/.exec(line);
        if (m) out.set(m[1], parseFloat(m[2]));
    }
    return out;
}

/** iw's link report: the only place the negotiated Wi-Fi bitrate is available. */
export function parseIwLink(text: string): { signal: number; rxBitrate: number; txBitrate: number } {
    const num = (re: RegExp) => {
        const m = re.exec(text);
        return m ? parseFloat(m[1]) : NaN;
    };
    return {
        signal: num(/signal:\s*(-?[\d.]+)\s*dBm/),
        rxBitrate: num(/rx bitrate:\s*([\d.]+)\s*MBit\/s/),
        txBitrate: num(/tx bitrate:\s*([\d.]+)\s*MBit\/s/),
    };
}

const netRates = deltaSampler((cur: Map<string, IfaceCounters>, prev: Map<string, IfaceCounters> | null, seconds: number) => {
    const rates = new Map<string, IfaceRates>();
    if (seconds <= 0) return rates;
    for (const [name, c] of cur) {
        const p = prev?.get(name);
        // Counters can reset (driver reload); treat a negative change as zero.
        const r = (k: keyof IfaceCounters) => Math.max(c[k] - (p?.[k] ?? 0), 0) / seconds;
        rates.set(name, {
            rxBps: 8 * r('rxBytes'),
            txBps: 8 * r('txBytes'),
            rxPps: r('rxPackets'),
            txPps: r('txPackets'),
            errors: r('rxErrors') + r('txErrors'),
            drops: r('rxDropped') + r('txDropped'),
        });
    }
    return rates;
});

interface IfaceStatic {
    loopback: boolean;
    wireless: boolean;
    label: string;
}

/** Per-interface facts that only change when the interface is (re)created. */
const staticInfo = new Map<string, IfaceStatic>();

async function ifaceStatic(name: string): Promise<IfaceStatic> {
    let info = staticInfo.get(name);
    if (!info) {
        const base = `/sys/class/net/${name}`;
        const exists = (f: string) =>
            fs.access(`${base}/${f}`).then(
                () => true,
                () => false,
            );
        const [type, wireless, device] = await Promise.all([readTrim(`${base}/type`), exists('wireless'), exists('device')]);
        const kind = wireless ? 'Wi-Fi' : device ? 'Ethernet' : '';
        info = {
            loopback: type === '772', // ARPHRD_LOOPBACK
            wireless,
            label: kind ? `${name} (${kind})` : name,
        };
        staticInfo.set(name, info);
    }
    return info;
}

const iwCache = new Map<string, { time: number; data: ReturnType<typeof parseIwLink> }>();

async function iwLink(name: string) {
    const cached = iwCache.get(name);
    if (cached && Date.now() - cached.time < IW_TTL_MS) return cached.data;
    const data = parseIwLink(await run('iw', ['dev', name, 'link']).catch(() => ''));
    iwCache.set(name, { time: Date.now(), data });
    return data;
}

async function fetch(want: Want): Promise<Reading[]> {
    // Which interfaces, and which kinds of reading, the keys use.
    const need = new Map<string, Set<string>>();
    if (want) {
        for (const id of want) {
            const m = /^net\/([^/]+)\/(.+)$/.exec(id);
            if (!m) continue;
            const keys = need.get(m[1]) ?? new Set<string>();
            keys.add(m[2]);
            need.set(m[1], keys);
        }
    }
    const needs = (name: string, ...keys: string[]) => !want || keys.some((k) => need.get(name)?.has(k));

    const [devText, boot] = await Promise.all([readText('/proc/net/dev'), bootTimeMs()]);
    const counters = parseNetDev(devText);
    for (const name of staticInfo.keys()) if (!counters.has(name)) staticInfo.delete(name);
    const rates = netRates(counters, Date.now(), boot);
    const names = [...counters.keys()].filter((n) => !want || need.has(n));

    let wireless: Map<string, number> | null = null;
    const readings: Reading[] = [];
    for (const name of names) {
        const info = await ifaceStatic(name);
        if (info.loopback) continue;
        const add = (key: string, what: string, value: number | undefined, unit: string, text: string) => {
            if (value === undefined || !Number.isFinite(value)) return;
            readings.push({ id: `net/${name}/${key}`, label: `${info.label} / ${what}`, value, unit, text });
        };
        const r = rates.get(name);
        // Rate values are in Mbit/s so graph Minimum/Maximum are entered in Mbit/s.
        if (r && needs(name, ...RATE_KEYS)) {
            add('rx-bps', 'Download', r.rxBps / 1e6, 'Mbps', formatBps(r.rxBps));
            add('tx-bps', 'Upload', r.txBps / 1e6, 'Mbps', formatBps(r.txBps));
            add('total-bps', 'Download + Upload', (r.rxBps + r.txBps) / 1e6, 'Mbps', formatBps(r.rxBps + r.txBps));
            add('rx-pps', 'Packets In', r.rxPps, 'pkt/s', format(r.rxPps, 0, 'pkt/s'));
            add('tx-pps', 'Packets Out', r.txPps, 'pkt/s', format(r.txPps, 0, 'pkt/s'));
            add('errors', 'Errors', r.errors, '/s', format(r.errors, 0, '/s'));
            add('drops', 'Dropped', r.drops, '/s', format(r.drops, 0, '/s'));
        }

        const wantWifi = info.wireless && needs(name, 'signal', 'quality', 'rx-bitrate', 'tx-bitrate');
        if (!needs(name, 'state', 'speed', 'util') && !wantWifi) continue;
        const base = `/sys/class/net/${name}`;
        const [operstate, speed] = await Promise.all([
            readTrim(`${base}/operstate`),
            needs(name, 'speed', 'util') ? readTrim(`${base}/speed`) : '', // Mb/s; -1 or unreadable when down
        ]);
        const up = operstate === 'up' || (operstate === 'unknown' && !info.wireless);
        add('state', 'Link', up ? 1 : 0, '', up ? 'Up' : 'Down');
        const speedMbps = parseInt(speed, 10);
        if (up && speedMbps > 0) {
            add('speed', 'Link Speed', speedMbps, 'Mbps', formatBps(speedMbps * 1e6));
            if (r) {
                // Full duplex: each direction has the whole link speed, so use the busier one.
                const pct = (100 * Math.max(r.rxBps, r.txBps)) / (speedMbps * 1e6);
                add('util', 'Utilization', pct, '%', format(pct, pct < 10 ? 1 : 0, '%'));
            }
        }
        if (wantWifi && operstate === 'up') {
            wireless ??= parseWireless(await readText('/proc/net/wireless').catch(() => ''));
            const signal = wireless.get(name);
            if (signal !== undefined) {
                add('signal', 'Signal', signal, 'dBm', format(signal, 0, 'dBm'));
                // Drivers scale /proc/net/wireless quality differently (out of 70, 100, ...), so
                // derive it from dBm the way NetworkManager does: -100 dBm = 0%, -50 dBm = 100%.
                const pct = Math.min(Math.max(2 * (signal + 100), 0), 100);
                add('quality', 'Link Quality', pct, '%', format(pct, 0, '%'));
            }
            if (needs(name, 'rx-bitrate', 'tx-bitrate')) {
                const iw = await iwLink(name);
                add('rx-bitrate', 'Wi-Fi Rx Rate', iw.rxBitrate, 'Mbps', formatBps(iw.rxBitrate * 1e6));
                add('tx-bitrate', 'Wi-Fi Tx Rate', iw.txBitrate, 'Mbps', formatBps(iw.txBitrate * 1e6));
            }
        }
    }
    return readings;
}

const net: DataSource = { id: 'net', label: 'Network', fetch };
export default net;
