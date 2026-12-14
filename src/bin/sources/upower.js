'use strict';

/**
 * UPS and batteries known to UPower. UPower is only reachable over D-Bus (or by
 * running `upower`), so the plugin runs `upower -d`, but at most every 30 s:
 * UPower itself refreshes UPS readings on a 30 s cycle, and battery charge
 * changes slowly, so polling it faster would only repeat the same numbers.
 */

const { run, format } = require('./util');

const CACHE_MS = 30_000;

const UPOWER_STATES = {
    'fully-charged': 'Charged',
    charging: 'Charging',
    discharging: 'On battery',
    empty: 'Empty',
    'pending-charge': 'Pending',
    'pending-discharge': 'Pending',
};

function toMinutes(text) {
    const m = /^([\d.]+)\s*(second|minute|hour|day)/.exec(text);
    if (!m) return NaN;
    const mult = { second: 1 / 60, minute: 1, hour: 60, day: 1440 }[m[2]];
    return Number(m[1]) * mult;
}

function parseUpower(dump) {
    const readings = [];
    for (const block of dump.split(/\n(?=Device: )/)) {
        const path = /^Device: (\S+)/.exec(block);
        if (!path || path[1].endsWith('/DisplayDevice')) continue; // DisplayDevice is an aggregate
        const dev = path[1].split('/').pop();
        const props = {};
        let kind = '';
        for (const line of block.split('\n')) {
            const m = /^\s+([\w -]+?):\s+(.*?)\s*$/.exec(line);
            if (m) props[m[1]] = m[2];
            else if (/^  \w[\w-]*$/.test(line)) kind = line.trim(); // device type line: "ups", "battery", ...
        }
        if (props.present === 'no') continue;
        const name = props.model || props.vendor || dev;
        // UPower's object name embeds the kernel device ("ups_hiddev2"), which
        // changes with USB enumeration order; the serial number doesn't.
        const ident = (props.serial || '').trim() || [props.vendor, props.model].filter(Boolean).join(' ');
        const stable = ident ? `${kind || 'device'}:${ident.replace(/[\s/]+/g, '_')}` : dev;
        const add = (key, label, value, unit, decimals, text) => {
            if (!Number.isFinite(value)) return;
            readings.push({
                id: `upower/${stable}/${key}`,
                label: `${name} / ${label}`,
                value,
                unit,
                text: text || format(value, decimals, unit),
                aliases: stable !== dev ? [`upower/${dev}/${key}`] : undefined,
            });
        };
        add('percentage', 'Charge', parseFloat(props.percentage), '%', 0);
        add('time-to-empty', 'Runtime Left', toMinutes(props['time to empty'] || ''), 'min', 0);
        add('time-to-full', 'Time to Full', toMinutes(props['time to full'] || ''), 'min', 0);
        add('energy-rate', 'Power', parseFloat(props['energy-rate']), 'W', 1);
        add('voltage', 'Voltage', parseFloat(props.voltage), 'V', 1);
        add('temperature', 'Temperature', parseFloat(props.temperature), '°C', 1);
        if (props.state) {
            // Text reading; its value is 1 while running on battery so graphs still mean something.
            add('state', 'State', props.state === 'discharging' ? 1 : 0, '', 0, UPOWER_STATES[props.state] || props.state);
        }
    }
    return readings;
}

let cache = null; // { time, readings }
let inFlight = null;

async function fetch() {
    if (cache && Date.now() - cache.time < CACHE_MS) return cache.readings;
    if (!inFlight) {
        inFlight = run('upower', ['-d'])
            .then((out) => {
                cache = { time: Date.now(), readings: parseUpower(out) };
                return cache.readings;
            })
            .finally(() => { inFlight = null; });
    }
    return inFlight;
}

module.exports = { fetch, label: 'UPS / batteries (UPower)', parseUpower };
