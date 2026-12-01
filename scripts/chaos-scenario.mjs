// One chaos scenario: build an isolated config under <workRoot>/<scenario>, run src/index.mjs
// against it, and assert that the Desktop-equivalent output folder still holds a usable report.
//
//   node scripts/chaos-scenario.mjs <baseline|offline|llm-down|bad-input|xlsx-recovery|ats-500|network-drop|review-cap|fable-weekly-limit|account-limit|signed-out|backlog-priority|state-corrupt|people-search-down> <workRoot>
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import ExcelJS from 'exceljs';
import { canonicalUrl, sha256 } from '../src/utils.mjs';

const execFileAsync = promisify(execFile);
const projectDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixturesDirectory = path.join(projectDirectory, 'tests', 'fixtures');
const [scenarioName, workRootArgument] = process.argv.slice(2);

// Fixed clock: 07:00 America/Chicago, so the application date equals the run date and the
// fixture emails dated 2026-08-27 morning fall inside the 24-hour lookback.
const NOW = '2026-08-27T12:00:00Z';
// Port 9 (discard) has no listener on developer machines or CI runners, so every request is
// refused immediately without changing any system network setting.
const DEAD_ORIGIN = 'http://127.0.0.1:9';
// Resume tracks used by every scenario; the xlsx grows one "<label> Score" column per enabled track.
const TRACKS = [
  { id: 'data', label: 'Data', file: 'data-resume.md' },
  { id: 'ai', label: 'AI', file: 'ai-resume.md' },
  { id: 'agent', label: 'AI Agent', file: 'agent-resume.md' },
];
const EXPECTED_HEADERS = [
  'Company', 'Title', 'Location', 'Role Type', 'Posted At', 'Freshness',
  ...TRACKS.map(track => `${track.label} Score`),
  'Recommended Resume', 'Gaps / Verify', 'Posting Link',
];
const LINK_COLUMN = EXPECTED_HEADERS.indexOf('Posting Link') + 1;

if (!scenarioName || !workRootArgument) {
  console.error('Usage: node scripts/chaos-scenario.mjs <scenario> <workRoot>');
  process.exit(2);
}
const workRoot = path.resolve(workRootArgument);

function baseConfig(directory) {
  return {
    lookbackHours: 24,
    timeZone: 'America/Chicago',
    minimumMatchScore: 20,
    requireFullDescription: true,
    minimumDescriptionCharacters: 200,
    semanticMatching: { engine: 'local_only' },
    // The prescreen defaults to the Codex CLI, which is signed in on this machine; chaos never reaches it.
    prescreen: { enabled: false },
    reports: { xlsx: { enabled: true, required: false } },
    outputDirectory: path.join(directory, 'output'),
    // Backups (the seen-state migration, src/index.mjs) stay inside the scenario's own directory.
    backup: { directory: path.join(directory, 'backups') },
    resumes: {
      autoRefresh: false,
      tracks: TRACKS.map(track => ({ id: track.id, label: track.label, profile: path.join(directory, track.file), enabled: true })),
    },
    preferences: {
      roleTypes: ['internship', 'new_grad', 'entry_level'],
      locations: ['Remote'],
      remoteOkay: true,
      maxYearsExperience: 3,
      needsSponsorship: null,
      graduationDate: '2027-05',
      excludeTitleTerms: ['senior', 'staff', 'principal', 'manager', 'director', 'lead'],
    },
    sources: {
      githubLists: { enabled: false }, hackerNewsHiring: { enabled: false }, remoteOk: { enabled: false }, 
      simplifyInternships: { enabled: false },
      simplifyNewGrad: { enabled: false },
      emailFiles: { enabled: true, directory: path.join(directory, 'intake') },
      himalaya: { enabled: false },
      careerOps: { enabled: false },
      atsBoards: { enabled: true, boards: [] },
    },
    network: { fetchDescriptions: false, concurrency: 2, timeoutMs: 2000 },
  };
}

async function prepareDirectory(name) {
  const directory = path.join(workRoot, name);
  await fs.rm(directory, { recursive: true, force: true });
  await fs.mkdir(path.join(directory, 'intake'), { recursive: true });
  await fs.mkdir(path.join(directory, 'output'), { recursive: true });
  for (const track of TRACKS) await fs.copyFile(path.join(fixturesDirectory, track.file), path.join(directory, track.file));
  return directory;
}

async function addFixtureEmail(directory, name, transform = text => text) {
  const source = await fs.readFile(path.join(fixturesDirectory, name), 'utf8');
  await fs.writeFile(path.join(directory, 'intake', name), transform(source));
}

function malformedEmail() {
  const nestedHtml = '<html><body><div><table><tr><td><html><body><p>nested</p></body></html></td></tr></table></div></body></html>';
  const longLine = 'A'.repeat(300_000);
  // Valid-looking base64 alphabet, but cut mid-quantum so the declared encoding cannot be honored.
  const truncatedBase64 = Buffer.from(`${nestedHtml}${longLine}https://example.com/jobs/hidden`).toString('base64').slice(0, -3);
  return [
    'From: alerts@joinhandshake.com',
    'Date: Thu, 27 Aug 2026 08:00:00 -0500',
    'Subject: Corrupted alert',
    'Content-Type: text/html',
    'Content-Transfer-Encoding: base64',
    '',
    truncatedBase64,
    '',
  ].join('\n');
}

async function writeConfig(directory, config) {
  assert.ok(config.outputDirectory.startsWith(workRoot), 'chaos config must only write inside the temporary work root');
  const configPath = path.join(directory, 'config.json');
  await fs.writeFile(configPath, JSON.stringify(config, null, 2));
  return configPath;
}

async function runPipeline(configPath, now = NOW, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  for (const key of Object.keys(env)) {
    if (/^(?:ANTHROPIC_|AWS_)/.test(key) || ['OPENAI_API_KEY', 'CLAUDE_API_KEY', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'GOOGLE_APPLICATION_CREDENTIALS', 'CLOUD_ML_REGION'].includes(key)) delete env[key];
  }
  let stdout = '';
  let stderr = '';
  let exitCode = 0;
  try {
    ({ stdout, stderr } = await execFileAsync(process.execPath, [path.join(projectDirectory, 'src', 'index.mjs'), '--config', configPath, '--now', now], {
      cwd: projectDirectory,
      env,
      timeout: 5 * 60 * 1000,
      maxBuffer: 32 * 1024 * 1024,
    }));
  } catch (error) {
    stdout = error.stdout || '';
    stderr = error.stderr || '';
    exitCode = typeof error.code === 'number' ? error.code : 1;
  }
  const jsonStart = stdout.indexOf('{');
  assert.ok(jsonStart >= 0, `pipeline printed no JSON summary (exit ${exitCode}). stderr: ${stderr.slice(-1500)}`);
  const summary = JSON.parse(stdout.slice(jsonStart));
  return { summary, exitCode, stderr };
}

