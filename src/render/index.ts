/** Draws a key: picks the renderer for its display style. */

import { renderClassic } from './classic';
import type { RenderInput } from './svg';
import { isTile, renderTile } from './tiles';

export type { HistoryPoint, RenderInput } from './svg';
export { isTile, tileRange } from './tiles';

/** Draw a key and return it as an SVG data URL. */
export function render(s: RenderInput): string {
    const out = isTile(s.type) ? renderTile(s) : renderClassic(s);
    return `data:image/svg+xml;base64,${Buffer.from(out).toString('base64')}`;
}
