// Route-level tests for the local hub: a temporary project on disk, an injected spawn fake for Run Now,
// an injected pidAlive for the lock, and a fake text extractor so no pdftotext is needed.
import { caffeinated } from '../src/caffeinate.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { inlineAssets } from './helpers/report-hub.mjs';
import test from 'node:test';
import { createHubContext, createHubServer } from '../src/hub/server.mjs';
import { detectIndent } from '../src/hub/config-file.mjs';
import { parseMultipart } from '../src/hub/multipart.mjs';
import { nextScheduledRun, previousScheduledRun, validateSettings } from '../src/hub/services.mjs';
import { hostIsLocal, originIsLocal } from '../src/hub/routes.mjs';
import { formatDateLabel, formatLocalDateTime, formatLocalShort, formatRelativeTime, localDate } from '../src/time-format.mjs';
import { createConnectionsProbe } from '../src/hub/connections.mjs';
import { sha256 } from '../src/utils.mjs';
import { waitFor } from './helpers/wait-for.mjs';

const NOW = '2026-08-27T12:00:00Z';
const fixtures = new URL('./fixtures/', import.meta.url);

const CONFIG_TEXT = `{
  "lookbackHours": 24,
  "timeZone": "America/Chicago",
  "minimumMatchScore": 70,
  "semanticMatching": {
    "engine": "local_only",
    "model": "fable",
    "acceptedMatchLevels": ["high"],
    "batchSize": 6
  },
  "reports": { "xlsx": { "enabled": true, "required": false } },
  "outputDirectory": "./output",
  "resumes": {
    "autoRefresh": false,
    "pdftotextCommand": "/custom/pdftotext",
    "tracks": [
      { "id": "data", "label": "Data", "pdf": "./Desktop/Data Resume.pdf", "profile": "./data-resume.md", "enabled": true },
      { "id": "llm", "label": "LLM", "profile": "./llm-resume.md", "enabled": true }
    ]
  },
  "preferences": { "roleTypes": ["internship", "new_grad", "entry_level"], "graduationDate": "2027-05" },
  "sources": { "emailFiles": { "enabled": true, "directory": "./intake" } },
  "network": { "fetchDescriptions": false }
}
`;

function job(overrides = {}) {
  return {
    source: 'fixture', roleType: 'new_grad', postedAt: '2026-08-27T10:00:00Z', company: 'Acme', title: 'Data Analyst', location: 'Remote - US',
    scores: { data: 82, llm: 60 }, bestScore: 82, recommendedTrack: 'data', recommendedResume: 'Data', reasons: ['SQL'], gaps: [], blockers: [],
    matchLevel: 'high', semanticReviewed: true, description: 'Analyze.', url: 'https://example.com/jobs/1', enrichment: 'jobposting_json_ld', ...overrides,
  };
}

function payloadMeta(date, extra = {}) {
  const tracks = [{ id: 'data', label: 'Data' }, { id: 'llm', label: 'LLM' }];
  return { date, applicationDate: date, generatedAt: `${date}T01:00:00.000Z`, lastUpdatedAt: `${date}T01:00:00.000Z`, completedAt: `${date}T01:00:00.000Z`, trigger: 'scheduled', lookbackHours: 24, runsToday: 1, resumeTracks: tracks, scoringModel: 'local_only', warnings: [], matchCount: 1, reviewedCount: 3, ...extra };
}

async function prepareProject() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-test-'));
  await fs.mkdir(path.join(root, 'state', 'logs'), { recursive: true });
  await fs.mkdir(path.join(root, 'Desktop'), { recursive: true });
  await fs.mkdir(path.join(root, 'output', '2026-08-27'), { recursive: true });
  await fs.writeFile(path.join(root, 'config.json'), CONFIG_TEXT);
  await fs.writeFile(path.join(root, 'Desktop', 'Data Resume.pdf'), '%PDF-1.4 external');
  await fs.copyFile(new URL('data-resume.md', fixtures), path.join(root, 'data-resume.md'));
  await fs.writeFile(path.join(root, 'state', 'report-payload-2026-08-27.json'), JSON.stringify({ meta: payloadMeta('2026-08-27', { warnings: [{ stage: 'collector', source: 'Job board', message: 'network unavailable' }, { stage: 'llm', source: 'x', message: 'y' }] }), matches: [job()], reviewed: [job()], complete: true }));
  await fs.writeFile(path.join(root, 'state', 'report-payload-2026-08-26.json'), JSON.stringify({ meta: payloadMeta('2026-08-26', { matchCount: 0 }), matches: [], reviewed: [], complete: false }));
  await fs.writeFile(path.join(root, 'state', 'state.json'), JSON.stringify({ seen: {}, lastSuccessfulRun: '2026-08-27T01:00:00.000Z' }));
  await fs.writeFile(path.join(root, 'state', 'resume-sources.json'), JSON.stringify({ sources: { data: { sha256: 'abc', refreshedAt: '2026-08-20T02:00:00.000Z' } } }));
  await fs.writeFile(path.join(root, 'output', '2026-08-27', 'warnings.txt'), 'Daily Job Match Alert — 2026-08-27 — 2 warnings\n[collector / Job board] network unavailable\n[llm / x] y\n');
  await fs.writeFile(path.join(root, 'output', 'ERROR-2026-08-20.html'), '<html><body>boom</body></html>');
  await fs.writeFile(path.join(root, 'output', '2026-08-27', 'Daily Job Match Alert - 2026-08-27.html'), '<!doctype html><html><body><h1>Desktop copy</h1></body></html>');
  await fs.writeFile(path.join(root, 'output', '2026-08-27', 'Daily Job Match Alert - 2026-08-27.xlsx'), Buffer.from('PK\u0003\u0004fake-xlsx'));
  return root;
}

function fakeChild(pid = 4242) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

