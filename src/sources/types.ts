/**
 * The contract between the plugin and its data sources.
 *
 * To add a source, implement {@link DataSource} in a new file in this folder
 * and add it to the list in `registry.ts`. See CONTRIBUTING.md.
 */

/** One value a key can show. */
export interface Reading {
    /**
     * Saved in the key's settings, so it must stay the same across reboots,
     * replugging and plugin updates. Format: `<source id>/<anything>`.
     * Build it from stable identifiers (serial numbers, UUIDs, PCI addresses,
     * fixed names), never from names the kernel hands out in probe order
     * (nvme0n1, hwmon3, hiddev2, a GPU index, an I2C bus number).
     */
    id: string;
    /** Entry in the property inspector's sensor list: `<device> / <what>`. */
    label: string;
    /** Numeric value: drives dials and graphs, and is what Minimum/Maximum compare against. */
    value: number;
    /** Unit of `value` (Minimum/Maximum are entered in this unit). May be empty. */
    unit: string;
    /** What the key shows, e.g. "43.0 °C", "1.24 Gbps", "Online". */
    text: string;
    /**
     * Ids earlier versions used for this reading. Keys saved with one of them
     * are switched to `id` automatically. Each must start with `<source id>/`.
     */
    aliases?: string[];
}

/**
 * What a fetch should produce:
 * - `null`: everything the source offers (the property inspector's sensor list).
 * - a set: the ids visible keys show. It only contains ids starting with
 *   `<source id>/`, possibly legacy ids that match a reading's `aliases`.
 */
export type Want = ReadonlySet<string> | null;

/** A provider of readings, such as `/proc`, hwmon chips, or a UPS daemon. */
export interface DataSource {
    /**
     * Prefix of every reading id, without the slash ("system", "disk", ...).
     * It is saved in users' key settings: never change it once released.
     */
    readonly id: string;
    /** Group heading for the source in the property inspector's sensor list. */
    readonly label: string;
    /**
     * Return current readings.
     *
     * Called about once a second while any visible key shows one of this
     * source's readings, and once whenever a property inspector opens.
     * Keep it cheap:
     * - With a `want` set, read only what those ids need (returning a few
     *   extra readings is fine; the plugin picks the ones it needs).
     * - Prefer reading files (/proc, /sys) or sockets over running programs.
     *   If a program is unavoidable, cache its output or keep one process
     *   running while needed, rather than starting it every call.
     * - Rates (per-second values) need two samples; use `deltaSampler` from
     *   `util.ts`.
     *
     * Reject (throw) when the source is unavailable on this machine, e.g.
     * a tool isn't installed; the message is shown in the property inspector.
     * Readings that can't be read right now are simply left out.
     */
    fetch(want: Want): Promise<Reading[]>;

    /**
     * Optional: release what the source keeps open between fetches (a child
     * process, a socket). Called when the plugin shuts down; a later fetch
     * should reopen it.
     */
    dispose?(): void;
}
