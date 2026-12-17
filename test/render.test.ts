// The renderers: which style draws what, and that odd input gives valid output.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isTile, type RenderInput, render, tileRange } from '../src/render';
import { splitValue } from '../src/render/tiles';

const TILES = ['tile-trend', 'tile-level', 'tile-history'];

function draw(over: Partial<RenderInput>): string {
    const url = render({
        type: 'text',
        text: '43.0 °C',
        value: 43,
        min: 0,
        max: 100,
        history: [40, 41, 43].map((value, ordinal) => ({ value, ordinal })),
        maxHistory: 60,
        background: '#000000',
        foreground: '#ff8800',
        gradicule: '#181818',
        fillColour: '#ff8800',
        valueColour: '#ff8800',
        alert: false,
        label: { text: '', font: '', size: 18, colour: '#ffffff', position: 'top', bold: false },
        ...over,
    });
    return Buffer.from(url.replace('data:image/svg+xml;base64,', ''), 'base64').toString();
}

describe('render', () => {
    it('tells tile styles from classic ones, with Text for unknown styles', () => {
        assert.deepEqual([...TILES, 'text', 'knob', 'line', 'fill'].map(isTile), [true, true, true, false, false, false, false]);
        assert.equal(draw({ type: 'no-such-style' }), draw({ type: 'text' }));
    });

    it('splits values into number and unit', () => {
        assert.deepEqual(splitValue('1.24 Gbps'), ['1.24', 'Gbps']);
        assert.deepEqual(splitValue('-52 dBm'), ['-52', 'dBm']);
        assert.deepEqual(splitValue('0.52'), ['0.52', '']);
        assert.deepEqual(splitValue('On battery'), ['On battery', '']);
    });

    it('picks a tile range from the unit', () => {
        const seen = { min: 40, max: 50 };
        assert.deepEqual(tileRange('tile-trend', '%', seen), { min: 0, max: 100 });
        assert.deepEqual(tileRange('tile-trend', 'RPM', seen), seen);
        assert.deepEqual(tileRange('tile-level', 'RPM', seen), { min: 0, max: 50 });
        assert.deepEqual(tileRange('tile-level', 'dBm', { min: -60, max: -50 }), { min: -60, max: 0 });
    });

    for (const type of TILES) {
        it(`${type}: uses the key's colours`, () => {
            const svg = draw({ type, background: '#010101', foreground: '#020202', fillColour: '#030303', valueColour: '#040404' });
            for (const colour of ['#010101', '#020202', '#030303', '#040404']) assert.ok(svg.includes(colour), `${colour} unused`);
        });

        it(`${type}: never draws NaN, whatever the range and history`, () => {
            for (const history of [[], [{ value: 5, ordinal: 0 }]]) {
                for (const [min, max] of [
                    [0, 0],
                    [10, 5],
                    [0, 100],
                ]) {
                    assert.doesNotMatch(draw({ type, history, min, max, text: '' }), /NaN|Infinity|undefined/);
                }
            }
        });

        it(`${type}: turns red on alert and escapes text`, () => {
            assert.doesNotMatch(draw({ type }), /#ff3b4e/);
            const svg = draw({
                type,
                alert: true,
                foreground: '#020202',
                fillColour: '#030303',
                label: { text: '<a&b>', font: '', size: 18, colour: '#fff', position: 'top', bold: false },
            });
            assert.match(svg, /#ff3b4e/);
            assert.doesNotMatch(svg, /#020202|#030303/); // replaced by the alert colour
            assert.match(svg, /&lt;a&amp;b&gt;/);
        });
    }
});
