/**
 * Plugin entry point (Node.js 26+, no runtime dependencies).
 *
 * Launched by OpenDeck / Stream Deck as:
 *   node bin/plugin.js -port N -pluginUUID U -registerEvent E -info JSON
 */

import { type HistoryPoint, isTile, render, tileRange } from './render';
import { disposeAll, fetchAll, sourceLabels } from './sources/registry';
import type { Reading } from './sources/types';

const POLL_MS = 1000;
const MAX_HISTORY = 60;

const MIN_NODE_MAJOR = 26;
if (Number(process.versions.node.split('.')[0]) < MIN_NODE_MAJOR) {
    console.error(`This plugin needs Node.js ${MIN_NODE_MAJOR} or newer; found ${process.version}.`);
    process.exit(1);
}

const args: Record<string, string> = {};
for (let i = 2; i < process.argv.length - 1; i += 2) {
    args[process.argv[i].replace(/^-+/, '')] = process.argv[i + 1];
}

const ws = new WebSocket(`ws://127.0.0.1:${args.port}`);

function send(event: string, context: string, payload: unknown): void {
    if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ event, context, payload }));
    }
}

ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ event: args.registerEvent, uuid: args.pluginUUID }));
    console.log('registered');
});
ws.addEventListener('close', () => {
    disposeAll();
    process.exit(0);
});
ws.addEventListener('error', (e) => console.error('websocket error', (e as Event & { message?: string }).message ?? e));

// ---------------------------------------------------------------- key state

/** Per-key settings, as saved by the property inspector (all strings). */
const DEFAULTS = {
    sensor_name: '',
    sensor_type: 'text',
    sensor_background: '#000000',
    sensor_foreground: '#ff8800',
    sensor_gradicule: '#181818',
    sensor_fillcolour: '#ff8800',
    sensor_valuecolour: '#ff8800',
    sensor_minimum: '',
    sensor_maximum: '',
    tile_accent: '#35b6e6',
    tile_text: '#ffffff',
    tile_background: '#12161c',
    alert_above: '',
    alert_below: '',
    sensor_label: '',
    sensor_label_font: '',
    sensor_label_size: '18',
    sensor_label_colour: '#ffffff',
    sensor_label_position: 'top',
    sensor_label_bold: 'false',
};

type Settings = typeof DEFAULTS;

interface Key {
    settings: Settings;
    history: HistoryPoint[];
    /** Samples taken so far, for HistoryPoint.ordinal. */
    count: number;
    last: Reading | null;
    /** The sensor wasn't in the last poll's readings. */
    missing: boolean;
    /** Last image sent, to skip identical ones. */
    image: string | null;
}

const keys = new Map<string, Key>();

/** Sensor id -> range observed since the plugin started; used when a key sets no Minimum/Maximum. */
const observed = new Map<string, { min: number; max: number }>();

function parseLimit(v: unknown): number | null {
    if (v === null || v === undefined || v === '') return null;
    const n = parseFloat(String(v));
    return Number.isFinite(n) ? n : null;
}

function draw(context: string): void {
    const key = keys.get(context);
    if (!key) return;
    const s = key.settings;
    const { last } = key;
    const seen = observed.get(s.sensor_name) ?? { min: 0, max: 0 };
    const range = isTile(s.sensor_type) ? tileRange(s.sensor_type, last?.unit ?? '', seen) : seen;
    const above = parseLimit(s.alert_above);
    const below = parseLimit(s.alert_below);

    let text = last?.text ?? '';
    if (!s.sensor_name) text = 'Pick a sensor';
    else if (!last && key.missing) text = 'N/A';

    const image = render({
        type: s.sensor_type,
        text,
        value: last?.value ?? 0,
        min: parseLimit(s.sensor_minimum) ?? range.min,
        max: parseLimit(s.sensor_maximum) ?? range.max,
        history: key.history,
        maxHistory: MAX_HISTORY,
        background: s.sensor_background,
        foreground: s.sensor_foreground,
        gradicule: s.sensor_gradicule,
        fillColour: s.sensor_fillcolour,
        valueColour: s.sensor_valuecolour,
        tile: { accent: s.tile_accent, text: s.tile_text, background: s.tile_background },
        alert: last !== null && ((above !== null && last.value >= above) || (below !== null && last.value <= below)),
        label: {
            text: s.sensor_label,
            font: s.sensor_label_font,
            size: Math.min(Math.max(parseFloat(s.sensor_label_size) || 18, 6), 72),
            colour: s.sensor_label_colour,
            position: s.sensor_label_position === 'bottom' ? 'bottom' : 'top',
            bold: s.sensor_label_bold === 'true',
        },
    });
    // OpenDeck rasterises every image it receives; skip it when nothing changed
    // (a text key whose value is steady, for example).
    if (image === key.image) return;
    key.image = image;
    send('setImage', context, { target: 0, image });
}

