/**
 * The list of data sources, and fetching from all of them at once.
 *
 * To add a source, import it here and add it to SOURCES. Its position sets
 * its group's position in the property inspector's sensor list.
 */

import disk from './disk';
import hwmon from './hwmon';
import net from './net';
import nut from './nut';
import nvidia from './nvidia';
import system from './system';
import type { DataSource, Reading } from './types';
import upower from './upower';

export const SOURCES: readonly DataSource[] = [system, disk, net, hwmon, nvidia, upower, nut];

const byId = new Map(SOURCES.map((s) => [s.id, s]));
if (byId.size !== SOURCES.length) throw new Error('two data sources share an id');

/** The source id a reading id belongs to: its part before the first slash. */
export function sourceOf(id: string): string {
    return id.split('/', 1)[0];
}

export interface FetchResult {
    readings: Reading[];
    /** Source id -> why it returned nothing. */
    errors: Record<string, string>;
}

/**
 * Fetch readings.
 *
 * `want`: the ids visible keys show. Only their sources are queried, each with
 * just its own ids. Omit it to list everything, for the sensor list.
 *
 * A source that fails (tool not installed, daemon not running, ...) adds an
 * error instead of failing the whole fetch. Readings with an id outside their
 * source's prefix are dropped, so one source can't shadow another's.
 */
export async function fetchAll(want: ReadonlySet<string> | null = null): Promise<FetchResult> {
    let jobs: [DataSource, ReadonlySet<string> | null][];
    if (want) {
        const perSource = new Map<DataSource, Set<string>>();
        for (const id of want) {
            const source = byId.get(sourceOf(id));
            if (!source) continue;
            const ids = perSource.get(source) ?? new Set<string>();
            ids.add(id);
            perSource.set(source, ids);
        }
        jobs = [...perSource];
    } else {
        jobs = SOURCES.map((s) => [s, null]);
    }

    const results = await Promise.allSettled(jobs.map(([s, ids]) => s.fetch(ids)));
    const readings: Reading[] = [];
    const errors: Record<string, string> = {};
    results.forEach((r, i) => {
        const source = jobs[i][0];
        if (r.status === 'rejected') {
            errors[source.id] = r.reason instanceof Error ? r.reason.message : String(r.reason);
            return;
        }
        const prefix = `${source.id}/`;
        for (const reading of r.value) {
            if (reading.id.startsWith(prefix)) readings.push(reading);
            else console.error(`${source.id}: ignoring reading with foreign id ${reading.id}`);
        }
    });
    return { readings, errors };
}

/** Release every source's open processes and sockets. */
export function disposeAll(): void {
    for (const s of SOURCES) s.dispose?.();
}

/** Source id -> display name, for the property inspector. */
export const sourceLabels: Record<string, string> = Object.fromEntries(SOURCES.map((s) => [s.id, s.label]));
