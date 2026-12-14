/**
 * UPS data from NUT's upsd, spoken to directly over its plain-text TCP
 * protocol (what `upsc` does), on one connection that is closed when idle.
 */

import net from 'node:net';
import type { DataSource, Reading, Want } from './types';
import { format } from './util';

const HOST = '127.0.0.1';
const PORT = 3493;
const REQUEST_TIMEOUT_MS = 3000;
const IDLE_CLOSE_MS = 10_000;

/** [variable, label, unit, decimals, scale] */
const VARS: [string, string, string, number, number?][] = [
    ['battery.charge', 'Battery Charge', '%', 0],
    ['battery.runtime', 'Runtime Left', 'min', 0, 1 / 60], // reported in seconds
    ['battery.voltage', 'Battery Voltage', 'V', 1],
    ['battery.temperature', 'Battery Temperature', '°C', 1],
    ['ups.load', 'Load', '%', 0],
    ['ups.realpower', 'Load Power', 'W', 0],
    ['ups.power', 'Apparent Power', 'VA', 0],
    ['ups.realpower.nominal', 'Rated Power', 'W', 0],
    ['ups.temperature', 'Temperature', '°C', 1],
    ['input.voltage', 'Input Voltage', 'V', 0],
    ['input.frequency', 'Input Frequency', 'Hz', 1],
    ['output.voltage', 'Output Voltage', 'V', 0],
    ['output.frequency', 'Output Frequency', 'Hz', 1],
    ['output.current', 'Output Current', 'A', 2],
];

const STATUS: Record<string, string> = {
    OL: 'Online',
    OB: 'On battery',
    LB: 'Low battery',
    HB: 'High battery',
    RB: 'Replace battery',
    CHRG: 'Charging',
    DISCHRG: 'Discharging',
    BYPASS: 'Bypass',
    CAL: 'Calibrating',
    OFF: 'Off',
    OVER: 'Overload',
    TRIM: 'Trimming',
    BOOST: 'Boosting',
    FSD: 'Shutting down',
};
/** Most important flag first: it's the one shown. */
const STATUS_ORDER = ['FSD', 'LB', 'OB', 'OVER', 'RB', 'BYPASS', 'CAL', 'CHRG', 'TRIM', 'BOOST', 'OL', 'OFF'];

/** Readings for one UPS from its NUT variables. */
export function nutReadings(ups: string, vars: Record<string, string>): Reading[] {
    const name = vars['ups.model'] || vars['device.model'] || ups;
    const readings: Reading[] = [];
    const add = (key: string, label: string, value: number, unit: string, decimals: number, text?: string) => {
        if (!Number.isFinite(value)) return;
        readings.push({ id: `nut/${ups}/${key}`, label: `${name} / ${label}`, value, unit, text: text ?? format(value, decimals, unit) });
    };
    for (const [v, label, unit, decimals, scale = 1] of VARS) {
        if (vars[v] !== undefined) add(v, label, parseFloat(vars[v]) * scale, unit, decimals);
    }
    // Many consumer UPSes (e.g. APC Back-UPS) report load % and rated watts but not live watts.
    if (vars['ups.realpower'] === undefined && vars['ups.load'] !== undefined && vars['ups.realpower.nominal'] !== undefined) {
        add('ups.realpower', 'Load Power', (parseFloat(vars['ups.load']) / 100) * parseFloat(vars['ups.realpower.nominal']), 'W', 0);
    }
    if (vars['ups.status'] !== undefined) {
        const flags = vars['ups.status'].split(/\s+/).filter(Boolean);
        const main = STATUS_ORDER.find((f) => flags.includes(f)) ?? flags[0] ?? '';
        // A text reading; its value is 1 on battery so graphs still mean something.
        add('ups.status', 'Status', flags.includes('OB') ? 1 : 0, '', 0, STATUS[main] ?? (main || '?'));
    }
    return readings;
}

// ---------------------------------------------------------------- protocol client

interface Pending {
    lines: string[];
    resolve: (lines: string[]) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
}

let sock: net.Socket | null = null;
let buf = '';
let pending: Pending | null = null;
let queue: Promise<unknown> = Promise.resolve();
let idleTimer: NodeJS.Timeout | null = null;

function closeSocket(err?: Error) {
    sock?.destroy();
    sock = null;
    buf = '';
    if (pending) {
        clearTimeout(pending.timer);
        pending.reject(err ?? new Error('connection to upsd closed'));
        pending = null;
    }
}

function onLine(line: string) {
    if (!pending) return;
    if (line.startsWith('ERR ')) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`upsd: ${line.slice(4)}`));
        pending = null;
    } else if (line.startsWith('END ')) {
        clearTimeout(pending.timer);
        pending.resolve(pending.lines);
        pending = null;
    } else if (!line.startsWith('BEGIN ')) {
        pending.lines.push(line);
    }
}

function connect(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
        const s = net.createConnection({ host: HOST, port: PORT });
        s.setEncoding('utf8');
        s.once('connect', () => {
            sock = s;
            resolve(s);
        });
        s.once('error', (err: NodeJS.ErrnoException) => {
            if (sock !== s) reject(err.code === 'ECONNREFUSED' ? new Error('upsd is not running (NUT not set up)') : err);
            else closeSocket(err);
        });
        s.on('close', () => {
            if (sock === s) closeSocket();
        });
        s.on('data', (chunk: string) => {
            buf += chunk;
            for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
                const line = buf.slice(0, nl).replace(/\r$/, '');
                buf = buf.slice(nl + 1);
                onLine(line);
            }
        });
    });
}

/** Send one LIST command; resolves with the lines between BEGIN and END. */
function request(cmd: string): Promise<string[]> {
    const job = queue.then(async () => {
        const s = sock ?? (await connect());
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => closeSocket(), IDLE_CLOSE_MS);
        idleTimer.unref();
        return new Promise<string[]>((resolve, reject) => {
            pending = {
                lines: [],
                resolve,
                reject,
                timer: setTimeout(() => closeSocket(new Error('upsd timed out')), REQUEST_TIMEOUT_MS),
            };
            s.write(`${cmd}\n`);
        });
    });
    queue = job.catch(() => undefined);
    return job;
}

const unquote = (s: string) => s.replace(/^"|"$/g, '').replace(/\\(.)/g, '$1');

async function listUps(): Promise<string[]> {
    return (await request('LIST UPS')).flatMap((l) => /^UPS (\S+)/.exec(l)?.[1] ?? []);
}

async function listVars(ups: string): Promise<Record<string, string>> {
    const vars: Record<string, string> = {};
    for (const line of await request(`LIST VAR ${ups}`)) {
        const m = /^VAR \S+ (\S+) (".*")$/.exec(line);
        if (m) vars[m[1]] = unquote(m[2]);
    }
    return vars;
}

async function fetch(want: Want): Promise<Reading[]> {
    const upses = want ? [...new Set([...want].flatMap((id) => /^nut\/([^/]+)\//.exec(id)?.[1] ?? []))] : await listUps();
    const results: Reading[] = [];
    for (const ups of upses) results.push(...nutReadings(ups, await listVars(ups)));
    return results;
}

function dispose() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    closeSocket();
}

const nut: DataSource = { id: 'nut', label: 'UPS (NUT)', fetch, dispose };
export default nut;
