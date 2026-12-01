// A clone that works after npm run setup (2026-12-01): the wizard registers the playbook and the contact in
// profile.json through the letter store, imports sample letters, writes config.schedule and the engine setup
// the signed-in CLIs allow, notes a time zone that differs from this Mac's, and ends with a checklist; the hub
// shows "Not Scheduled" instead of "overdue" before the first run; a Prescreen engine that is not signed in is
// skipped with an info line; a scanned resume PDF gets one plain sentence. The last test clones this working
// tree into a temporary folder (no config.json, private/ or state/), runs the wizard with scripted answers and a
// stand-in installer, and opens every hub page. Nothing here calls an engine, a search API or a job site, and
// nothing installs a LaunchAgent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { applySignedInEngines, runSetup, sampleFilesIn, suggestTitleWords, titleWordsFor } from '../src/setup.mjs';
import { doctorText, runDoctor } from '../src/doctor.mjs';
import { engineModeOf, claudeInUse } from '../src/engines/engine-mode.mjs';
import { stageAssignments } from '../src/engines/assignments.mjs';
import { lightestModelId, normalizeCatalog } from '../src/engines/catalog.mjs';
import { createLetterStore } from '../src/cover-letter/store.mjs';
import { docxText } from '../src/cover-letter/docx-text.mjs';
import { createZip } from '../src/zip.mjs';
import { NoSelectableTextError, extractPdfText, noSelectableTextMessage } from '../src/resume-sync.mjs';
import { prescreenStage } from '../src/prescreen.mjs';
import { uploadResumePdf } from '../src/hub/services.mjs';
import { prepareReportProject, startReportHub } from './helpers/report-hub.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const EXAMPLE = JSON.parse(await fs.readFile(path.join(ROOT, 'config.example.json'), 'utf8'));

function answers(lines) {
  const input = new PassThrough();
  input.end(`${lines.join('\n')}\n`);
  return input;
}

function sink({ tty = false } = {}) {
  const output = new PassThrough();
  if (tty) output.isTTY = true;
  let text = '';
  output.on('data', chunk => { text += chunk; });
  return { output, text: () => text };
}

const signedIn = (claude, codex) => async () => ({
  claude: claude ? { installed: true, connected: true } : { installed: true, connected: false, hint: 'claude auth login --claudeai' },
  codex: codex ? { installed: true, connected: true } : { installed: true, connected: false, hint: 'codex login' },
});

// name, email, phone, school, graduation, state, time zone, roles, role types, one track (name, PDF), the
// suggested words, the sample folder, the run time.
const ONE_TRACK = folder => ['Jane Doe', 'jane@example.com', '555-0100', '', '2027-05', '', '', '1', '3', '1', 'Marketing', '', '', folder, '21:15'];

async function docx(paragraphs) {
  const body = paragraphs.map(text => `<w:p><w:r><w:t xml:space="preserve">${text.replace(/&/g, '&amp;')}</w:t></w:r></w:p>`).join('');
  return createZip([{ name: '[Content_Types].xml', data: '<Types/>' }, { name: 'word/document.xml', data: `<?xml version="1.0"?><w:document xmlns:w="w"><w:body>${body}</w:body></w:document>` }]);
}

// ------------------------------------------------------------------------------------------- engines

test('engines by login: Codex only is ChatGPT Only, Claude only moves Prescreen and letters to Claude, both or none keep the example', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  const codexOnly = structuredClone(EXAMPLE);
  assert.equal(applySignedInEngines(codexOnly, { claude: { connected: false }, codex: { connected: true } }, now), 'chatgpt-only');
  assert.equal(engineModeOf(codexOnly), 'chatgpt-only', 'the Engine Mode switch reads ChatGPT Only');
  assert.equal(claudeInUse(codexOnly), false);
  assert.equal(codexOnly.models.savedAssignments.semanticMatching.engine, 'claude', 'Custom restores the example setup');
  assert.equal(codexOnly.semanticMatching.reasoningEffort, 'medium');

  const claudeOnly = structuredClone(EXAMPLE);
  assert.equal(applySignedInEngines(claudeOnly, { claude: { connected: true }, codex: { connected: false } }), 'claude-only');
  const stages = stageAssignments(claudeOnly);
  const lightest = lightestModelId('anthropic', normalizeCatalog(claudeOnly));
  assert.equal(lightest, 'claude-haiku-5-5', 'the lightest Claude model in the registry (the example no longer copies it)');
  assert.deepEqual([stages.prescreen.engine, stages.prescreen.model, stages.prescreen.fallback], ['claude', lightest, []]);
  for (const stage of ['letterDraft', 'letterEditor']) assert.deepEqual([stages[stage].engine, stages[stage].model, stages[stage].effort, stages[stage].fallback], ['claude', 'claude-opus-5-5', null, []], stage);
  assert.equal(stages.scoring.engine, 'claude');

  for (const [claude, codex, setup] of [[true, true, 'both'], [false, false, 'none']]) {
    const config = structuredClone(EXAMPLE);
    assert.equal(applySignedInEngines(config, { claude: { connected: claude }, codex: { connected: codex } }), setup);
    assert.deepEqual(config, EXAMPLE, `${setup}: the example's setup`);
  }
});

