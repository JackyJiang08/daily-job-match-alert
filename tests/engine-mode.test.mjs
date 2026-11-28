// Engine Mode and a Claude nobody uses (2026-11-27): ChatGPT Only moves every task to Codex and saves the
// assignments it replaced in config.models.savedAssignments; Custom restores them key by key. While no task names
// a Claude model the login check still runs but stays silent: no notification, no Status banner, a grey
// "Claude · Not Used" Login line. Also: Fable on Pro reads "Paid Credits on Pro", a signed-out run that Codex
// reviewed in full gets a yellow line, the sidebar keeps both plans and a one-line Next Run. Every engine here is
// a fake or a stand-in script; nothing reaches a real CLI, search API or job site.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyChatGptOnly, claudeInUse, engineModeOf, restoreAssignments, snapshotAssignments, switchEngineMode } from '../src/engines/engine-mode.mjs';
import { STAGES, stageAssignments, stageChain } from '../src/engines/assignments.mjs';
import { REVIEWED_WITH_CHATGPT } from '../src/engines/engine-errors.mjs';
import { createAuthWatch } from '../src/hub/auth-watch.mjs';
import { applySubscriptionMatching } from '../src/subscription-match.mjs';
import { main } from '../src/index.mjs';
import { buildReportView } from '../src/report.mjs';
import { renderReportBody } from '../src/report-components.mjs';
import { fixtureJob, fixturePayload, prepareReportProject, startReportHub, writePayload } from './helpers/report-hub.mjs';

const fixtures = new URL('./fixtures/', import.meta.url);
const clone = value => JSON.parse(JSON.stringify(value));

// A config that uses Claude everywhere it can: Fable scoring on a ladder with the Codex fallback, a Claude letter
// draft, a Codex editor that falls back to Opus, and a Claude prescreen.
function claudeConfig() {
  return {
    timeZone: 'America/Chicago',
    semanticMatching: {
      engine: 'claude', model: 'fable', batchSize: 6, acceptedMatchLevels: ['high'],
      models: { claude: 'claude-fable-5-1', codex: 'gpt-5.6-terra' },
      quotaPolicy: { modelLadder: ['claude-fable-5-1', 'claude-opus-5-5'], fallbackEngine: 'codex' },
    },
    models: {
      assignments: {
        letterDraft: { engine: 'claude', model: 'claude-opus-5-5', effort: null, fallback: ['gpt-5.6-sol'] },
        letterEditor: { engine: 'codex', model: 'gpt-5.6-terra', effort: 'xhigh', fallback: ['claude-opus-5-5', 'gpt-5.5'] },
        prescreen: { engine: 'claude', model: 'claude-haiku-5-5', effort: null, fallback: [] },
      },
    },
    prescreen: { enabled: false },
  };
}

function chains(config) {
  const assignments = stageAssignments(config);
  return Object.fromEntries(STAGES.map(stage => [stage, stageChain(assignments[stage]).map(step => `${step.engine}:${step.model}${step.effort ? `@${step.effort}` : ''}`)]));
}

test('ChatGPT Only: every stage on Codex, Scoring on gpt-5.6-sol at medium, Codex letters keep their model and effort, no Claude step anywhere', () => {
  const config = JSON.parse(JSON.stringify(claudeConfig()));
  assert.equal(claudeInUse(config), true);
  assert.equal(engineModeOf(config), 'custom');
  const outcome = switchEngineMode(config, 'chatgpt-only', new Date('2026-11-27T20:00:00Z'));
  assert.deepEqual(outcome, { changed: true, mode: 'chatgpt-only', savedAt: '2026-11-27T20:00:00.000Z' });
  assert.deepEqual(chains(config), {
    scoring: ['codex:gpt-5.6-sol@medium'],
    supplemental: ['codex:gpt-5.6-sol@medium'],
    // The draft ran on Claude: it takes the stage's Codex default (and its Claude fallback is gone).
    letterDraft: ['codex:gpt-5.6-sol@medium'],
    // The editor already ran on Codex: same model and effort, the Claude step dropped, the ChatGPT one kept.
    letterEditor: ['codex:gpt-5.6-terra@xhigh', 'codex:gpt-5.5'],
    prescreen: ['codex:gpt-5.6-luna@low'],
  });
  assert.equal(claudeInUse(config), false);
  assert.equal(engineModeOf(config), 'chatgpt-only');
  assert.equal(config.models.savedAssignments.savedAt, '2026-11-27T20:00:00.000Z');
  // A second click changes nothing (the saved copy is not overwritten with the ChatGPT Only one).
  const again = clone(config);
  assert.deepEqual(switchEngineMode(again, 'chatgpt-only'), { changed: false, mode: 'chatgpt-only' });
  assert.deepEqual(again, config);
});

