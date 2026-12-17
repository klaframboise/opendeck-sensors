#!/usr/bin/env node

// Assemble the plugin bundle and optionally package or install it.
//
//   node scripts/build.mjs            compile, then build dist/<id>.sdPlugin
//   node scripts/build.mjs package    build, then zip dist/<id>.streamDeckPlugin (needs `zip`)
//   node scripts/build.mjs install    build, then copy into ~/.config/opendeck/plugins/
//
// TypeScript in src/ compiles to build/src/ (tsconfig.json), then:
//
// Repository -> bundle:
//   plugin/        -> ./                      manifest, localization, property inspector
//   build/src/     -> bin/                    compiled code (manifest CodePath: bin/plugin.js)
//   vendor/icons/  -> action/images/          icons from streamdeck-ohs (*.png only)
//   vendor/sdpi/   -> propertyinspector/css/  Elgato's property inspector styles
//   LICENSE        -> ./                      the MIT notices must accompany every copy
//
// The bundle paths are part of the plugin's interface: OpenDeck stores the icon
// and property inspector paths of every placed key, so they must not change.

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const id = pkg.pluginId;
const bundleName = `${id}.sdPlugin`;
const dist = join(root, 'dist');
const bundle = join(dist, bundleName);

const LAYOUT = [
    // [repository dir, bundle dir, file filter]
    ['plugin', '.', () => true],
    ['build/src', 'bin', (f) => !f.endsWith('.ts')],
    ['vendor/icons', 'action/images', (f) => !/\.[a-z0-9]+$/i.test(f) || f.endsWith('.png')],
    ['vendor/sdpi', 'propertyinspector/css', () => true],
    ['LICENSE', 'LICENSE', () => true],
];

function compile() {
    // Start clean so files of deleted sources don't linger in the bundle.
    rmSync(join(root, 'build'), { recursive: true, force: true });
    const tsc = join(root, 'node_modules', '.bin', 'tsc');
    if (!existsSync(tsc)) throw new Error('TypeScript is not installed: run `npm install` first');
    execFileSync(tsc, ['-p', root], { cwd: root, stdio: 'inherit' });
}

function build() {
    compile();
    rmSync(bundle, { recursive: true, force: true });
    mkdirSync(bundle, { recursive: true });
    for (const [from, to, keep] of LAYOUT) {
        cpSync(join(root, from), join(bundle, to), { recursive: true, filter: keep });
    }
    // Pin the module format so a package.json in a parent directory can't change it.
    writeFileSync(join(bundle, 'bin', 'package.json'), `${JSON.stringify({ type: 'commonjs' }, null, 2)}\n`);
    console.log(`built ${bundle}`);
}

function packageZip() {
    const out = join(dist, `${id}.streamDeckPlugin`);
    rmSync(out, { force: true });
    execFileSync('zip', ['-qr', out, bundleName], { cwd: dist, stdio: 'inherit' });
    console.log(`packaged ${out}`);
}

function install() {
    const plugins = join(homedir(), '.config', 'opendeck', 'plugins');
    if (!existsSync(plugins)) throw new Error(`${plugins} not found; is OpenDeck installed?`);
    // A real copy, not a symlink: OpenDeck refuses to serve plugin files whose
    // real path is outside its plugins folder.
    const target = join(plugins, bundleName);
    rmSync(target, { recursive: true, force: true });
    cpSync(bundle, target, { recursive: true });
    console.log(`installed ${target} (restart OpenDeck to load it)`);
}

const cmd = process.argv[2] || 'build';
if (!['build', 'package', 'install'].includes(cmd)) {
    console.error(`unknown command: ${cmd} (expected build, package or install)`);
    process.exit(1);
}
build();
if (cmd === 'package') packageZip();
if (cmd === 'install') install();
