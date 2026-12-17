/**
 * The tile styles: a rounded card showing a large value with a small
 * unit. They use the key's colours like the classic styles do: Foreground for
 * lines, the border and the card's tint, Filling for areas, Value Text for the
 * value and the level marks.
 *
 *   tile-trend    value above a chart of the recent history
 *   tile-level    the card fills up to the current value
 *   tile-history  the fill's surface follows the recent history
 *
 * Frames depend only on the readings (nothing moves on its own), so a steady
 * key sends no new images.
 */

import { esc, FONT, type HistoryPoint, type RenderInput, SIZE } from './svg';

const TILES: ReadonlySet<string> = new Set(['tile-trend', 'tile-level', 'tile-history']);
const ALERT = '#ff3b4e';

// The card's edges.
const LEFT = 4;
const RIGHT = SIZE - 4;
const TOP = 4;
const BOTTOM = SIZE - 4;
const RADIUS = 18;
/** Widest text on a card. */
const TEXT_WIDTH = 118;
/** Vertical band of the trend chart. */
const CHART_TOP = 98;
const CHART_BOTTOM = 130;

export const isTile = (type: string): boolean => TILES.has(type);

interface Range {
    min: number;
    max: number;
}

/**
 * Range used where the key sets no Minimum/Maximum. Percentages and
 * temperatures get a fixed scale, so a level means the same on every key.
 * Anything else uses what was observed; a level starts at zero, as "how full"
 * makes no sense from an arbitrary lowest reading.
 */
export function tileRange(type: string, unit: string, seen: Range): Range {
    if (unit === '%' || unit === '°C') return { min: 0, max: 100 };
    return type === 'tile-level' ? { min: Math.min(0, seen.min), max: Math.max(0, seen.max) } : seen;
}

/** Split "1.24 Gbps" into number and unit; other texts ("Online") have no unit. */
export function splitValue(text: string): [string, string] {
    const m = /^([-+]?\d[\d.,]*)\s*(\D.*)?$/.exec(text);
    return m ? [m[1], m[2] ?? ''] : [text, ''];
}

/** Position of `v` in the range, 0 to 1. A range without extent puts it in the middle. */
function fraction(v: number, s: RenderInput): number {
    if (!(s.max > s.min)) return 0.5;
    return Math.min(Math.max((v - s.min) / (s.max - s.min), 0), 1);
}

const n = (v: number) => v.toFixed(1);

/** The history as points between two heights, with the newest at the right edge. */
function historyPoints(s: RenderInput, right: number, top: number, bottom: number): [number, number][] {
    const points: readonly HistoryPoint[] = s.history.length ? s.history : [{ value: s.value, ordinal: 0 }];
    const step = (right - LEFT) / Math.max(s.maxHistory - 1, 1);
    return points.map((p, i) => [right - (points.length - 1 - i) * step, bottom - fraction(p.value, s) * (bottom - top)]);
}

/** A curve through the midpoints of the segments: smooth, and never overshoots the data. */
function curve(points: [number, number][]): string {
    const [first, ...rest] = points;
    let d = `M${n(first[0])} ${n(first[1])}`;
    rest.forEach(([x, y], i) => {
        const [px, py] = points[i];
        d += ` Q${n(px)} ${n(py)} ${n((px + x) / 2)} ${n((py + y) / 2)}`;
    });
    const [lx, ly] = points[points.length - 1];
    return `${d} L${n(lx)} ${n(ly)}`;
}

/** `line` closed down to the card's bottom edge. */
function under(line: string, from: number, to: number): string {
    return `${line} L${n(to)} ${BOTTOM} L${n(from)} ${BOTTOM} Z`;
}

function trend(s: RenderInput, accent: string): string {
    const points = historyPoints(s, RIGHT - 12, CHART_TOP, CHART_BOTTOM);
    const line = curve(points);
    const [x, y] = points[points.length - 1];
    return (
        `<path d="${under(line, points[0][0], x)}" fill="url(#fade)"/>` +
        `<path d="${line}" fill="none" stroke="${accent}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>` +
        `<circle cx="${n(x)}" cy="${n(y)}" r="7" fill="${accent}" fill-opacity="0.35"/><circle cx="${n(x)}" cy="${n(y)}" r="3.5" fill="${accent}"/>`
    );
}

function surface(line: string, from: number, to: number, accent: string): string {
    return (
        `<path d="${under(line, from, to)}" fill="url(#fill)"/>` +
        `<path d="${line}" fill="none" stroke="${accent}" stroke-width="2.5" stroke-linejoin="round"/>`
    );
}