test('switching back and forth restores every assignment exactly, for several starting configs', () => {
  const starts = [
    claudeConfig(),
    // An old config: no models key at all, no effort, no per-engine models.
    { timeZone: 'America/Chicago', semanticMatching: { engine: 'claude', model: 'opus', batchSize: 6 } },
    // Already Codex scoring with an effort, letters with no fallback, models holding a catalog.
    { semanticMatching: { engine: 'codex', models: { codex: 'gpt-5.6-terra' }, reasoningEffort: 'high' }, models: { assignments: { letterDraft: { engine: 'codex', model: 'gpt-5.6-sol', effort: 'low', fallback: [] } } } },
    // Local only, with an empty models object.
    { semanticMatching: { engine: 'local_only' }, models: {} },
  ];
  for (const start of starts) {
    const original = clone(start);
    const config = clone(start);
    for (let round = 0; round < 3; round += 1) {
      switchEngineMode(config, 'chatgpt-only');
      assert.equal(claudeInUse(config), false, JSON.stringify(original));
      assert.equal(engineModeOf(config), 'chatgpt-only');
      const restored = switchEngineMode(config, 'custom');
      assert.equal(restored.restored, true);
      assert.deepEqual(config, original, `round ${round}: ${JSON.stringify(original)}`);
      assert.equal(JSON.stringify(config), JSON.stringify(original), 'the keys keep their order too');
      assert.equal(engineModeOf(config), 'custom');
    }
  }
  // Custom without a saved copy: nothing to restore, nothing changes.
  const plain = claudeConfig();
  assert.deepEqual(switchEngineMode(plain, 'custom'), { changed: false, mode: 'custom', restored: false });
  assert.deepEqual(plain, claudeConfig());
  assert.throws(() => switchEngineMode(plain, 'claude-only'), /Unknown engine mode/);
});

test('an edit under ChatGPT Only shows Custom and keeps the saved copy; Custom then restores the assignments from before the switch', () => {
  const original = claudeConfig();
  const config = clone(original);
  switchEngineMode(config, 'chatgpt-only');
  const saved = clone(config.models.savedAssignments);
  // The effort of the scoring stage, edited in Task Assignments.
  config.semanticMatching.reasoningEffort = 'high';
  assert.equal(engineModeOf(config), 'custom');
  assert.deepEqual(config.models.savedAssignments, saved);
  // ChatGPT Only again: still no Claude in the edited set, so the copy from before the first switch stays.
  switchEngineMode(config, 'chatgpt-only');
  assert.deepEqual(config.models.savedAssignments, saved);
  assert.equal(engineModeOf(config), 'chatgpt-only');
  config.models.assignments.letterDraft.fallback = ['claude-opus-5-5'];
  assert.equal(engineModeOf(config), 'custom');
  assert.equal(claudeInUse(config), true, 'a Claude step added by hand counts as Claude in use');
  switchEngineMode(config, 'custom');
  assert.deepEqual(config, original);
  // The pieces compose the same way: restoring a snapshot of a ChatGPT Only config gives that config back.
  const plain = claudeConfig();
  const snap = snapshotAssignments(plain);
  applyChatGptOnly(plain);
  restoreAssignments(plain, snap);
  assert.deepEqual(chains(plain), chains(claudeConfig()));
});

// ---------------------------------------------------------------------------------------------- the hub

