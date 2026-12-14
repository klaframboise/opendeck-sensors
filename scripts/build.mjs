#!/usr/bin/env node
// Assemble the plugin bundle and optionally package or install it.
//
//   node scripts/build.mjs            build  dist/<id>.sdPlugin
//   node scripts/build.mjs package    build, then zip dist/<id>.streamDeckPlugin (needs `zip`)
//   node scripts/build.mjs install    build, then copy into ~/.config/opendeck/plugins/
//
// The bundle is upstream/ (assets kept from the original plugin) overlaid with
// src/ (this plugin's code). Design sources and docs in upstream/ are left out.

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const id = pkg.pluginId;
const bundleName = `${id}.sdPlugin`;
const dist = join(root, 'dist');
const bundle = join(dist, bundleName);

const EXCLUDE = new Set(['README.md', 'screenshots']);
const EXCLUDE_EXT = ['.sketch'];
const keep = (src) => !EXCLUDE.has(basename(src)) && !EXCLUDE_EXT.some((e) => src.endsWith(e));

function build() {
    rmSync(bundle, { recursive: true, force: true });
    mkdirSync(bundle, { recursive: true });
    cpSync(join(root, 'upstream'), bundle, { recursive: true, filter: keep });
    cpSync(join(root, 'src'), bundle, { recursive: true });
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
build();
if (cmd === 'package') packageZip();
else if (cmd === 'install') install();
else if (cmd !== 'build') throw new Error(`unknown command: ${cmd}`);