function level(s: RenderInput, accent: string): string {
    const f = fraction(s.value, s);
    const y = BOTTOM - f * (BOTTOM - TOP);
    // One swell across the card, flattening out when nearly empty or full.
    const swell = 5 * Math.min(1, 8 * f, 8 * (1 - f));
    const third = (RIGHT - LEFT) / 3;
    const line = `M${LEFT} ${n(y)} C${n(LEFT + third)} ${n(y - 2 * swell)} ${n(RIGHT - third)} ${n(y + 2 * swell)} ${RIGHT} ${n(y)}`;
    // Quarter marks on the right edge, to read the level against. Outlined like
    // the value, so they show on both the empty and the filled part.
    const marks = [0.25, 0.5, 0.75].map((q) => `M${RIGHT - 11} ${n(BOTTOM - q * (BOTTOM - TOP))} H${RIGHT}`).join(' ');
    const fill = f > 0 ? surface(line, LEFT, RIGHT, accent) : '';
    return (
        `${fill}<path d="${marks}" stroke="${esc(s.background)}" stroke-opacity="0.6" stroke-width="5"/>` +
        `<path d="${marks}" stroke="${esc(s.valueColour)}" stroke-opacity="0.8" stroke-width="2.5"/>`
    );
}

function historyFill(s: RenderInput, accent: string): string {
    const points = historyPoints(s, RIGHT, TOP + 4, BOTTOM - 2);
    // A single sample has no width yet: draw it as a short flat step.
    if (points.length === 1) points.unshift([RIGHT - 3, points[0][1]]);
    return surface(curve(points), points[0][0], RIGHT, accent);
}

/** Text with a halo in the card's colour, to stay legible over the fill. */
function text(content: string, y: number, size: number, colour: string, s: RenderInput, font: string, bold: boolean): string {
    const attrs = `x="${SIZE / 2}" y="${n(y + size * 0.35)}" text-anchor="middle" font-family="${esc(font)}" font-weight="${bold ? 'bold' : 'normal'}" font-size="${n(size)}"`;
    return (
        `<text ${attrs} fill="none" stroke="${esc(s.background)}" stroke-opacity="0.6" stroke-width="4" stroke-linejoin="round">${content}</text>` +
        `<text ${attrs} fill="${esc(colour)}">${content}</text>`
    );
}

export function renderTile(s: RenderInput): string {
    const accent = esc(s.alert ? ALERT : s.foreground);
    const filling = esc(s.alert ? ALERT : s.fillColour);
    const isTrend = s.type === 'tile-trend';

    let graphic = '';
    if (s.history.length) {
        if (isTrend) graphic = trend(s, accent);
        else graphic = s.type === 'tile-level' ? level(s, accent) : historyFill(s, accent);
    }

    // Caption, shrunk to fit; the value takes the middle of the space left.
    const l = s.label;
    let top = TOP + 4;
    let bottom = isTrend ? CHART_TOP - 4 : BOTTOM - 4;
    let captionText = '';
    if (l.text) {
        const size = Math.min(l.size, TEXT_WIDTH / (0.56 * l.text.length));
        const band = size * 1.2;
        // On a trend tile the caption goes above the chart, not over it.
        const y = l.position === 'top' ? top + 2 + band / 2 : bottom - 2 - band / 2;
        if (l.position === 'top') top += band;
        else bottom -= band;
        captionText = text(esc(l.text), y, size, l.colour, s, l.font ? `'${l.font}', ${FONT}` : FONT, l.bold);
    }
    const [number, unit] = splitValue(s.text || '…');
    const UNIT_SCALE = 0.45;
    const ems = 0.6 * number.length + (unit ? UNIT_SCALE * (0.6 * unit.length + 0.3) : 0);
    const size = Math.min(52, 0.85 * (bottom - top), TEXT_WIDTH / ems);
    const unitSpan = unit
        ? `<tspan dx="${n(size * 0.1)}" font-size="${n(Math.max(size * UNIT_SCALE, 12))}" fill-opacity="0.75">${esc(unit)}</tspan>`
        : '';
    const value = text(esc(number) + unitSpan, (top + bottom) / 2, size, s.valueColour, s, FONT, true);

    const card = `x="${LEFT}" y="${TOP}" width="${RIGHT - LEFT}" height="${BOTTOM - TOP}" rx="${RADIUS}"`;
    const gradient = (id: string, colour: string, from: number, to: number) =>
        `<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${colour}" stop-opacity="${from}"/><stop offset="1" stop-color="${colour}" stop-opacity="${to}"/></linearGradient>`;
    return (
        `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">` +
        `<defs>${gradient('tint', accent, s.alert ? 0.4 : 0.2, 0.04)}${gradient('fade', filling, 0.45, 0)}${gradient('fill', filling, s.type === 'tile-history' ? 0.55 : 0.75, 0.35)}<clipPath id="card"><rect ${card}/></clipPath></defs>` +
        `<rect width="${SIZE}" height="${SIZE}" fill="#000000"/><rect ${card} fill="${esc(s.background)}"/><rect ${card} fill="url(#tint)"/>` +
        `<g clip-path="url(#card)">${graphic}</g>` +
        `<rect ${card} fill="none" stroke="${accent}" stroke-opacity="${s.alert ? 1 : 0.45}" stroke-width="${s.alert ? 3 : 1.5}"/>` +
        `${value}${captionText}</svg>`
    );
}
