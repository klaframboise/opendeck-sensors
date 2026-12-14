/**
 * UPS and batteries known to UPower. UPower is only reachable over D-Bus (or by
 * running `upower`), so the plugin runs `upower -d`, but at most every 30 s:
 * UPower itself refreshes UPS readings on a 30 s cycle, and battery charge
 * changes slowly, so asking more often would only repeat the same numbers.
 */

import type { DataSource, Reading } from './types';
import { format, run } from './util';

const CACHE_MS = 30_000;

const STATES: Record<string, string> = {
    'fully-charged': 'Charged',
    charging: 'Charging',
    discharging: 'On battery',
    empty: 'Empty',
    'pending-charge': 'Pending',
    'pending-discharge': 'Pending',
};

function toMinutes(text: string): number {
    const m = /^([\d.]+)\s*(second|minute|hour|day)/.exec(text);
    if (!m) return NaN;
    const mult: Record<string, number> = { second: 1 / 60, minute: 1, hour: 60, day: 1440 };
    return Number(m[1]) * mult[m[2]];
}

export function parseUpower(dump: string): Reading[] {
    const readings: Reading[] = [];
    for (const block of dump.split(/\n(?=Device: )/)) {
        const path = /^Device: (\S+)/.exec(block);
        if (!path || path[1].endsWith('/DisplayDevice')) continue; // DisplayDevice is an aggregate
        const dev = path[1].split('/').pop() ?? '';
        const props: Record<string, string> = {};
        let kind = '';
        for (const line of block.split('\n')) {
            const m = /^\s+([\w -]+?):\s+(.*?)\s*$/.exec(line);
            if (m) props[m[1]] = m[2];
            else if (/^ {2}\w[\w-]*$/.test(line)) kind = line.trim(); // device type line: "ups", "battery", ...
        }
        if (props.present === 'no') continue;
        const name = props.model || props.vendor || dev;
        // UPower's object name embeds the kernel device ("ups_hiddev2"), which
        // changes with USB enumeration order; the serial number doesn't.
        const ident = (props.serial ?? '').trim() || [props.vendor, props.model].filter(Boolean).join(' ');
        const stable = ident ? `${kind || 'device'}:${ident.replace(/[\s/]+/g, '_')}` : dev;
        const add = (key: string, label: string, value: number, unit: string, decimals: number, text?: string) => {
            if (!Number.isFinite(value)) return;
            readings.push({
                id: `upower/${stable}/${key}`,
                label: `${name} / ${label}`,
                value,
                unit,
                text: text ?? format(value, decimals, unit),
                aliases: stable !== dev ? [`upower/${dev}/${key}`] : undefined,
            });
        };
        add('percentage', 'Charge', parseFloat(props.percentage ?? ''), '%', 0);
        add('time-to-empty', 'Runtime Left', toMinutes(props['time to empty'] ?? ''), 'min', 0);
        add('time-to-full', 'Time to Full', toMinutes(props['time to full'] ?? ''), 'min', 0);
        add('energy-rate', 'Power', parseFloat(props['energy-rate'] ?? ''), 'W', 1);
        add('voltage', 'Voltage', parseFloat(props.voltage ?? ''), 'V', 1);
        add('temperature', 'Temperature', parseFloat(props.temperature ?? ''), '°C', 1);
        if (props.state) {
            // A text reading; its value is 1 on battery so graphs still mean something.
            add('state', 'State', props.state === 'discharging' ? 1 : 0, '', 0, STATES[props.state] ?? props.state);
        }
    }
    return readings;
}

let cache: { time: number; readings: Reading[] } | null = null;
let inFlight: Promise<Reading[]> | null = null;

async function fetch(): Promise<Reading[]> {
    if (cache && Date.now() - cache.time < CACHE_MS) return cache.readings;
    inFlight ??= run('upower', ['-d'])
        .then((out) => {
            cache = { time: Date.now(), readings: parseUpower(out) };
            return cache.readings;
        })
        .finally(() => {
            inFlight = null;
        });
    return inFlight;
}

const upower: DataSource = { id: 'upower', label: 'UPS / batteries (UPower)', fetch };
export default upower;
