#!/usr/bin/env node
// Release notes from the commits in a release.
//
//   node scripts/release-notes.mjs <tag> [--since <ref>] [--repo <owner/name>]
//
// Lists the commits after the previous release tag (v*) up to <tag>, newest
// first, as Markdown on stdout. Without an earlier tag, the whole history up
// to <tag> is listed; --since <ref> starts after <ref> instead.
//
// Merge commits are left out (the commits they bring in are listed).
// Dependabot's commits are grouped under "Dependencies".

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const FIELD = '\x1f';
const RECORD = '\x1e';

/** The newest release tag before `tag`, or null for the first release. */
export function previousTag(tag) {
    try {
        return git('describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', `${tag}^`);
    } catch {
        return null;
    }
}

/** Non-merge commits in `range`, newest first. */
export function commitsIn(range) {
    const out = git('log', '--no-merges', `--format=%H${FIELD}%an${FIELD}%s${RECORD}`, range);
    return out
        .split(RECORD)
        .map((r) => r.trim())
        .filter(Boolean)
        .map((r) => {
            const [sha, author, subject] = r.split(FIELD);
            return { sha, author, subject };
        });
}

const isDependabot = (c) => /^dependabot(\[bot\])?$/i.test(c.author);

/**
 * Markdown notes.
 *   commits: [{ sha, author, subject }], newest first
 *   repoUrl: "https://github.com/owner/name", for commit and comparison links
 *   from:    the ref the release starts after (a tag or commit), or null
 */
export function formatNotes({ tag, from, commits, repoUrl }) {
    const line = (c) => `- ${c.subject} ([${c.sha.slice(0, 7)}](${repoUrl}/commit/${c.sha})) by ${c.author}`;
    const changes = commits.filter((c) => !isDependabot(c));
    const deps = commits.filter(isDependabot);

    const parts = [];
    if (!commits.length) parts.push('No changes since the previous release.');
    if (changes.length) parts.push(`## What's changed\n\n${changes.map(line).join('\n')}`);
    if (deps.length) parts.push(`## Dependencies\n\n${deps.map(line).join('\n')}`);
    const authors = [...new Set(changes.map((c) => c.author))];
    if (authors.length) parts.push(`## Contributors\n\n${authors.join(', ')}`);
    parts.push(
        from
            ? `**Full changelog**: [${from.length === 40 ? from.slice(0, 7) : from}...${tag}](${repoUrl}/compare/${from}...${tag})`
            : `**Full changelog**: [${tag}](${repoUrl}/commits/${tag})`,
    );
    return `${parts.join('\n\n')}\n`;
}

function parseArgs(argv) {
    const opts = { tag: null, since: null, repo: process.env.GITHUB_REPOSITORY ?? null };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--since') opts.since = argv[++i];
        else if (argv[i] === '--repo') opts.repo = argv[++i];
        else opts.tag = argv[i];
    }
    if (!opts.tag) throw new Error('usage: release-notes.mjs <tag> [--since <ref>] [--repo <owner/name>]');
    if (!opts.repo) {
        const url = git('remote', 'get-url', 'origin');
        opts.repo = /github\.com[:/](.+?)(\.git)?$/.exec(url)?.[1] ?? null;
        if (!opts.repo) throw new Error('pass --repo <owner/name>');
    }
    return opts;
}

function main() {
    const { tag, since, repo } = parseArgs(process.argv.slice(2));
    const from = since ? git('rev-parse', '--verify', `${since}^{commit}`) : previousTag(tag);
    const commits = commitsIn(from ? `${from}..${tag}` : tag);
    const server = process.env.GITHUB_SERVER_URL ?? 'https://github.com';
    process.stdout.write(formatNotes({ tag, from, commits, repoUrl: `${server}/${repo}` }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    try {
        main();
    } catch (e) {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
    }
}
