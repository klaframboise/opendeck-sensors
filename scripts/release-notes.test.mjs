// Tests for release-notes.mjs, run against throwaway git repositories.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatNotes } from './release-notes.mjs';

const script = fileURLToPath(new URL('./release-notes.mjs', import.meta.url));
const dirs = [];
after(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A repository with the given history: strings are commits by "Dev", objects commit as `author` or tag. */
function repo(steps) {
    const dir = mkdtempSync(join(tmpdir(), 'release-notes-'));
    dirs.push(dir);
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    git('init', '-q', '-b', 'main');
    git('remote', 'add', 'origin', 'git@github.com:owner/project.git');
    let n = 0;
    for (const step of steps) {
        if (step.tag) {
            git('tag', step.tag);
            continue;
        }
        const [subject, author] = typeof step === 'string' ? [step, 'Dev'] : [step.subject, step.author];
        writeFileSync(join(dir, 'file'), String(n++));
        git('add', 'file');
        git('-c', `user.name=${author}`, '-c', 'user.email=dev@example.com', 'commit', '-q', '-m', subject);
    }
    return (...args) =>
        execFileSync('node', [script, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: '' } });
}

describe('release notes', () => {
    it('lists the commits since the previous release tag, newest first', () => {
        const notes = repo(['one', { tag: 'v1.0.0' }, 'two', { subject: 'three', author: 'Helper' }, { tag: 'v1.1.0' }])('v1.1.0');
        assert.match(
            notes,
            /## What's changed\n\n- three \(\[[0-9a-f]{7}\]\(https:\/\/github\.com\/owner\/project\/commit\/[0-9a-f]{40}\)\) by Helper\n- two /,
        );
        assert.doesNotMatch(notes, /- one/);
        assert.match(notes, /## Contributors\n\nHelper, Dev/);
        assert.match(notes, /\[v1\.0\.0\.\.\.v1\.1\.0\]\(https:\/\/github\.com\/owner\/project\/compare\/v1\.0\.0\.\.\.v1\.1\.0\)/);
    });

    it('lists the whole history for the first release, or from --since', () => {
        const run = repo(['upstream work', 'port', { tag: 'v1.0.0' }]);
        assert.match(run('v1.0.0'), /- port .*\n- upstream work /);
        assert.match(run('v1.0.0'), /\[v1\.0\.0\]\(https:\/\/github\.com\/owner\/project\/commits\/v1\.0\.0\)/);
        const since = run('v1.0.0', '--since', 'v1.0.0~1');
        assert.match(since, /- port /);
        assert.doesNotMatch(since, /upstream work/);
    });

    it('ignores tags that are not release tags', () => {
        const notes = repo(['one', { tag: 'v1.0.0' }, 'two', { tag: 'nightly' }, 'three', { tag: 'v1.1.0' }])('v1.1.0');
        assert.match(notes, /- three [^\n]*\n- two /);
    });

    it('groups Dependabot commits and leaves it out of contributors', () => {
        const notes = formatNotes({
            tag: 'v2.0.0',
            from: 'v1.0.0',
            repoUrl: 'https://github.com/o/p',
            commits: [
                { sha: 'a'.repeat(40), author: 'dependabot[bot]', subject: 'Bump typescript' },
                { sha: 'b'.repeat(40), author: 'Dev', subject: 'Fix it' },
            ],
        });
        assert.match(notes, /## What's changed\n\n- Fix it /);
        assert.match(notes, /## Dependencies\n\n- Bump typescript /);
        assert.match(notes, /## Contributors\n\nDev\n/);
    });

    it('says so when there are no commits', () => {
        const notes = formatNotes({ tag: 'v1.0.1', from: 'v1.0.0', repoUrl: 'https://github.com/o/p', commits: [] });
        assert.match(notes, /^No changes since the previous release\./);
    });
});
