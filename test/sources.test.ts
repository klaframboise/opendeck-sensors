// Contract test: every registered source, run against this machine.
//
// A source that isn't available here (no NVIDIA GPU, NUT not set up) is
// allowed to reject; the test then only checks that it rejects with a
// readable Error. Everything a source does return must follow the rules in
// src/sources/types.ts.

import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { disposeAll, fetchAll, SOURCES, sourceOf } from '../src/sources/registry';
import type { Reading } from '../src/sources/types';

after(disposeAll);

describe('source registry', () => {
    it('has unique source ids without slashes', () => {
        const ids = SOURCES.map((s) => s.id);
        assert.equal(new Set(ids).size, ids.length);
        for (const id of ids) assert.match(id, /^[\w.-]+$/);
    });

    it("drops another source's ids from a filtered fetch", async () => {
        const { readings } = await fetchAll(new Set(['no-such-source/x']));
        assert.deepEqual(readings, []);
    });
});

for (const source of SOURCES) {
    describe(`source "${source.id}"`, () => {
        let listed: Reading[] | null = null;
        let error: unknown = null;

        it('lists readings or rejects with an Error', async () => {
            try {
                listed = await source.fetch(null);
            } catch (e) {
                error = e;
            }
            if (error) {
                assert.ok(error instanceof Error, 'reject with an Error, not a string');
                assert.ok(error.message.length > 0);
                console.log(`  (${source.id} unavailable here: ${error.message})`);
            }
        });

        it('returns well-formed readings', (t) => {
            if (!listed) return t.skip('source unavailable');
            const ids = new Set<string>();
            for (const r of listed) {
                assert.equal(sourceOf(r.id), source.id, `${r.id}: id must start with "${source.id}/"`);
                assert.ok(!ids.has(r.id), `${r.id}: duplicate id`);
                ids.add(r.id);
                assert.ok(r.label, `${r.id}: empty label`);
                assert.ok(Number.isFinite(r.value), `${r.id}: value ${r.value} isn't a finite number`);
                assert.equal(typeof r.unit, 'string');
                assert.ok(r.text, `${r.id}: empty text`);
                for (const a of r.aliases ?? []) {
                    assert.equal(sourceOf(a), source.id, `${r.id}: alias ${a} must start with "${source.id}/"`);
                }
            }
        });

        it('returns a wanted reading, also when asked by an alias', async (t) => {
            if (!listed?.length) return t.skip('nothing listed');
            // The last reading: for sources sorted by device, often not the first device.
            const target = listed[listed.length - 1];
            const want = new Set([target.aliases?.[0] ?? target.id]);
            const got = await source.fetch(want);
            assert.ok(
                got.some((r) => r.id === target.id),
                `fetching ${[...want][0]} did not return ${target.id}`,
            );
        });
    });
}