async function exists(filePath) {
  try {
    await fs.stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function assertDesktopArtifacts(config, run) {
  const { summary, exitCode } = run;
  const runDirectory = path.join(config.outputDirectory, summary.meta.date);
  assert.ok(await exists(runDirectory), `missing application-date folder ${runDirectory}`);
  const htmlPath = path.join(runDirectory, `Daily Job Match Alert - ${summary.meta.date}.html`);
  const xlsxPath = path.join(runDirectory, `Daily Job Match Alert - ${summary.meta.date}.xlsx`);
  const markerPath = path.join(runDirectory, 'XLSX-FAILED.txt');
  assert.ok(await exists(htmlPath), `missing HTML report ${htmlPath}`);
  const html = await fs.readFile(htmlPath, 'utf8');
  assert.ok(html.length > 500 && /<\/html>/.test(html), 'HTML report is empty or truncated');
  const warnings = summary.meta.warnings || [];
  if (await exists(xlsxPath)) {
    assert.equal(exitCode, 0, `xlsx exists but the pipeline exited ${exitCode}`);
  } else {
    const disclosed = (await exists(markerPath)) || warnings.some(warning => /xlsx/i.test(`${warning.source} ${warning.message}`));
    assert.ok(disclosed, 'xlsx is missing without XLSX-FAILED.txt or an XLSX warning');
  }
  assert.ok(await exists(path.join(path.dirname(config.outputDirectory), 'state', 'state.json')), 'state.json was not written inside the temporary root');
  return { html, xlsxPath: (await exists(xlsxPath)) ? xlsxPath : null, warnings };
}

async function readWarningsFile(config, run) {
  const file = path.join(config.outputDirectory, run.summary.meta.date, 'warnings.txt');
  return (await exists(file)) ? fs.readFile(file, 'utf8') : null;
}

async function readMatches(xlsxPath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(xlsxPath);
  const sheet = workbook.getWorksheet('Matches');
  const headers = [];
  sheet.getRow(1).eachCell(cell => headers.push(String(cell.value)));
  return { sheet, headers };
}

// Seen entries are keyed by sha256 of the canonical URL and no longer repeat the URL (src/state.mjs SEEN_FORMAT).
function isSeen(state, url) {
  const canonical = canonicalUrl(url);
  return Boolean(canonical && state.seen?.[sha256(canonical)]);
}

function warningLines(warnings) {
  return warnings.map(warning => `[${warning.stage} / ${warning.source}] ${warning.message}`);
}

const scenarios = {
  async baseline() {
    const directory = await prepareDirectory('baseline');
    await addFixtureEmail(directory, 'demo-new-grad-alert.eml');
    await addFixtureEmail(directory, 'sample.eml');
    const config = baseConfig(directory);
    const run = await runPipeline(await writeConfig(directory, config));
    const artifacts = await assertDesktopArtifacts(config, run);
    assert.equal(run.exitCode, 0, `baseline exited ${run.exitCode}`);
    assert.deepEqual(artifacts.warnings, [], `baseline produced warnings: ${warningLines(artifacts.warnings).join(' | ')}`);
    assert.equal(await readWarningsFile(config, run), null, 'a warning-free run must not write warnings.txt');
    assert.match(artifacts.html, /<span class="bar-date">August 27, 2026<\/span><span class="sep">·<\/span><span class="count" id="count">\d+ Jobs?<\/span>/);
    assert.match(artifacts.html, /<dt>(?:Generated|Updates Today)<\/dt><dd>[^<]*7:00 AM<\/dd>/, 'the run time is in Run Details');
    assert.ok(run.summary.meta.matchCount >= 1, 'baseline produced no matches');
    assert.ok(artifacts.xlsxPath, 'baseline did not write the xlsx');
    const { sheet, headers } = await readMatches(artifacts.xlsxPath);
    assert.deepEqual(headers, EXPECTED_HEADERS);
    assert.equal(sheet.actualRowCount, run.summary.meta.matchCount + 1);
    assert.ok(sheet.getCell(2, LINK_COLUMN).value?.hyperlink, 'posting link is not a hyperlink cell');
    assert.equal(run.summary.meta.scoringModel, 'local_only');
    assert.deepEqual(run.summary.meta.resumeTracks, TRACKS.map(track => ({ id: track.id, label: track.label })));
    return `${run.summary.meta.matchCount} match(es), ${EXPECTED_HEADERS.length}-column xlsx (${TRACKS.length} tracks), no warnings`;
  },

  async offline() {
    const directory = await prepareDirectory('offline');
    await addFixtureEmail(directory, 'demo-new-grad-alert.eml', text => text.replace('https://www.example.com', DEAD_ORIGIN));
    const config = baseConfig(directory);
    config.sources.simplifyInternships = { enabled: true, url: `${DEAD_ORIGIN}/internships.md` };
    config.sources.simplifyNewGrad = { enabled: true, url: `${DEAD_ORIGIN}/new-grad.md` };
    config.network = { fetchDescriptions: true, concurrency: 2, timeoutMs: 2000 };
    const run = await runPipeline(await writeConfig(directory, config));
    const artifacts = await assertDesktopArtifacts(config, run);
    assert.equal(run.exitCode, 0, `offline run exited ${run.exitCode}`);
    const failedSources = artifacts.warnings.filter(warning => warning.stage === 'collector').map(warning => warning.source);
    for (const source of ['SimplifyJobs Summer Internships', 'SimplifyJobs New Grad']) {
      assert.ok(failedSources.includes(source), `no collector warning for ${source}: ${warningLines(artifacts.warnings).join(' | ')}`);
    }
    assert.ok(
      artifacts.warnings.some(warning => warning.stage === 'enrichment'),
      `no enrichment warning for the unreachable posting: ${warningLines(artifacts.warnings).join(' | ')}`,
    );
    assert.doesNotMatch(artifacts.html, /Pipeline warnings/);
    assert.match(artifacts.html, /\d+ pipeline warning\(s\), see warnings\.txt beside this file/);
    const warningsText = await readWarningsFile(config, run);
    assert.ok(warningsText, 'warnings.txt is missing although the run produced warnings');
    assert.match(warningsText, /^Daily Job Match Alert — 2026-08-27 — \d+ warnings?\n/);
    assert.match(warningsText, /^\[collector \/ SimplifyJobs Summer Internships\] /m);
    assert.equal(warningsText.trim().split('\n').length - 1, artifacts.warnings.length, 'warnings.txt must carry one line per warning');
    return `${failedSources.length} collector failure(s) + enrichment failure disclosed in warnings.txt, HTML still written`;
  },

  async 'llm-down'() {
    const directory = await prepareDirectory('llm-down');
    await addFixtureEmail(directory, 'demo-new-grad-alert.eml');
    const config = baseConfig(directory);
    config.semanticMatching = {
      engine: 'claude_subscription',
      claudeCommand: '/usr/bin/false',
      model: 'fable',
      // Never hand a chaos run to the real Codex CLI on this machine.
      quotaPolicy: { fallbackEngine: null },
      required: true,
      batchSize: 6,
      acceptedMatchLevels: ['high'],
      timeoutMs: 30_000,
    };
    const run = await runPipeline(await writeConfig(directory, config));
    const artifacts = await assertDesktopArtifacts(config, run);
    assert.equal(run.exitCode, 0, `llm-down run exited ${run.exitCode}`);
    // The CLI cannot even report its version (not a login problem): the postings keep their local scores, and
    // since no model reviewed them, none is a match; they sit in the folded Not reviewed group.
    assert.equal(run.summary.meta.matchCount, 0, 'a posting no model reviewed is never a match');
    const notReviewed = run.summary.meta.notReviewedCount;
    assert.ok(notReviewed >= 1, 'no posting reached the Not reviewed group through the local fallback');
    assert.ok(
      artifacts.warnings.some(warning => warning.stage === 'llm' && /local fallback/.test(warning.message)),
      `no llm fallback warning: ${warningLines(artifacts.warnings).join(' | ')}`,
    );
    assert.doesNotMatch(artifacts.html, /<section class="jobs" id="jobs">/, 'the match list is empty');
    assert.match(artifacts.html, new RegExp(`<div class="banner" data-banner="not-reviewed"[^>]*>${notReviewed} postings? (?:was|were) not reviewed by a model`));
    const group = artifacts.html.match(/<details class="run" id="not-reviewed">([\s\S]*?)<\/details>\n<details class="run" id="run-details">/);
    assert.ok(group, 'the folded Not reviewed group is missing');
    const cards = (group[1].match(/<article class="job"/g) || []).length;
    const unreviewed = (group[1].match(/data-badge="unreviewed"/g) || []).length;
    assert.equal(cards, notReviewed);
    assert.equal(unreviewed, cards, `${cards} card(s) in the group but only ${unreviewed} carry the unreviewed badge`);
    assert.equal(run.summary.meta.scoringModel, 'none');
    if (artifacts.xlsxPath) {
      const { sheet } = await readMatches(artifacts.xlsxPath);
      assert.equal(sheet.actualRowCount, 1, 'the Matches sheet holds only its header');
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.readFile(artifacts.xlsxPath);
      assert.equal(workbook.getWorksheet('Not Reviewed')?.actualRowCount, notReviewed + 1, 'the Not Reviewed sheet lists them');
    }
    return `${notReviewed} posting(s) in the folded Not reviewed group and sheet, none a match, llm warning disclosed`;
  },

  async 'bad-input'() {
    const directory = await prepareDirectory('bad-input');
    await addFixtureEmail(directory, 'demo-new-grad-alert.eml');
    await fs.writeFile(path.join(directory, 'intake', 'corrupted.eml'), malformedEmail());
    await fs.writeFile(path.join(directory, 'intake', 'notes.txt'), 'not an email');
    const config = baseConfig(directory);
    const run = await runPipeline(await writeConfig(directory, config));
    const artifacts = await assertDesktopArtifacts(config, run);
    assert.equal(run.exitCode, 0, `bad-input run exited ${run.exitCode}`);
    const skipped = artifacts.warnings.filter(warning => warning.source === 'Email files' && /Skipped corrupted\.eml/.test(warning.message));
    assert.equal(skipped.length, 1, `expected one skip warning for corrupted.eml: ${warningLines(artifacts.warnings).join(' | ')}`);
    assert.ok(run.summary.meta.matchCount >= 1, 'the well-formed email next to the corrupted one did not survive');
    assert.doesNotMatch(artifacts.html, /Skipped corrupted\.eml/);
    assert.match(await readWarningsFile(config, run) || '', /^\[collector \/ Email files\] .*Skipped corrupted\.eml/m);
    return `corrupted.eml skipped with warning, ${run.summary.meta.matchCount} match(es) from the healthy email`;
  },
  async 'xlsx-recovery'() {
    const directory = await prepareDirectory('xlsx-recovery');
    await addFixtureEmail(directory, 'demo-new-grad-alert.eml');
    const config = baseConfig(directory);
    const configPath = await writeConfig(directory, config);
    const runDirectory = path.join(config.outputDirectory, '2026-08-27');
    const xlsxPath = path.join(runDirectory, 'Daily Job Match Alert - 2026-08-27.xlsx');
    const statePath = path.join(directory, 'state', 'state.json');
    const payloadPath = path.join(directory, 'state', 'report-payload-2026-08-27.json');
    // A directory squatting on the workbook name makes only the xlsx step fail.
    await fs.mkdir(xlsxPath, { recursive: true });
    const failed = await runPipeline(configPath);
    await fs.rm(xlsxPath, { recursive: true, force: true });
    const failedArtifacts = await assertDesktopArtifacts(config, failed);
    assert.equal(failed.exitCode, 1, `xlsx failure should exit 1, got ${failed.exitCode}`);
    assert.equal(failedArtifacts.xlsxPath, null);
    assert.ok(await exists(path.join(runDirectory, 'XLSX-FAILED.txt')), 'missing XLSX-FAILED.txt marker');
    assert.ok(await exists(payloadPath), 'failed run left no report-payload-2026-08-27.json');
    assert.equal(JSON.parse(await fs.readFile(payloadPath, 'utf8')).complete, false, 'day payload should stay incomplete after the xlsx failure');
    const failedState = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(failedState.lastSuccessfulRun, undefined, 'lastSuccessfulRun was recorded despite the xlsx failure');
    assert.ok(failed.summary.meta.matchCount >= 1, 'the failed run produced no matches to carry forward');

    const recovered = await runPipeline(configPath, '2026-08-27T13:00:00Z');
    const artifacts = await assertDesktopArtifacts(config, recovered);
    assert.equal(recovered.exitCode, 0, `recovery run exited ${recovered.exitCode}`);
    assert.ok(artifacts.xlsxPath, 'recovery run did not rebuild the xlsx');
    assert.equal(JSON.parse(await fs.readFile(payloadPath, 'utf8')).complete, true, 'day payload was not marked complete');
    assert.equal(await exists(path.join(runDirectory, 'XLSX-FAILED.txt')), false, 'XLSX-FAILED.txt was not cleared');
    const recoveredState = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(recoveredState.lastSuccessfulRun, '2026-08-27T13:00:00.000Z');
    assert.equal(recovered.summary.meta.runsToday, 2, 'second run should be update #2 of the day');
    assert.equal(recovered.summary.meta.newThisRun, 0, 'the rerun should not have re-scored anything');
    assert.equal(recovered.summary.meta.matchCount, failed.summary.meta.matchCount, 'carried matches were lost in the same-day rerun');
    const { sheet, headers } = await readMatches(artifacts.xlsxPath);
    assert.deepEqual(headers, EXPECTED_HEADERS);
    assert.equal(sheet.actualRowCount, failed.summary.meta.matchCount + 1);
    assert.match(artifacts.html, /Daily update #2/);
    assert.ok(
      !artifacts.warnings.some(warning => warning.source === 'XLSX'),
      `the rebuilt report still carries the xlsx failure warning: ${warningLines(artifacts.warnings).join(' | ')}`,
    );
    return `xlsx failure kept ${failed.summary.meta.matchCount} match(es) in the day payload; next run rebuilt HTML + xlsx as update #2 and recorded lastSuccessfulRun`;
  },
};

// A public ATS board whose API answers 500 every time: the board is warned about and counted as one
// failure, the email-sourced posting still reaches the report, and nothing goes dormant on night one.
scenarios['ats-500'] = async function atsFiveHundred() {
  const directory = await prepareDirectory('ats-500');
  await addFixtureEmail(directory, 'demo-new-grad-alert.eml');
  const hits = [];
  const server = http.createServer((request, response) => {
    hits.push(request.url);
    response.writeHead(500, { 'content-type': 'application/json' });
    response.end('{"error":"upstream exploded"}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const config = baseConfig(directory);
    config.sources.atsBoards = { enabled: true, boards: [{ key: 'greenhouse:chaosco', company: 'Chaos Co', apiUrl: `http://127.0.0.1:${port}/v1/boards/chaosco/jobs?content=true` }] };
    const run = await runPipeline(await writeConfig(directory, config));
    const artifacts = await assertDesktopArtifacts(config, run);
    assert.equal(run.exitCode, 0, `ats-500 run exited ${run.exitCode}`);
    assert.deepEqual(hits, ['/v1/boards/chaosco/jobs?content=true'], 'the board was polled exactly once');
    const warning = artifacts.warnings.find(item => item.stage === 'collector' && item.source === 'Greenhouse · Chaos Co');
    assert.ok(warning, `no collector warning for the failing board: ${warningLines(artifacts.warnings).join(' | ')}`);
    assert.match(warning.message, /HTTP 500 \(failure 1 in a row\); the other sources were not affected/);
    assert.ok(run.summary.meta.matchCount >= 1, 'the email-sourced posting did not survive the board failure');
    const registry = JSON.parse(await fs.readFile(path.join(directory, 'state', 'ats-boards.json'), 'utf8'));
    const board = registry.boards['greenhouse:chaosco'];
    assert.equal(board.consecutiveFailures, 1);
    assert.equal(board.dormant, false);
    assert.equal(board.baselinedAt, null, 'a failed first poll is not a baseline');
    assert.equal(board.lastError, 'HTTP 500');
    const stats = run.summary.meta.sourceCounts || [];
    assert.ok(stats.some(stat => stat.name === 'Greenhouse · Chaos Co' && stat.ok === false), 'the per-source counts do not record the failure');
    assert.ok(stats.some(stat => stat.name === 'Email files' && stat.ok === true && stat.count >= 1));
    assert.match(artifacts.html, /Greenhouse · Chaos Co: failed \(HTTP 500\)/, 'Run Details does not list the failed board');
    assert.match(await readWarningsFile(config, run) || '', /^\[collector \/ Greenhouse · Chaos Co\] HTTP 500/m);
    return `board failure isolated (1 warning, consecutiveFailures=1, not dormant), ${run.summary.meta.matchCount} match(es) from the healthy email`;
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
};

// The network drops mid-run: the first board answers, then every connection is cut. Most boards fail
// without an answer, so the run calls it an outage: one retry (after 1 s here, 60 s by default), then a
// report banner and warning, and no failure counted, no snapshot, and lastPolledAt left alone. An hour
// later the network is back and a manual run polls the same boards normally.
scenarios['network-drop'] = async function networkDrop() {
  const directory = await prepareDirectory('network-drop');
  await addFixtureEmail(directory, 'demo-new-grad-alert.eml');
  const hits = [];
  // How many requests get an answer before every connection is cut.
  let allowance = 1;
  const server = http.createServer((request, response) => {
    hits.push(request.url);
    if (allowance <= 0) { request.socket.destroy(); return; }
    allowance -= 1;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ jobs: [] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const tokens = ['alpha', 'bravo', 'charlie', 'delta', 'echo'];
    const config = baseConfig(directory);
    config.network = { ...(config.network || {}), concurrency: 1 };
    config.sources.atsBoards = { enabled: true, outageRetryDelaySeconds: 1, boards: tokens.map(token => ({ key: `greenhouse:${token}`, company: `Chaos ${token}`, apiUrl: `http://127.0.0.1:${port}/v1/boards/${token}/jobs?content=true` })) };
    const configPath = await writeConfig(directory, config);
    const quiet = { DAILY_JOB_MATCH_ALERT_NOTIFY: 'off' };
    const run = await runPipeline(configPath, NOW, quiet);
    const artifacts = await assertDesktopArtifacts(config, run);
    assert.equal(run.exitCode, 0, `network-drop run exited ${run.exitCode}`);
    assert.equal(hits.length, 5 + 4, 'five polls, then the four unreachable boards once more');
    const outage = run.summary.meta.networkOutage;
    assert.ok(outage, 'no networkOutage in the run summary');
    assert.equal(outage.missing, 4);
    assert.match(artifacts.html, /data-banner="network">This Mac&#39;s network dropped while the job boards were being polled, so ATS sources are missing from this run\./);
    const warning = artifacts.warnings.find(item => item.source === 'ATS boards' && item.level === 'warning');
    assert.ok(warning, `no outage warning: ${warningLines(artifacts.warnings).join(' | ')}`);
    assert.match(warning.message, /4 board\(s\) could not be reached .*(?:UND_ERR_SOCKET|ECONNRESET)/);
    assert.ok(!artifacts.warnings.some(item => /in a row/.test(item.message)), 'an outage must not produce per-board failure warnings');
    assert.ok(run.summary.meta.matchCount >= 1, 'the email-sourced posting did not survive the outage');
    const registry = JSON.parse(await fs.readFile(path.join(directory, 'state', 'ats-boards.json'), 'utf8'));
    const failed = tokens.map(token => registry.boards[`greenhouse:${token}`]).filter(board => !board.lastSuccessAt);
    assert.equal(failed.length, 4);
    for (const board of failed) {
      assert.equal(board.consecutiveFailures, 0, `${board.key} counted a failure`);
      assert.equal(board.lastPolledAt, null, `${board.key} kept tonight's poll time`);
      assert.match(board.lastOutageError, /fetch failed \(/, `${board.key} has no recorded cause`);
    }
    const snapshots = JSON.parse(await fs.readFile(path.join(directory, 'state', 'ats-snapshots.json'), 'utf8'));
    assert.equal(Object.keys(snapshots.boards).length, 1, 'only the board that answered has a snapshot');
    const stats = run.summary.meta.sourceCounts.filter(stat => stat.kind === 'ats' && stat.outage);
    assert.equal(stats.length, 4);
    assert.ok(stats.every(stat => stat.errorCode), 'the per-source counts lack the cause code');
    const cutShort = JSON.parse(await fs.readFile(path.join(directory, 'state', 'state.json'), 'utf8'));
    assert.equal(cutShort.incompleteRun?.reason, 'network_outage', 'the outage run is not recorded as incomplete for the hub catch-up');

    // The network is back an hour later: a manual run polls the four boards (not "polled recently").
    allowance = Infinity;
    hits.length = 0;
    const later = new Date(new Date(NOW).getTime() + 60 * 60 * 1000).toISOString();
    const again = await runPipeline(configPath, later, quiet);
    assert.equal(again.exitCode, 0);
    assert.equal(again.summary.meta.networkOutage, null);
    assert.equal(hits.length, 4, `the reconnected run polled ${hits.length} board(s)`);
    const healed = JSON.parse(await fs.readFile(path.join(directory, 'state', 'ats-boards.json'), 'utf8'));
    assert.ok(tokens.every(token => healed.boards[`greenhouse:${token}`].consecutiveFailures === 0 && healed.boards[`greenhouse:${token}`].lastSuccessAt));
    const caughtUp = JSON.parse(await fs.readFile(path.join(directory, 'state', 'state.json'), 'utf8'));
    assert.equal(caughtUp.incompleteRun, undefined, 'the reconnected run did not clear the incomplete record');
    return `mid-run drop: 4 of 5 boards unreachable, retried once, banner + warning, 0 failures counted, run marked incomplete; reconnected run polled all 4 and cleared it`;
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
};

// More local candidates than semanticMatching.maxReviewedPerRun allows: the surplus is deferred (not
// seen), disclosed as an info line, and reviewed first on the next run.
scenarios['review-cap'] = async function reviewCap() {
  const directory = await prepareDirectory('review-cap');
  await addFixtureEmail(directory, 'demo-new-grad-alert.eml');
  await addFixtureEmail(directory, 'sample.eml');
  const config = baseConfig(directory);
  config.semanticMatching = { engine: 'local_only', maxReviewedPerRun: 1 };
  const configPath = await writeConfig(directory, config);
  const first = await runPipeline(configPath);
  const artifacts = await assertDesktopArtifacts(config, first);
  assert.equal(first.exitCode, 0, `review-cap run exited ${first.exitCode}`);
  assert.equal(first.summary.meta.maxReviewedPerRun, 1);
  assert.ok(first.summary.meta.candidateCount >= 2, `expected at least two local candidates, got ${first.summary.meta.candidateCount}`);
  assert.equal(first.summary.meta.reviewedThisRun, 1);
  assert.equal(first.summary.meta.deferredCount, first.summary.meta.candidateCount - 1);
  const deferral = artifacts.warnings.find(item => item.source === 'review budget');
  assert.ok(deferral, `no review budget warning: ${warningLines(artifacts.warnings).join(' | ')}`);
  assert.equal(deferral.level, 'info');
  assert.match(deferral.message, /^deferred \d+ postings to the next run \(review limit 1 per run\)/);
  assert.match(artifacts.html, /Review Budget<\/dt><dd>\d+ candidates \(\d+ within the window\) · 1 reviewed · \d+ deferred · expired \d+ backlog postings(?: · \d+ early-career full-time weighed like internships)? \(limit 1 per run\)/);
  const state = JSON.parse(await fs.readFile(path.join(directory, 'state', 'state.json'), 'utf8'));
  const deferredUrls = Object.values(state.deferred || {}).map(entry => entry.url);
  assert.equal(deferredUrls.length, first.summary.meta.deferredCount, 'every deferred posting is recorded');
  for (const url of deferredUrls) assert.ok(!isSeen(state, url), `${url} was deferred but marked seen`);

  const second = await runPipeline(configPath, '2026-08-27T13:00:00Z');
  assert.equal(second.exitCode, 0, `second review-cap run exited ${second.exitCode}`);
  assert.equal(second.summary.meta.reviewedThisRun, 1, 'the deferred posting is reviewed on the next run');
  assert.equal(second.summary.meta.candidateCount, first.summary.meta.deferredCount, 'only the deferred posting(s) come back; the reviewed one is seen');
  const later = JSON.parse(await fs.readFile(path.join(directory, 'state', 'state.json'), 'utf8'));
  assert.equal(Object.keys(later.deferred || {}).length, Math.max(0, first.summary.meta.deferredCount - 1));
  return `${first.summary.meta.candidateCount} candidates, 1 reviewed, ${first.summary.meta.deferredCount} deferred (not seen); next run reviewed the deferred posting first`;
};

// The stand-in CLI (scripts/chaos/fake-claude.sh) refuses --model fable with the recorded Fable weekly
// notice and scores with any other model: the run must step down to opus, keep every posting, audit the
// switch as an info line, and never write a MODEL MISMATCH warning.
scenarios['fable-weekly-limit'] = async function fableWeeklyLimit() {
  const directory = await prepareDirectory('fable-weekly-limit');
  await addFixtureEmail(directory, 'demo-new-grad-alert.eml');
  const config = baseConfig(directory);
  config.semanticMatching = { engine: 'claude', claudeCommand: path.join(projectDirectory, 'scripts', 'chaos', 'fake-claude.sh'), models: { claude: 'fable' }, required: true, batchSize: 6, acceptedMatchLevels: ['high'], timeoutMs: 30_000, quotaPolicy: { fallbackEngine: null, modelLadder: ['fable', 'opus'] } };
  const run = await runPipeline(await writeConfig(directory, config), NOW, { FAKE_CLAUDE_MODE: 'fable-weekly-limit' });
  const artifacts = await assertDesktopArtifacts(config, run);
  assert.equal(run.exitCode, 0, `fable-weekly-limit run exited ${run.exitCode}`);
  assert.ok(run.summary.meta.matchCount >= 1, 'the posting was not scored after the downgrade');
  assert.equal(run.summary.meta.scoringModel, 'claude-opus-5-5', 'opus scored the run');
  assert.equal(run.summary.meta.quota.effectiveModel, 'claude-opus-5-5');
  assert.equal(run.summary.meta.quota.deferredByQuota, 0);
  assert.deepEqual(run.summary.meta.quota.events.map(event => [event.kind, event.action, event.detail]), [['modelWeeklyLimit', 'downgraded', 'switched to claude-opus-5-5']]);
  assert.ok(!artifacts.warnings.some(warning => /MODEL MISMATCH/.test(warning.message)), `a strategic downgrade must not be a mismatch: ${warningLines(artifacts.warnings).join(' | ')}`);
  const audit = artifacts.warnings.find(warning => warning.level === 'info' && /scored by claude-opus-5-5: claude-fable-5-1 weekly limit/.test(warning.message));
  assert.ok(audit, `no audit line for the downgrade: ${warningLines(artifacts.warnings).join(' | ')}`);
  assert.match(artifacts.html, /Subscription Quota<\/dt><dd>1 event\(s\) · scored by claude · claude-opus-5-5/);
  assert.doesNotMatch(artifacts.html, /data-banner="quota"/, 'a downgrade needs no banner');
  assert.doesNotMatch(artifacts.html, /data-badge="unreviewed"/, 'nothing fell back to local scores');
  return `Fable refused, run scored by opus (${run.summary.meta.matchCount} match(es)), info audit line, no mismatch warning`;
};

// Every scoring call is refused with the recorded weekly account notice: the report is still written with
// a banner, and every candidate waits in the deferral queue instead of being lost or marked unreviewed.
// The 2026-10-06 failure: Fable hit its own weekly limit, but the CLI's notice named no model, so the run
// treated it as the account limit and deferred every posting. Now the next ladder model is asked first:
// Opus answers, the run is scored by Opus with nothing deferred, the limit is recorded without an estimated
// reset time, and a run within the next 24 hours starts on Opus without asking Fable again.
scenarios['fable-unnamed-limit'] = async function fableUnnamedLimit() {
  const directory = await prepareDirectory('fable-unnamed-limit');
  await addFixtureEmail(directory, 'demo-new-grad-alert.eml');
  const config = baseConfig(directory);
  config.semanticMatching = { engine: 'claude', claudeCommand: path.join(projectDirectory, 'scripts', 'chaos', 'fake-claude.sh'), models: { claude: 'fable' }, required: true, batchSize: 6, acceptedMatchLevels: ['high'], timeoutMs: 30_000, quotaPolicy: { fallbackEngine: null, modelLadder: ['fable', 'opus'] } };
  const configPath = await writeConfig(directory, config);
  const callsFile = path.join(directory, 'claude-calls.txt');
  const run = await runPipeline(configPath, NOW, { FAKE_CLAUDE_MODE: 'fable-unnamed-limit', FAKE_CLAUDE_CALLS: callsFile });
  const artifacts = await assertDesktopArtifacts(config, run);
  assert.equal(run.exitCode, 0, `fable-unnamed-limit run exited ${run.exitCode}`);
  assert.ok(run.summary.meta.matchCount >= 1, 'the postings were scored after the switch');
  assert.equal(run.summary.meta.scoringModel, 'claude-opus-5-5', 'opus scored the run');
  assert.equal(run.summary.meta.quota.deferredByQuota, 0, 'no posting was deferred');
  assert.equal(run.summary.meta.deferredCount, 0);
  assert.deepEqual(run.summary.meta.quota.events.map(event => [event.kind, event.model, event.action, event.settledFrom]), [['modelWeeklyLimit', 'claude-fable-5-1', 'downgraded', 'ambiguousWeeklyLimit']]);
  assert.doesNotMatch(artifacts.html, /data-banner="quota"/, 'no account-limit banner');
  assert.ok(!artifacts.warnings.some(warning => /MODEL MISMATCH|deferred to the next run/.test(warning.message)), warningLines(artifacts.warnings).join(' | '));
  const record = JSON.parse(await fs.readFile(path.join(directory, 'state', 'model-availability.json'), 'utf8'));
  const limit = record.limits['claude-fable-5-1'];
  assert.equal(limit.resetsAt, null, 'no reset time in the notice: none is estimated (held 24 hours, or to the owner\'s weekly reset)');
  const notices = JSON.parse(await fs.readFile(path.join(directory, 'state', 'quota-notices.json'), 'utf8')).notices;
  assert.equal(notices[0].text, "You're out of usage credits. Switch to another model, or manage usage credits at https://claude.ai/settings/usage, to continue.");
  assert.deepEqual((await fs.readFile(callsFile, 'utf8')).trim().split('\n'), ['fable', 'opus'], 'one refused call to fable, then opus');

  // The next run (an hour later, with a new posting): fable's limit has not reset, so it is not asked at all.
  await fs.writeFile(callsFile, '');
  await addFixtureEmail(directory, 'sample.eml');
  const second = await runPipeline(configPath, '2026-08-27T13:00:00Z', { FAKE_CLAUDE_MODE: 'fable-unnamed-limit', FAKE_CLAUDE_CALLS: callsFile });
  assert.equal(second.exitCode, 0, `the next run exited ${second.exitCode}`);
  const calls = (await fs.readFile(callsFile, 'utf8')).trim().split('\n').filter(Boolean);
  assert.ok(calls.length >= 1 && calls.every(model => model === 'opus'), `the next run asked: ${calls.join(', ')} (candidates ${second.summary.meta.candidateCount}, collected ${second.summary.meta.collectedCount}, new ${second.summary.meta.newThisRun})`);
  assert.deepEqual(second.summary.meta.quota.events.map(event => [event.kind, event.action]), [['modelWeeklyLimit', 'skipped']]);
  assert.equal(second.summary.meta.quota.deferredByQuota, 0);
  return `unnamed Fable notice: opus answered, run scored by opus (${run.summary.meta.matchCount} match(es)), nothing deferred; the next run skipped fable (${calls.length} opus call(s))`;
};

scenarios['account-limit'] = async function accountLimit() {
  const directory = await prepareDirectory('account-limit');
  await addFixtureEmail(directory, 'demo-new-grad-alert.eml');
  const config = baseConfig(directory);
  config.semanticMatching = { engine: 'claude', claudeCommand: path.join(projectDirectory, 'scripts', 'chaos', 'fake-claude.sh'), models: { claude: 'fable' }, required: true, quotaPolicy: { fallbackEngine: null }, batchSize: 6, acceptedMatchLevels: ['high'], timeoutMs: 30_000 };
  const run = await runPipeline(await writeConfig(directory, config), NOW, { FAKE_CLAUDE_MODE: 'account-limit' });
  const artifacts = await assertDesktopArtifacts(config, run);
  assert.equal(run.exitCode, 0, `account-limit run exited ${run.exitCode}`);
  assert.equal(run.summary.meta.matchCount, 0, 'nothing was scored, so nothing is a match');
  assert.ok(run.summary.meta.candidateCount >= 1, 'the fixture must yield at least one candidate');
  assert.equal(run.summary.meta.quota.deferredByQuota, run.summary.meta.candidateCount, 'every candidate is deferred');
  // The notice names no model, so opus is asked first; its refusal settles it as the account limit.
  assert.deepEqual(run.summary.meta.quota.events.map(event => [event.kind, event.action]), [['ambiguousWeeklyLimit', 'probed'], ['accountWeeklyLimit', 'deferred']]);
  assert.match(artifacts.html, /<div class="banner" data-banner="quota">Claude subscription weekly account limit reached; expected to reset [^<]*; \d+ posting\(s\) were deferred to the next run and are not lost<\/div>/);
  assert.doesNotMatch(artifacts.html, /data-badge="unreviewed"/, 'a refused posting is deferred, never unreviewed');
  const state = JSON.parse(await fs.readFile(path.join(directory, 'state', 'state.json'), 'utf8'));
  const deferred = Object.values(state.deferred || {});
  assert.equal(deferred.length, run.summary.meta.candidateCount, 'the deferral queue holds every refused posting');
  for (const entry of deferred) assert.ok(!isSeen(state, entry.url), `${entry.url} was deferred but marked seen`);
  assert.match(await readWarningsFile(config, run) || '', /^\[llm \/ claude\] info: Claude subscription weekly account limit reached/m);
  return `all ${run.summary.meta.candidateCount} candidate(s) deferred, banner shown, report still written`;
};

// Signed out before the run (2026-10-28 and 10-29): `claude auth status` prints loggedIn false and exits 1.
// Every candidate waits for the next run (Codex fallback off here; tests cover the takeover), nothing is
// unreviewed or a match, no scoring call is made, and the report says "Claude signed out".
scenarios['signed-out'] = async function signedOut() {
  const directory = await prepareDirectory('signed-out');
  await addFixtureEmail(directory, 'demo-new-grad-alert.eml');
  const config = baseConfig(directory);
  config.semanticMatching = { engine: 'claude', claudeCommand: path.join(projectDirectory, 'scripts', 'chaos', 'fake-claude.sh'), models: { claude: 'fable' }, required: true, quotaPolicy: { fallbackEngine: null }, batchSize: 6, acceptedMatchLevels: ['high'], timeoutMs: 30_000 };
  const calls = path.join(directory, 'claude-calls.txt');
  const run = await runPipeline(await writeConfig(directory, config), NOW, { FAKE_CLAUDE_MODE: 'signed-out', FAKE_CLAUDE_CALLS: calls, DAILY_JOB_MATCH_ALERT_NOTIFY: 'off' });
  const artifacts = await assertDesktopArtifacts(config, run);
  assert.equal(run.exitCode, 0, `signed-out run exited ${run.exitCode}`);
  const meta = run.summary.meta;
  assert.ok(meta.candidateCount >= 1, 'the fixture must yield at least one candidate');
  assert.equal(meta.matchCount, 0);
  assert.equal(meta.notReviewedCount, 0, 'held for the login, not left unreviewed');
  assert.equal(meta.authExpired?.deferred, meta.candidateCount, 'every candidate waits for the next run');
  assert.equal(meta.authExpired.notice, 'claude auth status: loggedIn=false, authMethod="none"');
  assert.equal(await exists(calls), false, 'no scoring call reached the signed-out CLI');
  assert.match(artifacts.html, /<div class="banner" data-banner="auth"[^>]*>Claude signed out\. \d+ posting\(s\) were deferred to the next run and are not lost\. Run `claude auth login --claudeai` in Terminal\.<\/div>/);
  assert.doesNotMatch(artifacts.html, /data-badge="unreviewed"|<article class="job"/);
  const state = JSON.parse(await fs.readFile(path.join(directory, 'state', 'state.json'), 'utf8'));
  const deferred = Object.values(state.deferred || {});
  assert.equal(deferred.length, meta.candidateCount);
  assert.ok(deferred.every(entry => entry.reason === 'auth'), 'held with reason auth, reviewed first once signed in');
  for (const entry of deferred) assert.ok(!isSeen(state, entry.url), `${entry.url} was held but marked seen`);
  assert.match(await readWarningsFile(config, run) || '', /^\[llm \/ claude\] Claude is signed out\. Run `claude auth login --claudeai` in Terminal, then try again\. \d+ postings were deferred/m);
  return `all ${meta.candidateCount} candidate(s) held for the login, none unreviewed, "Claude signed out" banner`;
};

// The prescreen engine is not signed in (the Codex command exits at once, so its login check fails): the run
// skips the prescreen before any call with one info line (no warning every night), keeps the local order for the
// review budget, drops nothing, and the final review scores the postings as usual.
scenarios['prescreen-unavailable'] = async function prescreenUnavailable() {
  const directory = await prepareDirectory('prescreen-unavailable');
  await addFixtureEmail(directory, 'demo-new-grad-alert.eml');
  const config = baseConfig(directory);
  config.semanticMatching = { engine: 'claude', claudeCommand: path.join(projectDirectory, 'scripts', 'chaos', 'fake-claude.sh'), codexCommand: '/usr/bin/false', models: { claude: 'fable' }, required: true, batchSize: 6, acceptedMatchLevels: ['high'], timeoutMs: 30_000, quotaPolicy: { fallbackEngine: null } };
  config.prescreen = { enabled: true, threshold: 55, shadowRuns: 0, enforce: true };
  config.models = { assignments: { prescreen: { engine: 'codex', model: 'gpt-5.6-luna', effort: 'low' } } };
  const run = await runPipeline(await writeConfig(directory, config));
  const artifacts = await assertDesktopArtifacts(config, run);
  assert.equal(run.exitCode, 0, `prescreen-unavailable run exited ${run.exitCode}`);
  const meta = run.summary.meta;
  assert.equal(meta.prescreen.status, 'skipped', 'the prescreen is reported as skipped');
  assert.ok(meta.candidateCount >= 1, 'the fixture must yield at least one candidate');
  assert.ok(meta.matchCount >= 1, 'the final review still scored the postings');
  assert.equal(meta.runCounts.prescreenedOut, 0, 'nothing is prescreened out when the prescreen was skipped');
  assert.equal(meta.funnel.passed, meta.candidateCount, 'every candidate passes on to the review budget');
  const lines = artifacts.warnings.filter(warning => warning.source === 'prescreen');
  assert.deepEqual(lines.map(warning => [warning.level, warning.message]), [['info', 'skipped: Codex is not signed in, so this run used the local order for the review budget and dropped nothing']], `prescreen lines: ${warningLines(artifacts.warnings).join(' | ')}`);
  const state = JSON.parse(await fs.readFile(path.join(directory, 'state', 'state.json'), 'utf8'));
  assert.equal(state.prescreen?.shadowRunsDone || 0, 0, 'a skipped night does not count toward the shadow period');
  assert.match(artifacts.html, /Prescreen<\/dt><dd>skipped \(Codex is not signed in\)/);
  return `prescreen skipped with one info line, local order kept, ${meta.matchCount} match(es) from the final review`;
};

// Three nights over budget with a cap of one review per night: each night's fresh postings must be
// reviewed before the previous night's backlog, a backlog posting older than 48 hours must expire without
// being scored or marked seen, and the third night must raise the budget alert.
scenarios['backlog-priority'] = async function backlogPriority() {
  const directory = await prepareDirectory('backlog-priority');
  const config = baseConfig(directory);
  config.semanticMatching = { engine: 'local_only', maxReviewedPerRun: 1 };
  const configPath = await writeConfig(directory, config);
  const nights = [
    { now: '2026-08-27T12:00:00Z', date: 'Thu, 27 Aug 2026 01:00:00 -0500', jobs: ['a1', 'a2'] },
    { now: '2026-08-28T12:00:00Z', date: 'Fri, 28 Aug 2026 01:00:00 -0500', jobs: ['b1', 'b2'] },
    { now: '2026-08-29T12:00:00Z', date: 'Sat, 29 Aug 2026 01:00:00 -0500', jobs: ['c1', 'c2'] },
  ];
  const runs = [];
  for (const night of nights) {
    for (const id of night.jobs) {
      await addFixtureEmail(directory, `demo-new-grad-alert.eml`, text => text
        .replace(/^Date: .*$/m, `Date: ${night.date}`)
        .replace('new-grad-data-analyst', `new-grad-data-analyst-${id}`)
        .replace('New Grad Data Analyst - Example Analytics', `New Grad Data Analyst ${id.toUpperCase()} - Example Analytics`)
        .replace('hiring a New Grad Data Analyst', `hiring a New Grad Data Analyst ${id.toUpperCase()}`));
      await fs.rename(path.join(directory, 'intake', 'demo-new-grad-alert.eml'), path.join(directory, 'intake', `${id}.eml`));
    }
    const run = await runPipeline(configPath, night.now);
    assert.equal(run.exitCode, 0, `night ${night.now} exited ${run.exitCode}`);
    await assertDesktopArtifacts(config, run);
    runs.push(run);
  }
  const urlOf = id => `https://www.example.com/careers/new-grad-data-analyst-${id}`;
  const [first, second, third] = runs;
  assert.equal(first.summary.meta.reviewedThisRun, 1);
  assert.equal(first.summary.meta.deferredCount, 1);
  assert.equal(first.summary.meta.candidateInWindowCount, 2);
  const keptFirst = first.summary.debug.reviewBudget.kept.map(item => item.url);
  const backlogFromFirst = first.summary.debug.reviewBudget.deferred.map(item => item.url);
  assert.ok(keptFirst.every(url => url.startsWith(urlOf('a')) ), 'night one reviews a night-one posting');

  // Night two: b1 and b2 are tonight's; the leftover a-posting is the backlog and must lose to both of them.
  assert.equal(second.summary.meta.candidateCount, 3, 'two fresh postings plus one backlog posting');
  assert.equal(second.summary.meta.candidateInWindowCount, 2);
  const secondRanking = second.summary.debug.reviewBudget;
  assert.deepEqual(secondRanking.kept.map(item => item.bucket), [0], 'the single review slot goes to a fresh posting');
  assert.ok(secondRanking.kept[0].url.startsWith(urlOf('b')), `night two reviewed ${secondRanking.kept[0].url} instead of a fresh posting`);
  const secondDeferred = secondRanking.deferred.map(item => item.url);
  assert.ok(backlogFromFirst.every(url => secondDeferred.includes(url)), 'the backlog posting is deferred again behind tonight\'s');
  assert.ok(secondRanking.deferred.find(item => backlogFromFirst.includes(item.url)).bucket === 1, 'the backlog posting sits in the older bucket');
  assert.equal(second.summary.meta.budgetAlert, null, 'two nights over budget are not an alert yet');
  assert.equal(second.summary.meta.expiredBacklogCount, 0);

  // Night three: the night-one leftover is now past 48 hours and expires; c1/c2 are tonight's.
  assert.equal(third.summary.meta.candidateInWindowCount, 2);
  assert.ok(third.summary.meta.expiredBacklogCount >= 1, `expected the night-one backlog to expire, got ${third.summary.meta.expiredBacklogCount}`);
  assert.ok(third.summary.debug.reviewBudget.expired.some(url => backlogFromFirst.includes(url)), 'the expired posting is the night-one leftover');
  assert.ok(third.summary.debug.reviewBudget.kept[0].url.startsWith(urlOf('c')), 'night three reviews a night-three posting first');
  assert.ok(third.summary.meta.budgetAlert, 'three nights over budget raise the alert');
  assert.equal(third.summary.meta.budgetAlert.nights, 3);
  assert.match(third.summary.meta.budgetAlert.message, /exceeded the review budget for 3 nights in a row \(2026-08-27: 2\/1, 2026-08-28: 2\/1, 2026-08-29: 2\/1\)/);
  const state = JSON.parse(await fs.readFile(path.join(directory, 'state', 'state.json'), 'utf8'));
  for (const url of backlogFromFirst) {
    assert.ok(!Object.values(state.deferred || {}).some(entry => entry.url === url), `${url} should have left the queue`);
    assert.ok(!isSeen(state, url), `${url} expired but was marked seen`);
  }
  assert.equal(state.budgetHistory.length, 3);
  const html = await fs.readFile(path.join(config.outputDirectory, third.summary.meta.date, `Daily Job Match Alert - ${third.summary.meta.date}.html`), 'utf8');
  assert.match(html, /exceeded the review budget for 3 nights in a row/);
  assert.match(html, /posted within the last 24 hours/);
  assert.match(html, /expired \d+ backlog postings/);
  return `3 nights over a budget of 1: fresh postings reviewed first each night, night-one leftover expired unscored on night three, alert raised`;
};

// state.json is torn between two nights (a crash of some other tool, a bad sync): the run must restore the
// newest backup that parses (state.json.1), say so in a warning and a notification, keep the earlier seen
// marks, and still leave a full report. The torn copy is kept aside for a look.
scenarios['state-corrupt'] = async function stateCorrupt() {
  const directory = await prepareDirectory('state-corrupt');
  await addFixtureEmail(directory, 'demo-new-grad-alert.eml');
  const config = baseConfig(directory);
  config.backup = { directory: path.join(directory, 'backups') };
  const configPath = await writeConfig(directory, config);
  const quiet = { DAILY_JOB_MATCH_ALERT_NOTIFY: 'off' };
  const first = await runPipeline(configPath, NOW, quiet);
  assert.equal(first.exitCode, 0, `first night exited ${first.exitCode}`);
  const statePath = path.join(directory, 'state', 'state.json');
  const before = JSON.parse(await fs.readFile(statePath, 'utf8'));
  const seenBefore = Object.keys(before.seen || {});
  assert.ok(seenBefore.length >= 1, 'the first night marked postings seen');
  assert.ok(await exists(`${statePath}.1`), 'the first night kept a previous generation');
  const text = await fs.readFile(statePath, 'utf8');
  await fs.writeFile(statePath, text.slice(0, Math.floor(text.length / 2)));
  await addFixtureEmail(directory, 'sample.eml');
  const run = await runPipeline(configPath, '2026-08-27T15:00:00Z', quiet);
  const artifacts = await assertDesktopArtifacts(config, run);
  assert.equal(run.exitCode, 0, `the night after the corruption exited ${run.exitCode}`);
  const warning = artifacts.warnings.find(item => item.source === 'state.json');
  assert.ok(warning, `no state.json warning: ${warningLines(artifacts.warnings).join(' | ')}`);
  assert.match(warning.message, /^state\.json was corrupt, restored from backup \(/);
  assert.match(await readWarningsFile(config, run) || '', /state\.json was corrupt, restored from backup/);
  const after = JSON.parse(await fs.readFile(statePath, 'utf8'));
  assert.ok(seenBefore.every(key => after.seen[key]), 'the seen marks from before the corruption survived');
  assert.equal(run.summary.meta.integrity, undefined, 'a restore from the newest backup is no seen-count drop');
  const names = await fs.readdir(path.join(directory, 'state'));
  assert.ok(names.some(name => name.startsWith('state.json.corrupt-')), 'the torn copy was kept aside');
  assert.ok([1, 2, 3].some(generation => names.includes(`state.json.${generation}`)));
  assert.equal(await exists(config.backup.directory), false, 'a manual run makes no nightly backup');
  return `torn state.json restored from ${warning.message.match(/\(([^)]+)\)/)[1]}, ${seenBefore.length} seen mark(s) kept, ${run.summary.meta.matchCount} match(es), torn copy kept aside`;
};

// The people search behind Message to Recruiters fails: the search API answers 429, never answers, or cannot be
// reached. Opening the panel must still finish quickly with the three Find buttons (Google searches the owner
// opens), no error status, no request to linkedin.com, and the hub keeps serving.
scenarios['people-search-down'] = async function peopleSearchDown() {
  const { prepareReportProject, startReportHub, fixtureJob, fixturePayload, writePayload } = await import('../tests/helpers/report-hub.mjs');
  const { jobIdOf } = await import('../src/hub/letters.mjs');
  const { isLinkedInUrl } = await import('../src/outreach/links.mjs');
  const failures = {
    'HTTP 429': async () => new Response('{"error":"rate limited"}', { status: 429 }),
    timeout: () => new Promise(() => {}),
    refused: async () => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' }); },
  };
  const seen = [];
  for (const [label, reply] of Object.entries(failures)) {
    const root = await prepareReportProject();
    const requests = [];
    const job = fixtureJob(1, { company: 'Example Corp', title: 'Data Analyst Intern', roleType: 'internship', location: 'Chicago, IL' });
    await writePayload(root, fixturePayload('2026-10-17', [job]));
    await fs.mkdir(path.join(root, 'private'), { recursive: true });
    await fs.writeFile(path.join(root, 'private', 'search.json'), JSON.stringify({ brave: 'chaos-key-not-real' }));
    const hub = await startReportHub(root, { context: { peopleTimeoutMs: 300, fetchImpl: async (url, init) => { requests.push(String(url)); return reply(url, init); } } });
    try {
      const panel = (await hub.request(`/outreach/panel?date=2026-10-17&job=${jobIdOf(job)}`)).text;
      assert.match(panel, /Finding People…/, `${label}: the panel opens before the search`);
      const started = Date.now();
      const answer = await new Promise((resolve, reject) => {
        const body = new URLSearchParams({ date: '2026-10-17', job: jobIdOf(job) }).toString();
        const request = http.request({ host: '127.0.0.1', port: hub.port(), path: '/outreach/people', method: 'POST', headers: { host: `127.0.0.1:${hub.port()}`, 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) } }, response => {
          const chunks = [];
          response.on('data', chunk => chunks.push(chunk));
          response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        });
        request.setTimeout(10_000, () => request.destroy(new Error('the people search hung')));
        request.on('error', reject);
        request.end(body);
      });
      const elapsed = Date.now() - started;
      assert.equal(answer.status, 200, `${label}: ${answer.text}`);
      const data = JSON.parse(answer.text);
      assert.equal(data.status, 'error', `${label}: status ${data.status}`);
      assert.deepEqual([...data.html.matchAll(/data-reach-find="[a-z]+"[^>]*>([^<]+)</g)].map(match => match[1]), ['Find Recruiters', 'Find Team', 'Find Alumni'], `${label}: three buttons`);
      assert.ok(elapsed < 5000, `${label}: took ${elapsed} ms`);
      assert.equal(requests.length, 1, `${label}: the first failure stops the other searches`);
      assert.deepEqual(requests.filter(isLinkedInUrl), [], `${label}: linkedin.com was requested`);
      assert.doesNotMatch(data.html, /chaos-key-not-real/);
      assert.equal((await hub.request('/reports/2026-10-17')).status, 200, `${label}: the hub stopped serving`);
      seen.push(`${label} ${elapsed} ms`);
    } finally {
      await hub.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  }
  return `the panel fell back to the three Find buttons each time (${seen.join(', ')}), no error, nothing asked of linkedin.com`;
};

const scenario = scenarios[scenarioName];
if (!scenario) {
  console.error(`Unknown chaos scenario: ${scenarioName}. Known: ${Object.keys(scenarios).join(', ')}`);
  process.exit(2);
}

try {
  const detail = await scenario();
  console.log(`PASS ${scenarioName}: ${detail}`);
} catch (error) {
  console.error(`FAIL ${scenarioName}: ${error.message}`);
  process.exitCode = 1;
}
