'use strict';

/**
 * UPS data from NUT's upsd, spoken to directly over its plain-text TCP protocol
 * (what `upsc` does), on one connection that's closed when idle.
 */

const net = require('net');
const { format } = require('./util');

const HOST = '127.0.0.1';
const PORT = 3493;
const REQUEST_TIMEOUT_MS = 3000;
const IDLE_CLOSE_MS = 10_000;

const NUT_VARS = [
    // [variable, label, unit, decimals, scale]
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

const NUT_STATUS = {
    OL: 'Online', OB: 'On battery', LB: 'Low battery', HB: 'High battery', RB: 'Replace battery',
    CHRG: 'Charging', DISCHRG: 'Discharging', BYPASS: 'Bypass', CAL: 'Calibrating', OFF: 'Off',
    OVER: 'Overload', TRIM: 'Trimming', BOOST: 'Boosting', FSD: 'Shutting down',
};

function nutReadings(ups, vars) {
    const name = vars['ups.model'] || vars['device.model'] || ups;
    const readings = [];
    const add = (key, label, value, unit, decimals, text) => {
        if (!Number.isFinite(value)) return;
        readings.push({ id: `nut/${ups}/${key}`, label: `${name} / ${label}`, value, unit, text: text || format(value, decimals, unit) });
    };
    for (const [v, label, unit, decimals, scale = 1] of NUT_VARS) {
        if (vars[v] !== undefined) add(v, label, parseFloat(vars[v]) * scale, unit, decimals);
    }
    // Many consumer UPSes (e.g. APC Back-UPS) report load % and rated watts but not live watts.
    if (vars['ups.realpower'] === undefined && vars['ups.load'] !== undefined && vars['ups.realpower.nominal'] !== undefined) {
        add('ups.realpower', 'Load Power', (parseFloat(vars['ups.load']) / 100) * parseFloat(vars['ups.realpower.nominal']), 'W', 0);
    }
    if (vars['ups.status'] !== undefined) {
        const flags = vars['ups.status'].split(/\s+/).filter(Boolean);
        // Lead with the most important flag; value is 1 on battery so graphs mean something.
        const order = ['FSD', 'LB', 'OB', 'OVER', 'RB', 'BYPASS', 'CAL', 'CHRG', 'TRIM', 'BOOST', 'OL', 'OFF'];
        const main = order.find((f) => flags.includes(f)) || flags[0] || '';
        add('ups.status', 'Status', flags.includes('OB') ? 1 : 0, '', 0, NUT_STATUS[main] || main || '?');
    }
    return readings;
}

// ---------------------------------------------------------------- protocol client

let sock = null;
let buf = '';
let pending = null; // { lines, resolve, reject, timer }
let queue = Promise.resolve();
let idleTimer = null;

function closeSocket(err) {
    if (sock) sock.destroy();
    sock = null;
    buf = '';
    if (pending) {
        clearTimeout(pending.timer);
        pending.reject(err || new Error('connection to upsd closed'));
        pending = null;
    }
}

function connect() {
    return new Promise((resolve, reject) => {
        const s = net.createConnection({ host: HOST, port: PORT });
        s.setEncoding('utf8');
        s.once('connect', () => {
            sock = s;
            resolve();
        });
        s.once('error', (err) => {
            if (sock !== s) {
                reject(err.code === 'ECONNREFUSED' ? new Error('upsd is not running (NUT not set up)') : err);
            } else {
                closeSocket(err);
            }
        });
        s.on('close', () => { if (sock === s) closeSocket(); });
        s.on('data', (chunk) => {
            buf += chunk;
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl).replace(/\r$/, '');
                buf = buf.slice(nl + 1);
                if (!pending) continue;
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
        });
    });
}

/** Send one LIST command and resolve with the lines between BEGIN and END. */
function request(cmd) {
    const job = queue.then(async () => {
        if (!sock) await connect();
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => closeSocket(), IDLE_CLOSE_MS);
        idleTimer.unref();
        return new Promise((resolve, reject) => {
            pending = {
                lines: [],
                resolve,
                reject,
                timer: setTimeout(() => closeSocket(new Error('upsd timed out')), REQUEST_TIMEOUT_MS),
            };
            sock.write(`${cmd}\n`);
        });
    });
    queue = job.catch(() => {});
    return job;
}

const unquote = (s) => s.replace(/^"|"$/g, '').replace(/\\(.)/g, '$1');

async function listUps() {
    return (await request('LIST UPS')).map((l) => /^UPS (\S+)/.exec(l)).filter(Boolean).map((m) => m[1]);
}

async function listVars(ups) {
    const vars = {};
    for (const line of await request(`LIST VAR ${ups}`)) {
        const m = /^VAR \S+ (\S+) (".*")$/.exec(line);
        if (m) vars[m[1]] = unquote(m[2]);
    }
    return vars;
}

async function fetch(want) {
    let upses;
    if (want) {
        upses = new Set();
        for (const id of want) {
            const m = /^nut\/([^/]+)\//.exec(id);
            if (m) upses.add(m[1]);
        }
        upses = [...upses];
    } else {
        upses = await listUps();
    }
    const results = [];
    for (const ups of upses) results.push(...nutReadings(ups, await listVars(ups)));
    return results;
}

module.exports = { fetch, label: 'UPS (NUT)', nutReadings };
