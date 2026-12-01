// npm run demo keeps to the repository (2026-12-01): its backups go to tests/fixtures/demo-output/backups
// (backup.directory in config.demo.json), never to ~/Library/Application Support. The demo runs here as
// `npm run demo` does, in a copy of its fixtures and with a temporary HOME, from an old-format seen state so
// the one-time pre-seen-slim backup has to be written; HOME must stay empty.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { resolveBackupDirectory } from '../src/backup.mjs';

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURES = path.join(ROOT, 'tests', 'fixtures');

async function filesUnder(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true, recursive: true }).catch(() => []);
  return entries.filter(entry => entry.isFile()).map(entry => path.relative(directory, path.join(entry.parentPath || entry.path, entry.name))).sort();
}

test('config.demo.json keeps its backups in tests/fixtures/demo-output/backups (gitignored)', async () => {
  const config = await loadConfig(path.join(FIXTURES, 'config.demo.json'), { notify: () => {} });
  assert.equal(resolveBackupDirectory(config, { home: '/nonexistent-home', platform: 'darwin' }), path.join(FIXTURES, 'demo-output', 'backups'));
  assert.match(await fs.readFile(path.join(ROOT, '.gitignore'), 'utf8'), /^tests\/fixtures\/demo-output\/$/m);
});

test('the demo writes nothing under HOME, even when it backs up the state before slimming it', async () => {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'demo-home-'));
  const home = path.join(work, 'home');
  const fixtures = path.join(work, 'fixtures');
  try {
    await fs.mkdir(home);
    await fs.mkdir(path.join(fixtures, 'state'), { recursive: true });
    for (const name of await fs.readdir(FIXTURES)) {
      if (name === 'config.demo.json' || name.endsWith('-resume.md') || name.endsWith('.eml')) await fs.copyFile(path.join(FIXTURES, name), path.join(fixtures, name));
    }
    // A seen map in the old format: the run backs it up (-pre-seen-slim) before rewriting it.
    await fs.writeFile(path.join(fixtures, 'state', 'state.json'), JSON.stringify({ seen: { a: { firstSeenAt: '2026-08-20T12:00:00.000Z', title: 'Analyst' }, b: { firstSeenAt: '2026-08-21T12:00:00.000Z' } } }));
    await run(process.execPath, [path.join(ROOT, 'src', 'index.mjs'), '--config', path.join(fixtures, 'config.demo.json'), '--now', '2026-08-27T12:00:00Z'], {
      cwd: ROOT, env: { ...process.env, HOME: home, XDG_DATA_HOME: '' }, timeout: 120_000,
    });
    const backups = await filesUnder(path.join(fixtures, 'demo-output', 'backups'));
    assert.equal(backups.length, 1, backups.join(', '));
    assert.match(backups[0], /^daily-job-match-alert-backup-2026-08-27-\d{6}-pre-seen-slim\.zip$/);
    const state = JSON.parse(await fs.readFile(path.join(fixtures, 'state', 'state.json'), 'utf8'));
    assert.equal(state.seenMigration.backup, path.join(fixtures, 'demo-output', 'backups', backups[0]));
    assert.deepEqual(await filesUnder(home), [], 'nothing under HOME (no ~/Library/Application Support backup)');
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
});