test('config.example.json scores with Claude Opus 5.5 and its ladder is Opus alone; Fable stays in the registry', () => {
  assert.equal(EXAMPLE.semanticMatching.model, 'claude-opus-5-5');
  assert.equal(EXAMPLE.semanticMatching.models.claude, 'claude-opus-5-5');
  assert.deepEqual(EXAMPLE.semanticMatching.quotaPolicy.modelLadder, ['claude-opus-5-5']);
  assert.equal(EXAMPLE.models.catalog, undefined, 'the example uses the registry in the code');
  assert.ok(normalizeCatalog(EXAMPLE).some(entry => entry.id === 'claude-fable-5-1'), 'Fable can still be chosen in Settings');
  assert.deepEqual(stageAssignments(EXAMPLE).scoring.fallback, ['gpt-5.6-sol'], 'Opus, then Codex');
});

test('the wizard with each login: the checklist names the engine setup; neither signed in is a red line that says what to do', async () => {
  for (const [claude, codex, setup, pattern] of [
    [false, true, 'chatgpt-only', /✓ Engines: Codex is signed in; every task runs on ChatGPT \(Engine Mode: ChatGPT Only\)/],
    [true, false, 'claude-only', /✓ Engines: Claude Code is signed in; scoring, letters and the prescreen run on Claude/],
    [true, true, 'both', /✓ Engines: Claude scores; letters and the prescreen run on Codex/],
    [false, false, 'none', /\x1b\[31m {2}✗ Engines: neither CLI is signed in\. Sign in to Claude Code \(claude auth login --claudeai\) or Codex \(codex login\), then run npm run doctor\x1b\[0m/],
  ]) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'setup-engines-'));
    try {
      const { output, text } = sink({ tty: setup === 'none' });
      const result = await runSetup({ root, input: answers(ONE_TRACK('')), output, describeConnections: signedIn(claude, codex), defaultTimeZone: 'America/Chicago', machineTimeZone: 'America/Chicago' });
      assert.equal(result.engineSetup, setup);
      assert.match(text(), pattern, setup);
      const config = JSON.parse(await fs.readFile(path.join(root, 'config.json'), 'utf8'));
      assert.equal(engineModeOf(config), setup === 'chatgpt-only' ? 'chatgpt-only' : 'custom', setup);
      assert.deepEqual(config.schedule, { hour: 21, minute: 15 });
      assert.match(text(), /Nightly run: not scheduled yet; zsh scripts\/install-launchd\.sh 21 15 runs it every night at 21:15/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------------- letter material

test('the wizard registers the playbook and the contact through the letter store and imports up to ten samples, untagged', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'setup-samples-'));
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'samples-'));
  try {
    const letter = name => `Dear Hiring Team,\n\nThis is the ${name} sample letter, long enough to keep as a style reference.\n`;
    await fs.writeFile(path.join(folder, 'a-letter.md'), letter('markdown'));
    await fs.writeFile(path.join(folder, 'b-letter.txt'), letter('text'));
    await fs.writeFile(path.join(folder, 'c-letter.docx'), await docx(['Dear Hiring Team,', 'This is the Word sample letter, long enough to keep as a style reference & more.']));
    await fs.writeFile(path.join(folder, 'd-letter.pdf'), '%PDF-1.7 fake');
    await fs.writeFile(path.join(folder, 'notes.png'), 'not a letter');
    for (let index = 0; index < 8; index += 1) await fs.writeFile(path.join(folder, `z-extra-${index}.txt`), letter(`extra ${index}`));
    assert.equal((await sampleFilesIn(folder)).length, 10, 'twelve letters, ten kept by name');

    const { output, text } = sink();
    const extractText = async file => (file.endsWith('.pdf') ? letter('PDF') : '');
    const result = await runSetup({ root, input: answers(ONE_TRACK(folder)), output, describeConnections: signedIn(false, true), extractText, defaultTimeZone: 'UTC', machineTimeZone: 'UTC' });
    assert.deepEqual(result.samples.imported, ['a-letter.md', 'b-letter.txt', 'c-letter.docx', 'd-letter.pdf', 'z-extra-0.txt', 'z-extra-1.txt', 'z-extra-2.txt', 'z-extra-3.txt', 'z-extra-4.txt', 'z-extra-5.txt']);
    const store = createLetterStore({ root });
    const readiness = await store.readiness();
    assert.equal(readiness.ready, true, 'the hub\'s own check: playbook, name, contact');
    assert.equal(readiness.profile.phone, '555-0100');
    assert.equal(readiness.profile.samples.length, 10);
    assert.ok(readiness.profile.samples.every(sample => sample.track === null), 'no track yet');
    const material = await store.loadMaterial();
    assert.match(material.samples.find(sample => sample.originalName === 'c-letter.docx').text, /^Dear Hiring Team,\nThis is the Word sample letter.*style reference & more\.$/);
    assert.match(material.playbook, /\S/);
    assert.match(text(), /✓ Cover letter material: ready \(playbook, name, contact\)/);
    assert.match(text(), /✓ Sample letters: 10 imported/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(folder, { recursive: true, force: true });
  }
});