function applySettings(context: string, settings: Partial<Settings>): void {
    let key = keys.get(context);
    if (!key) {
        key = { settings: { ...DEFAULTS }, history: [], count: 0, last: null, missing: false, image: null };
        keys.set(context, key);
    }
    const before = key.settings.sensor_name;
    key.settings = { ...DEFAULTS, ...settings };
    if (key.settings.sensor_name !== before) {
        key.history = [];
        key.last = null;
        key.missing = false;
    }
    draw(context);
    ensurePolling();
}

// ---------------------------------------------------------------- polling

let timer: NodeJS.Timeout | null = null;
let inFlight = false;

/** The sensor ids shown on visible keys: the only data a poll reads. */
function wantedIds(): Set<string> {
    const ids = new Set<string>();
    for (const { settings } of keys.values()) if (settings.sensor_name) ids.add(settings.sensor_name);
    return ids;
}

/** Poll only while at least one visible key shows a sensor. */
function ensurePolling(): void {
    const needed = wantedIds().size > 0;
    if (needed && !timer) {
        timer = setInterval(poll, POLL_MS);
        void poll();
    } else if (!needed && timer) {
        clearInterval(timer);
        timer = null;
    }
}

function observe(r: Reading): void {
    const o = observed.get(r.id);
    if (!o) {
        observed.set(r.id, { min: r.value, max: r.value });
    } else {
        o.min = Math.min(o.min, r.value);
        o.max = Math.max(o.max, r.value);
    }
}

async function poll(): Promise<void> {
    if (inFlight) return;
    const want = wantedIds();
    if (want.size === 0) return;

    inFlight = true;
    try {
        const { readings } = await fetchAll(want);
        const byId = new Map(readings.map((r) => [r.id, r]));
        // Old ids saved by earlier versions resolve through aliases (never shadowing a real id).
        const byAlias = new Map<string, Reading>();
        for (const r of readings) {
            for (const a of r.aliases ?? []) if (!byId.has(a)) byAlias.set(a, r);
        }
        readings.forEach(observe);

        for (const [context, key] of keys) {
            const id = key.settings.sensor_name;
            if (!id) continue;
            let r = byId.get(id);
            const migrated = r ? undefined : byAlias.get(id);
            if (migrated) {
                // Switch the key to the reading's current id and save it.
                r = migrated;
                key.settings = { ...key.settings, sensor_name: r.id };
                const range = observed.get(id);
                if (range) {
                    observed.set(r.id, range);
                    observed.delete(id);
                }
                send('setSettings', context, key.settings);
                console.log(`migrated ${context}: ${id} -> ${r.id}`);
            }
            key.missing = !r;
            if (r) {
                key.last = r;
                key.history.push({ value: r.value, ordinal: key.count++ });
                if (key.history.length > MAX_HISTORY) key.history.shift();
            }
            draw(context);
        }
    } catch (e) {
        console.error('poll failed', e);
    } finally {
        inFlight = false;
    }
}

// ---------------------------------------------------------------- events

async function sendSensorList(context: string): Promise<void> {
    const { readings, errors } = await fetchAll();
    send('sendToPropertyInspector', context, {
        sensors: readings.map(({ id, label, text, aliases }) => ({ id, label, text, aliases })),
        sources: sourceLabels,
        errors,
    });
}

interface InboundMessage {
    event?: string;
    context?: string;
    payload?: { settings?: Partial<Settings>; request?: string };
}

ws.addEventListener('message', (msg) => {
    let jsn: InboundMessage;
    try {
        jsn = JSON.parse(String(msg.data)) as InboundMessage;
    } catch {
        return;
    }
    const { event, context, payload } = jsn;
    if (!context) return;

    switch (event) {
        case 'willAppear': {
            // A (re)appearing key needs its image sent even if it hasn't changed.
            const key = keys.get(context);
            if (key) key.image = null;
            applySettings(context, payload?.settings ?? {});
            break;
        }
        case 'didReceiveSettings':
            applySettings(context, payload?.settings ?? {});
            break;
        case 'willDisappear':
            keys.delete(context);
            ensurePolling();
            break;
        case 'keyUp': {
            // Pressing the key clears its graph and the sensor's observed range.
            const key = keys.get(context);
            if (key) {
                key.history = [];
                observed.delete(key.settings.sensor_name);
                if (key.last) observed.set(key.settings.sensor_name, { min: key.last.value, max: key.last.value });
                draw(context);
            }
            break;
        }
        case 'sendToPlugin':
            if (payload?.request === 'listSensors') void sendSensorList(context);
            break;
        default:
            break;
    }
});
