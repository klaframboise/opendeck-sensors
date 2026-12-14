'use strict';

/**
 * Sensors plugin backend (Node.js, no dependencies).
 *
 * Launched by OpenDeck / Stream Deck as:
 *   node bin/plugin.js -port N -pluginUUID U -registerEvent E -info JSON
 */

const { fetchAll, sourceLabels } = require('./sources');
const { render } = require('./render');

const POLL_MS = 1000;
const MAX_HISTORY = 60;

if (typeof WebSocket === 'undefined') {
    console.error('This plugin needs Node.js 22 or newer (global WebSocket).');
    process.exit(1);
}

const args = {};
for (let i = 2; i < process.argv.length - 1; i += 2) {
    args[process.argv[i].replace(/^-+/, '')] = process.argv[i + 1];
}

const ws = new WebSocket(`ws://127.0.0.1:${args.port}`);

function send(event, context, payload) {
    if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ event, context, payload }));
    }
}

ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ event: args.registerEvent, uuid: args.pluginUUID }));
    console.log('registered');
});
ws.addEventListener('close', () => process.exit(0));
ws.addEventListener('error', (e) => console.error('websocket error', e.message || e));

// ---------------------------------------------------------------- key state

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
    sensor_label: '',
    sensor_label_font: '',
    sensor_label_size: '18',
    sensor_label_colour: '#ffffff',
    sensor_label_position: 'top',
    sensor_label_bold: 'false',
};

/** context -> { settings, history, count, last, missing, image } */
const keys = new Map();

/** sensor id -> { min, max } observed since the plugin started (like OHM's Min/Max). */
const observed = new Map();

function parseLimit(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : null;
}

function draw(context) {
    const key = keys.get(context);
    if (!key) return;
    const s = key.settings;
    const last = key.last;
    const seen = observed.get(s.sensor_name) || { min: 0, max: 0 };
    const min = parseLimit(s.sensor_minimum) ?? seen.min;
    const max = parseLimit(s.sensor_maximum) ?? seen.max;

    let text = last ? last.text : '';
    if (!s.sensor_name) text = 'Pick a sensor';
    else if (!last && key.missing) text = 'N/A';

    const image = render({
            type: s.sensor_type,
            text,
            value: last ? last.value : 0,
            min,
            max,
            history: key.history,
            maxHistory: MAX_HISTORY,
            background: s.sensor_background,
            foreground: s.sensor_foreground,
            gradicule: s.sensor_gradicule,
            fillColour: s.sensor_fillcolour,
            valueColour: s.sensor_valuecolour,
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

function applySettings(context, settings) {
    let key = keys.get(context);
    if (!key) {
        key = { settings: { ...DEFAULTS }, history: [], count: 0, last: null, missing: false };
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

let timer = null;
let inFlight = false;

/** The sensor ids shown on visible keys: the only data a poll reads. */
function wantedIds() {
    const ids = new Set();
    for (const { settings } of keys.values()) if (settings.sensor_name) ids.add(settings.sensor_name);
    return ids;
}

/** Poll only while at least one visible key shows a sensor. */
function ensurePolling() {
    const needed = wantedIds().size > 0;
    if (needed && !timer) {
        timer = setInterval(poll, POLL_MS);
        poll();
    } else if (!needed && timer) {
        clearInterval(timer);
        timer = null;
    }
}

async function poll() {
    if (inFlight) return;
    const want = wantedIds();
    if (want.size === 0) return;

    inFlight = true;
    try {
        const { readings } = await fetchAll(want);
        const byId = new Map(readings.map((r) => [r.id, r]));
        // Old ids saved by earlier versions resolve through aliases (never shadowing a real id).
        const byAlias = new Map();
        for (const r of readings) {
            for (const a of r.aliases || []) if (!byId.has(a)) byAlias.set(a, r);
        }

        for (const r of readings) {
            const o = observed.get(r.id);
            if (!o) observed.set(r.id, { min: r.value, max: r.value });
            else {
                o.min = Math.min(o.min, r.value);
                o.max = Math.max(o.max, r.value);
            }
        }

        for (const [context, key] of keys) {
            const id = key.settings.sensor_name;
            if (!id) continue;
            let r = byId.get(id);
            if (!r && byAlias.has(id)) {
                // Migrate the key to the reading's stable id and save it.
                r = byAlias.get(id);
                key.settings = { ...key.settings, sensor_name: r.id };
                if (observed.has(id)) {
                    observed.set(r.id, observed.get(id));
                    observed.delete(id);
                }
                send('setSettings', context, key.settings);
                console.log(`migrated ${context}: ${id} -> ${r.id}`);
            }
            key.missing = !r;
            if (!r) {
                draw(context);
                continue;
            }
            key.last = r;
            key.history.push({ value: r.value, ordinal: key.count++ });
            if (key.history.length > MAX_HISTORY) key.history.shift();
            draw(context);
        }
    } catch (e) {
        console.error('poll failed', e);
    } finally {
        inFlight = false;
    }
}

// ---------------------------------------------------------------- events

async function sendSensorList(context) {
    const { readings, errors } = await fetchAll();
    send('sendToPropertyInspector', context, {
        sensors: readings.map(({ id, label, text, aliases }) => ({ id, label, text, aliases })),
        sources: sourceLabels,
        errors,
    });
}

ws.addEventListener('message', (msg) => {
    let jsn;
    try {
        jsn = JSON.parse(msg.data);
    } catch {
        return;
    }
    const { event, context, payload } = jsn;

    switch (event) {
    case 'willAppear':
        // A (re)appearing key needs its image sent even if it hasn't changed.
        if (keys.has(context)) keys.get(context).image = null;
        // falls through
    case 'didReceiveSettings':
        applySettings(context, (payload && payload.settings) || {});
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
        if (payload && payload.request === 'listSensors') sendSensorList(context);
        break;
    default:
        break;
    }
});
