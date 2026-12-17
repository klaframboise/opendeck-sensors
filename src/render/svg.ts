/** Types and SVG building blocks shared by the renderers. */

export const SIZE = 144;
export const FONT = "'Fira Sans', 'Open Sans', 'Liberation Sans', sans-serif";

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

export interface TileColours {
    accent: string;
    text: string;
    background: string;
}

export interface RenderInput {
    /** Display style, as saved in the key's settings. */
    type: string;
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
    /** Colours of the tile styles. */
    tile: TileColours;
    /** The value is past one of the key's alert limits. */
    alert: boolean;
    label: Caption;
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function esc(s: unknown): string {
    return String(s).replace(/[&<>"']/g, (c) => ENTITIES[c]);
}

/** Font size that fits `text` across the key, capped at `max`. */
export function fitFont(text: string, max: number): number {
    return Math.min(max, (1.7 * SIZE) / Math.max(text.length, 1));
}

export function svg(body: string, background: string): string {
    return (
        `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">` +
        `<rect width="${SIZE}" height="${SIZE}" fill="${esc(background)}"/>${body}</svg>`
    );
}

/** Centred text with an outline in the background colour, so it stays legible over graphs. */
export function outlinedText(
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