function post(hub, pathname, fields) {
  const body = new URLSearchParams(fields).toString();
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: hub.port(), path: pathname, method: 'POST', headers: { host: `127.0.0.1:${hub.port()}`, origin: `http://127.0.0.1:${hub.port()}`, 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

async function writeConfig(root, mutate) {
  const file = path.join(root, 'config.json');
  const config = JSON.parse(await fs.readFile(file, 'utf8'));
  mutate(config);
  await fs.writeFile(file, `${JSON.stringify(config, null, 2)}\n`);
  return config;
}

const readConfig = async root => JSON.parse(await fs.readFile(path.join(root, 'config.json'), 'utf8'));

test('Settings: the Engine Mode switch writes config.json under the run lock, shows the active mode, turns Custom after an edit, and restores', async () => {
  const root = await prepareReportProject({ engine: 'claude' });
  const original = await writeConfig(root, config => { Object.assign(config.semanticMatching, clone(claudeConfig().semanticMatching)); config.models = clone(claudeConfig().models); });
  const hub = await startReportHub(root);
  try {
    let page = await hub.request('/settings?tab=models');
    assert.match(page.text, /<form method="post" action="\/settings\/engine-mode" class="engine-mode" id="engine-mode" data-mode="custom"><span class="engine-mode-label">Engine Mode<\/span><div class="segmented" role="group" aria-label="Engine Mode"><button type="submit" name="mode" value="chatgpt-only" class="segment" aria-pressed="false" data-engine-mode="chatgpt-only">ChatGPT Only<\/button><button type="submit" name="mode" value="custom" class="segment active" aria-pressed="true" data-engine-mode="custom">Custom<\/button><\/div>/);
    assert.ok(page.text.indexOf('id="engine-mode"') < page.text.indexOf('id="subscriptions"'), 'at the top of the tab');

    const switched = await post(hub, '/settings/engine-mode', { mode: 'chatgpt-only' });
    assert.equal(switched.status, 303);
    assert.match(decodeURIComponent(switched.headers.location), /Engine Mode: ChatGPT Only\. The previous assignments were saved to config\.json/);
    let config = await readConfig(root);
    assert.equal(config.semanticMatching.engine, 'codex');
    assert.equal(claudeInUse(config), false);
    assert.deepEqual(config.models.savedAssignments.assignments, original.models.assignments);
    assert.equal(await fs.stat(path.join(root, 'state', '.lock')).then(() => true, () => false), false, 'the run lock was released');
    page = await hub.request('/settings?tab=models');
    assert.match(page.text, /data-engine-mode="chatgpt-only">ChatGPT Only/);
    assert.match(page.text, /class="segment active" aria-pressed="true" data-engine-mode="chatgpt-only"/);
    assert.match(page.text, /Saved Assignments From Oct 17, 2026/);

    // Save Assignments with a different scoring effort: the switch reads Custom, the saved copy stays.
    const form = { assignmentsPresent: '1', scoring_engine: 'codex', scoring_model: 'gpt-5.6-sol', scoring_effort: 'high' };
    assert.equal((await post(hub, '/settings/assignments', form)).status, 303);
    config = await readConfig(root);
    assert.equal(engineModeOf(config), 'custom');
    assert.ok(config.models.savedAssignments);
    page = await hub.request('/settings?tab=models');
    assert.match(page.text, /class="segment active" aria-pressed="true" data-engine-mode="custom"/);
    assert.match(page.text, /Click Custom to restore the saved assignments/);

    const restored = await post(hub, '/settings/engine-mode', { mode: 'custom' });
    assert.match(decodeURIComponent(restored.headers.location), /Engine Mode: Custom\. The saved assignments were restored/);
    config = await readConfig(root);
    assert.deepEqual(config, original, 'config.json is back to what it was, key for key');

    const nothing = await post(hub, '/settings/engine-mode', { mode: 'custom' });
    assert.match(decodeURIComponent(nothing.headers.location), /No saved assignments to restore/);
    const refused = await post(hub, '/settings/engine-mode', { mode: 'claude' });
    assert.match(decodeURIComponent(refused.headers.location), /error=/);
    assert.deepEqual(await readConfig(root), original);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('no task on Claude: the login check runs but sends no notification, Status has no banner, the sidebar reads "Claude · Not Used"; adding Claude back restores all three', async () => {
  const root = await prepareReportProject({ engine: 'claude' });
  await writeConfig(root, config => { switchEngineMode(config, 'chatgpt-only'); });
  const notices = [];
  const signedOut = { installed: true, connected: false, signedOut: true, hint: 'claude auth login --claudeai', reason: 'Claude is signed out (claude auth status: loggedIn=false, authMethod="none")' };
  const hub = await startReportHub(root, { context: {
    describeConnections: async () => ({ claude: signedOut, codex: { installed: true, connected: true, plan: 'plus' } }),
    notify: async text => { notices.push(text); },
  } });
  try {
    const check = await hub.ctx.authWatch.check();
    assert.equal(check.outcome, 'signed-out', 'the check itself still ran');
    assert.equal(check.notified, false);
    assert.deepEqual(notices, []);
    assert.equal(hub.ctx.authState.claude.expired, true, 'the state is still recorded (the Connections card says so)');
    const status = await hub.request('/status');
    assert.doesNotMatch(status.text, /data-banner="auth-expired"/);
    assert.match(status.text, /<b>Login<\/b><span class="muted" data-auth="not-used">Claude · Not Used<\/span>/);
    assert.doesNotMatch(status.text, /data-auth="expired"/);

    // A letter stage on Claude again: the next check notifies, Status and the sidebar say "Claude signed out".
    await post(hub, '/settings/engine-mode', { mode: 'custom' });
    assert.equal(claudeInUse(await readConfig(root)), true);
    assert.equal((await hub.ctx.authWatch.check()).notified, true);
    assert.deepEqual(notices, ['Claude is signed out. Run claude auth login --claudeai']);
    const after = await hub.request('/status');
    assert.match(after.text, /<div class="flash error" data-banner="auth-expired">Claude signed out\./);
    assert.match(after.text, /<b>Login<\/b><span class="bad" data-auth="expired">Claude signed out<\/span>/);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('the login watch on its own: claudeInUse false never notifies, true notifies once a day as before', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'engine-mode-watch-'));
  try {
    const authState = { claude: {}, expire(notice, source) { this.claude = { expired: true, notice, source }; }, clear() { this.claude = {}; } };
    const notices = [];
    let inUse = false;
    const watch = createAuthWatch({ io: fs, hubDirectory: root, now: () => new Date('2026-11-27T20:00:00Z'), probe: async () => ({ installed: true, signedOut: true }), authState, notify: async text => { notices.push(text); }, claudeInUse: async () => inUse });
    assert.deepEqual(await watch.check(), { at: new Date('2026-11-27T20:00:00Z'), outcome: 'signed-out', notified: false, claudeInUse: false });
    assert.equal(await fs.stat(path.join(root, 'auth-watch.json')).then(() => true, () => false), false, 'no notification day recorded');
    inUse = true;
    assert.equal((await watch.check()).notified, true);
    assert.equal((await watch.check()).notified, false);
    assert.equal(notices.length, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

function fakeEngine(id, calls) {
  return {
    id, label: id, model: id === 'codex' ? 'gpt-5.6-sol' : 'claude-fable-5-1',
    async verifyAuth() { calls.push(`${id}:auth`); if (id === 'claude') throw new Error('the Claude CLI must not be asked'); return {}; },
    async reviewBatch(prompt) {
      calls.push(`${id}:review`);
      const ids = [...prompt.matchAll(/"id": "([a-f0-9]{16})"/g)].map(match => match[1]);
      return { results: ids.map(item => ({ id: item, roleType: 'new_grad', scores: { data: 81 }, recommendedTrack: 'data', employerName: 'Example Corp', matchLevel: 'high', reasons: ['SQL'], gaps: [], blockers: [] })), scoringModel: 'gpt-5.6-sol' };
    },
    modelMatches: () => true,
    describeModel: () => ({ engine: id }),
  };
}

test('ChatGPT Only scoring makes no Claude call: no login check, no review, no fallback probe', async () => {
  const config = claudeConfig();
  switchEngineMode(config, 'chatgpt-only');
  const calls = [];
  const jobs = [1, 2, 3].map(index => ({ url: `https://example.com/jobs/${index}`, title: `Data Analyst ${index}`, company: 'Example Corp', description: 'SQL and Python.', bestScore: 60, scores: { data: 60 }, scoreDetails: { data: { roleRelevance: 25 } }, blockers: [], reasons: [], gaps: [] }));
  const reviewed = await applySubscriptionMatching(jobs, [{ id: 'data', label: 'Data', text: 'SQL' }], {}, {
    ...config.semanticMatching, warnings: [], quotaEvents: [], now: () => new Date('2026-11-27T20:00:00Z'),
    makeEngine: id => fakeEngine(id, calls),
    fallbackConnected: async () => { calls.push('fallback-probe'); return true; },
  });
  assert.ok(reviewed.every(job => job.scoringEngine === 'codex'));
  assert.ok(calls.length >= 2);
  assert.ok(calls.every(call => call.startsWith('codex:')), calls.join(', '));
});

// A stand-in Codex CLI: version, a ChatGPT login, and `exec` answering every posting id with a high match.
async function writeFakeCodex(root) {
  const script = path.join(root, 'fake-codex.mjs');
  await fs.writeFile(script, `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.153.0'); process.exit(0); }
if (args[0] === 'login') { console.log('Logged in using ChatGPT'); process.exit(0); }
if (args[0] !== 'exec') process.exit(2);
const prompt = fs.readFileSync(0, 'utf8');
const ids = [...prompt.matchAll(/"id": "([a-f0-9]{16})"/g)].map(match => match[1]);
const results = ids.map(id => ({ id, roleType: 'new_grad', scores: { data: 82, ai: 70 }, recommendedTrack: 'data', employerName: 'Example Corp', matchLevel: 'high', reasons: ['SQL'], gaps: [], blockers: [] }));
fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({ results }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } }));
`);
  const wrapper = path.join(root, 'codex');
  await fs.writeFile(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return wrapper;
}

test('end to end: a ChatGPT Only run never starts the Claude CLI (not even its login check) and raises no Claude banner or notification', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chatgpt-only-'));
  const silence = [console.log, console.warn, console.error];
  const trigger = process.env.DAILY_JOB_MATCH_ALERT_TRIGGER;
  try {
    await fs.mkdir(path.join(root, 'intake'), { recursive: true });
    for (const name of ['data-resume.md', 'ai-resume.md']) await fs.copyFile(new URL(name, fixtures), path.join(root, name));
    await fs.copyFile(new URL('demo-new-grad-alert.eml', fixtures), path.join(root, 'intake', 'demo-new-grad-alert.eml'));
    // Any call to this "claude" is logged: the run must make none.
    const claude = path.join(root, 'claude');
    await fs.writeFile(claude, `#!/bin/sh\necho "$*" >> "${path.join(root, 'claude-calls.log')}"\nexit 1\n`, { mode: 0o755 });
    const config = {
      lookbackHours: 24, timeZone: 'America/Chicago', minimumMatchScore: 20, minimumDescriptionCharacters: 200,
      semanticMatching: { engine: 'claude', claudeCommand: claude, codexCommand: await writeFakeCodex(root), batchSize: 6, acceptedMatchLevels: ['high'], timeoutMs: 30_000, quotaPolicy: { fallbackEngine: 'codex' } },
      prescreen: { enabled: false }, coverLetter: { autoGenerate: { enabled: false } }, reports: { xlsx: { enabled: false, required: false } },
      outputDirectory: './output',
      resumes: { tracks: [{ id: 'data', label: 'Data', profile: './data-resume.md' }, { id: 'ai', label: 'AI', profile: './ai-resume.md' }] },
      preferences: { roleTypes: ['internship', 'new_grad', 'entry_level'], locations: ['Remote'], remoteOkay: true, maxYearsExperience: 3, needsSponsorship: null, graduationDate: '2027-05', excludeTitleTerms: [] },
      sources: { githubLists: { enabled: false }, hackerNewsHiring: { enabled: false }, remoteOk: { enabled: false }, simplifyInternships: { enabled: false }, simplifyNewGrad: { enabled: false }, emailFiles: { enabled: true, directory: './intake' }, himalaya: { enabled: false }, careerOps: { enabled: false }, atsBoards: { enabled: false } },
      network: { fetchDescriptions: false, concurrency: 2, timeoutMs: 1000 },
    };
    switchEngineMode(config, 'chatgpt-only');
    const configPath = path.join(root, 'config.json');
    await fs.writeFile(configPath, JSON.stringify(config, null, 2));
    console.log = console.warn = console.error = () => {};
    delete process.env.DAILY_JOB_MATCH_ALERT_TRIGGER;
    const result = await main({ argv: ['node', 'index.mjs', '--config', configPath, '--now', '2026-08-27T12:00:00Z'], autoLetters: false, autoBackup: false, notify: async () => {}, notifier: async () => assert.fail('no Claude notification') });
    [console.log, console.warn, console.error] = silence;
    assert.equal(result.meta.engine, 'codex');
    assert.ok(result.meta.matchCount >= 1, 'Codex reviewed and matched');
    assert.equal(result.meta.authExpired, null);
    assert.equal(await fs.readFile(path.join(root, 'claude-calls.log'), 'utf8').catch(() => null), null, 'the Claude CLI was never started');
    const html = await fs.readFile(result.htmlPath, 'utf8');
    assert.doesNotMatch(html, /data-banner="auth"|Claude signed out/);
  } finally {
    [console.log, console.warn, console.error] = silence;
    if (trigger == null) delete process.env.DAILY_JOB_MATCH_ALERT_TRIGGER;
    else process.env.DAILY_JOB_MATCH_ALERT_TRIGGER = trigger;
    await fs.rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------- Fable on Pro

test('Claude Models table and every Model select: Fable reads "Paid Credits on Pro" (warn) on Pro; Max is unchanged', async () => {
  for (const plan of ['pro', 'max']) {
    const root = await prepareReportProject({ engine: 'claude' });
    const hub = await startReportHub(root, { context: { describeConnections: async () => ({ claude: { installed: true, connected: true, plan }, codex: { installed: true, connected: true } }) } });
    try {
      const page = (await hub.request('/settings?tab=models')).text;
      const row = /<tr data-model="claude-fable-5-1">[\s\S]*?<\/tr>/.exec(page)[0];
      const options = [...page.matchAll(/<option value="claude-fable-5-1"[^>]*>([^<]*)<\/option>/g)].map(match => match[1]);
      assert.ok(options.length >= 3, 'the scoring, letter and fallback selects all list Fable');
      if (plan === 'pro') {
        assert.match(row, /<span class="badge badge-warn" data-model-state="paid_credits">Paid Credits on Pro<\/span>/);
        assert.doesNotMatch(row, />Available</);
        assert.ok(options.every(label => label.endsWith(' (Paid Credits on Pro)')), options.join(' | '));
      } else {
        assert.doesNotMatch(row, /Paid Credits/);
        assert.ok(options.every(label => !label.includes('Paid Credits')), options.join(' | '));
      }
    } finally {
      await hub.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------------------------- banners

test('report: signed out but Codex reviewed every posting → the yellow line; a deferred or unreviewed posting keeps the red one', () => {
  const meta = { date: '2026-11-27', timeZone: 'America/Chicago', completedAt: '2026-11-28T00:05:00Z' };
  const job = fixtureJob(1);
  const full = renderReportBody(buildReportView([job], { ...meta, authExpired: { at: meta.completedAt, takenOverBy: 'codex', deferred: 0, message: 'Claude is signed out.' } }, { reviewed: [job] }));
  assert.equal(REVIEWED_WITH_CHATGPT, 'Reviewed with ChatGPT because Claude is signed out. Run `claude auth login --claudeai` to switch back.');
  assert.match(full, /<div class="banner" data-banner="auth" data-tone="warn">Reviewed with ChatGPT because Claude is signed out\. Run `claude auth login --claudeai` to switch back\.<\/div>/);
  assert.doesNotMatch(full, /data-banner="auth" style=/, 'no red line');

  const deferred = renderReportBody(buildReportView([job], { ...meta, authExpired: { at: meta.completedAt, takenOverBy: null, deferred: 4 } }, { reviewed: [job] }));
  assert.match(deferred, /<div class="banner" data-banner="auth" style="background:var\(--bad-bg\)[^"]*">Claude signed out\. 4 posting\(s\) were deferred/);
  assert.doesNotMatch(deferred, /data-tone="warn"/);

  const unreviewed = fixtureJob(2, { matchLevel: 'unreviewed', semanticReviewed: false, scoringEngine: 'local_fallback' });
  const partial = renderReportBody(buildReportView([job, unreviewed], { ...meta, authExpired: { at: meta.completedAt, takenOverBy: 'codex', deferred: 0 } }, { reviewed: [job, unreviewed] }));
  assert.match(partial, /data-banner="auth" style="background:var\(--bad-bg\)/, 'a posting left with local scores keeps it red');
  assert.doesNotMatch(partial, /Reviewed with ChatGPT/);
});

test('Status: the same yellow line when the newest run was reviewed in full by Codex; red when postings waited', async () => {
  const root = await prepareReportProject({ engine: 'claude' });
  try {
    const payload = fixturePayload('2026-10-17', [fixtureJob(1)]);
    payload.meta.authExpired = { at: '2026-10-17T23:05:00Z', notice: 'claude auth status: loggedIn=false', takenOverBy: 'codex', deferred: 0, message: 'Claude is signed out.' };
    await writePayload(root, payload);
    let hub = await startReportHub(root);
    try {
      const status = (await hub.request('/status')).text;
      assert.match(status, /<div class="flash warn" data-banner="auth-expired" data-tone="warn">Reviewed with ChatGPT because Claude is signed out\. Run <code>claude auth login --claudeai<\/code> to switch back\./);
      assert.doesNotMatch(status, /flash error" data-banner="auth-expired"/);
    } finally {
      await hub.close();
    }
    payload.meta.authExpired = { ...payload.meta.authExpired, takenOverBy: null, deferred: 3 };
    await writePayload(root, payload);
    await fs.rm(path.join(root, 'state', 'status-summary.json'), { force: true });
    await fs.rm(path.join(root, 'state', 'reports-index.json'), { force: true });
    hub = await startReportHub(root);
    try {
      const status = (await hub.request('/status')).text;
      assert.match(status, /<div class="flash error" data-banner="auth-expired">Claude signed out\./);
    } finally {
      await hub.close();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------- sidebar

test('sidebar: both plans stay while Claude is signed out (the plan last recorded stands in), and Next Run is one line with its countdown in the title', async () => {
  const root = await prepareReportProject({ engine: 'claude' });
  await fs.writeFile(path.join(root, 'state', 'state.json'), JSON.stringify({ seen: {}, observedPlans: { claude: { type: 'pro', at: '2026-10-17T23:00:00Z' }, codex: { type: 'plus', at: '2026-10-17T23:00:00Z' } } }));
  const hub = await startReportHub(root, { context: { describeConnections: async () => ({ claude: { installed: true, connected: false, signedOut: true, reason: 'Claude is signed out' }, codex: { installed: true, connected: true, plan: 'plus' } }) } });
  try {
    await hub.ctx.authWatch.check();
    const page = (await hub.request('/reports')).text;
    assert.match(page, /<b>Login<\/b><span class="bad" data-auth="expired">Claude signed out<\/span><b>Plan<\/b><span data-plan="claude">Claude Pro<\/span><br><span data-plan="chatgpt">ChatGPT Plus<\/span>/);
    assert.match(page, /<span id="next-run" class="one-line" data-at="[^"]+" data-overdue-suffix="" title="([^"]+) · (in [^"]+)"><span class="clock">\1<\/span><span class="rel-part"> · <span class="rel">\2<\/span><\/span><\/span>/);
    const css = await hub.request(/<link rel="stylesheet" href="(\/assets\/hub-[a-f0-9]{16}\.css)">/.exec(page)[1]);
    assert.match(css.text, /\.hub-nav \.mini \.one-line\{display:block;white-space:nowrap;overflow:hidden\}\.hub-nav \.mini \.one-line\.compact \.rel-part\{display:none\}/);
    const script = await hub.request(/<script src="(\/assets\/hub-[a-f0-9]{16}\.js)"><\/script>/.exec(page)[1]);
    assert.match(script.text, /if \(next\.scrollWidth > next\.clientWidth \+ 1\) next\.classList\.add\('compact'\);/);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