test('the hub takes .docx and .md sample letters through the same store; a broken .docx is a plain error', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'samples-hub-'));
  try {
    const store = createLetterStore({ root });
    const saved = await store.saveSample({ filename: 'Letter One.docx', data: await docx(['Dear team,', 'A Word letter with enough words to count as a sample for the style.']) });
    assert.equal(saved.file.endsWith('-Letter_One.txt'), true);
    assert.equal(await docxText(await docx(['One', 'Two'])), 'One\nTwo');
    assert.equal((await store.saveSample({ filename: 'two.md', data: Buffer.from('# Letter\n\nDear team, a Markdown letter long enough to count here.') })).track, null);
    await assert.rejects(store.saveSample({ filename: 'bad.docx', data: Buffer.from('not a zip') }), /Could not read the Word document/);
    await assert.rejects(store.saveSample({ filename: 'x.rtf', data: Buffer.from('x') }), /Only \.pdf \/ \.txt \/ \.md \/ \.docx files are accepted/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------- tracks and titles

test('title words: each track name and the job titles in its resume, unless a chosen word already covers them', () => {
  const words = titleWordsFor(['data'], []);
  const tracks = [{ id: 'm', label: 'Marketing' }, { id: 'f', label: 'Finance Resume' }, { id: 'd', label: 'Data Analyst' }];
  const texts = { f: 'EXPERIENCE\nFinancial Analyst, Example Bank\nTreasury Intern, Example Co\nBrand Strategist' };
  assert.deepEqual(suggestTitleWords(tracks, words, texts), ['marketing', 'finance', 'treasury', 'brand strategist'], '"Data Analyst" and "Financial Analyst" already pass on data and analyst');
  assert.deepEqual(suggestTitleWords([{ id: 'x', label: 'Software Engineer' }], titleWordsFor(['software'], [])), []);
});

test('the wizard explains tracks and title words, and the answer can replace or drop the suggestions', async () => {
  for (const [answer, expected] of [['', ['marketing']], ['brand, growth', ['brand', 'growth']], ['none', []]]) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'setup-titles-'));
    try {
      const lines = ONE_TRACK('');
      lines.splice(12, 1, answer);
      const { output, text } = sink();
      const result = await runSetup({ root, input: answers(lines), output, describeConnections: signedIn(true, true), defaultTimeZone: 'UTC', machineTimeZone: 'UTC' });
      assert.match(text(), /Tracks are the resumes each posting is scored against\. Title words decide which postings are collected at all\.\nSuggested title words from your tracks: marketing\n/);
      const config = result.config;
      assert.deepEqual(config.preferences.targetRoleFamilies, ['data', ...expected], answer || 'Enter');
      for (const word of expected) assert.ok(config.preferences.titleFamilies.includes(word));
      assert.deepEqual(config.resumes.tracks.map(track => track.label), ['Marketing'], 'the tracks stay as named');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

// ------------------------------------------------------------------------------ schedule and zones

test('a time zone other than this Mac\'s gets one sentence in the wizard and a doctor line; config.schedule names the install command', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'setup-zone-'));
  try {
    const lines = ONE_TRACK('');
    lines.splice(6, 1, 'America/Los_Angeles');
    const { output, text } = sink();
    await runSetup({ root, input: answers(lines), output, describeConnections: signedIn(true, true), defaultTimeZone: 'America/New_York', machineTimeZone: 'America/New_York' });
    assert.match(text(), /Time zone \[America\/New_York\]: \n {2}The nightly run follows this Mac's clock \(America\/New_York\); times in the hub are shown in America\/Los_Angeles\.\n/);
    const run = async () => ({ ok: true, output: 'pdftotext version 24\n' });
    const report = doctorText(await runDoctor({ root, run, homedir: root, machineTimeZone: 'America/New_York' }));
    assert.match(report, /^✗ Time zone: The nightly run follows this Mac's clock \(America\/New_York\); times in the hub are shown in America\/Los_Angeles\. Fix: set timeZone to America\/New_York if that is where you are$/m);
    assert.match(report, /^✗ Nightly schedule: LaunchAgent not installed\. Fix: zsh scripts\/install-launchd\.sh 21 15$/m);
    assert.match(doctorText(await runDoctor({ root, run, homedir: root, machineTimeZone: 'US/Pacific' })), /^✓ Time zone: America\/Los_Angeles, the same as this Mac$/m);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------------- prescreen

test('a Prescreen engine that is not signed in skips the stage with one info line; nothing is called', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prescreen-skip-'));
  try {
    const calls = [];
    const job = { url: 'https://jobs.example.com/1', title: 'Analyst', company: 'Example', description: 'x'.repeat(400), bestScore: 70, scoreDetails: { a: { roleRelevance: 25 } }, blockers: [] };
    const warnings = [];
    const result = await prescreenStage([job], {
      config: { root, semanticMatching: { engine: 'claude' }, prescreen: { enabled: true } }, state: {}, resumes: [{ id: 'a', text: 'Resume text' }], tracks: [{ id: 'a', label: 'A' }], date: '2026-12-01',
      warnings, makeEngine: () => { calls.push('engine'); throw new Error('no engine in tests'); }, isConnected: async engine => (calls.push(`probe:${engine}`), false),
    });
    assert.deepEqual(calls, ['probe:codex']);
    assert.equal(result.meta.status, 'skipped');
    assert.deepEqual(warnings.map(item => [item.level, item.message]), [['info', 'skipped: Codex is not signed in, so this run used the local order for the review budget and dropped nothing']]);
    assert.deepEqual(result.jobs, [job]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

// --------------------------------------------------------------------------------- scanned resumes

test('a resume PDF with almost no text: one sentence from resume:sync (no stack, exit 1) and the same sentence on a hub upload', async () => {
  const sentence = noSelectableTextMessage('Scan.pdf');
  assert.equal(sentence, 'Scan.pdf has almost no selectable text (it may be a scanned image). Export the resume as a text PDF and run npm run resume:sync again.');
  await assert.rejects(extractPdfText('/x/Scan.pdf', { runner: async () => ({ stdout: '  \n' }), displayName: 'Scan.pdf' }), error => error instanceof NoSelectableTextError && error.message === sentence);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'scan-'));
  try {
    const fake = path.join(root, 'fake-pdftotext');
    await fs.writeFile(fake, '#!/bin/sh\necho "x"\n', { mode: 0o755 });
    await fs.writeFile(path.join(root, 'Scan.pdf'), '%PDF-1.7 scanned');
    await fs.writeFile(path.join(root, 'config.json'), JSON.stringify({ resumes: { autoRefresh: true, pdftotextCommand: fake, tracks: [{ id: 'a', label: 'A', pdf: './Scan.pdf' }] } }));
    const run = await new Promise(resolve => execFile(process.execPath, [path.join(ROOT, 'src', 'resume-sync-cli.mjs'), '--config', path.join(root, 'config.json')], (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })));
    assert.equal(run.code, 1);
    assert.equal(run.stderr, `${path.join(root, 'Scan.pdf')} has almost no selectable text (it may be a scanned image). Export the resume as a text PDF and run npm run resume:sync again.\n`);
    assert.doesNotMatch(run.stderr, /\n\s+at /, 'no stack');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }

  const project = await prepareReportProject();
  const hub = await startReportHub(project, { context: { extractText: async file => { throw new NoSelectableTextError(file); } } });
  try {
    const result = await uploadResumePdf(hub.ctx, { trackId: 'data', file: { filename: 'My Scan.pdf', data: Buffer.from('%PDF-1.7 scanned') } });
    assert.equal(result.extraction.error, noSelectableTextMessage('My Scan.pdf'));
    assert.match((await hub.request('/resumes')).text, /Failed: My Scan\.pdf has almost no selectable text \(it may be a scanned image\)\. Export the resume as a text PDF and run npm run resume:sync again\./);
  } finally {
    await hub.close();
    await fs.rm(project, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------------- end to end

// The working tree as a fresh clone would have it: tracked and untracked files Git does not ignore, without
// config.json, private/ and state/; node_modules is linked.
async function cloneWorkingTree() {
  const target = await fs.mkdtemp(path.join(os.tmpdir(), 'fresh-clone-'));
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
  for (const file of files) {
    if (file === 'config.json' || /^(private|state|node_modules)\//.test(file)) continue;
    const source = path.join(ROOT, file);
    if (!await fs.stat(source).then(info => info.isFile(), () => false)) continue;
    await fs.mkdir(path.dirname(path.join(target, file)), { recursive: true });
    await fs.copyFile(source, path.join(target, file));
  }
  await fs.symlink(path.join(ROOT, 'node_modules'), path.join(target, 'node_modules'));
  return target;
}

function get(port, pathname) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: pathname, headers: { host: `127.0.0.1:${port}` } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

// What a reader sees: the text between the tags (no script or style) and the hover titles.
function visible(html) {
  const source = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ');
  const titles = [...source.matchAll(/\btitle="([^"]*)"/g)].map(match => match[1]);
  return `${source.replace(/<[^>]+>/g, ' ')}\n${titles.join('\n')}`.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

test('a fresh clone: setup with two tracks, Codex only and a Pacific time zone, then the hub is ready to write letters and says Not Scheduled', async () => {
  const clone = await cloneWorkingTree();
  const samples = await fs.mkdtemp(path.join(os.tmpdir(), 'clone-samples-'));
  let hub = null;
  try {
    for (const name of ['config.json', 'private', 'state']) assert.equal(await fs.stat(path.join(clone, name)).then(() => true, () => false), false, `${name} is not in the clone`);
    assert.deepEqual((await fs.readdir(path.join(clone, 'resumes'))).sort(), ['TRACK.example.md']);
    await fs.writeFile(path.join(samples, 'brand-letter.md'), 'Dear Hiring Team,\n\nI am glad to share how I grew a campus brand from zero to four thousand followers.\n');
    await fs.writeFile(path.join(samples, 'finance-letter.docx'), await docx(['Dear Hiring Team,', 'I modelled a budget for a student group of two hundred members and closed the year on target.']));

    const { runSetup: setupInClone } = await import(pathToFileURL(path.join(clone, 'src', 'setup.mjs')).href);
    const installs = [];
    const { output, text } = sink();
    const result = await setupInClone({
      root: clone, output, platform: 'darwin', defaultTimeZone: 'America/Los_Angeles', machineTimeZone: 'America/Los_Angeles',
      describeConnections: signedIn(false, true), runInstall: async (script, args) => { installs.push([script, args]); },
      input: answers(['Alex Rivera', 'alex@example.com', '', 'Example College', '2027-05', 'WA', '', '4, 5', '3', '2', 'Marketing', '', 'Finance', '', '', samples, '19:45', 'y', 'n']),
    });
    assert.equal(result.stopped, false, text());
    assert.deepEqual(installs, [['install-launchd.sh', ['19', '45']]], 'the stand-in installer got the run time; the hub agent was declined');
    assert.match(text(), /Install the nightly schedule now\? \[Y\/n\] \nKeep the hub running in the background\? \[Y\/n\] /);
    assert.match(text(), /Suggested title words from your tracks: marketing, finance\n/);
    assert.match(text(), /✓ Cover letter material: ready/);
    assert.match(text(), /✓ Sample letters: 2 imported/);
    const config = JSON.parse(await fs.readFile(path.join(clone, 'config.json'), 'utf8'));
    assert.equal(config.timeZone, 'America/Los_Angeles');
    assert.deepEqual(config.schedule, { hour: 19, minute: 45 });
    assert.equal(engineModeOf(config), 'chatgpt-only');

    // The hub from the clone: stand-in connections, no spawn, no network, a home folder without LaunchAgents.
    const { createHubContext, createHubServer } = await import(pathToFileURL(path.join(clone, 'src', 'hub', 'server.mjs')).href);
    const ctx = createHubContext({
      configPath: path.join(clone, 'config.json'), port: 0, now: () => new Date('2026-12-01T18:00:00Z'), homedir: clone,
      describeConnections: signedIn(false, true), pidAlive: () => false, spawn: () => { throw new Error('no spawn in tests'); }, nodeBinary: '/fake/node', entrypoint: '/fake/index.mjs',
      timingLog: () => {}, notify: () => {},
    });
    const server = createHubServer(ctx);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    hub = server;
    const port = server.address().port;

    const letters = (await get(port, '/settings?tab=letters')).text;
    assert.match(letters, /data-letter-ready="yes">Ready to Generate</);
    assert.match(letters, /<input type="checkbox" name="autoGenerate" checked> Write Cover Letters for New High Matches After Each Run/);
    assert.match(letters, /brand-letter\.md[\s\S]*finance-letter\.docx/, 'both samples listed');
    assert.equal(stageAssignments(config).letterDraft.engine, 'codex', 'automatic letters have a model');

    const reports = (await get(port, '/reports')).text;
    assert.match(reports, /<a id="next-run" class="muted" data-schedule="not-scheduled" href="\/status#next-run-line" title="Install: zsh scripts\/install-launchd\.sh 19 45">Not Scheduled<\/a>/);
    const status = (await get(port, '/status')).text;
    assert.match(status, /<dd id="next-run-line"><span data-schedule="not-scheduled">Not Scheduled<\/span> <span class="muted">Install the nightly run with<\/span> <code>zsh scripts\/install-launchd\.sh 19 45<\/code><\/dd>/);

    const models = (await get(port, '/settings?tab=models')).text;
    assert.match(models, /<form method="post" action="\/settings\/engine-mode" class="engine-mode" id="engine-mode" data-mode="chatgpt-only">/);
    assert.match(models, /class="segment active" aria-pressed="true" data-engine-mode="chatgpt-only">ChatGPT Only</);

    const pages = ['/reports', '/resumes', '/letters', '/status', '/settings?tab=models', '/settings?tab=pipeline', '/settings?tab=letters'];
    for (const page of pages) {
      const response = await get(port, page);
      assert.equal(response.status, 200, page);
      const seen = visible(response.text);
      const around = pattern => [...seen.matchAll(new RegExp(`.{0,60}(?:${pattern.source}).{0,60}`, `g${pattern.flags}`))].map(match => match[0].trim());
      assert.deepEqual(around(/\boverdue\b/i), [], `${page}: no overdue before the first run`);
      // "Data Analysis" and "Data Science" are the names of public posting lists (Status → Sources), not tracks.
      assert.deepEqual(around(/\b(?:Data(?! Analysis| Science)|LLM|AI Agent)\b/), [], `${page}: no old track names`);
      assert.deepEqual(around(/\b20\d\d-\d\d-\d\d\b/), [], `${page}: no dated notes`);
    }
    const pipeline = (await get(port, '/settings?tab=pipeline')).text;
    assert.match(pipeline, /data-note="titleFamilies">These words decide which postings are collected at all\. They are separate from your resume tracks, which decide which resume each posting is scored against\.</);
  } finally {
    if (hub) await new Promise(resolve => hub.close(resolve));
    await fs.rm(clone, { recursive: true, force: true });
    await fs.rm(samples, { recursive: true, force: true });
  }
});
