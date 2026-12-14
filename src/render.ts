/**
 * SVG ports of the original plugin's canvas renderers (text, dial, line, fill).
 * OpenDeck rasterises SVG key images with resvg, so no canvas is needed.
 */

const SIZE = 144;
const FONT = "'Fira Sans', 'Open Sans', 'Liberation Sans', sans-serif";

export type DisplayType = 'text' | 'knob' | 'line' | 'fill';

export interface HistoryPoint {
    value: number;
    /** Running sample number, used to place the graph's vertical ticks. */
    ordinal: number;
}

export interface Caption {
    text: string;
    /** Font family; empty for the default. */
    font: string;
    size: number;
    colour: string;
    position: 'top' | 'bottom';
    bold: boolean;
}

export interface RenderInput {
    type: DisplayType | string;
    text: string;
    value: number;
    min: number;
    max: number;
    history: readonly HistoryPoint[];
    maxHistory: number;
    background: string;
    foreground: string;
    gradicule: string;
    fillColour: string;
    valueColour: string;
    label: Caption;
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function esc(s: unknown): string {
    return String(s).replace(/[&<>"']/g, (c) => ENTITIES[c]);
}

/** Font size that fits `text` across the key, capped at `max`. */
function fitFont(text: string, max: number): number {
    return Math.min(max, (1.7 * SIZE) / Math.max(text.length, 1));
}

function svg(body: string, background: string): string {
    return (
        `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">` +
        `<rect width="${SIZE}" height="${SIZE}" fill="${esc(background)}"/>${body}</svg>`
    );
}

/** Centred text with an outline in the background colour, so it stays legible over graphs. */
function outlinedText(
    text: string,
    x: number,
    y: number,
    size: number,
    colour: string,
    outline: string,
    outlineWidth: number,
    font = FONT,
    weight = 'normal',
): string {
    const common = `x="${x}" y="${y}" font-family="${esc(font)}" font-weight="${weight}" font-size="${size.toFixed(1)}" text-anchor="middle" dominant-baseline="central"`;
    return (
        `<text ${common} fill="none" stroke="${esc(outline)}" stroke-width="${outlineWidth}" stroke-linejoin="round">${esc(text)}</text>` +
        `<text ${common} fill="${esc(colour)}">${esc(text)}</text>`
    );
}

/** Space the caption takes at the top or bottom of the key (0 if none there). */
function captionBand(s: RenderInput, position: Caption['position']): number {
    return s.label.text && s.label.position === position ? s.label.size * 1.2 : 0;
}

/** The user's caption, drawn over everything else. */
function caption(s: RenderInput): string {
    const l = s.label;
    if (!l.text) return '';
    const y = l.position === 'top' ? 4 + l.size * 0.6 : SIZE - 4 - l.size * 0.6;
    const font = l.font ? `'${l.font}', ${FONT}` : FONT;
    return outlinedText(l.text, SIZE / 2, y, l.size, l.colour, s.background, 3, font, l.bold ? 'bold' : 'normal');
}

function renderText(s: RenderInput): string {
    const text = s.text || '…';
    const top = captionBand(s, 'top');
    const bottom = captionBand(s, 'bottom');
    const cy = top + (SIZE - top - bottom) / 2;
    const max = Math.min(0.3 * SIZE, 0.8 * (SIZE - top - bottom));
    return outlinedText(text, SIZE / 2, cy, fitFont(text, max), s.valueColour, s.background, 3);
}

/** Point on a circle; angle in radians, 0 = 12 o'clock, clockwise. */
function polar(cx: number, cy: number, r: number, a: number): [number, number] {
    return [cx + r * Math.sin(a), cy - r * Math.cos(a)];
}

function arc(cx: number, cy: number, r: number, a0: number, a1: number): string {
    const [x0, y0] = polar(cx, cy, r, a0);
    const [x1, y1] = polar(cx, cy, r, a1);
    const large = a1 - a0 > Math.PI ? 1 : 0;
    return `M${x0.toFixed(2)} ${y0.toFixed(2)} A${r} ${r} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

function renderKnob(s: RenderInput): string {
    const start = -0.75 * Math.PI;
    const end = 0.75 * Math.PI;
    const cx = SIZE / 2;
    const cy = SIZE / 2;
    const outer = 0.5 * SIZE * 0.95;
    const width = 0.4 * outer; // pureknob trackWidth 0.4
    const r = outer - width / 2;

    const range = s.max - s.min;
    const frac = range > 0 ? Math.min(Math.max((s.value - s.min) / range, 0), 1) : 0;

    let body = `<path d="${arc(cx, cy, r, start, end)}" fill="none" stroke="${esc(s.gradicule)}" stroke-width="${width}"/>`;
    if (frac > 0) {
        body += `<path d="${arc(cx, cy, r, start, start + frac * (end - start))}" fill="none" stroke="${esc(s.fillColour)}" stroke-width="${width}"/>`;
    }
    const text = s.text || '…';
    const size = (fitFont(text, 0.28 * SIZE) * (r - width / 2) * 2) / SIZE;
    body += outlinedText(text, cx, cy, Math.max(size, 12), s.valueColour, s.background, 2);
    return body;
}

function renderGraph(s: RenderInput, fill: boolean): string {
    const h = SIZE;
    const w = SIZE;
    const { history, min } = s;
    const max = Math.max(s.max, min + 1);
    const scale = h / (max - min);
    const step = (w - 1) / (s.maxHistory + 0.1);
    const y = (v: number) => (h - (v - min) * scale).toFixed(2);

    // Gradicule: zero line and a vertical tick every third of the window.
    let grid = '';
    if (min <= 0 && max >= 0) grid += `M0 ${y(0)} H${w} `;
    history.forEach((p, i) => {
        if (p.ordinal % (s.maxHistory / 3) === 0) grid += `M${(i * step).toFixed(2)} 0 V${h} `;
    });
    let body = grid ? `<path d="${grid}" stroke="${esc(s.gradicule)}" stroke-width="3.1" fill="none"/>` : '';

    if (history.length) {
        const pts = history.map((p, i) => `${(i * step).toFixed(2)} ${y(p.value)}`);
        const line = `M${pts.join(' L')}`;
        if (fill) {
            const lastX = ((history.length - 1) * step).toFixed(2);
            body += `<path d="${line} L${lastX} ${h + 1} L0 ${h + 1} Z" fill="${esc(s.fillColour)}"/>`;
        }
        body += `<path d="${line}" fill="none" stroke="${esc(s.foreground)}" stroke-width="3.1" stroke-linejoin="round"/>`;
    }

    const text = s.text || '…';
    body += outlinedText(text, w / 2, 0.2 * h + captionBand(s, 'top'), fitFont(text, 0.15 * SIZE), s.valueColour, s.background, 3.1);
    return body;
}

/** Draw a key and return it as an SVG data URL. */
export function render(s: RenderInput): string {
    let body: string;
    switch (s.type) {
        case 'knob':
            body = renderKnob(s);
            break;
        case 'line':
            body = renderGraph(s, false);
            break;
        case 'fill':
            body = renderGraph(s, true);
            break;
        default:
            body = renderText(s);
            break;
    }
    const out = svg(body + caption(s), s.background);
    return `data:image/svg+xml;base64,${Buffer.from(out).toString('base64')}`;
}