async function startHub(root, overrides = {}) {
  const spawnCalls = [];
  const children = [];
  const alivePids = new Set(overrides.alivePids || []);
  const extractions = [];
  const clock = { value: overrides.now || NOW };
  const connectionCalls = [];
  const ctx = createHubContext({
    timingLog: () => {},
    configPath: path.join(root, 'config.json'),
    port: 0,
    now: () => new Date(clock.value),
    describeConnections: async () => { connectionCalls.push(clock.value); return overrides.connections || { claude: { installed: true, connected: true, detail: 'Claude · Max · claude.ai', hint: null, reason: null }, codex: { installed: true, connected: false, detail: null, hint: 'codex login', reason: 'Codex is not signed in with a ChatGPT subscription (not logged in).' } }; },
    homedir: root,
    pidAlive: pid => alivePids.has(pid),
    spawn: (command, args, options) => { spawnCalls.push({ command, args, options }); const child = fakeChild(); children.push(child); return child; },
    extractText: async (file, settings) => { extractions.push({ file, settings }); if (overrides.extractionError) throw new Error(overrides.extractionError); return 'x'.repeat(1234); },
    nodeBinary: '/fake/node',
    entrypoint: '/fake/index.mjs',
  });
  const server = createHubServer(ctx);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  ctx.port = server.address().port;
  const base = `http://127.0.0.1:${ctx.port}`;
  const request = (method, pathname, { headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
    const req = http.request(`${base}${pathname}`, { method, headers: { host: `127.0.0.1:${ctx.port}`, ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: inlineAssets(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
  const form = (pathname, fields, headers = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(fields)) for (const item of [].concat(value)) params.append(key, item);
    return request('POST', pathname, { headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: params.toString() });
  };
  const upload = (pathname, fields, file, headers = {}) => {
    const boundary = '----hubtestboundary';
    const parts = [];
    for (const [name, value] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    if (file) parts.push(Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: application/pdf\r\n\r\n`), file.data, Buffer.from('\r\n')]));
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    return request('POST', pathname, { headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, ...headers }, body: Buffer.concat(parts) });
  };
  return { ctx, base, request, form, upload, spawnCalls, children, extractions, alivePids, clock, connectionCalls, close: () => new Promise(resolve => server.close(resolve)) };
}

// The sign-out tests need a task that uses Claude: with local-only scoring the hub shows "Claude · Not Used".
async function useClaudeScoring(root) {
  const file = path.join(root, 'config.json');
  const config = JSON.parse(await fs.readFile(file, 'utf8'));
  config.semanticMatching.engine = 'claude';
  await fs.writeFile(file, `${JSON.stringify(config, null, 2)}\n`);
}

async function readConfig(root) {
  return JSON.parse(await fs.readFile(path.join(root, 'config.json'), 'utf8'));
}

test('Reports lists dates newest first with counts, titles the report by date, and links the Desktop copy', async () => {
  const root = await prepareProject();
  const hub = await startHub(root);
  try {
    const list = await hub.request('GET', '/reports');
    assert.equal(list.status, 200);
    assert.match(list.text, /<title>August 27, 2026 · 1 Job — Daily Job Match Alert Hub<\/title>/, 'the tab title is the top row');
    assert.match(list.text, /<p class="brand">Job Match Hub<\/p>/);
    assert.match(list.text, /<span class="date-nav" id="date-nav"><button type="button" class="date-step" id="date-prev" aria-label="Previous Day With Matches" title="Previous Day With Matches" disabled>‹<\/button><span class="date-pick"><button type="button" class="bar-date date-button" id="date-button" aria-haspopup="dialog" aria-expanded="false" aria-controls="calendar">August 27, 2026<\/button>/, 'the 0-match day before is skipped, so ‹ is disabled');
    assert.match(list.text, /<button type="button" class="date-step" id="date-next" aria-label="Next Day With Matches" title="Next Day With Matches" disabled>›<\/button><\/span>/);
    assert.match(list.text, /<a class="cal-day zero" href="\/reports\/2026-08-26" data-keep-query data-date="2026-08-26" aria-label="August 26, 2026 · 0 Jobs"><span class="cal-d">26<\/span><span class="cal-n">0<\/span><\/a><a class="cal-day today current" href="\/reports\/2026-08-27" data-keep-query data-date="2026-08-27" aria-label="August 27, 2026 · 1 Job" aria-current="date"><span class="cal-d">27<\/span><span class="cal-n">1<\/span><\/a><span class="cal-day off" aria-disabled="true" title="No Report"><span class="cal-d">28<\/span>/, 'the picker: 0 in grey and clickable, today ringed and on view, no report → grey, not a link');
    assert.doesNotMatch(list.text, /id="datelist"|id="history"|id="only-matches"|id="date-column"|class="split"/, 'the date column is gone');
    assert.match(list.text, /localStorage\.removeItem\('hub\.reports\.history'\); localStorage\.removeItem\('hub\.reports\.onlyMatches'\)/, 'the old column\'s keys are cleared');
    assert.doesNotMatch(list.text, /localStorage\.(?:get|set)Item\('hub\.reports/);
    assert.doesNotMatch(list.text, /<h1 class="hub-title">Reports<\/h1>/, 'no page heading above the report');
    assert.match(list.text, /<div class="bar-title"><span class="date-nav" id="date-nav">[\s\S]*?<\/span><span class="sep">·<\/span><span class="count" id="count">1 Job<\/span><\/div>/, 'the one top row: ‹ date › · count');
    assert.doesNotMatch(list.text, /<!--date-->/);
    assert.doesNotMatch(list.text, /<header class="masthead"|<h1[ >]|Matches · Ran|class="report-head"/, 'no masthead, no page heading, no button row above the report');
    assert.match(list.text, /<details class="menu overflow" id="more-menu"><summary class="btn secondary" aria-label="More Actions" title="More Actions">⋯<\/summary><div class="menu-list">(?:<form class="inline"[\s\S]*?<\/form>)*<a class="btn secondary small" href="\/desktop\/2026-08-27" target="_blank" rel="noopener noreferrer" title="[^"]*output\/2026-08-27\/Daily Job Match Alert - 2026-08-27\.html">Open Desktop Copy<\/a><a class="btn secondary small" href="\/desktop\/2026-08-27\/xlsx"[^>]*>Download XLSX<\/a><\/div><\/details>\s*<\/form>/, 'the secondary actions sit in the ⋯ menu at the end of the bar');
    assert.doesNotMatch(list.text, /<!--menu-->/);
    assert.match(list.text, /\.hub-nav\{position:sticky;top:0;height:100vh;overflow:auto/, 'the hub navigation stays put beside the report (restored 2026-11-15)');
    assert.match(list.text, /\.toolbar\{position:sticky;top:0/, 'the top row is what stays');
    assert.doesNotMatch(list.text, /file:\/\//);
    assert.doesNotMatch(list.text, /Desktop copy:/);
    assert.match(list.text, /<article class="job"/);
    assert.match(list.text, /<form class="toolbar/);
    assert.match(list.text, /<dt>Trigger<\/dt><dd>scheduled<\/dd>/);
    assert.match(list.text, /<div class="mini"><b>Last Run<\/b><span class="ok">✓<\/span> Aug 26, 8:00 PM<b>Next Run<\/b><span id="next-run" class="one-line" data-at="2026-08-27T23:00:00\.000Z" data-overdue-suffix="" title="Aug 27, 6:00 PM · in 11h"><span class="clock">Aug 27, 6:00 PM<\/span><span class="rel-part"> · <span class="rel">in 11h<\/span><\/span><\/span>(?:<b>Login<\/b><span class="muted" data-auth="not-used">Claude · Not Used<\/span>)?(?:<b>Models<\/b>(?:<span class="model[^"]*"[^>]*>[^<]*<\/span>)*)?<\/div>/);
    assert.doesNotMatch(list.text, /\bUTC\b/);
    assert.match(list.text, /<a href="\/reports" class="active">Reports<\/a>/);
    const day = await hub.request('GET', '/reports/2026-08-26');
    assert.equal(day.status, 200);
    assert.match(day.text, /id="date-button" aria-haspopup="dialog" aria-expanded="false" aria-controls="calendar">August 26, 2026<\/button>[\s\S]*?<a class="date-step" id="date-next" href="\/reports\/2026-08-27" data-keep-query aria-label="Next Day With Matches" title="Next Day With Matches: August 27, 2026">›<\/a><\/span><span class="sep">·<\/span><span class="count" id="count">0 Jobs<\/span>/);
    assert.match(day.text, /No new postings cleared the configured threshold/);
    assert.match(day.text, /<a class="cal-day zero current" href="\/reports\/2026-08-26"/);
    assert.equal((await hub.request('GET', '/reports/2026-01-01')).status, 404);
    assert.equal((await hub.request('GET', '/reports/../state')).status, 404);
    const home = await hub.request('GET', '/');
    assert.equal(home.status, 303);
    assert.equal(home.headers.location, '/reports');
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Reports reads payloads from disk on every request and normalizes locations without rewriting the file', async () => {
  const root = await prepareProject();
  const hub = await startHub(root);
  try {
    const before = await hub.request('GET', '/reports');
    assert.doesNotMatch(before.text, /reports\/2026-08-28/);
    const file = path.join(root, 'state', 'report-payload-2026-08-28.json');
    const raw = JSON.stringify({ meta: payloadMeta('2026-08-28', { matchCount: 1, trigger: 'manual' }), matches: [job({ location: 'Boston, MA Johnston, RI Columbus, OH', title: 'Multi Site Analyst' })], reviewed: [], complete: true });
    await fs.writeFile(file, raw);
    const listed = await hub.request('GET', '/reports');
    assert.match(listed.text, /<a class="cal-day" href="\/reports\/2026-08-28" data-keep-query data-date="2026-08-28" aria-label="August 28, 2026 · 1 Job"><span class="cal-d">28<\/span><span class="cal-n">1<\/span><\/a>/, 'the new payload is visible on the very next request');
    assert.match(listed.text, /<a class="cal-day today current" href="\/reports\/2026-08-27"/, 'calendar today stays selected by default');
    assert.match(listed.text, /<a class="date-step" id="date-next" href="\/reports\/2026-08-28"/);
    const after = await hub.request('GET', '/reports/2026-08-28');
    assert.match(after.text, /<a class="date-step" id="date-prev" href="\/reports\/2026-08-27"[^>]*>‹<\/a><span class="date-pick"><button[^>]*>August 28, 2026<\/button>/);
    assert.match(after.text, /<a class="cal-day current" href="\/reports\/2026-08-28"/);
    const sept = path.join(root, 'state', 'report-payload-2026-09-02.json');
    await fs.writeFile(sept, JSON.stringify({ meta: payloadMeta('2026-09-02', { matchCount: 2 }), matches: [job(), job({ url: 'https://example.com/jobs/9' })], reviewed: [], complete: true }));
    const grouped = await hub.request('GET', '/reports/2026-08-27');
    assert.match(grouped.text, /<div class="cal-grid" data-month="2026-08" data-label="August 2026" data-prev="" data-next="2026-09">[\s\S]*?<\/div><div class="cal-grid" data-month="2026-09" data-label="September 2026" data-prev="2026-08" data-next="" hidden>/, 'a later month is in the picker, hidden until paged to');
    assert.match(grouped.text, /<a class="btn secondary cal-today" id="cal-today" href="\/reports\/2026-08-27" data-keep-query title="Today&#39;s Report: August 27, 2026">Today<\/a>/, 'Today keeps pointing at the calendar day even when newer reports exist');
    assert.match((await hub.request('GET', '/reports')).text, /<a class="cal-day today current" href="\/reports\/2026-08-27"/, 'the default selection is calendar today, not the newest report');
    await fs.rm(sept);
    assert.match(after.text, /<span class="company">Acme<\/span>[\s\S]*?<p class="job-meta"><span>Boston, MA · Johnston, RI · Columbus, OH<\/span><span class="sep">·<\/span><span>New Grad<\/span>/);
    assert.doesNotMatch(after.text, /Boston, MA Johnston/);
    assert.equal(await fs.readFile(file, 'utf8'), raw, 'the payload on disk is untouched');
    await fs.writeFile(file, JSON.stringify({ meta: payloadMeta('2026-08-28', { matchCount: 0 }), matches: [], reviewed: [], complete: true }));
    assert.match((await hub.request('GET', '/reports/2026-08-28')).text, /<span class="count" id="count">0 Jobs<\/span>/, 'a rewritten payload is re-read, never served from memory');
    await fs.rm(file);
    assert.equal((await hub.request('GET', '/reports/2026-08-28')).status, 404);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('without a report for today the newest report opens and the picker\'s Today button says so', async () => {
  const root = await prepareProject();
  const hub = await startHub(root, { now: '2026-08-30T12:00:00Z' });
  try {
    const page = await hub.request('GET', '/reports');
    assert.match(page.text, /<a class="cal-day current" href="\/reports\/2026-08-27"[^>]*>/, 'newest report selected');
    assert.match(page.text, /<span class="cal-day off today" aria-disabled="true" title="No Report"><span class="cal-d">30<\/span>/, 'today is ringed even without a report');
    assert.match(page.text, /<a class="btn secondary cal-today" id="cal-today" href="\/reports\/2026-08-27" data-keep-query title="No Report for Today; Opens the Newest Report \(August 27, 2026\)">Today<\/a>/);
    assert.match(page.text, /id="date-button"[^>]*>August 27, 2026<\/button>/);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('‹ › skip 0-match days and days without a report; the picker pages only through months with reports', async () => {
  const root = await prepareProject();
  const write = (date, count) => fs.writeFile(path.join(root, 'state', `report-payload-${date}.json`), JSON.stringify({ meta: payloadMeta(date, { matchCount: count }), matches: Array.from({ length: count }, (_, index) => job({ url: `https://example.com/jobs/${date}-${index}` })), reviewed: [], complete: true }));
  await write('2026-05-20', 1);
  await write('2026-07-15', 2);
  await write('2026-09-02', 1);
  await write('2026-09-03', 0);
  const hub = await startHub(root);
  try {
    const list = (await hub.request('GET', '/reports/2026-08-27')).text;
    assert.match(list, /<a class="date-step" id="date-prev" href="\/reports\/2026-07-15" data-keep-query[^>]*>‹<\/a>/, '08-26 has 0 matches and the days between have no report');
    assert.match(list, /<a class="date-step" id="date-next" href="\/reports\/2026-09-02" data-keep-query[^>]*>›<\/a>/);
    assert.match(list, /<div class="cal-grid" data-month="2026-07" data-label="July 2026" data-prev="2026-05" data-next="2026-08" hidden>/, 'June has no report, so July pages straight to May');
    assert.match(list, /<div class="cal-grid" data-month="2026-05" data-label="May 2026" data-prev="" data-next="2026-07" hidden>/, 'the first month: no earlier page');
    assert.match(list, /<div class="cal-grid" data-month="2026-08" data-label="August 2026" data-prev="2026-07" data-next="2026-09">/, 'the month on view opens first');
    assert.doesNotMatch(list, /data-month="2026-06"/);
    assert.match(list, /<button type="button" class="cal-step" id="cal-prev" aria-label="Previous Month">‹<\/button><span class="cal-title" id="cal-title">August 2026<\/span><button type="button" class="cal-step" id="cal-next" aria-label="Next Month">›<\/button>/);
    const first = (await hub.request('GET', '/reports/2026-05-20')).text;
    assert.match(first, /<button type="button" class="date-step" id="date-prev"[^>]*disabled>‹<\/button>/, 'the first day with matches: ‹ disabled');
    assert.match(first, /id="cal-prev" aria-label="Previous Month" disabled>‹<\/button><span class="cal-title" id="cal-title">May 2026<\/span>/);
    const last = (await hub.request('GET', '/reports/2026-09-03')).text;
    assert.match(last, /<a class="date-step" id="date-prev" href="\/reports\/2026-09-02"/, 'a 0-match day can be opened from the picker and still steps back');
    assert.match(last, /<button type="button" class="date-step" id="date-next"[^>]*disabled>›<\/button>/, 'nothing later with matches: › disabled');
    assert.match(last, /id="cal-next" aria-label="Next Month" disabled>›<\/button>/);
    // May 2026 starts on a Friday: five blank cells before the 1st in a Sunday-first grid.
    assert.match(list, /data-month="2026-05"[^>]*>(?:<span class="cal-blank" aria-hidden="true"><\/span>){5}<span class="cal-day off"[^>]*><span class="cal-d">1<\/span>/);
    assert.match(list, /<div class="cal-week" aria-hidden="true"><span>Su<\/span><span>Mo<\/span><span>Tu<\/span><span>We<\/span><span>Th<\/span><span>Fr<\/span><span>Sa<\/span><\/div>/);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('relative run times read "in 3h 20m", switch to "due now" and then "overdue" once the slot has passed', () => {
  const now = new Date('2026-09-18T21:40:00Z');
  assert.equal(formatRelativeTime('2026-09-19T01:00:00Z', now), 'in 3h 20m');
  assert.equal(formatRelativeTime('2026-09-18T22:25:00Z', now), 'in 45m');
  assert.equal(formatRelativeTime('2026-09-18T21:40:30Z', now), 'in 1m');
  assert.equal(formatRelativeTime('2026-09-19T00:40:00Z', now), 'in 3h');
  assert.equal(formatRelativeTime('2026-09-21T01:40:00Z', now), 'in 2d 4h');
  assert.equal(formatRelativeTime('2026-09-18T21:40:00Z', now), 'due now');
  assert.equal(formatRelativeTime('2026-09-18T21:20:00Z', now), 'due now');
  assert.equal(formatRelativeTime('2026-09-18T21:10:00Z', now), 'overdue');
  assert.equal(formatRelativeTime('2026-09-01T00:00:00Z', now), 'overdue');
  assert.equal(formatRelativeTime(null, now), '');
  assert.equal(previousScheduledRun(new Date('2026-08-27T12:00:00Z'), 'America/Chicago', 20, 0).toISOString(), '2026-08-27T01:00:00.000Z', 'the most recent 8 PM Chicago slot');
  assert.equal(previousScheduledRun(new Date('2026-08-27T12:00:00Z'), 'America/Chicago', 6, 30).toISOString(), '2026-08-27T11:30:00.000Z');
  assert.equal(nextScheduledRun(new Date('2026-08-27T12:00:00Z'), 'America/Chicago', 6, 30).toISOString(), '2026-08-28T11:30:00.000Z');
});

test('uploading a PDF stores it under private/resumes, repoints only that track, and keeps five versions', async () => {
  const root = await prepareProject();
  const hub = await startHub(root);
  try {
    const before = await hub.request('GET', '/resumes');
    assert.match(before.text, /<p class="hub-sub">One PDF per resume track; upload a new version here and tonight's run scores against it\. Files stay on this Mac\.<\/p>/);
    const dataCard = before.text.match(/<article class="card" data-track="data">[\s\S]*?<\/article>/)[0];
    assert.match(dataCard, /<span class="badge badge-good" data-badge="enabled">Enabled<\/span><span class="badge" data-badge="desktop" title="[^"]*Desktop\/Data Resume\.pdf">On Desktop<\/span>/);
    assert.match(dataCard, /<span class="mono" title="[^"]*Desktop\/Data Resume\.pdf">Data Resume\.pdf<\/span>/);
    assert.doesNotMatch(dataCard, /Not uploaded through the hub|Not checked|Last upload|Text extraction/);
    assert.match(dataCard, /<dt>Profile<\/dt><dd><span title="[^"]*data-resume\.md">Profile synced Aug 19 · 770 characters<\/span><\/dd>/);
    assert.match(dataCard, /<span class="btn secondary">Choose PDF…<\/span><span class="file-name">No file chosen<\/span>/);
    assert.match(dataCard, /Upload Replacement PDF<\/button>/);
    assert.match(dataCard, /Disable Track<\/button>/);
    assert.match(before.text, /<article class="card" data-track="llm">[\s\S]*?data-badge="no-pdf"/);
    assert.match(before.text, /<h2>Add Track<\/h2>[\s\S]*?<span>ID \(letters, digits, _ or -\)<\/span>[\s\S]*?Add Track<\/button>/);
    assert.doesNotMatch(before.text, /Data analyst and early-career/, 'resume text is never rendered');
    assert.doesNotMatch(before.text, /\bUTC\b/);

    const pdf = Buffer.from('%PDF-1.7\n%âãÏÓ\nbinary bytes\r\n--not-a-boundary\n', 'latin1');
    const response = await hub.upload('/resumes/upload', { trackId: 'llm' }, { name: 'My LLM Résumé (v2).pdf', data: pdf });
    assert.equal(response.status, 303);
    assert.match(decodeURIComponent(response.headers.location), /\/resumes\?notice=llm: stored 2026-08-27T12-00-00-000Z-My LLM R.*1234 characters extracted/);

    const config = await readConfig(root);
    assert.deepEqual(Object.keys(config), ['lookbackHours', 'timeZone', 'minimumMatchScore', 'semanticMatching', 'reports', 'outputDirectory', 'resumes', 'preferences', 'sources', 'network'], 'key order is preserved');
    assert.equal(config.resumes.tracks[0].pdf, './Desktop/Data Resume.pdf', 'the external track is untouched');
    assert.match(config.resumes.tracks[1].pdf, /^\.\/private\/resumes\/llm\/2026-08-27T12-00-00-000Z-My LLM R.*\.pdf$/);
    const stored = await fs.readFile(path.join(root, config.resumes.tracks[1].pdf), null);
    assert.ok(stored.equals(pdf), 'binary content is stored byte for byte');
    assert.equal(hub.extractions[0].settings.pdftotextCommand, '/custom/pdftotext');
    assert.equal(detectIndent(await fs.readFile(path.join(root, 'config.json'), 'utf8')), 2);

    const after = await hub.request('GET', `/resumes?notice=${encodeURIComponent('llm: stored')}`);
    assert.match(after.text, /<div class="flash notice">llm: stored<\/div>/);
    const llmCard = after.text.match(/<article class="card" data-track="llm">[\s\S]*?<\/article>/)[0];
    assert.match(llmCard, /<span class="badge" data-badge="hub" title="[^"]*private\/resumes\/llm\/[^"]*">Hub<\/span>/);
    assert.match(llmCard, /<dt>Last Upload<\/dt><dd>Aug 27, 2026, 7:00 AM<\/dd>/);
    assert.match(llmCard, /<dt>Text Extraction<\/dt><dd>1,234 characters \(checked Aug 27, 2026, 7:00 AM\)<\/dd>/);
    assert.match(llmCard, /Profile not extracted yet/);

    for (let index = 0; index < 5; index += 1) {
      hub.ctx.now = () => new Date(`2026-08-28T0${index}:00:00Z`);
      assert.equal((await hub.upload('/resumes/upload', { trackId: 'llm' }, { name: `v${index}.pdf`, data: pdf })).status, 303);
    }
    const kept = (await fs.readdir(path.join(root, 'private', 'resumes', 'llm'))).sort();
    assert.equal(kept.length, 5);
    assert.ok(!kept.some(name => name.includes('My LLM')), 'the oldest upload was pruned');
    assert.match((await readConfig(root)).resumes.tracks[1].pdf, /2026-08-28T04-00-00-000Z-v4\.pdf$/);
    const rollback = await hub.form('/resumes/select', { trackId: 'llm', file: kept[1] });
    assert.equal(rollback.status, 303);
    assert.ok((await readConfig(root)).resumes.tracks[1].pdf.endsWith(kept[1]));
    assert.match((await hub.request('GET', '/resumes')).text, /Use This Version<\/button>/);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('uploads reject non-PDF content, oversized files, and unknown or invalid track ids', async () => {
  const root = await prepareProject();
  const hub = await startHub(root);
  try {
    const pdf = Buffer.from('%PDF-1.4 ok');
    const cases = [
      [{ trackId: 'llm' }, { name: 'resume.docx', data: pdf }, /Only \.pdf files/],
      [{ trackId: 'llm' }, { name: 'resume.pdf', data: Buffer.from('hello') }, /missing %PDF header/],
      [{ trackId: 'llm' }, { name: 'big.pdf', data: Buffer.concat([pdf, Buffer.alloc(5 * 1024 * 1024)]) }, /5 MB limit/],
      [{ trackId: '../etc' }, { name: 'resume.pdf', data: pdf }, /Track id must be/],
      [{ trackId: 'ghost' }, { name: 'resume.pdf', data: pdf }, /Unknown track "ghost"/],
      [{ trackId: 'llm' }, null, /Choose a PDF file/],
    ];
    for (const [fields, file, pattern] of cases) {
      const response = await hub.upload('/resumes/upload', fields, file);
      assert.equal(response.status, 303, `${JSON.stringify(fields)} ${file?.name}`);
      assert.match(decodeURIComponent(response.headers.location), pattern);
    }
    assert.equal((await readConfig(root)).resumes.tracks[1].pdf, undefined, 'config.json was never touched by a rejected upload');
    await assert.rejects(fs.access(path.join(root, 'private', 'resumes')));

    const added = await hub.upload('/resumes/add', { trackId: 'agent', label: 'AI Agent' }, { name: 'agent.pdf', data: pdf });
    assert.equal(added.status, 303);
    const config = await readConfig(root);
    assert.deepEqual(config.resumes.tracks.map(track => [track.id, track.label, track.enabled]), [['data', 'Data', true], ['llm', 'LLM', true], ['agent', 'AI Agent', true]]);
    const duplicate = await hub.upload('/resumes/add', { trackId: 'agent', label: 'Again' }, { name: 'agent.pdf', data: pdf });
    assert.match(decodeURIComponent(duplicate.headers.location), /already exists/);

    assert.equal((await hub.form('/resumes/toggle', { trackId: 'agent', enabled: 'false' })).status, 303);
    assert.equal((await readConfig(root)).resumes.tracks[2].enabled, false);
    assert.match((await hub.request('GET', '/resumes')).text, /data-track="agent">[\s\S]*?<span class="badge badge-muted" data-badge="disabled">Disabled<\/span>[\s\S]*?Enable Track<\/button>/);
    await hub.form('/resumes/toggle', { trackId: 'llm', enabled: 'false' });
    const last = await hub.form('/resumes/toggle', { trackId: 'data', enabled: 'false' });
    assert.match(decodeURIComponent(last.headers.location), /At least one track must stay enabled/);
    assert.equal((await readConfig(root)).resumes.tracks[0].enabled, true);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Run Now is refused while the pipeline lock is held, then spawns the pipeline with the manual trigger', async () => {
  const root = await prepareProject();
  const hub = await startHub(root, { alivePids: [777] });
  try {
    await fs.writeFile(path.join(root, 'state', '.lock'), '777\n');
    const lockedPage = await hub.request('GET', '/status');
    assert.match(lockedPage.text, /<button class="btn" id="run-button" type="button" disabled>Run Now<\/button>/);
    assert.match(lockedPage.text, /already running \(PID 777\)/);
    assert.match(lockedPage.text, /<dd id="lock-line"><span title="[^"]*">Held by PID 777/);
    assert.match(lockedPage.text, /<div id="run-progress" hidden>/, 'idle: no run details shown');
    assert.match(lockedPage.text, /<h2>Run Now<\/h2>\s*<p class="muted">Runs the full pipeline now using your Claude subscription\. Results merge into today's report\.<\/p>/);
    const refused = await hub.form('/run', { confirm: 'yes' });
    assert.equal(refused.status, 409);
    assert.match(JSON.parse(refused.text).error, /PID 777/);
    assert.deepEqual(hub.spawnCalls, []);

    await fs.rm(path.join(root, 'state', '.lock'));
    assert.equal((await hub.form('/run', {})).status, 400, 'confirmation is required');
    const started = await hub.form('/run', { confirm: 'yes' });
    assert.equal(started.status, 202);
    assert.equal(JSON.parse(started.text).run.running, true);
    assert.equal(hub.spawnCalls.length, 1);
    // Under caffeinate -i on macOS, directly elsewhere (see tests/network-outage.test.mjs).
    const expectedLaunch = caffeinated('/fake/node', ['/fake/index.mjs', '--config', path.join(root, 'config.json')]);
    assert.equal(hub.spawnCalls[0].command, expectedLaunch.command);
    assert.deepEqual(hub.spawnCalls[0].args, expectedLaunch.args);
    assert.equal(hub.spawnCalls[0].options.env.DAILY_JOB_MATCH_ALERT_TRIGGER, 'manual');
    assert.equal(hub.spawnCalls[0].options.cwd, root);
    assert.equal((await hub.form('/run', { confirm: 'yes' })).status, 409, 'a second run cannot start while the first is in progress');
    assert.match((await hub.request('GET', '/status')).text, /<div id="run-progress">/, 'progress block appears once a run started');

    const child = hub.children[0];
    child.stderr.write('Resume tracks: Data, LLM\n');
    for (let index = 0; index < 60; index += 1) child.stdout.write(`line ${index}\n`);
    child.stdout.write(`${JSON.stringify({ meta: { matchCount: 3 } })}\n`);
    const running = await waitFor(async () => { const view = JSON.parse((await hub.request('GET', '/status/run.json')).text); return view.run.tail.length === 50 && view; }, { message: 'the run output' });
    assert.equal(running.run.running, true);
    assert.equal(running.run.tail.length, 50, 'the tail is capped at 50 lines');
    child.emit('close', 0);
    // The finished run is recorded in runs.json (an fsynced write) after the process closed.
    const runsFile = path.join(root, 'private', 'hub', 'runs.json');
    await waitFor(async () => JSON.parse(await fs.readFile(runsFile, 'utf8')).length > 0, { message: 'runs.json' });
    const done = JSON.parse((await hub.request('GET', '/status/run.json')).text);
    assert.equal(done.run.running, false);
    assert.equal(done.run.exitCode, 0);
    assert.equal(done.run.matchCount, 3);
    assert.equal(done.runNow.available, true);
    assert.match(await fs.readFile(done.run.logPath, 'utf8'), /line 59/);
    const runs = JSON.parse(await fs.readFile(runsFile, 'utf8'));
    assert.equal(runs[0].trigger, 'manual');
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Settings groups the fields, writes only its keys, preserves the rest and their order, and validates input', async () => {
  const root = await prepareProject();
  const hub = await startHub(root);
  try {
    const page = await hub.request('GET', '/settings?tab=pipeline');
    assert.match(page.text, /<nav class="tabs" aria-label="Settings sections"><a href="\/settings\?tab=models">Subscriptions &amp; Models<\/a><a href="\/settings\?tab=pipeline" aria-current="page" class="active">Pipeline<\/a><a href="\/settings\?tab=letters">Cover Letters<\/a><\/nav>/);
    assert.match(page.text, /<fieldset class="group"><legend>Matching<\/legend>[\s\S]*?Minimum Match Score \(0–100\)[\s\S]*?Accepted Match Levels[\s\S]*?value="high" checked> High[\s\S]*?value="medium"> Medium[\s\S]*?value="low"> Low[\s\S]*?Max Reviewed Per Run[\s\S]*?<\/fieldset>/);
    assert.doesNotMatch(page.text.split('<script>')[0], /Model Ladder|name="model_|Cover Letters<\/legend>/, 'models and cover letters live on their own tabs');
    assert.match(page.text, /<legend>Reports<\/legend>[\s\S]*?Require XLSX Workbook/);
    assert.match(page.text, /<legend>Hub<\/legend>[\s\S]*?<span>Port/);
    assert.match(page.text, /<p class="form-foot">Changes apply to the next run\.<\/p>/);
    assert.match(page.text, /name="minimumMatchScore"[^>]*value="70"/);
    assert.match(page.text, /<span>Max Reviewed Per Run \(0 = no limit\)<\/span><input type="number" name="maxReviewedPerRun" class="control-input" min="0" max="5000" step="1" value="60" required>/, 'the default budget is shown when config has none');
    const saved = await hub.form('/settings', { minimumMatchScore: '75', acceptedMatchLevels: 'high', model: 'claude-fable-5', xlsxRequired: 'on', hubPort: '5000' });
    assert.equal(saved.status, 303);
    assert.match(saved.headers.location, /notice=/);
    assert.match((await hub.request('GET', saved.headers.location)).text, /<div class="flash notice">Settings saved to config\.json<\/div>/);
    const text = await fs.readFile(path.join(root, 'config.json'), 'utf8');
    const config = JSON.parse(text);
    assert.deepEqual(Object.keys(config), ['lookbackHours', 'timeZone', 'minimumMatchScore', 'semanticMatching', 'reports', 'outputDirectory', 'resumes', 'preferences', 'sources', 'network', 'hub']);
    assert.deepEqual(Object.keys(config.semanticMatching), ['engine', 'model', 'acceptedMatchLevels', 'batchSize'], 'no engine field in the form: engine and models are left alone');
    assert.equal(config.minimumMatchScore, 75);
    assert.equal(config.semanticMatching.model, 'claude-fable-5');
    assert.equal(config.semanticMatching.engine, 'local_only');
    assert.equal(config.reports.xlsx.required, true);
    assert.equal(config.hub.port, 5000);
    assert.deepEqual(config.preferences, { roleTypes: ['internship', 'new_grad', 'entry_level'], graduationDate: '2027-05' });
    assert.match(text, /\n  "lookbackHours": 24,\n/, 'two-space indentation is kept');

    const multi = await hub.form('/settings', { minimumMatchScore: '60', acceptedMatchLevels: ['low', 'high'], model: 'fable', hubPort: '4747' });
    assert.equal(multi.status, 303);
    const again = await readConfig(root);
    assert.deepEqual(again.semanticMatching.acceptedMatchLevels, ['high', 'low']);
    assert.equal(again.reports.xlsx.required, false);

    const invalid = await hub.form('/settings', { minimumMatchScore: '120', acceptedMatchLevels: 'maybe', model: 'bad model!', hubPort: '80' });
    const message = decodeURIComponent(invalid.headers.location);
    assert.match(message, /error=.*0 to 100.*high, medium, low.*Model must be.*1024 to 65535/);
    assert.equal((await readConfig(root)).minimumMatchScore, 60, 'nothing written on validation failure');
    assert.throws(() => validateSettings({ minimumMatchScore: '70', acceptedMatchLevels: 'high', model: 'fable', hubPort: 'abc' }), /Hub port/);
    assert.throws(() => validateSettings({ minimumMatchScore: '70', acceptedMatchLevels: 'high', model: 'fable', hubPort: '4747', maxReviewedPerRun: '-1' }), /Max reviewed per run/);
    assert.equal(validateSettings({ minimumMatchScore: '70', acceptedMatchLevels: 'high', model: 'fable', hubPort: '4747' }).maxReviewedPerRun, null, 'absent: config untouched');
    const budgeted = await hub.form('/settings', { minimumMatchScore: '60', acceptedMatchLevels: 'high', model: 'fable', hubPort: '4747', maxReviewedPerRun: '40' });
    assert.equal(budgeted.status, 303);
    assert.equal((await readConfig(root)).semanticMatching.maxReviewedPerRun, 40);
    assert.match((await hub.request('GET', '/settings?tab=pipeline')).text, /name="maxReviewedPerRun"[^>]*value="40"/);
    const unlimited = await hub.form('/settings', { minimumMatchScore: '60', acceptedMatchLevels: 'high', model: 'fable', hubPort: '4747', maxReviewedPerRun: '0' });
    assert.equal(unlimited.status, 303);
    assert.equal((await readConfig(root)).semanticMatching.maxReviewedPerRun, 0);

    hub.alivePids.add(9001);
    await fs.writeFile(path.join(root, 'state', '.lock'), '9001\n');
    const locked = await hub.form('/settings', { minimumMatchScore: '61', acceptedMatchLevels: 'high', model: 'fable', hubPort: '4747' });
    assert.match(decodeURIComponent(locked.headers.location), /error=The pipeline is running \(PID 9001\)/);
    assert.equal((await readConfig(root)).minimumMatchScore, 60);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('POST requests from a non-local Origin or Host are rejected before any work happens', async () => {
  const root = await prepareProject();
  const hub = await startHub(root);
  try {
    const evilOrigin = await hub.form('/settings', { minimumMatchScore: '10', acceptedMatchLevels: 'high', model: 'fable', hubPort: '4747' }, { origin: 'http://evil.example' });
    assert.equal(evilOrigin.status, 403);
    const evilHost = await hub.form('/settings', { minimumMatchScore: '10', acceptedMatchLevels: 'high', model: 'fable', hubPort: '4747' }, { host: 'hub.example.com' });
    assert.equal(evilHost.status, 403);
    const evilRun = await hub.form('/run', { confirm: 'yes' }, { origin: 'https://127.0.0.1.evil.example' });
    assert.equal(evilRun.status, 403);
    assert.deepEqual(hub.spawnCalls, []);
    assert.equal((await readConfig(root)).minimumMatchScore, 70);
    const localOrigin = await hub.form('/settings', { minimumMatchScore: '71', acceptedMatchLevels: 'high', model: 'fable', hubPort: '4747' }, { origin: `http://localhost:${hub.ctx.port}` });
    assert.equal(localOrigin.status, 303);
    assert.equal((await readConfig(root)).minimumMatchScore, 71);
    assert.equal(hostIsLocal('127.0.0.1:4747'), true);
    assert.equal(hostIsLocal('[::1]:4747'), true);
    assert.equal(hostIsLocal('127.0.0.1.evil.example:4747'), false);
    assert.equal(originIsLocal('http://localhost:4747'), true);
    assert.equal(originIsLocal('https://127.0.0.1:4747'), false, 'the hub is plain http on loopback');
    assert.equal(originIsLocal('null'), false);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Status merges runs into one card, formats every time in the configured zone, and lists warnings and errors', async () => {
  const root = await prepareProject();
  const hub = await startHub(root);
  try {
    const page = await hub.request('GET', '/status');
    assert.equal(page.status, 200);
    assert.match(page.text, /<h2>Runs<\/h2><dl class="kv">\s*<dt>Last Run<\/dt><dd>Aug 26, 2026, 8:00 PM · scheduled · success · 1 match · <a href="\/reports\/2026-08-27">report<\/a><\/dd>\s*<dt>Engine<\/dt><dd>local_only<\/dd>\s*<dt>Next Run<\/dt><dd id="next-run-line">Aug 27, 2026, 6:00 PM <span class="badge badge-warn" data-badge="not-installed">LaunchAgent Not Installed<\/span> <span class="muted">showing the 18:00 default; install with<\/span> <code>zsh scripts\/install-launchd\.sh 18 0<\/code><\/dd>\s*<dt>Catch-up<\/dt><dd id="catch-up-line">Nothing to catch up<\/dd>\s*<dt>Lock<\/dt><dd id="lock-line">Free<\/dd>/);
    assert.doesNotMatch(page.text, /<h2>Last run<\/h2>|<h2>Schedule<\/h2>|<h2>Fatal error reports<\/h2>|\bUTC\b/);
    assert.match(page.text, /<div id="run-progress" hidden>/);
    assert.match(page.text, /<h2>Warnings<\/h2>/);
    assert.match(page.text, /<summary>Thu, Aug 27 · <span class="count-some">2 Warnings<\/span> <span class="muted">· 1 Match<\/span><\/summary><div class="log-frame"><pre class="log">Daily Job Match Alert — 2026-08-27 — 2 warnings\n\[collector \/ Job board\] network unavailable/);
    assert.match(page.text, /<summary>Wed, Aug 26 · <span class="count-zero">0 Warnings<\/span> <span class="muted">· 0 Matches<\/span><\/summary><p class="muted">No warnings\.txt/);
    assert.match(page.text, /<h2>Error Reports<\/h2><div class="table-wrap"><table class="plain">[\s\S]*?<a href="\/status\/error\/ERROR-2026-08-20\.html" title="[^"]*">ERROR-2026-08-20\.html<\/a>/);
    assert.match(page.text, /id="run-card" data-time-zone="America\/Chicago"/);
    const report = await hub.request('GET', '/status/error/ERROR-2026-08-20.html');
    assert.equal(report.status, 200);
    assert.match(report.text, /boom/);
    assert.equal((await hub.request('GET', '/status/error/..%2Fconfig.json')).status, 404);

    // The trigger comes from the payload written by the pipeline, never from logs.
    await fs.writeFile(path.join(root, 'state', 'logs', 'daily-2026-08-27.log'), '[2026-08-27T11:00:00.000Z] launchd trigger: catchup\n');
    assert.match((await hub.request('GET', '/status')).text, /· scheduled · success/);
    const older = JSON.parse(await fs.readFile(path.join(root, 'state', 'report-payload-2026-08-27.json'), 'utf8'));
    delete older.meta.trigger;
    await fs.writeFile(path.join(root, 'state', 'report-payload-2026-08-27.json'), JSON.stringify(older));
    assert.match((await hub.request('GET', '/status')).text, /<dt>Last Run<\/dt><dd>Aug 26, 2026, 8:00 PM · success · 1 match/, 'no trigger shown when the payload has none');

    await fs.mkdir(path.join(root, 'Library', 'LaunchAgents'), { recursive: true });
    await fs.writeFile(path.join(root, 'Library', 'LaunchAgents', 'com.dailyjobmatchalert.daily.plist'), '<plist><dict><key>StartCalendarInterval</key><dict><key>Hour</key><integer>6</integer><key>Minute</key><integer>30</integer></dict></dict></plist>');
    const installed = await hub.request('GET', '/status');
    assert.match(installed.text, /<dt>Next Run<\/dt><dd id="next-run-line">Aug 27, 2026, 6:30 AM <span class="badge badge-bad" data-badge="overdue">Overdue<\/span><br><span class="muted">Next scheduled Aug 28, 2026, 6:30 AM<\/span><\/dd>/, 'the Runs card marks the missed 6:30 slot, the one the sidebar names');
    assert.doesNotMatch(installed.text, /LaunchAgent not installed/);
    assert.match(installed.text, /<b>Next Run<\/b><span id="next-run" class="one-line" data-at="2026-08-27T11:30:00\.000Z" data-overdue-suffix="" title="Aug 27, 6:30 AM · overdue"><span class="clock">Aug 27, 6:30 AM<\/span><span class="rel-part"> · <span class="rel overdue">overdue<\/span><\/span><\/span>(?:<b>Login<\/b><span class="muted" data-auth="not-used">Claude · Not Used<\/span>)?(?:<b>Models<\/b>(?:<span class="model[^"]*"[^>]*>[^<]*<\/span>)*)?<\/div>/, 'the 6:30 slot passed 30 minutes ago with no run since, so the sidebar flags it instead of pointing at tomorrow');

    assert.equal(nextScheduledRun(new Date('2026-08-27T12:00:00Z'), 'America/Chicago', 20, 0).toISOString(), '2026-08-28T01:00:00.000Z');
    assert.equal(nextScheduledRun(new Date('2026-08-27T01:30:00Z'), 'America/Chicago', 20, 0).toISOString(), '2026-08-28T01:00:00.000Z', 'after 20:00 local the next slot is tomorrow');
    assert.equal(nextScheduledRun(new Date('2026-12-01T12:00:00Z'), 'America/Chicago', 20, 0).toISOString(), '2026-12-02T02:00:00.000Z', 'standard time offset');
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Status lists every source with its last success and new-posting count, and a dormant ATS board can be resumed', async () => {
  const root = await prepareProject();
  const registry = { version: 1, boards: {
    'greenhouse:examplecorp': { key: 'greenhouse:examplecorp', kind: 'greenhouse', token: 'examplecorp', company: 'Example Corp', boardUrl: 'https://job-boards.greenhouse.io/examplecorp', apiUrl: 'https://boards-api.greenhouse.io/v1/boards/examplecorp/jobs?content=true', origin: 'discovered', discoveredAt: '2026-08-20T01:00:00.000Z', enabled: true, lastPolledAt: '2026-08-27T01:00:00.000Z', lastSuccessAt: '2026-08-27T01:00:00.000Z', lastJobCount: 40, lastNewCount: 3, baselinedAt: '2026-08-20T01:00:00.000Z', baselineCount: 38, consecutiveFailures: 0, lastError: null, dormant: false, dormantSince: null },
    'lever:broken': { key: 'lever:broken', kind: 'lever', slug: 'broken', company: 'Broken Co', boardUrl: 'https://jobs.lever.co/broken', apiUrl: 'https://api.lever.co/v0/postings/broken?mode=json', origin: 'config', discoveredAt: '2026-08-10T01:00:00.000Z', enabled: true, lastPolledAt: '2026-08-27T01:00:00.000Z', lastSuccessAt: '2026-08-19T01:00:00.000Z', lastJobCount: 12, lastNewCount: 0, baselinedAt: '2026-08-10T01:00:00.000Z', baselineCount: 12, consecutiveFailures: 7, lastError: 'HTTP 500', dormant: true, dormantSince: '2026-08-27T01:00:00.000Z' },
    'ashby:sleepy': { key: 'ashby:sleepy', kind: 'ashby', slug: 'sleepy', company: 'Sleepy Co', boardUrl: 'https://jobs.ashbyhq.com/sleepy', apiUrl: 'https://api.ashbyhq.com/posting-api/job-board/sleepy', origin: 'discovered', discoveredAt: '2026-07-01T01:00:00.000Z', enabled: true, lastPolledAt: '2026-08-26T01:00:00.000Z', lastSuccessAt: '2026-08-26T01:00:00.000Z', lastJobCount: 3, lastNewCount: 0, lastNewAt: '2026-07-10T01:00:00.000Z', quiet: true, baselinedAt: '2026-07-01T01:00:00.000Z', baselineCount: 3, consecutiveFailures: 0, lastError: null, dormant: false, dormantSince: null },
  } };
  await fs.writeFile(path.join(root, 'state', 'ats-boards.json'), JSON.stringify(registry));
  const payloadPath = path.join(root, 'state', 'report-payload-2026-08-27.json');
  const payload = JSON.parse(await fs.readFile(payloadPath, 'utf8'));
  Object.assign(payload.meta, { candidateCount: 150, reviewedThisRun: 120, deferredCount: 30, maxReviewedPerRun: 120 });
  payload.meta.sourceCounts = [
    { name: 'SimplifyJobs New Grad', kind: 'builtin', ok: true, count: 120, error: null },
    { name: 'Email files', kind: 'builtin', ok: false, count: 0, error: 'ENOENT' },
    { name: 'Greenhouse · Example Corp', kind: 'ats', key: 'greenhouse:examplecorp', ok: true, count: 3, jobCount: 40, baseline: false, skipped: null, notModified: false, dormant: false, error: null },
    { name: 'Lever · Broken Co', kind: 'ats', key: 'lever:broken', ok: false, count: 0, jobCount: 12, baseline: false, skipped: null, notModified: false, dormant: true, error: 'HTTP 500' },
  ];
  await fs.writeFile(payloadPath, JSON.stringify(payload));
  const hub = await startHub(root);
  try {
    const page = await hub.request('GET', '/status');
    assert.match(page.text, /<article class="card" id="sources-card"><h2>Sources<\/h2>/);
    assert.match(page.text, /<tr><th>Source<\/th><th>Enabled<\/th><th>Last Success<\/th><th>New This Run<\/th><th>Status<\/th><\/tr>/);
    assert.match(page.text, /<tr data-source="simplifyNewGrad"><td>SimplifyJobs New Grad<\/td><td><span class="badge badge-muted" data-badge="disabled">Disabled<\/span> <span class="muted" data-off-reason="config">· Off in Config<\/span><\/td><td>Aug 26, 2026, 8:00 PM<\/td><td>120<\/td>/, 'a built-in source shows the last run time as its success and the count from the payload');
    assert.match(page.text, /<tr data-source="emailFiles"><td>Email files<\/td><td><span class="badge badge-good" data-badge="enabled">Enabled<\/span><\/td><td><span class="muted">Never<\/span><\/td><td>0<\/td><td><span class="badge badge-warn" data-badge="failing">Failing<\/span> <span class="muted">ENOENT<\/span><\/td>/);
    assert.match(page.text, /<tr data-source="greenhouse:examplecorp"><td>Greenhouse · Example Corp <span class="muted">greenhouse<\/span><\/td><td><span class="badge badge-good" data-badge="enabled">Enabled<\/span><\/td><td>Aug 26, 2026, 8:00 PM<\/td><td>3 <span class="muted">of 40 listed<\/span><\/td><td><span class="muted">OK<\/span><\/td>/);
    assert.match(page.text, /<tr data-source="lever:broken"><td>Lever · Broken Co <span class="muted">lever<\/span><\/td><td><span class="badge badge-good" data-badge="enabled">Enabled<\/span><\/td><td>Aug 18, 2026, 8:00 PM<\/td><td>0 <span class="muted">of 12 listed<\/span><\/td><td><span class="badge badge-bad" data-badge="dormant" title="HTTP 500">Dormant<\/span> <form class="inline" method="post" action="\/status\/sources\/resume"><input type="hidden" name="board" value="lever:broken"><button class="btn secondary small" type="submit">Resume Polling<\/button><\/form> <span class="muted" data-next-probe="2026-09-25T23:00:00.000Z">Next probe Sep 25, 2026, 6:00 PM<\/span><\/td>/);
    assert.doesNotMatch(page.text, /\bUTC\b/);
    assert.match(page.text, /<p class="muted" id="sources-summary">3 ATS boards · 1 quiet \(polled weekly\) · 1 dormant · 0 disabled<\/p>/);
    assert.match(page.text, /<tr data-source="ashby:sleepy">[\s\S]*?<span class="badge badge-muted" data-badge="quiet"[^>]*>Quiet<\/span>/);
    assert.match(page.text, /<dt>Review Budget<\/dt><dd>150 candidates · 120 reviewed · 30 deferred · limit 120 per run<\/dd>/);

    const report = await hub.request('GET', '/reports/2026-08-27');
    assert.match(report.text, /<dt>Review Budget<\/dt><dd>150 candidates · 120 reviewed · 30 deferred \(limit 120 per run\)<\/dd>/);
    assert.match(report.text, /<dt>Sources<\/dt><dd>4 polled · 123 posting\(s\) collected · 2 failed<ul><li>SimplifyJobs New Grad: 120 collected<\/li><li>Email files: failed \(ENOENT\)<\/li><li>Greenhouse · Example Corp: 3 new, 40 listed<\/li><li>Lever · Broken Co: failed \(HTTP 500\)<\/li><\/ul><\/dd>/, 'Run Details carries one line per source');

    const resumed = await hub.form('/status/sources/resume', { board: 'lever:broken' });
    assert.equal(resumed.status, 303);
    assert.match(decodeURIComponent(resumed.headers.location), /^\/status\?notice=Lever · Broken Co will be polled again on the next run$/);
    const after = JSON.parse(await fs.readFile(path.join(root, 'state', 'ats-boards.json'), 'utf8'));
    assert.equal(after.boards['lever:broken'].dormant, false);
    assert.equal(after.boards['lever:broken'].consecutiveFailures, 0);
    assert.equal(after.boards['lever:broken'].lastError, null);
    assert.equal(after.boards['greenhouse:examplecorp'].lastNewCount, 3, 'other boards are untouched');
    assert.doesNotMatch((await hub.request('GET', '/status')).text, /data-badge="dormant"/);
    const unknown = await hub.form('/status/sources/resume', { board: 'lever:nope' });
    assert.match(decodeURIComponent(unknown.headers.location), /error=Unknown source "lever:nope"/);
    assert.equal((await hub.form('/status/sources/resume', { board: 'lever:broken' }, { origin: 'http://evil.example' })).status, 403);
    hub.alivePids.add(9001);
    await fs.writeFile(path.join(root, 'state', '.lock'), '9001\n');
    assert.match(decodeURIComponent((await hub.form('/status/sources/resume', { board: 'lever:broken' })).headers.location), /error=The pipeline is running \(PID 9001\)/);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a persisted Workday company name is cleaned when rendered in the report and the letter panel, without rewriting the payload file', async () => {
  const root = await prepareProject();
  const payloadPath = path.join(root, 'state', 'report-payload-2026-08-27.json');
  const payload = JSON.parse(await fs.readFile(payloadPath, 'utf8'));
  const workday = job({ url: 'https://motorola.wd5.myworkdayjobs.com/Careers/job/Chicago-IL/Data-Analyst-Intern_R1', company: '100000 Motorola Solutions, Inc.', title: 'Data Analyst Intern', enrichment: 'workday_cxs', postedAt: '2026-08-27T01:00:00.000Z', freshnessBasis: 'workday_posted_on' });
  payload.matches = [workday];
  payload.reviewed = [workday];
  await fs.writeFile(payloadPath, JSON.stringify(payload));
  const before = await fs.readFile(payloadPath, 'utf8');
  const hub = await startHub(root);
  try {
    const report = await hub.request('GET', '/reports/2026-08-27');
    assert.match(report.text, /<h2 class="job-title"><span class="company">Motorola Solutions<\/span>/, 'the card shows the cleaned name');
    assert.match(report.text, /<p class="job-meta"><span>Remote - US<\/span><span class="sep">·<\/span><span>New Grad<\/span>/);
    assert.match(report.text, /data-company="motorola solutions"/);
    assert.match(report.text, /<span class="meta" title="Date only: the source reports no time of day">Posted Aug 26<\/span><\/p>/, 'a Workday day is shown as the local calendar day; "date only" only in the hover title');
    assert.doesNotMatch(report.text, /100000 Motorola/);
    const jobId = sha256(workday.url).slice(0, 16);
    const panel = await hub.request('GET', `/letters/new?date=2026-08-27&job=${jobId}`);
    assert.equal(panel.status, 200);
    assert.match(panel.text, /<dt>Company<\/dt><dd>Motorola Solutions<\/dd>/);
    assert.match(panel.text, /id="letter-company" class="control-input" value="Motorola Solutions"/, 'the Company input defaults to the cleaned name');
    assert.equal(await fs.readFile(payloadPath, 'utf8'), before, 'the payload file is untouched');
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('the Quota card shows the last limit event, the model in effect, and the deferral queue; Settings saves the ladder and the Codex fallback; the picker\'s month heading is bold', async () => {
  const root = await prepareProject();
  const payloadPath = path.join(root, 'state', 'report-payload-2026-08-27.json');
  const payload = JSON.parse(await fs.readFile(payloadPath, 'utf8'));
  payload.meta.quota = { events: [{ kind: 'modelWeeklyLimit', model: 'fable', resetsAt: '2026-08-29T14:00:00Z', at: '2026-08-27T01:02:00Z', action: 'downgraded', detail: 'switched to opus', engine: 'claude' }], lastEvent: { kind: 'modelWeeklyLimit', model: 'fable', resetsAt: '2026-08-29T14:00:00Z', at: '2026-08-27T01:02:00Z', action: 'downgraded', detail: 'switched to opus', engine: 'claude' }, effectiveEngine: 'claude', effectiveModel: 'opus', configuredModel: 'fable', modelLadder: ['fable', 'opus'], fallbackEngine: null, deferredByQuota: 0, banner: null };
  await fs.writeFile(payloadPath, JSON.stringify(payload));
  const statePath = path.join(root, 'state', 'state.json');
  const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
  state.deferred = { a: { url: 'https://example.com/a', deferredCount: 1, lastDeferredAt: '2026-08-27T01:00:00Z' }, b: { url: 'https://example.com/b', deferredCount: 2, lastDeferredAt: '2026-08-27T01:00:00Z' } };
  await fs.writeFile(statePath, JSON.stringify(state));
  const hub = await startHub(root);
  try {
    const page = await hub.request('GET', '/status');
    assert.match(page.text, /<article class="card" id="quota-card"><h2>Quota<\/h2>/);
    assert.match(page.text, /<dt>Last Limit Event<\/dt><dd id="quota-last">Claude subscription claude-fable-5-1 weekly limit reached; expected to reset Aug 29, 2026, 9:00 AM · Aug 26, 2026, 8:02 PM · <span class="badge badge-warn" data-badge="quota-action">downgraded<\/span> <span class="muted">switched to opus<\/span> <span class="muted">\(nightly run\)<\/span><\/dd>/);
    assert.match(page.text, /<dt>Model in Effect<\/dt><dd id="quota-model">claude · claude-opus-5-5 <span class="badge badge-warn" data-badge="downgraded">Downgraded From claude-fable-5-1<\/span><\/dd>/, 'aliases stored by an older run are shown as registry ids');
    assert.match(page.text, /<dt>Deferred Postings<\/dt><dd id="quota-deferred">2 waiting for the next run<\/dd>/);
    assert.match(page.text, /<dt>Policy<\/dt><dd>Ladder claude-fable-5-1 → claude-opus-5-5 · Codex fallback on<\/dd>/);
    assert.doesNotMatch(page.text, /\bUTC\b/);
    assert.doesNotMatch(page.text, /<dt>Candidates vs Budget<\/dt>/, 'no history yet, no row');
    const withHistory = JSON.parse(await fs.readFile(statePath, 'utf8'));
    withHistory.budgetHistory = [{ date: '2026-08-25', inWindow: 130, limit: 120 }, { date: '2026-08-26', inWindow: 141, limit: 120 }, { date: '2026-08-27', inWindow: 150, limit: 120 }];
    await fs.writeFile(statePath, JSON.stringify(withHistory));
    const alertPayload = JSON.parse(await fs.readFile(payloadPath, 'utf8'));
    alertPayload.meta.budgetAlert = { nights: 3, message: 'Candidates inside the lookback window have exceeded the review budget for 3 nights in a row', history: withHistory.budgetHistory };
    alertPayload.meta.expiredBacklogCount = 4;
    await fs.writeFile(payloadPath, JSON.stringify(alertPayload));
    assert.match((await hub.request('GET', '/status')).text, /<dt>Candidates vs Budget<\/dt><dd id="quota-history"><span class="badge badge-warn" data-badge="budget-alert">Over Budget 3 Nights Running<\/span> <span class="muted">Raise Max Reviewed Per Run or tighten the prefilter\.<\/span><br><span class="mono">2026-08-25 130\/120 · 2026-08-26 141\/120 · 2026-08-27 150\/120<\/span> <span class="muted">\(in-window candidates \/ budget, last 3 nights; 4 backlog postings expired last run\)<\/span><\/dd>/);

    // A cover-letter refusal seen by this hub process outranks an older run event.
    hub.ctx.quotaLog.record({ kind: 'accountWeeklyLimit', at: '2026-08-27T13:00:00Z', action: 'refused', source: 'cover-letter', engine: 'claude', model: 'fable' });
    assert.match((await hub.request('GET', '/status')).text, /<dd id="quota-last">Claude subscription weekly account limit reached · Aug 27, 2026, 8:00 AM · <span class="badge badge-warn" data-badge="quota-action">refused<\/span> <span class="muted">\(cover-letter\)<\/span><\/dd>/);

    // The Scoring row's fallback chain is the model ladder, with an optional ChatGPT model at its end.
    const assign = fields => hub.form('/settings/assignments', { assignmentsPresent: '1', scoring_engine: 'claude', scoring_model: 'claude-fable-5-1', ...fields });
    const saved = await assign({ fallback_scoring: ['claude-sonnet-5-5', 'claude-opus-5-5', 'gpt-5.6-sol'] });
    assert.equal(saved.status, 303);
    assert.match(decodeURIComponent(saved.headers.location), /tab=models#assignments-form&notice=Task assignments saved|notice=Task assignments saved/);
    let config = await readConfig(root);
    assert.deepEqual(config.semanticMatching.quotaPolicy, { modelLadder: ['claude-fable-5-1', 'claude-sonnet-5-5', 'claude-opus-5-5'], fallbackEngine: 'codex' });
    assert.equal(config.semanticMatching.engine, 'claude');
    const scoringRow = /<tr data-stage="scoring">([\s\S]*?)<\/tr>/.exec((await hub.request('GET', '/settings')).text)[1];
    assert.deepEqual([...scoringRow.matchAll(/<li class="tag[^"]*" data-id="([^"]+)"/g)].map(match => match[1]), ['claude-sonnet-5-5', 'claude-opus-5-5', 'gpt-5.6-sol'], 'the chain shows as tags in order');
    assert.match(scoringRow, /<input type="hidden" name="fallback_scoring" value="claude-sonnet-5-5"><button type="button" class="tag-x" aria-label="Remove claude-sonnet-5-5">×<\/button>/);
    // Removing the ChatGPT tag switches the account-limit hand-off off; the ladder stays.
    await assign({ fallback_scoring: ['claude-opus-5-5'] });
    config = await readConfig(root);
    assert.deepEqual(config.semanticMatching.quotaPolicy, { modelLadder: ['claude-fable-5-1', 'claude-opus-5-5'], fallbackEngine: null });
    // Validation: registry models only, no repeats, ChatGPT only as the single last step; nothing written on failure.
    const errorOf = async fields => decodeURIComponent((await assign(fields)).headers.location);
    assert.match(await errorOf({ fallback_scoring: ['gpt-5.6-sol', 'claude-opus-5-5'] }), /Scoring: the ChatGPT model must be the last step of the chain/);
    assert.match(await errorOf({ fallback_scoring: ['gpt-5.6-sol', 'gpt-5.5'] }), /Scoring: only one ChatGPT model can end the chain/);
    assert.match(await errorOf({ fallback_scoring: ['claude-opus-5-5', 'claude-opus-5-5'] }), /Scoring: claude-opus-5-5 appears twice in the chain/);
    assert.match(await errorOf({ fallback_scoring: ['claude-opus-9'] }), /Scoring: claude-opus-9 is not in the model registry/);
    assert.match(await errorOf({ scoring_model: 'gpt-5.5' }), /Scoring: gpt-5\.5 is not a Claude model in the registry/);
    assert.deepEqual((await readConfig(root)).semanticMatching.quotaPolicy.modelLadder, ['claude-fable-5-1', 'claude-opus-5-5']);
    assert.match((await hub.request('GET', '/status')).text, /<dt>Policy<\/dt><dd>Ladder claude-fable-5-1 → claude-opus-5-5 · no engine fallback<\/dd>/);

    const reports = await hub.request('GET', '/reports');
    assert.match(reports.text, /\.cal-title\{font-weight:650\}/, 'the picker\'s month heading is bold');
    assert.doesNotMatch(reports.text, /\.datelist/, 'the date column styles are gone');
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('an expired login reported by the nightly run marks Claude as Session expired in the hub until Refresh', async () => {
  const root = await prepareProject();
  await useClaudeScoring(root);
  const payloadPath = path.join(root, 'state', 'report-payload-2026-08-27.json');
  const payload = JSON.parse(await fs.readFile(payloadPath, 'utf8'));
  payload.meta.authExpired = { at: '2026-08-27T01:00:00.000Z', notice: 'Failed to authenticate: OAuth session expired and could not be refreshed', deferred: 12, message: 'Claude is signed out. Run `claude auth login --claudeai` in Terminal, then try again.' };
  await fs.writeFile(payloadPath, JSON.stringify(payload));
  const hub = await startHub(root);
  try {
    const status = await hub.request('GET', '/status');
    assert.match(status.text, /data-banner="auth-expired">Claude signed out\. Run <code>claude auth login --claudeai<\/code> in Terminal, then Refresh\. Until then the nightly review goes to Codex when a ChatGPT model ends Scoring's fallback chain and Codex is signed in; otherwise the postings wait for the next run\. <span class="muted">Seen Aug 26, 2026, 8:00 PM \(nightly run\)\.<\/span>/);
    assert.match(status.text, /<b>Login<\/b><span class="bad" data-auth="expired">Claude signed out<\/span>/);
    assert.match((await hub.request('GET', '/settings')).text, /data-conn="expired">Signed out<\/span>/, 'the probe says connected, the run says the login failed: expired wins');
    assert.equal((await hub.form('/settings/connections/refresh', {})).status, 303);
    assert.doesNotMatch((await hub.request('GET', '/status')).text, /data-banner="auth-expired"/, 'a refresh after the run clears it');
    assert.doesNotMatch((await hub.request('GET', '/settings')).text, /data-conn="expired"/);
    assert.match((await hub.request('GET', '/settings')).text, /<form class="inline" method="post" action="\/settings\/connections\/refresh"><button class="btn secondary small" type="submit">Refresh<\/button><\/form>/);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('the sidebar and the Runs card tell a run in progress from a due, overdue, or quota-waiting slot', async () => {
  const plist = '<plist><dict><key>StartCalendarInterval</key><dict><key>Hour</key><integer>6</integer><key>Minute</key><integer>30</integer></dict></dict></plist>';
  // 1. The lock is held by a live process: "Running since", never due or overdue, on both pages.
  const running = await prepareProject();
  await fs.mkdir(path.join(running, 'Library', 'LaunchAgents'), { recursive: true });
  await fs.writeFile(path.join(running, 'Library', 'LaunchAgents', 'com.dailyjobmatchalert.daily.plist'), plist);
  const lockPath = path.join(running, 'state', '.lock');
  await fs.writeFile(lockPath, '9001\n');
  await fs.utimes(lockPath, new Date('2026-08-27T11:40:00Z'), new Date('2026-08-27T11:40:00Z'));
  const hubRunning = await startHub(running, { alivePids: [9001] });
  try {
    const reports = await hubRunning.request('GET', '/reports');
    assert.match(reports.text, /<b>Next Run<\/b><span id="next-run" data-running="1" data-since="2026-08-27T11:40:00\.000Z"><span class="ok">Running<\/span> since Aug 27, 6:40 AM · <span class="rel" id="running-elapsed">20m<\/span><\/span>(?:<b>Login<\/b><span class="muted" data-auth="not-used">Claude · Not Used<\/span>)?(?:<b>Models<\/b>(?:<span class="model[^"]*"[^>]*>[^<]*<\/span>)*)?<\/div>/);
    assert.doesNotMatch(/<div class="mini">[\s\S]*?<\/nav>/.exec(reports.text)[0], /due now|overdue/, 'no due or overdue wording in the sidebar while a run is in progress');
    const status = await hubRunning.request('GET', '/status');
    assert.match(status.text, /<dt>Next Run<\/dt><dd id="next-run-line"><span class="badge badge-good" data-badge="running">Running<\/span> since Aug 27, 2026, 6:40 AM · 20m so far <span class="muted">\(PID 9001\)<\/span><br><span class="muted">Next scheduled Aug 28, 2026, 6:30 AM<\/span><\/dd>/);
    assert.doesNotMatch(status.text, /data-badge="overdue"|data-badge="due-now"/);
  } finally {
    await hubRunning.close();
    await fs.rm(running, { recursive: true, force: true });
  }

  // 2. The 6:30 slot passed 20 minutes ago with no run and no lock: "due now".
  const due = await prepareProject();
  await fs.mkdir(path.join(due, 'Library', 'LaunchAgents'), { recursive: true });
  await fs.writeFile(path.join(due, 'Library', 'LaunchAgents', 'com.dailyjobmatchalert.daily.plist'), plist);
  const hubDue = await startHub(due, { now: '2026-08-27T11:50:00Z' });
  try {
    assert.match((await hubDue.request('GET', '/reports')).text, /<span id="next-run" class="one-line" data-at="2026-08-27T11:30:00\.000Z" data-overdue-suffix="" title="Aug 27, 6:30 AM · due now"><span class="clock">Aug 27, 6:30 AM<\/span><span class="rel-part"> · <span class="rel">due now<\/span><\/span><\/span>/);
    assert.match((await hubDue.request('GET', '/status')).text, /<dt>Next Run<\/dt><dd id="next-run-line">Aug 27, 2026, 6:30 AM <span class="badge badge-warn" data-badge="due-now">Due Now<\/span><br><span class="muted">Next scheduled Aug 28, 2026, 6:30 AM<\/span><\/dd>/);
  } finally {
    await hubDue.close();
    await fs.rm(due, { recursive: true, force: true });
  }

  // 3. Thirty minutes past the slot, and the newest quota event is a five-hour limit being waited out.
  const waiting = await prepareProject();
  await fs.mkdir(path.join(waiting, 'Library', 'LaunchAgents'), { recursive: true });
  await fs.writeFile(path.join(waiting, 'Library', 'LaunchAgents', 'com.dailyjobmatchalert.daily.plist'), plist);
  const payloadPath = path.join(waiting, 'state', 'report-payload-2026-08-27.json');
  const payload = JSON.parse(await fs.readFile(payloadPath, 'utf8'));
  payload.meta.quota = { events: [], lastEvent: { kind: 'fiveHourLimit', at: '2026-08-27T01:05:00Z', action: 'wait', resetsAt: '2026-08-27T12:30:00Z' }, effectiveEngine: 'claude', effectiveModel: 'fable', configuredModel: 'fable', modelLadder: ['fable', 'opus'], fallbackEngine: null, deferredByQuota: 0, banner: null };
  await fs.writeFile(payloadPath, JSON.stringify(payload));
  const hubWaiting = await startHub(waiting);
  try {
    assert.match((await hubWaiting.request('GET', '/reports')).text, /<span id="next-run" class="one-line" data-at="2026-08-27T11:30:00\.000Z" data-overdue-suffix=" \(waiting on quota\)" title="Aug 27, 6:30 AM · overdue \(waiting on quota\)"><span class="clock">Aug 27, 6:30 AM<\/span><span class="rel-part"> · <span class="rel overdue">overdue \(waiting on quota\)<\/span><\/span><\/span>/);
    assert.match((await hubWaiting.request('GET', '/status')).text, /<dt>Next Run<\/dt><dd id="next-run-line">Aug 27, 2026, 6:30 AM <span class="badge badge-bad" data-badge="overdue">Overdue \(Waiting on Quota\)<\/span><br><span class="muted">Next scheduled Aug 28, 2026, 6:30 AM<\/span><\/dd>/);
    // A later, different event ends the suffix.
    hubWaiting.ctx.quotaLog.record({ kind: 'accountWeeklyLimit', at: '2026-08-27T11:00:00Z', action: 'deferred' });
    assert.match((await hubWaiting.request('GET', '/status')).text, /data-badge="overdue">Overdue<\/span>/);
  } finally {
    await hubWaiting.close();
    await fs.rm(waiting, { recursive: true, force: true });
  }
});

test('/desktop serves the Desktop HTML and workbook read-only, and refuses anything but a valid date', async () => {
  const root = await prepareProject();
  const hub = await startHub(root);
  try {
    const html = await hub.request('GET', '/desktop/2026-08-27');
    assert.equal(html.status, 200);
    assert.match(html.headers['content-type'], /^text\/html/);
    assert.equal(html.headers['cache-control'], 'no-store');
    assert.equal(html.text, '<!doctype html><html><body><h1>Desktop copy</h1></body></html>');
    const xlsx = await hub.request('GET', '/desktop/2026-08-27/xlsx');
    assert.equal(xlsx.status, 200);
    assert.match(xlsx.headers['content-type'], /spreadsheetml/);
    assert.equal(xlsx.headers['content-disposition'], 'attachment; filename="Daily Job Match Alert - 2026-08-27.xlsx"');
    assert.equal(xlsx.text, 'PK\u0003\u0004fake-xlsx');
    const missing = await hub.request('GET', '/desktop/2026-08-26');
    assert.equal(missing.status, 404);
    assert.match(missing.text, /No Desktop report for 2026-08-26/);
    assert.equal((await hub.request('GET', '/desktop/2026-08-26/xlsx')).status, 404);
    for (const bad of ['/desktop/2026-8-27', '/desktop/20260827', '/desktop/../config.json', '/desktop/2026-08-27/../../config.json', '/desktop/2026-08-27/html']) {
      assert.equal((await hub.request('GET', bad)).status, 404, bad);
    }
    assert.equal((await hub.form('/desktop/2026-08-27', {})).status, 404, 'the route is read-only');
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});


test('Connections shows the resolved CLI path, a not-found message with the install command, and saves a path to config', async () => {
  const root = await prepareProject();
  const hub = await startHub(root, {
    connections: {
      claude: { installed: true, connected: true, detail: 'Claude · Max · claude.ai', hint: null, reason: null, path: '/Users/me/.local/bin/claude', source: 'extra', configured: null, searched: ['/usr/bin/claude', '/Users/me/.local/bin/claude'] },
      codex: { installed: false, connected: false, detail: null, hint: 'npm i -g @openai/codex', reason: 'Codex CLI was not found on this Mac', path: null, source: 'missing', configured: '/nowhere/codex', searched: ['/nowhere/codex', '/usr/bin/codex'] },
    },
  });
  try {
    const page = await hub.request('GET', '/settings');
    assert.match(page.text, /<dt>Claude<\/dt><dd><span class="badge badge-good" data-conn="connected">Connected<\/span> Claude · Max · claude\.ai<br><span class="muted mono" title="\/usr\/bin\/claude\n\/Users\/me\/\.local\/bin\/claude">\/Users\/me\/\.local\/bin\/claude<\/span> <form class="inline" method="post" action="\/settings\/cli-path"><input type="hidden" name="engine" value="claude"><input type="hidden" name="path" value="\/Users\/me\/\.local\/bin\/claude"><button class="btn secondary small" type="submit">Save This Path to Config<\/button><\/form><\/dd>/);
    assert.match(page.text, /<dt>Codex<\/dt><dd><span class="badge badge-muted" data-conn="missing">Not Found on This Mac<\/span> <span class="muted">Install with <code>npm i -g @openai\/codex<\/code>; config points at <code>\/nowhere\/codex<\/code><\/span><br><span class="muted" title="[^"]*">Searched PATH, ~\/\.local\/bin, \/opt\/homebrew\/bin, \/usr\/local\/bin, ~\/\.npm-global\/bin, and nvm\.<\/span><\/dd>/);
    assert.doesNotMatch(page.text, /Not installed/);

    const binary = path.join(root, 'claude-bin');
    await fs.writeFile(binary, '#!/bin/sh\n');
    const saved = await hub.form('/settings/cli-path', { engine: 'claude', path: binary });
    assert.equal(saved.status, 303);
    assert.match(decodeURIComponent(saved.headers.location), /Saved .*claude-bin as semanticMatching\.claudeCommand/);
    const config = await readConfig(root);
    assert.equal(config.semanticMatching.claudeCommand, binary);
    assert.deepEqual(Object.keys(config.semanticMatching), ['engine', 'model', 'acceptedMatchLevels', 'batchSize', 'claudeCommand']);
    await hub.request('GET', '/settings');
    assert.equal(hub.connectionCalls.length, 2, 'saving a path resets the connection cache');
    assert.match(decodeURIComponent((await hub.form('/settings/cli-path', { engine: 'claude', path: 'relative/claude' })).headers.location), /must be absolute/);
    assert.match(decodeURIComponent((await hub.form('/settings/cli-path', { engine: 'claude', path: path.join(root, 'missing') })).headers.location), /No executable found/);
    assert.match(decodeURIComponent((await hub.form('/settings/cli-path', { engine: 'gpt', path: binary })).headers.location), /Engine must be claude or codex/);
    assert.equal((await readConfig(root)).semanticMatching.claudeCommand, binary);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('time formatting renders in the configured zone in the "Sep 13, 2026, 8:00 PM" style', () => {
  const zone = 'America/Chicago';
  assert.equal(formatLocalDateTime('2026-09-14T01:00:00Z', zone), 'Sep 13, 2026, 8:00 PM');
  assert.equal(formatLocalDateTime('2026-01-14T01:00:00Z', zone), 'Jan 13, 2026, 7:00 PM', 'standard time');
  assert.equal(formatLocalDateTime('2026-09-14T01:00:00Z', 'Asia/Shanghai'), 'Sep 14, 2026, 9:00 AM');
  assert.equal(formatLocalDateTime('2026-09-14T01:00:00Z', 'Not/AZone'), 'Sep 13, 2026, 8:00 PM', 'an unknown zone falls back to Chicago');
  assert.equal(formatLocalShort('2026-09-13T01:00:00Z', zone), 'Sep 12, 8:00 PM');
  assert.equal(formatDateLabel('2026-09-13'), 'Sun, Sep 13');
  assert.equal(localDate(new Date('2026-09-13T03:30:00Z'), zone), '2026-09-12');
  assert.equal(formatLocalDateTime('', zone), '');
  assert.equal(formatLocalDateTime('garbage', zone), 'garbage');
});

test('the multipart parser keeps binary bodies intact and reads quoted filenames', () => {
  const boundary = 'xyz';
  const data = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x0d, 0x0a, 0x00, 0xff, 0x2d, 0x2d]);
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="trackId"\r\n\r\nllm\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a \\"b\\".pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const parsed = parseMultipart(body, `multipart/form-data; boundary=${boundary}`);
  assert.deepEqual(parsed.fields, { trackId: 'llm' });
  assert.equal(parsed.files.length, 1);
  assert.equal(parsed.files[0].filename, 'a "b".pdf');
  assert.ok(parsed.files[0].data.equals(data));
  assert.throws(() => parseMultipart(body, 'text/plain'), /boundary is missing/);
});


test('a plan change raises a Status banner with a Review Settings link, adds the login-refresh hint when the session also looks expired, and is announced once by the hub probe', async () => {
  const root = await prepareProject();
  await useClaudeScoring(root);
  const payloadPath = path.join(root, 'state', 'report-payload-2026-08-27.json');
  const payload = JSON.parse(await fs.readFile(payloadPath, 'utf8'));
  payload.meta.planChange = { engine: 'claude', from: 'max', to: 'pro', at: '2026-08-27T01:00:00.000Z', message: 'Claude plan changed: max → pro. Review the model ladder in Settings.' };
  await fs.writeFile(payloadPath, JSON.stringify(payload));
  await fs.writeFile(path.join(root, 'state', 'state.json'), JSON.stringify({ seen: {}, lastSuccessfulRun: '2026-08-27T01:00:00.000Z', observedPlans: { claude: { type: 'pro', at: '2026-08-27T01:00:00.000Z', previous: 'max', changedAt: '2026-08-27T01:00:00.000Z' } } }));
  const hub = await startHub(root, { connections: { claude: { installed: true, connected: true, detail: 'Claude · Pro · claude.ai', hint: null, reason: null, plan: 'pro' }, codex: { installed: false, connected: false } } });
  const notices = [];
  hub.ctx.notify = async text => { notices.push(text); return true; };
  try {
    const status = await hub.request('GET', '/status');
    assert.match(status.text, /<div class="flash notice" data-banner="plan-change">Claude plan changed: max → pro\. Review the model ladder in Settings\. <a href="\/settings">Review Settings<\/a><\/div>/);
    assert.doesNotMatch(status.text, /claude auth login --claudeai/, 'no refresh hint while the login is healthy');
    assert.deepEqual(notices, [], 'the nightly run already sent the notification; the hub does not repeat it');

    // The login also looks expired: the plan may not have changed at all, so the banner says how to refresh.
    hub.ctx.authState.expire({ notice: 'OAuth session expired', at: '2026-08-27T11:00:00Z', source: 'hub' });
    const expired = await hub.request('GET', '/status');
    assert.match(expired.text, /data-banner="plan-change">Claude plan changed: max → pro\. Review the model ladder in Settings\. <a href="\/settings">Review Settings<\/a> <span class="muted">If the plan did not actually change, run <code>claude auth login --claudeai<\/code> to refresh the login\.<\/span><\/div>/);
    hub.ctx.authState.clear();

    // Opening Settings counts as reviewing it.
    await hub.request('GET', '/settings');
    assert.doesNotMatch((await hub.request('GET', '/status')).text, /data-banner="plan-change"/);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }

  // The hub's own probe sees a plan the pipeline has not recorded yet: one notification per process, a banner until Settings is opened.
  const probeRoot = await prepareProject();
  await fs.writeFile(path.join(probeRoot, 'state', 'state.json'), JSON.stringify({ seen: {}, lastSuccessfulRun: '2026-08-27T01:00:00.000Z', observedPlans: { claude: { type: 'max', at: '2026-08-27T01:00:00.000Z' } } }));
  const probeHub = await startHub(probeRoot, { connections: { claude: { installed: true, connected: true, detail: 'Claude · Pro · claude.ai', hint: null, reason: null, plan: 'pro' }, codex: { installed: false, connected: false } } });
  const probeNotices = [];
  probeHub.ctx.notify = async text => { probeNotices.push(text); return true; };
  try {
    assert.match((await probeHub.request('GET', '/status')).text, /data-banner="plan-change">Claude plan changed: max → pro\. Review the model ladder in Settings\. <a href="\/settings">Review Settings<\/a>/);
    await probeHub.request('GET', '/status');
    assert.deepEqual(probeNotices, ['Claude plan changed: max → pro. Review the model ladder in Settings.'], 'announced once, not on every page view');
    await probeHub.request('GET', '/settings');
    assert.doesNotMatch((await probeHub.request('GET', '/status')).text, /data-banner="plan-change"/);
  } finally {
    await probeHub.close();
    await fs.rm(probeRoot, { recursive: true, force: true });
  }
});

test('the Quota card shows seven days of subscription usage by full model id, by purpose, and per night', async () => {
  const root = await prepareProject();
  const entry = (at, purpose, model, input, output, extra = {}) => ({ at, purpose, source: 'nightly', engine: model.startsWith('gpt') ? 'codex' : 'claude', effort: null, model, input, output, cacheRead: 0, cacheCreation: 0, reasoning: 0, ...extra });
  await fs.writeFile(path.join(root, 'state', 'usage.json'), JSON.stringify({ version: 1, entries: [
    entry('2026-08-27T01:10:00Z', 'review', 'claude-fable-5-1', 1000, 2000),
    entry('2026-08-27T01:12:00Z', 'supplemental', 'claude-fable-5-1', 100, 200),
    entry('2026-08-25T01:10:00Z', 'review', 'claude-haiku-5-5-20251001', 400, 20),
    entry('2026-08-26T15:00:00Z', 'letter', 'gpt-6-astra', 5000, 300, { effort: 'medium', source: 'hub' }),
    entry('2026-08-01T01:00:00Z', 'review', 'claude-opus-5', 9, 9),
  ] }));
  const hub = await startHub(root);
  try {
    const status = (await hub.request('GET', '/status')).text;
    const usage = /<dd id="quota-usage">([\s\S]*?)<\/dd>/.exec(status)[1];
    assert.match(usage, /^6\.5k in · 2\.5k out \(4 calls\)/, 'the 7-day total leaves the Aug 1 entry out');
    assert.match(usage, /<li data-usage-model="gpt-6-astra"><span class="mono">gpt-6-astra<\/span> <span class="muted">\(medium effort\)<\/span>: 5\.0k in · 300 out \(1 call\)<\/li>/);
    assert.match(usage, /<li data-usage-model="claude-fable-5-1"><span class="mono">claude-fable-5-1<\/span>: 1\.1k in · 2\.2k out \(2 calls\)<\/li>/);
    assert.match(usage, /<li data-usage-model="claude-haiku-5-5-20251001">/);
    assert.doesNotMatch(usage, /claude-opus-5|data-usage-model="fable"/);
    assert.match(usage, /<li data-usage-purpose="review">review: 1\.4k in · 2\.0k out \(2 calls\)<\/li><li data-usage-purpose="supplemental">supplemental: 100 in · 200 out \(1 call\)<\/li><li data-usage-purpose="letter">letter: 5\.0k in · 300 out \(1 call\)<\/li>/);
    assert.match(usage, /<span class="mono" id="quota-usage-nights">08-21 0 · 08-22 0 · 08-23 0 · 08-24 420 · 08-25 0 · 08-26 8\.6k · 08-27 0<\/span>/, 'nights are local days in America/Chicago');
    await fs.writeFile(path.join(root, 'state', 'usage.json'), JSON.stringify({ version: 1, entries: [] }));
    assert.match((await hub.request('GET', '/status')).text, /<dd id="quota-usage"><span class="muted">No subscription calls recorded in the last 7 days\.<\/span><\/dd>/);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Test sends one short prompt to one model through a fake engine, updates its status and resolved id, and is refused while a run or a letter is busy', async () => {
  const root = await prepareProject();
  const hub = await startHub(root);
  const calls = [];
  let reply = 'ok';
  hub.ctx.makeTestEngine = ({ engine, model }) => ({
    id: engine, label: engine, model,
    async generateText(prompt) {
      calls.push({ engine, model, prompt });
      if (reply === 'unknown') throw new Error(`codex exited 1: The '${model}' model is not supported when using Codex with a ChatGPT account.`);
      if (reply === 'weekly') throw new Error("claude exited 1: You've reached your Opus limit. Your Opus limit resets at 9am (America/Chicago).");
      return { output: 'OK', scoringModel: `${model}-20260901`, usage: { engine: engine === 'codex' ? 'codex' : 'claude', effort: null, models: [{ model: `${model}-20260901`, input: 12, output: 2, cacheRead: 0, cacheCreation: 0, reasoning: 0 }] } };
    },
  });
  const status = async id => new RegExp(`<tr data-model="${id.replace(/\./g, '\\.')}">([\\s\\S]*?)<\\/tr>`).exec((await hub.request('GET', '/settings')).text.split('<script>')[0])[1];
  try {
    const ok = await hub.form('/settings/models/test', { model: 'claude-haiku-5-5', confirm: '1' });
    assert.equal(ok.status, 303);
    assert.match(decodeURIComponent(ok.headers.location), /notice=claude-haiku-5-5 answered; the CLI reported claude-haiku-5-5-20260901/);
    assert.deepEqual(calls, [{ engine: 'claude', model: 'claude-haiku-5-5', prompt: 'Reply with OK' }], 'one fixed prompt, one model, the full id');
    const haiku = await status('claude-haiku-5-5');
    assert.match(haiku, /<td><span class="mono">claude-haiku-5-5-20260901<\/span><\/td>/, 'the current version is the id the CLI reported (a dated snapshot, not a new version)');
    assert.match(haiku, /data-model-state="available">Available/);
    assert.match(haiku, /<td class="nowrap" title="Aug 27, 2026, 7:00 AM">Aug 27, 7:00 AM<\/td>/, 'last used is the test time');
    const usage = JSON.parse(await fs.readFile(path.join(root, 'state', 'usage.json'), 'utf8'));
    assert.deepEqual(usage.entries.map(entry => [entry.purpose, entry.model, entry.source]), [['test', 'claude-haiku-5-5-20260901', 'hub']]);

    reply = 'unknown';
    const refused = await hub.form('/settings/models/test', { model: 'gpt-5.5', confirm: '1' });
    assert.match(decodeURIComponent(refused.headers.location), /error=gpt-5\.5: Generation failed \(the gpt-5\.5 model is not available/);
    assert.doesNotMatch(decodeURIComponent(refused.headers.location), /[{}]|is_error/);
    assert.match(await status('gpt-5.5'), /data-model-state="unknown_model">Unknown Model/);
    reply = 'weekly';
    await hub.form('/settings/models/test', { model: 'claude-opus-5-5', confirm: '1' });
    assert.match(await status('claude-opus-5-5'), /data-model-state="weekly_limit">Weekly Limit Until Aug 27, 2026, 9:00 AM/);

    // Guards: no confirmation, a name outside the registry, the run lock held, a letter generating.
    calls.length = 0;
    assert.match(decodeURIComponent((await hub.form('/settings/models/test', { model: 'claude-haiku-5-5' })).headers.location), /error=Confirm the test call first/);
    assert.match(decodeURIComponent((await hub.form('/settings/models/test', { model: 'claude-opus-9', confirm: '1' })).headers.location), /error=Pick a model from the registry/);
    await fs.writeFile(path.join(root, 'state', '.lock'), '9001\n');
    hub.alivePids.add(9001);
    const locked = await hub.form('/settings/models/test', { model: 'claude-haiku-5-5', confirm: '1' });
    assert.match(decodeURIComponent(locked.headers.location), /error=The nightly run holds the run lock \(PID 9001\); test the model after it finishes/);
    hub.alivePids.delete(9001);
    await fs.rm(path.join(root, 'state', '.lock'), { force: true });
    hub.ctx.letterJobs = { ...hub.ctx.letterJobs, busy: () => true };
    const busy = await hub.form('/settings/models/test', { model: 'claude-haiku-5-5', confirm: '1' });
    assert.match(decodeURIComponent(busy.headers.location), /error=A cover letter is generating; test the model after it finishes/);
    assert.deepEqual(calls, [], 'no refused request reached an engine');
    assert.equal((await hub.form('/settings/models/test', { model: 'claude-haiku-5-5', confirm: '1' }, { origin: 'http://evil.example' })).status, 403);
    const settings = (await hub.request('GET', '/settings')).text;
    assert.match(settings, /window\.confirm\('Send one short test prompt/, 'the page asks before sending');
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Subscriptions & Models shows each plan with source and detection time, 7-day tokens per model, the last limit with its reset, compact model tables, and the task assignments', async () => {
  const root = await prepareProject();
  await fs.writeFile(path.join(root, 'state', 'model-availability.json'), JSON.stringify({
    version: 2,
    models: { 'claude-fable-5-1': { model: 'claude-fable-5-1', plan: 'max', detectedAt: '2026-08-26T12:00:00.000Z', kind: 'not_on_plan' } },
    limits: { 'claude-opus-5-5': { model: 'claude-opus-5-5', at: '2026-08-27T01:02:00.000Z', resetsAt: '2026-08-29T14:00:00.000Z' } },
    seen: {
      'claude-haiku-5-5': { resolvedId: 'claude-haiku-5-5-20251001', lastUsedAt: '2026-08-26T20:00:00.000Z' },
      'claude-sonnet-5-5': { resolvedId: 'claude-sonnet-5-6', lastUsedAt: '2026-08-26T21:00:00.000Z' },
      'gpt-5.6-sol': { resolvedId: 'gpt-5.6-sol', lastUsedAt: '2026-08-26T22:00:00.000Z' },
    },
  }));
  await fs.writeFile(path.join(root, 'state', 'usage.json'), JSON.stringify({ version: 1, entries: [
    { at: '2026-08-27T01:10:00Z', purpose: 'review', source: 'nightly', engine: 'claude', effort: null, model: 'claude-opus-5-5', input: 2, output: 3849, cacheRead: 4208, cacheCreation: 18722, reasoning: 0 },
    { at: '2026-08-26T15:00:00Z', purpose: 'letter', source: 'hub', engine: 'codex', effort: 'medium', model: 'gpt-5.6-sol', input: 5000, output: 300, cacheRead: 0, cacheCreation: 0, reasoning: 0 },
  ] }));
  const payloadPath = path.join(root, 'state', 'report-payload-2026-08-27.json');
  const payload = JSON.parse(await fs.readFile(payloadPath, 'utf8'));
  payload.meta.quota = { events: [{ kind: 'modelWeeklyLimit', model: 'claude-opus-5-5', resetsAt: '2026-08-29T14:00:00.000Z', at: '2026-08-27T01:02:00Z', action: 'downgraded', detail: 'switched to claude-sonnet-5-5', engine: 'claude' }] };
  await fs.writeFile(payloadPath, JSON.stringify(payload));
  const config = JSON.parse(await fs.readFile(path.join(root, 'config.json'), 'utf8'));
  config.semanticMatching = { ...config.semanticMatching, engine: 'claude', models: { claude: 'fable' } };
  config.plans = { claude: { scheduledChange: { plan: 'pro', effectiveDate: '2026-09-01' } } };
  await fs.writeFile(path.join(root, 'config.json'), JSON.stringify(config, null, 2));
  const hub = await startHub(root, {
    connections: {
      claude: { installed: true, connected: true, detail: 'Claude · Max · claude.ai', hint: null, reason: null, plan: 'max', planSource: 'auth status', version: '2.1.292', path: '/Users/me/.local/bin/claude', source: 'extra' },
      codex: { installed: true, connected: true, detail: 'Codex · ChatGPT · plus', hint: null, reason: null, plan: 'plus', planSource: 'auth.json', version: '0.153.0', path: '/opt/homebrew/bin/codex', source: 'path' },
    },
  });
  try {
    assert.match((await hub.request('GET', '/reports')).text, /<b>Plan<\/b><span data-plan="claude">Claude Max → Pro Sep 1<\/span><br><span data-plan="chatgpt">ChatGPT Plus<\/span>(?:<b>Login<\/b><span class="muted" data-auth="not-used">Claude · Not Used<\/span>)?(?:<b>Models<\/b>(?:<span class="model[^"]*"[^>]*>[^<]*<\/span>)*)?<\/div>/);
    const page = (await hub.request('GET', '/settings')).text;
    const markup = page.split('<script>')[0];
    assert.match(markup, /<a href="\/settings\?tab=models" aria-current="page" class="active">Subscriptions &amp; Models<\/a>/, 'the default tab');
    // Subscriptions: plan, source and detection time, scheduled change, CLI, tokens per model, last limit.
    const claudeCard = /<article class="card sub-card" data-provider="anthropic">([\s\S]*?)<\/article>/.exec(markup)[1];
    assert.match(claudeCard, /<p class="plan-name" data-plan-name="claude">Max <span class="badge badge-muted" data-plan-source="auto">Auto<\/span><\/p>\s*<p class="plan-meta">Detected automatically from auth status · checked Aug 27, 2026, 7:00 AM<\/p>\s*<p class="plan-change" data-plan-pending="2026-09-01">Switches to Pro on Sep 1, 2026<\/p>/);
    assert.match(claudeCard, /<dt>CLI<\/dt><dd>Claude CLI 2\.1\.292<\/dd>/);
    assert.match(claudeCard, /<dd data-plan-usage="claude"><ul class="plain-list sub-usage"><li><span class="mono">claude-opus-5-5<\/span> 23k in · 3\.8k out<\/li><\/ul><\/dd>/);
    assert.match(claudeCard, /<dd data-last-limit="claude">Claude subscription claude-opus-5-5 weekly limit reached; expected to reset Aug 29, 2026, 9:00 AM <span class="muted">· Aug 26, 2026, 8:02 PM · downgraded<\/span><br><span class="muted">Expected to reset Aug 29, 2026, 9:00 AM<\/span><\/dd>/);
    const chatgptCard = /<article class="card sub-card" data-provider="openai">([\s\S]*?)<\/article>/.exec(markup)[1];
    assert.match(chatgptCard, /<p class="plan-name" data-plan-name="chatgpt">Plus <span class="badge badge-muted" data-plan-source="auto">Auto<\/span><\/p>\s*<p class="plan-meta">Detected automatically from auth\.json · checked/);
    assert.match(chatgptCard, /<dd data-plan-usage="codex">[\s\S]*?gpt-5\.6-sol<\/span> 5\.0k in · 300 out/);
    assert.match(chatgptCard, /<dd data-last-limit="codex"><span class="muted">None recorded<\/span><\/dd>/);
    // Models: current version (and a newer release), availability on this plan, last use, stages; unused models fold.
    const row = id => new RegExp(`<tr data-model="${id.replace(/\./g, '\\.')}">([\\s\\S]*?)<\\/tr>`).exec(markup)?.[1] || '';
    assert.match(row('claude-fable-5-1'), /<td><span class="mono">claude-fable-5-1<\/span><br><span class="alias">fable<\/span> · <form class="inline test-form"[\s\S]*?<\/form><\/td><td><span class="muted">—<\/span><\/td><td><span class="badge badge-bad" data-model-state="not_on_plan">Unavailable on Max<\/span><\/td><td class="nowrap" title=""><span class="muted">Never<\/span><\/td><td><span class="stage primary" title="Scoring">Scoring<\/span><\/td>/);
    assert.match(row('claude-opus-5-5'), /<span class="stage" title="Scoring \(fallback\)">Scoring<\/span> <span class="stage" title="Cover Letter Draft \(fallback\)">Letter Draft<\/span> <span class="stage" title="Cover Letter Editor \(fallback\)">Letter Editor<\/span>/, 'the ladder step and both letter fallbacks');
    assert.match(row('claude-opus-5-5'), /<span class="badge badge-warn" data-model-state="weekly_limit">Weekly Limit Until Aug 29, 2026, 9:00 AM<\/span>/);
    assert.match(row('claude-sonnet-5-5'), /<td><span class="mono">claude-sonnet-5-6<\/span><br><span class="new-version" data-new-version="claude-sonnet-5-6">New version: claude-sonnet-5-6<\/span><\/td>/);
    assert.match(row('claude-haiku-5-5'), /<td><span class="mono">claude-haiku-5-5-20251001<\/span><\/td><td><span class="badge badge-good" data-model-state="available">Available<\/span><\/td>/);
    assert.match(row('gpt-5.6-sol'), /<td><span class="mono">gpt-5\.6-sol<\/span><br><form class="inline test-form" method="post" action="\/settings\/models\/test" data-test-model="gpt-5\.6-sol">[\s\S]*?<button class="link-button" type="submit"[^>]*>Test<\/button><\/form><\/td>/, 'Test is an inline secondary action in the model cell');
    const openaiModels = /<article class="card model-card" data-provider="openai">([\s\S]*?)<\/article>/.exec(markup)[1];
    assert.match(openaiModels, /<details class="all-models"><summary>Show All Models \(3 More\)<\/summary>[\s\S]*?data-model="gpt-5\.6-terra"[\s\S]*?data-model="gpt-6-astra"[\s\S]*?<\/details>/);
    assert.equal((/<\/table><\/div><details/.exec(openaiModels) ? openaiModels.split('<details')[0] : '').includes('gpt-5.6-terra'), false, 'unused models are only in the folded list');
    assert.match(markup, /<form method="post" action="\/settings\/models\/recheck" class="inline"><button class="link-button" type="submit"[^>]*>Re-check Models<\/button><\/form>/);
    // Task assignments: inline engine, model, and effort; chains as tags; blocked steps greyed with the reason.
    const stage = name => new RegExp(`<tr data-stage="${name}"[^>]*>([\\s\\S]*?)<\\/tr>`).exec(markup)?.[1] || '';
    assert.match(stage('scoring'), /<select name="scoring_engine"[^>]*><option value="claude" selected>claude<\/option><option value="codex">codex<\/option><\/select>/);
    assert.match(stage('scoring'), /<option value="claude-fable-5-1" data-provider="anthropic" data-efforts="" selected>claude-fable-5-1 \(fable\)<\/option>/);
    assert.match(stage('scoring'), /<select name="scoring_effort"[^>]* disabled>/, 'effort applies to Codex only');
    assert.match(stage('scoring'), /<span class="tag head off"><span class="mono">claude-fable-5-1<\/span> <span class="why">· Unavailable on Max<\/span><\/span><span class="arrow" aria-hidden="true">→<\/span><ol class="chain-tags"><li class="tag off" data-id="claude-opus-5-5"><span class="mono">claude-opus-5-5<\/span> <span class="why">· Weekly Limit Until Aug 29, 2026, 9:00 AM<\/span><input type="hidden" name="fallback_scoring" value="claude-opus-5-5">[\s\S]*?<li class="tag" data-id="gpt-5\.6-sol">/, 'the ladder, then Codex for a weekly account limit (on by default)');
    assert.match(stage('supplemental'), /Follows Scoring \(claude · <span class="mono">claude-fable-5-1<\/span>\)/);
    assert.match(stage('letterDraft'), /<option value="codex" selected>codex<\/option>[\s\S]*?<option value="gpt-5\.6-sol" data-provider="openai" data-efforts="low medium high xhigh max ultra" selected>[\s\S]*?<select name="letterDraft_effort"[^>]*><option value="">CLI default<\/option><option value="low">low<\/option><option value="medium" selected>medium<\/option>/, 'the draft default: codex, gpt-5.6-sol, medium');
    assert.match(stage('letterDraft'), /<li class="tag off" data-id="claude-opus-5-5">/, 'falling back to the Claude ladder (opus)');
    assert.match(stage('letterEditor'), /<option value="high" selected>high<\/option>/, 'the editor default: high');
    assert.match(stage('letterEditor'), /<input type="checkbox" name="editorReview" checked> Run the Editor Pass/);
    assert.match(row('gpt-5.6-luna'), /<span class="stage primary" title="Prescreen">Prescreen<\/span>/, 'the lightest ChatGPT model is the prescreen default');
    assert.match(stage('prescreen'), /<option value="codex" selected>codex<\/option>[\s\S]*?<option value="gpt-5\.6-luna"[^>]* selected>[\s\S]*?<option value="low" selected>low<\/option>[\s\S]*?None: on failure the local order is kept/, 'the prescreen default: codex, the lightest model, low, no chain');
    assert.match(page, /@media \(max-width:1000px\)\{\.pair-grid\{grid-template-columns:1fr\}\}/, 'the pairs stack on narrow screens');
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Task assignments save each letter stage on its own, validate engine, model, effort, and chain, and keep the editor switch', async () => {
  const root = await prepareProject();
  const hub = await startHub(root);
  try {
    const page = (await hub.request('GET', '/settings')).text.split('<script>')[0];
    assert.match(page, /<tr data-stage="letterDraft"><th scope="row">Cover Letter Draft<\/th><td colspan="3"><span class="muted">Placeholder engine \(Scoring is local only\)<\/span>/, 'a local-only config keeps the placeholder until a letter stage is set');
    const save = fields => hub.form('/settings/assignments', { assignmentsPresent: '1', editorReviewPresent: '1', ...fields });
    const saved = await save({ letterDraft_engine: 'claude', letterDraft_model: 'claude-sonnet-5-5', fallback_letterDraft: ['gpt-5.6-terra'], letterEditor_engine: 'codex', letterEditor_model: 'gpt-5.6-terra', letterEditor_effort: 'xhigh' });
    assert.equal(saved.status, 303);
    let config = await readConfig(root);
    assert.deepEqual(config.models.assignments, {
      letterDraft: { engine: 'claude', model: 'claude-sonnet-5-5', effort: null, fallback: ['gpt-5.6-terra'] },
      letterEditor: { engine: 'codex', model: 'gpt-5.6-terra', effort: 'xhigh', fallback: [] },
    });
    assert.equal(config.coverLetter.editorReview, false, 'the unchecked editor switch turns the pass off');
    assert.equal(config.semanticMatching.engine, 'local_only', 'scoring is untouched when its row is not sent');
    const after = (await hub.request('GET', '/settings')).text.split('<script>')[0];
    assert.match(/<tr data-stage="letterEditor"[^>]*>([\s\S]*?)<\/tr>/.exec(after)[1], /<option value="xhigh" selected>xhigh<\/option>/);
    assert.match(after, /<tr data-stage="letterEditor" class="stage-off">/, 'an editor that is off is dimmed');
    const errorOf = async fields => decodeURIComponent((await save(fields)).headers.location);
    assert.match(await errorOf({ letterDraft_engine: 'claude', letterDraft_model: 'claude-sonnet-5-5', letterDraft_effort: 'high' }), /Cover Letter Draft: reasoning effort applies to Codex models only/);
    assert.match(await errorOf({ letterEditor_engine: 'codex', letterEditor_model: 'gpt-5.5', letterEditor_effort: 'ultra' }), /Cover Letter Editor: gpt-5\.5 accepts the efforts low, medium, high, xhigh/);
    assert.match(await errorOf({ letterDraft_engine: 'codex', letterDraft_model: 'claude-opus-5-5' }), /Cover Letter Draft: claude-opus-5-5 is not a ChatGPT model in the registry/);
    assert.match(await errorOf({ letterDraft_engine: 'claude', letterDraft_model: 'claude-opus-5-5', fallback_letterDraft: ['claude-opus-5-5'] }), /Cover Letter Draft: claude-opus-5-5 is already the stage's model/);
    assert.match(await errorOf({ letterDraft_engine: 'claude', letterDraft_model: 'claude-opus-5-5', fallback_letterDraft: ['gpt-5.5', 'gpt-5.5'] }), /appears twice in the fallback chain/);
    config = await readConfig(root);
    assert.equal(config.models.assignments.letterDraft.model, 'claude-sonnet-5-5', 'nothing is written on a validation error');
    assert.equal((await hub.form('/settings/assignments', { assignmentsPresent: '1' }, { origin: 'http://evil.example' })).status, 403);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('while the automatic pass writes letters, cards say so and manual letters wait; finished letters show their editor notes; Status and Settings cover the pass', async () => {
  const root = await prepareProject();
  const jobId = sha256('https://example.com/jobs/1').slice(0, 16);
  await fs.writeFile(path.join(root, 'state', '.letters.lock'), '777\n');
  await fs.writeFile(path.join(root, 'state', 'letters-auto.json'), JSON.stringify({
    date: '2026-08-27', startedAt: '2026-08-27T11:55:00Z', finishedAt: null, state: 'running', pid: 777,
    planned: [{ jobId, company: 'Acme', title: 'Data Analyst', bestScore: 82 }], current: jobId, generated: [], failed: [], skipped: { existing: 0, uncertain: 1, overLimit: 0 }, stopReason: null, usage: null,
  }));
  const hub = await startHub(root, { alivePids: [777] });
  try {
    const reports = (await hub.request('GET', '/reports/2026-08-27')).text;
    assert.match(reports.split('<script>')[0], /<button type="button" class="btn secondary" data-autoletter="1" data-job="[0-9a-f]{16}" disabled>Letter Generating…<\/button>/);
    assert.match(reports, /data-badge="letter-generating"[^>]*>Letter Generating…<\/span>/);
    assert.doesNotMatch(reports.split('<script>')[0], /data-oneclick/, 'no Generate button while the pass is on it');
    const blocked = await hub.form('/letters/oneclick', { date: '2026-08-27', job: jobId });
    assert.equal(blocked.status, 409);
    assert.match(JSON.parse(blocked.text).error, /^Automatic cover letters are being written \(0 of 1\)/);
    const status = (await hub.request('GET', '/status')).text;
    assert.match(status, /<article class="card" id="auto-letters-card"><h2>Automatic Cover Letters<\/h2>[\s\S]*?<span class="badge badge-good" data-badge="letters-running">Running<\/span> 0 of 1 done/);
    assert.match(status, /<dd id="auto-letters-counts">0 generated · 0 failed <span class="muted">\(skipped: 1 with an uncertain company\)<\/span><\/dd>/);
    // Test is refused while the letters lock is held.
    hub.ctx.makeTestEngine = () => { throw new Error('must not be built'); };
    assert.match(decodeURIComponent((await hub.form('/settings/models/test', { model: 'claude-haiku-5-5', confirm: '1' })).headers.location), /error=Automatic cover letters hold the letters lock \(PID 777\)/);

    // The pass finished: the letter is on the card with its editor notes, highlighted for an unverified detail.
    hub.alivePids.delete(777);
    await fs.rm(path.join(root, 'state', '.letters.lock'));
    await fs.writeFile(path.join(root, 'state', 'letters-auto.json'), JSON.stringify({
      date: '2026-08-27', startedAt: '2026-08-27T11:55:00Z', finishedAt: '2026-08-27T11:58:00Z', state: 'done', pid: 777,
      planned: [{ jobId, company: 'Acme' }], current: null, generated: [{ jobId, company: 'Acme', engine: 'codex', model: 'gpt-5.6-sol', effort: 'medium', editorNotes: 2 }], failed: [], skipped: { existing: 0, uncertain: 0, overLimit: 0 }, stopReason: null,
      usage: { byModel: {}, byPurpose: {}, total: { calls: 2, input: 900, output: 300, cacheRead: 0, cacheCreation: 0, reasoning: 0 } },
    }));
    await hub.ctx.letterStore.saveLetter({ date: '2026-08-27', company: 'Acme', markdown: '# Letter', meta: { jobId, company: 'Acme', source: 'auto', engine: 'codex', model: 'gpt-5.6-sol', effort: 'medium', editorNotes: ['unverified detail: the 40% figure', 'Tighten the close'], paragraphs: ['x'] } });
    const after = (await hub.request('GET', '/reports/2026-08-27')).text;
    assert.match(after, /<p class="job-meta">[^\n]*?<a class="badge badge-warn job-check" data-badge="letter-check" href="\/letters\/2026-08-27\/[A-Za-z0-9]+" title="unverified detail: the 40% figure">Check 1 Detail<\/a><\/p>/, 'only the needs-review note counts, as a link at the end of the posting line; the wording fix stays in the letter footer');
    assert.doesNotMatch(after.split('<script>')[0], /Letter ready|data-badge="letter-notes"/);
    assert.match(after.split('<script>')[0], />Open CoverLetter<\/a>/);
    const done = (await hub.request('GET', '/status')).text;
    assert.match(done, /data-badge="letters-done">Done<\/span>/);
    assert.match(done, /<dd id="auto-letters-counts">1 generated · 0 failed<\/dd>[\s\S]*?<dt>Engines<\/dt><dd>codex · gpt-5\.6-sol \(medium\)<\/dd>[\s\S]*?<dt>Usage<\/dt><dd>900 in · 300 out \(2 calls\)<\/dd>/);

    // Settings → Cover Letters exposes the switch and the per-run limit.
    const settings = (await hub.request('GET', '/settings?tab=letters')).text;
    assert.match(settings, /<article class="card" id="auto-letters"><h2>Automatic Letters<\/h2>[\s\S]*?<input type="checkbox" name="autoGenerate" checked> Write Cover Letters for New High Matches After Each Run[\s\S]*?0 = no limit[\s\S]*?name="maxPerRun"[^>]*value="0"/);
    const saved = await hub.form('/settings/letters-auto', { maxPerRun: '3' });
    assert.equal(saved.status, 303);
    assert.deepEqual((await readConfig(root)).coverLetter.autoGenerate, { enabled: false, maxPerRun: 3 });
    assert.match(decodeURIComponent((await hub.form('/settings/letters-auto', { autoGenerate: 'on', maxPerRun: '999' })).headers.location), /error=Letters per run must be a whole number from 0 \(no limit\) to 500/);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Settings > Pipeline has "Include carried-over postings" (default on); only the Pipeline form changes it', async () => {
  const root = await prepareProject();
  const hub = await startHub(root);
  try {
    const page = await hub.request('GET', '/settings?tab=pipeline');
    assert.match(page.text, /<legend>Matching<\/legend>[\s\S]*?<input type="checkbox" name="includeCarriedOver" checked> Include Carried-Over Postings<\/label>[\s\S]*?<\/fieldset>/, 'on when config says nothing');
    const off = await hub.form('/settings', { pipelinePresent: '1', minimumMatchScore: '70', acceptedMatchLevels: 'high', hubPort: '4747' });
    assert.equal(off.status, 303);
    assert.equal((await readConfig(root)).semanticMatching.includeCarriedOver, false, 'an unchecked box on the Pipeline form turns it off');
    assert.match((await hub.request('GET', '/settings?tab=pipeline')).text, /<input type="checkbox" name="includeCarriedOver"> Include Carried-Over Postings/);
    const other = await hub.form('/settings', { minimumMatchScore: '70', acceptedMatchLevels: 'high', hubPort: '4747' });
    assert.equal(other.status, 303);
    assert.equal((await readConfig(root)).semanticMatching.includeCarriedOver, false, 'a form without the Pipeline marker leaves it alone');
    await hub.form('/settings', { pipelinePresent: '1', includeCarriedOver: 'on', minimumMatchScore: '70', acceptedMatchLevels: 'high', hubPort: '4747' });
    assert.equal((await readConfig(root)).semanticMatching.includeCarriedOver, true);
    assert.equal(validateSettings({ minimumMatchScore: '70', acceptedMatchLevels: 'high', hubPort: '4747' }).includeCarriedOver, null);
    // The Strict 24-Hour Window switch is gone (2026-11-15); a value left in config.json is ignored and kept as it is.
    assert.doesNotMatch(page.text, /strict24HourWindow|Strict 24-Hour Window/);
    assert.match(page.text, /appear under "From Yesterday"/);
    const config = await readConfig(root);
    config.semanticMatching.strict24HourWindow = false;
    await fs.writeFile(path.join(root, 'config.json'), JSON.stringify(config));
    await hub.form('/settings', { pipelinePresent: '1', includeCarriedOver: 'on', strict24HourWindow: 'on', minimumMatchScore: '70', acceptedMatchLevels: 'high', hubPort: '4747' });
    assert.equal((await readConfig(root)).semanticMatching.strict24HourWindow, false, 'the form no longer writes it');
    assert.equal(validateSettings({ pipelinePresent: '1', strict24HourWindow: 'on', minimumMatchScore: '70', acceptedMatchLevels: 'high', hubPort: '4747' }).strict24HourWindow, undefined);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Settings > Pipeline has "Auto catch-up after network outage" (default on); Status shows an incomplete run and the next check', async () => {
  const root = await prepareProject();
  const state = JSON.parse(await fs.readFile(path.join(root, 'state', 'state.json'), 'utf8'));
  state.incompleteRun = { date: '2026-08-26', reason: 'network_outage', detail: "This Mac's network dropped while the job boards were being polled, so ATS sources are missing from this run.", at: '2026-08-27T01:06:00.000Z', firstAt: '2026-08-27T01:06:00.000Z', trigger: 'scheduled' };
  await fs.writeFile(path.join(root, 'state', 'state.json'), JSON.stringify(state));
  const hub = await startHub(root);
  try {
    const page = await hub.request('GET', '/settings?tab=pipeline');
    assert.match(page.text, /<input type="checkbox" name="autoCatchUp" checked> Auto Catch-Up After Network Outage<\/label>/, 'on when config says nothing');
    hub.ctx.autoCatchUp.start();
    const status = await hub.request('GET', '/status');
    const line = status.text.match(/<dd id="catch-up-line">([\s\S]*?)<\/dd>/)[1];
    assert.match(line, /data-badge="incomplete">Incomplete<\/span> The run of 2026-08-26 was cut short at Aug 26, 2026, 8:06 PM: This Mac&#39;s network dropped/);
    assert.match(line, /Auto catch-up: 0 of 2 used · next check Aug 27, 2026, 7:10 AM/);
    hub.ctx.autoCatchUp.stop();

    await hub.form('/settings', { pipelinePresent: '1', includeCarriedOver: 'on', minimumMatchScore: '70', acceptedMatchLevels: 'high', hubPort: '4747' });
    assert.deepEqual((await readConfig(root)).autoCatchUp, { enabled: false }, 'an unchecked box on the Pipeline form turns it off');
    assert.match((await hub.request('GET', '/settings?tab=pipeline')).text, /<input type="checkbox" name="autoCatchUp"> Auto Catch-Up After Network Outage/);
    assert.match((await hub.request('GET', '/status')).text, /Auto catch-up after network outage is off/);
    await hub.form('/settings', { minimumMatchScore: '70', acceptedMatchLevels: 'high', hubPort: '4747' });
    assert.deepEqual((await readConfig(root)).autoCatchUp, { enabled: false }, 'a form without the Pipeline marker leaves it alone');
    await hub.form('/settings', { pipelinePresent: '1', autoCatchUp: 'on', includeCarriedOver: 'on', minimumMatchScore: '70', acceptedMatchLevels: 'high', hubPort: '4747' });
    assert.deepEqual((await readConfig(root)).autoCatchUp, { enabled: true });
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Settings > Pipeline edits the title families and target role families as tag lists; saving writes config.preferences', async () => {
  const root = await prepareProject();
  const hub = await startHub(root);
  const base = { pipelinePresent: '1', roleScopePresent: '1', includeCarriedOver: 'on', autoCatchUp: 'on', minimumMatchScore: '70', acceptedMatchLevels: 'high', hubPort: '4747' };
  try {
    const page = (await hub.request('GET', '/settings?tab=pipeline')).text;
    const editor = page.match(/<div class="field tag-edit" data-name="titleFamilies" id="titleFamilies-editor">([\s\S]*?)<\/div>/)[1];
    assert.match(editor, /<li class="tag" data-tag="consulting"><span>consulting<\/span><input type="hidden" name="titleFamilies" value="consulting"><button type="button" class="tag-x" aria-label="Remove consulting">×<\/button><\/li>/, 'the defaults when config has no list');
    assert.match(editor, /<input type="text" name="titleFamiliesAdd"/);
    assert.match(page, /data-name="targetRoleFamilies"[\s\S]*?data-tag="AI\/ML"[\s\S]*?data-tag="consulting\/strategy"/);
    assert.match(editor, /data-tag="rotational program"[\s\S]*data-tag="leadership program"[\s\S]*data-tag="associate program"/, 'the entry programs are editable tags too');
    assert.match(page, /<input type="hidden" name="roleScopePresent" value="1">/);

    // Remove "quant", keep the rest, add two through the box (Enter-less text is split on commas).
    const kept = ['data', 'analyst', 'consulting', 'strategy'];
    await hub.form('/settings', { ...base, titleFamilies: [...kept, 'Data'], titleFamiliesAdd: 'operations research, Strategy', targetRoleFamilies: ['data', 'product management'], targetRoleFamiliesAdd: '' });
    let config = await readConfig(root);
    assert.deepEqual(config.preferences.titleFamilies, ['data', 'analyst', 'consulting', 'strategy', 'operations research'], 'trimmed and deduplicated ignoring case');
    assert.deepEqual(config.preferences.targetRoleFamilies, ['data', 'product management']);
    const saved = (await hub.request('GET', '/settings?tab=pipeline')).text;
    assert.match(saved, /data-tag="operations research"/);
    assert.doesNotMatch(saved.match(/data-name="titleFamilies"[\s\S]*?<\/ul>/)[0], /data-tag="quant"/);

    // Errors leave the config alone.
    const empty = await hub.form('/settings', { ...base, titleFamilies: [], targetRoleFamilies: ['data'] });
    assert.equal(empty.status, 303);
    assert.match(decodeURIComponent(empty.headers.location), /Title families needs at least one entry/);
    const lone = await hub.form('/settings', { ...base, titleFamilies: ['data', 'Associate'], targetRoleFamilies: ['data'] });
    assert.match(decodeURIComponent(lone.headers.location), /"Associate" is not a title family on its own/);
    config = await readConfig(root);
    assert.deepEqual(config.preferences.titleFamilies, ['data', 'analyst', 'consulting', 'strategy', 'operations research']);

    // A form without the role-scope marker (an older Pipeline form) leaves both lists alone.
    await hub.form('/settings', { pipelinePresent: '1', includeCarriedOver: 'on', minimumMatchScore: '70', acceptedMatchLevels: 'high', hubPort: '4747' });
    config = await readConfig(root);
    assert.deepEqual(config.preferences.targetRoleFamilies, ['data', 'product management']);
    assert.deepEqual(config.preferences.titleFamilies, ['data', 'analyst', 'consulting', 'strategy', 'operations research']);
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Settings > Pipeline edits the excluded title words; an unchanged default is not written to a config without the key', async () => {
  const root = await prepareProject();
  const hub = await startHub(root);
  const base = { pipelinePresent: '1', roleScopePresent: '1', excludeTermsPresent: '1', includeCarriedOver: 'on', autoCatchUp: 'on', minimumMatchScore: '70', acceptedMatchLevels: 'high', hubPort: '4747', titleFamilies: ['data'], targetRoleFamilies: ['data'] };
  try {
    const original = await readConfig(root);
    delete original.preferences.excludeTitleTerms;
    await fs.writeFile(path.join(root, 'config.json'), JSON.stringify(original, null, 2));
    const page = (await hub.request('GET', '/settings?tab=pipeline')).text;
    assert.match(page, /data-name="excludeTitleTerms"[\s\S]*?data-tag="senior"[\s\S]*?data-tag="director"/, 'the default list is shown');
    await hub.form('/settings', { ...base, excludeTitleTerms: ['senior', 'staff', 'principal', 'lead', 'manager', 'director'] });
    assert.equal('excludeTitleTerms' in (await readConfig(root)).preferences, false, 'saving the shown default leaves the key out');
    await hub.form('/settings', { ...base, excludeTitleTerms: ['senior', 'staff'], excludeTitleTermsAdd: 'intern' });
    assert.deepEqual((await readConfig(root)).preferences.excludeTitleTerms, ['senior', 'staff', 'intern']);
    await hub.form('/settings', { ...base });
    assert.deepEqual((await readConfig(root)).preferences.excludeTitleTerms, [], 'an empty list is allowed');
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('validateSettings reads the tag lists only with the role-scope marker', () => {
  const base = { minimumMatchScore: '60', acceptedMatchLevels: 'high', hubPort: '4747' };
  assert.equal(validateSettings(base).titleFamilies, null);
  const parsed = validateSettings({ ...base, roleScopePresent: '1', titleFamilies: 'data', titleFamiliesAdd: ' business  analyst ,', targetRoleFamilies: ['software'] });
  assert.deepEqual(parsed.titleFamilies, ['data', 'business analyst']);
  assert.deepEqual(parsed.targetRoleFamilies, ['software']);
  assert.throws(() => validateSettings({ ...base, roleScopePresent: '1', titleFamilies: 'data' }), /Target role families needs at least one entry/);
});
