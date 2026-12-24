import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { enabledResumeTracks, loadConfig, loadResumes } from './config.mjs';
import { syncResumes } from './resume-sync.mjs';
import { collectSimplifyList } from './collectors/simplify-github.mjs';
import { collectEmailFiles } from './collectors/email-files.mjs';
import { collectHimalaya } from './collectors/himalaya.mjs';
import { collectCareerOps } from './collectors/career-ops.mjs';
import { collectGithubList } from './collectors/github-lists.mjs';
import { collectHackerNewsHiring } from './collectors/hn-hiring.mjs';
import { collectRemoteOk } from './collectors/remoteok.mjs';
import { collectTheJobsApi } from './collectors/thejobsapi.mjs';
import { HACKER_NEWS_SOURCE, REMOTEOK_SOURCE, THE_JOBS_API_SOURCE, githubLists } from './collectors/catalog.mjs';
import { GREENHOUSE_API_HOST, applyConfigBoards, applySeedBoards, causeTallyText, collectAtsBoards, createRunClock, discoverBoards, readRegistry, repointGreenhouseEuBoards, readSnapshots, registerBoards, registryPath, snapshotPath, undoOutageFailures, withinWindow, writeRegistry, writeSnapshots } from './collectors/ats-boards.mjs';
import { SEARCH_DISCOVERY_SOURCE, SEARCH_PROVIDERS, SEARCH_SOURCE_KIND, collectSearchDiscovery, readSearchKey, searchSettings, searchUsagePath } from './collectors/search-discovery.mjs';
import { enrichJob, enrichmentWarningMessage } from './enrich.mjs';
import { DEFAULT_MINIMUM_DESCRIPTION_CHARACTERS, incompleteDescriptionSummary, withDescriptionStatus } from './jd-extract.mjs';
import { evaluateJob, isEligible } from './match.mjs';
import { annotateEligibility, summarizeExclusions } from './eligibility.mjs';
import { applySubscriptionMatching, isSemanticCandidate, localFallbackJob, summarizeScoringModel } from './subscription-match.mjs';
import { normalizeEngineId, resolveModel } from './engines/index.mjs';
import { buildHtml, writeReports, writeWarningsFile } from './report.mjs';
import { RADIUS_TOKENS, SQUIRCLE_STYLES } from './report-theme.mjs';
import { SEEN_FORMAT, SEEN_RETENTION_DAYS, clearBudgetDeferrals, clearDeferred, deferredStatus, expireDeferred, forgetSeen, isJobSeen, isLegacySeenState, markDeferred, markJobSeen, normalizeState, pruneSeen, releaseRecentBaselines, slimSeenState, CATCH_UP_MAX_AGE_HOURS, CATCH_UP_REASONS, DEFAULT_CATCH_UP_BUDGET, catchUpBudgetOf } from './state.mjs';
import { isNotReviewed, splitReportJobs } from './review-status.mjs';
import { ageBasisInstant, correctFutureTimestamp, datePrecisionSummary, freshnessInstant, isNewSinceLastPoll, isUndated } from './posting-fields.mjs';
import { detectEarlyCareer, isEarlyCareerPriority, prefilterJobs } from './prefilter.mjs';
import { countByRoleFamily } from './role-families.mjs';
import { updateReportsIndex } from './reports-index.mjs';
import { listPayloadFiles, payloadFilePath, payloadReviewedCount, readPayloadFile, reportJobKey, retentionDays, slimPayload, writePayloadFile } from './payload-store.mjs';
import { maintainPayloads } from './payload-maintenance.mjs';
import { updateStatusSummary } from './status-summary.mjs';
import { STATE_BACKUP_GENERATIONS, readJsonWithBackups, sweepTemporaryFiles, writeJsonAtomic } from './json-file.mjs';
import { SELF_HEALING_FILES, checkIntegrity, recordSeenCount, seenCountOf, seenDropMessage } from './state-integrity.mjs';
import { autoBackupAfterRun, createBackup } from './backup.mjs';
import { isZapplyLink, resolveZapplyLink } from './collectors/zapply.mjs';
import { appendUsage, summarizeUsage, usageEntries, usagePath } from './engines/usage.mjs';
import { appendQuotaNotices, quotaNoticesPath } from './engines/quota-notices.mjs';
import { acquireRunLock, releaseRunLock } from './lock.mjs';
import { finishPrescreen, prescreenStage } from './prescreen.mjs';
import { canonicalUrl, dateWithOffset, htmlEscape, mapLimit, normalizeLocation, resolveFrom, sha256 } from './utils.mjs';
import { createWarning, errorSummary } from './warnings.mjs';
import { formatLocalDateTime } from './time-format.mjs';
import { holdsToExactWindow, resolveCompanyName } from './posting-fields.mjs';
import { describeConnections } from './engines/index.mjs';
import { claudeInUse } from './engines/engine-mode.mjs';
import { describeQuota, normalizeQuotaPolicy } from './engines/quota.mjs';
import { AUTH_EXPIRED_MESSAGE, AUTH_EXPIRED_NOTIFICATION, classifyEngineError, isAuthExpiredText } from './engines/engine-errors.mjs';
import { PAID_CREDIT_WARNING, claudePlanOf, paidCreditModels, planAdjustedConfig } from './engines/plan-models.mjs';
import { normalizeCatalog } from './engines/catalog.mjs';
import { HOLD_GRACE_MS, availabilityPath, markModelUnavailable, markModelUsed, markWeeklyLimit, pruneAvailability, pruneLimits, readAvailability, unavailableModelNames, weeklyResetOf, writeAvailability } from './engines/model-availability.mjs';

const execFileAsync = promisify(execFile);
const REPORT_PAYLOAD_PREFIX = 'report-payload-';
export const DEFAULT_MAX_REVIEWED_PER_RUN = 60;
export { CATCH_UP_MAX_AGE_HOURS, DEFAULT_CATCH_UP_BUDGET, catchUpBudgetOf };
// A deferred posting may wait this long beyond the lookback window before it leaves the backlog unscored.
export const DEFAULT_DEFERRAL_GRACE_HOURS = 24;
// Nights in a row the in-window candidates must exceed the budget before the report says so.
export const BUDGET_ALERT_NIGHTS = 3;
export const BUDGET_HISTORY_NIGHTS = 7;
const BASELINE_RELEASE_HOURS = 48;

function arg(argv, name, fallback = null) {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}

// The report date is the run's own local day: the 18:00 run, a Run Now and a catch-up all write that day's
// folder and title, and a second run on the same day merges into it. (Until 2026-11 a run after 14:00 wrote
// the next day's folder; those folders keep their names, and the config key reportDateOffsetDays is ignored.)
export function resolveRunDates(argv = process.argv, timeZone = 'America/Chicago') {
  const now = new Date(arg(argv, '--now', new Date().toISOString()));
  if (Number.isNaN(now.getTime())) throw new Error('--now must be a valid ISO date');
  const runDate = dateWithOffset(now, timeZone, 0);
  return { now, runDate, applicationDate: runDate };
}

// The notification and warning for a state file that did not parse and was replaced by its newest readable
// backup (src/json-file.mjs readJsonWithBackups).
export function restoredFromBackupMessage(name, restored, timeZone) {
  if (restored.none) return `${name} was corrupt and no backup could be read; started from an empty file`;
  return `${name} was corrupt, restored from backup (${restored.at ? formatLocalDateTime(restored.at, timeZone) : path.basename(restored.from)})`;
}

async function sendNotification(options, text) {
  try {
    await (options.notify || notifyMessage)(text, { runner: options.notificationRunner });
  } catch (error) {
    console.warn(`Could not send the notification "${text}": ${errorSummary(error)}`);
  }
}

// A file restored from a backup or left corrupt never stops the run: a warning, and a notification.
async function reportRestored(name, restored, { config, warnings, options }) {
  const message = restoredFromBackupMessage(name, restored, config.timeZone);
  const detail = restored.none ? '' : ` (${path.basename(restored.from)}); the broken copy was kept as ${path.basename(restored.quarantined || `${name}.corrupt-*`)}`;
  warnings.push(createWarning('state', name, `${message}${detail}. Parse error: ${restored.error}`));
  await sendNotification(options, message);
}

// state/state.json with its backups (state.json.1 … .3), then the integrity check of state/ (every JSON
// parses, the seen count against the one recorded at the last write; src/state-integrity.mjs).
async function loadState(config, statePath, { now, warnings, options = {} }) {
  // A run killed mid-write leaves its temporary file (up to the size of state.json) behind.
  await sweepTemporaryFiles(path.dirname(statePath), { now: new Date() });
  const read = await readJsonWithBackups(statePath, { restore: true, now, fallback: {} });
  const state = normalizeState(read.value);
  if (read.restored) await reportRestored('state.json', read.restored, { config, warnings, options });
  let check = null;
  try {
    check = await checkIntegrity(config.root, { now, seenCount: seenCountOf(state) });
  } catch (error) {
    warnings.push(createWarning('state', 'integrity check', `could not check state/: ${errorSummary(error)}`, 'info'));
  }
  for (const file of check?.files || []) {
    if (file.ok || SELF_HEALING_FILES.includes(file.name)) continue;
    warnings.push(createWarning('state', file.name, `state/${file.name} does not parse (${file.error}); its reader starts from an empty file. Restore it from a backup (npm run restore -- <zip>) if it matters.`));
  }
  const seenDrop = check?.seenDrop || null;
  if (seenDrop) warnings.push(createWarning('state', 'seen state', seenDropMessage(seenDrop, config.timeZone)));
  await migrateSeenFormat(config, state, statePath, { now, warnings, options });
  return { state, seenDrop };
}

// One-time slimming of the seen entries (src/state.mjs SEEN_FORMAT): a full zip backup comes first
// (src/backup.mjs, labelled -pre-seen-slim, never pruned), and without one the state stays as it is for this
// run. A fresh state is just marked. state.seenMigration records the counts, sizes, and the backup.
async function migrateSeenFormat(config, state, statePath, { now, warnings, options = {} }) {
  if (!isLegacySeenState(state)) return null;
  const entries = Object.keys(state.seen || {}).length;
  if (!entries) { state.seenFormat = SEEN_FORMAT; return null; }
  let backup;
  try {
    backup = await createBackup(config, { now, label: '-pre-seen-slim', ...(options.backupDirectory ? { directory: options.backupDirectory } : {}) });
  } catch (error) {
    warnings.push(createWarning('state', 'seen state', `kept the old seen format for now: the backup before slimming it failed (${errorSummary(error)})`));
    return null;
  }
  const bytesBefore = (await fs.stat(statePath).catch(() => null))?.size ?? null;
  slimSeenState(state, now);
  const pruned = pruneSeen(state, now, SEEN_RETENTION_DAYS);
  state.seenMigration = { at: now.toISOString(), format: SEEN_FORMAT, entriesBefore: entries, entriesAfter: Object.keys(state.seen).length, pruned, bytesBefore, backup: backup.file };
  warnings.push(createWarning('state', 'seen state', `slimmed ${entries} seen entries to the URL key, first sighting, and retry/baseline fields (${pruned} past the ${SEEN_RETENTION_DAYS}-day retention removed); backup first: ${backup.file}`, 'info'));
  return state.seenMigration;
}

async function optionallyRunCareerOps(config, runner = execFileAsync) {
  const source = config.sources.careerOps;
  if (!source?.enabled || !source.runScanFirst) return;
  await runner(process.execPath, ['scan.mjs', '--since', String(Math.max(1, Math.ceil(config.lookbackHours / 24)))], {
    cwd: source.projectDirectory,
    timeout: 20 * 60 * 1000,
  });
}

// A posting is inside the lookback window when its source dates it at or after the cutoff (a date-only
// value counts as the end of that local day, so yesterday's postings pass); a posting without any date
// counts as old.
export function insideLookbackWindow(job, cutoff, lookbackHours, timeZone = null) {
  const instant = freshnessInstant(job, timeZone);
  if (instant) return new Date(instant) >= cutoff;
  if (job?.sourceAgeDays != null) return Number(job.sourceAgeDays) * 24 <= Number(lookbackHours);
  return false;
}

// Collects every enabled built-in source. When `options.sourceStats` is an array, one entry per source
// ({ name, kind, ok, count, error }) is pushed so the report can count postings by source. With
// `options.baseline = { state, now, lookbackHours }`, a source flagged `baseline` that has never been
// collected before marks the postings older than the lookback window as seen (recorded under
// state.sourceBaselines) and returns only the ones inside the window, so a newly enabled list does not
// flood one report with its backlog while its genuinely new postings still go through. A posting that
// another source collected this run is never swallowed by a baseline.
export async function collectEnabledSources(config, cutoff, options = {}) {
  const warnings = options.warnings || [];
  const sourceStats = Array.isArray(options.sourceStats) ? options.sourceStats : null;
  const userAgent = config.network?.userAgent || 'DailyJobMatchAlert/0.1';
  const collectors = {
    simplify: collectSimplifyList,
    emailFiles: collectEmailFiles,
    himalaya: collectHimalaya,
    careerOps: collectCareerOps,
    githubList: collectGithubList,
    hackerNewsHiring: collectHackerNewsHiring,
    remoteOk: collectRemoteOk,
    theJobsApi: collectTheJobsApi,
    searchDiscovery: collectSearchDiscovery,
    ...options.collectors,
  };
  const sources = [];
  if (config.sources.simplifyInternships?.enabled) sources.push({
    name: 'SimplifyJobs Summer Internships',
    collect: () => collectors.simplify({
      ...config.sources.simplifyInternships, source: 'SimplifyJobs Summer Internships', roleType: 'internship', warnings,
    }),
  });
  if (config.sources.simplifyNewGrad?.enabled) sources.push({
    name: 'SimplifyJobs New Grad',
    collect: () => collectors.simplify({
      ...config.sources.simplifyNewGrad, source: 'SimplifyJobs New Grad', roleType: 'new_grad', warnings,
    }),
  });
  for (const list of githubLists(config)) {
    if (!list.enabled) continue;
    sources.push({ name: list.name, baseline: true, collect: () => collectors.githubList({ url: list.url, source: list.name, roleType: list.roleType, format: list.format, warnings, userAgent }) });
  }
  if (config.sources.hackerNewsHiring?.enabled !== false) sources.push({
    name: HACKER_NEWS_SOURCE, baseline: true,
    collect: () => collectors.hackerNewsHiring({ warnings, userAgent, now: options.baseline?.now }),
  });
  if (config.sources.remoteOk?.enabled !== false) sources.push({
    name: REMOTEOK_SOURCE, baseline: true,
    collect: () => collectors.remoteOk({ warnings, userAgent }),
  });
  if (config.sources.theJobsApi?.enabled === true) sources.push({
    name: THE_JOBS_API_SOURCE, baseline: true,
    collect: () => collectors.theJobsApi({ config, userAgent, readKey: options.readSearchKey }),
  });
  // Search discovery runs only with a key in private/search.json; without one it records an info line
  // and stays out of the source list (no stat row, no baseline taken). ATS boards its results point at
  // go to options.searchBoards for collectAtsBoardSources to register and poll.
  const search = searchSettings(config);
  if (search.enabled) {
    const key = SEARCH_PROVIDERS.includes(search.provider)
      ? await (options.readSearchKey || readSearchKey)(config, search.provider)
      : { apiKey: null, reason: `provider "${search.provider}" is not one of ${SEARCH_PROVIDERS.join(', ')}` };
    if (!key.apiKey) {
      warnings.push(createWarning('collector', SEARCH_DISCOVERY_SOURCE, `enabled but not run: ${key.reason}; nothing was searched`, 'info'));
    } else {
      const entry = {
        name: SEARCH_DISCOVERY_SOURCE, baseline: true, kind: 'search',
        collect: async () => {
          const result = await collectors.searchDiscovery({
            settings: search, apiKey: key.apiKey, now: options.baseline?.now || new Date(), timeZone: config.timeZone,
            usageFile: searchUsagePath(config), warnings, userAgent, ...(options.searchFetchImpl ? { fetchImpl: options.searchFetchImpl } : {}),
          });
          if (Array.isArray(options.searchBoards)) options.searchBoards.push(...(result.boards || []));
          entry.stat = result.report || null;
          return result.jobs;
        },
      };
      sources.push(entry);
    }
  }
  if (config.sources.emailFiles?.enabled) sources.push({
    name: 'Email files',
    collect: () => collectors.emailFiles(config.sources.emailFiles.directory, { warnings }),
  });
  if (config.sources.himalaya?.enabled) sources.push({
    name: 'Himalaya job-alert mailbox',
    collect: () => collectors.himalaya(config.sources.himalaya, cutoff),
  });
  if (config.sources.careerOps?.enabled) {
    if (config.sources.careerOps.runScanFirst) {
      try {
        await optionallyRunCareerOps(config, options.careerOpsRunner);
      } catch (error) {
        warnings.push(createWarning('collector', 'career-ops scan', errorSummary(error)));
      }
    }
    sources.push({
      name: 'career-ops history',
      collect: () => collectors.careerOps(config.sources.careerOps.scanHistoryPath, cutoff),
    });
  }

  const batches = await Promise.all(sources.map(async source => {
    try {
      const jobs = await source.collect();
      if (!Array.isArray(jobs)) throw new Error('collector returned a non-array result');
      return { source, jobs };
    } catch (error) {
      warnings.push(createWarning('collector', source.name, errorSummary(error)));
      return { source, jobs: [], error: errorSummary(error) };
    }
  }));
  const state = options.baseline?.state || null;
  const lookbackHours = Number(options.baseline?.lookbackHours ?? config.lookbackHours ?? 24);
  const isDeferred = job => Boolean(state) && deferredStatus(state, job).deferred;
  const needsBaseline = ({ source }) => source.baseline && state && !state.sourceBaselines?.[source.name];
  // Everything that reaches the normal flow this run: postings of established sources, plus the
  // in-window postings of sources that baseline tonight. A baseline may not mark any of these URLs.
  const normalUrls = new Set();
  for (const batch of batches) {
    for (const job of batch.jobs) {
      const url = canonicalUrl(job.url);
      if (url && (!needsBaseline(batch) || insideLookbackWindow(job, cutoff, lookbackHours, config.timeZone) || isDeferred(job))) normalUrls.add(url);
    }
  }
  const collected = [];
  for (const batch of batches) {
    const { source, jobs } = batch;
    const extra = source.stat ? { ...source.stat, kind: source.kind || 'builtin' } : {};
    if (batch.error) {
      sourceStats?.push({ name: source.name, kind: 'builtin', ...extra, ok: false, count: 0, error: batch.error });
      continue;
    }
    if (!needsBaseline(batch)) {
      sourceStats?.push({ name: source.name, kind: 'builtin', ...extra, ok: true, count: jobs.length, error: null });
      collected.push(...jobs);
      continue;
    }
    const at = (options.baseline.now || new Date()).toISOString();
    const fresh = jobs.filter(job => insideLookbackWindow(job, cutoff, lookbackHours, config.timeZone) || isDeferred(job));
    const old = jobs.filter(job => !fresh.includes(job) && !normalUrls.has(canonicalUrl(job.url)));
    for (const job of old) markJobSeen(state, { ...job, enrichment: 'source_baseline' }, at);
    state.sourceBaselines = { ...(state.sourceBaselines || {}), [source.name]: { baselinedAt: at, count: old.length } };
    warnings.push(createWarning('collector', source.name, `First collection recorded ${old.length} posting(s) older than the ${lookbackHours}-hour window as already seen (baseline); ${fresh.length} inside the window go through the normal flow`, 'info'));
    sourceStats?.push({ name: source.name, kind: 'builtin', ...extra, ok: true, count: fresh.length, jobCount: jobs.length, baselineCount: old.length, baseline: true, error: null });
    collected.push(...fresh);
  }
  return collected;
}

// Public ATS boards: discover new boards from this run's posting URLs, apply the manual entries from
// config.sources.atsBoards, poll every active board once, and record the first poll of a board as a
// baseline (its postings are marked seen, never scored). Returns the postings to score plus one stat row
// per board; the registry is persisted before anything is scored. Seeds (config.sources.atsBoards.seeds)
// and boards a search result pointed at (`searchBoards`) are registered the same way, with their own
// origin; a search hit also lets a quiet board be polled tonight instead of waiting for its weekly poll.
// Sources read from local files: they answer with the network down, so they do not count toward
// "every source failed".
const LOCAL_SOURCE_NAMES = new Set(['Email files', 'career-ops history']);

// Why this run counts as cut short by the network, or null: the ATS outage rule held (networkOutage), or
// every network source that was attempted (not skipped) failed.
export function incompleteRunReason({ networkOutage = null, sourceStats = [] } = {}) {
  if (networkOutage) return { reason: 'network_outage', detail: networkOutage.detail || networkOutage.message || NETWORK_OUTAGE_MESSAGE };
  const attempted = sourceStats.filter(stat => !LOCAL_SOURCE_NAMES.has(stat.name) && !stat.skipped);
  if (attempted.length && attempted.every(stat => stat.ok === false)) {
    const codes = [...new Set(attempted.map(stat => stat.errorCode || stat.error).filter(Boolean))].slice(0, 3);
    return { reason: 'all_sources_failed', detail: `All ${attempted.length} network source(s) failed${codes.length ? ` (${codes.join('; ')})` : ''}.` };
  }
  return null;
}

// state.incompleteRun = { date, reason, detail, at, firstAt, trigger } while the newest run was cut short;
// a run that collected normally clears it and leaves state.lastIncompleteRun (with resolvedAt) behind.
export function recordIncompleteRun(state, incomplete, { now, runDate, trigger }) {
  const previous = state.incompleteRun && typeof state.incompleteRun === 'object' ? state.incompleteRun : null;
  if (incomplete) {
    const sameDay = previous?.date === runDate;
    state.incompleteRun = { date: runDate, reason: incomplete.reason, detail: incomplete.detail, at: now.toISOString(), firstAt: sameDay ? previous.firstAt || previous.at : now.toISOString(), trigger };
    return state.incompleteRun;
  }
  if (previous) {
    state.lastIncompleteRun = { ...previous, resolvedAt: now.toISOString(), resolvedBy: trigger };
    delete state.incompleteRun;
  }
  return null;
}

// The report, warning, and notification text for a run whose board polls were cut off by this Mac's
// network (see collectAtsBoards). Null when the retry brought the boards back.
export const NETWORK_OUTAGE_MESSAGE = "This Mac's network dropped while the job boards were being polled, so ATS sources are missing from this run.";

export function networkOutageNotice(outage) {
  if (!outage?.persisting) return null;
  const why = outage.reason === 'clock_jump' ? `the Mac slept for about ${Math.round(outage.clockJumpMs / 60_000)} minutes mid-run` : `${outage.failed} of ${outage.attempted} boards failed without an answer`;
  return `${NETWORK_OUTAGE_MESSAGE} ${outage.missing} board(s) could not be reached (${why}; ${causeTallyText(outage.causes)}; retried after ${Math.round(outage.retryDelayMs / 1000)} s). They were not counted as failing and will be polled on the next run.`;
}

export async function collectAtsBoardSources(config, state, collectedJobs, { now, warnings, sourceStats, fetchImpl, searchBoards = [], clock = null, sleep = null, retryDelayMs = null, onRegistryRestored = null } = {}) {
  const settings = config.sources.atsBoards || {};
  if (settings.enabled === false) return { jobs: [], results: [], registry: null, outage: null };
  const file = registryPath(config);
  const registry = await readRegistry(file, fs, { restore: true, now, onRestore: onRegistryRestored });
  const repaired = undoOutageFailures(registry, now);
  if (repaired.boards) warnings.push(createWarning('collector', 'ATS boards', `took back ${repaired.boards} failure count(s) recorded during an earlier network outage (${repaired.runs.map(run => run.at).join(', ')}); those boards are polled normally again`, 'info'));
  const euBoards = repointGreenhouseEuBoards(registry);
  if (euBoards.repointed.length) warnings.push(createWarning('collector', 'ATS boards', `pointed ${euBoards.repointed.length} EU Greenhouse board(s) at ${GREENHOUSE_API_HOST} (boards-api.eu.greenhouse.io does not resolve)${euBoards.woken.length ? `; ${euBoards.woken.length} left dormancy` : ''}: ${euBoards.repointed.join(', ')}`, 'info'));
  registerBoards(registry, discoverBoards(collectedJobs), { now, origin: 'discovered' });
  applySeedBoards(registry, settings.seeds, { now, warnings });
  const searchAdded = registerBoards(registry, searchBoards, { now, origin: 'search_discovery' });
  if (searchAdded.length) warnings.push(createWarning('collector', SEARCH_DISCOVERY_SOURCE, `registered ${searchAdded.length} new ATS board(s) from search results: ${searchAdded.slice(0, 5).join(', ')}${searchAdded.length > 5 ? ', …' : ''}`, 'info'));
  applyConfigBoards(registry, settings.boards, { now });
  const snapshotFile = snapshotPath(config);
  const snapshots = await readSnapshots(snapshotFile);
  const polled = await collectAtsBoards({
    registry, snapshots, settings, network: config.network, now, lookbackHours: config.lookbackHours, timeZone: config.timeZone, warnings,
    isSeen: job => isJobSeen(state, job),
    isDeferred: job => deferredStatus(state, job).deferred,
    excludeUrls: new Set(collectedJobs.map(job => canonicalUrl(job.url)).filter(Boolean)),
    wakeKeys: new Set(searchBoards.map(board => board.key)),
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(clock ? { clock } : {}),
    ...(sleep ? { sleep } : {}),
    // sources.atsBoards.outageRetryDelaySeconds (default 60) sets the wait before the outage retry.
    ...(retryDelayMs != null ? { retryDelayMs } : Number.isFinite(Number(settings.outageRetryDelaySeconds)) && settings.outageRetryDelaySeconds !== null ? { retryDelayMs: Math.max(0, Number(settings.outageRetryDelaySeconds)) * 1000 } : {}),
  });
  const outage = polled.outage;
  if (outage?.persisting) warnings.push(createWarning('collector', 'ATS boards', networkOutageNotice(outage)));
  else if (outage) warnings.push(createWarning('collector', 'ATS boards', `${outage.failed} of ${outage.attempted} boards failed without an answer (${causeTallyText(outage.causes)})${outage.clockJumpMs ? ` after the Mac slept for about ${Math.round(outage.clockJumpMs / 60_000)} minutes` : ''}; retried after ${Math.round(outage.retryDelayMs / 1000)} s and ${outage.recovered} came back. Boards still failing were counted as usual.`, 'info'));
  for (const job of polled.baseline) markJobSeen(state, { ...job, enrichment: 'ats_baseline' }, now.toISOString());
  await writeRegistry(file, registry);
  try {
    await writeSnapshots(snapshotFile, polled.snapshots, registry);
  } catch (error) {
    warnings.push(createWarning('collector', 'ATS boards', `could not save tonight's board snapshots (${errorSummary(error)}); tomorrow's boards fall back to posting dates`));
  }
  for (const result of polled.results) {
    sourceStats?.push({ name: result.label, kind: 'ats', key: result.key, ok: result.ok, count: result.newCount, jobCount: result.jobCount, baseline: result.baseline, baselineCount: result.baselineCount, skipped: result.skipped, notModified: result.notModified, dormant: result.dormant, quiet: result.quiet, error: result.error, errorCode: result.errorCode || null, outage: result.outage === true, freshnessRule: result.freshnessRule, snapshotReason: result.snapshotReason, newSinceLastPoll: result.newSinceLastPoll, snapshotExcluded: result.snapshotExcluded });
  }
  return { jobs: polled.jobs, results: polled.results, registry, outage };
}

// Replaces each Zapply link with the employer URL it redirects to; failures keep the Zapply link.
export async function resolveZapplyJobs(jobs, { network = true, fetchImpl = undefined, concurrency = 3, userAgent, timeoutMs } = {}) {
  const failures = [];
  const resolved = await mapLimit(jobs, Math.max(1, concurrency), async job => {
    if (!isZapplyLink(job.url)) return job;
    const result = await resolveZapplyLink(job.url, { network, ...(fetchImpl ? { fetchImpl } : {}), ...(userAgent ? { userAgent } : {}), ...(timeoutMs ? { timeoutMs } : {}) });
    if (!result.url) {
      if (network) failures.push({ url: job.url, reason: result.reason });
      return job;
    }
    return { ...job, url: result.url, originalUrl: job.url, zapplyUrl: job.url, zapplyResolvedVia: result.via };
  });
  return { jobs: resolved, failures };
}

export function dedupeByUrl(jobs, dropped = null) {
  return dedupe(jobs, dropped);
}

const isSearchCopy = job => job?.sourceKind === SEARCH_SOURCE_KIND;

// A search result that another source also collected is dropped whole: the list or ATS copy carries the
// real company, location, and date. `dropped` (optional) receives one entry per discarded search copy.
function dedupe(jobs, dropped = null) {
  const found = new Map();
  for (const job of jobs) {
    if (!job) continue;
    const url = canonicalUrl(job.url);
    if (!url) continue;
    const key = sha256(url);
    const existing = found.get(key);
    if (existing && isSearchCopy(job) !== isSearchCopy(existing)) {
      const [search, kept] = isSearchCopy(job) ? [job, existing] : [existing, job];
      dropped?.push({ url, source: search.source, keptSource: kept.source });
      found.set(key, { ...kept, url });
      continue;
    }
    // A second copy of the same posting only adds what it knows; blank fields never erase filled ones.
    const filled = Object.fromEntries(Object.entries(job).filter(([, value]) => value != null && value !== ''));
    found.set(key, existing ? {
      ...existing,
      ...filled,
      source: [...new Set(`${existing.source}|${job.source}`.split('|'))].join(' | '),
      company: job.company || existing.company,
      // The longer description wins, and its markup comes with it.
      ...(String(job.description || '').length > String(existing.description || '').length
        ? { description: job.description, descriptionHtml: job.descriptionHtml }
        : { description: existing.description, descriptionHtml: existing.descriptionHtml }),
      url,
    } : { ...job, url });
  }
  return [...found.values()];
}

// Two tracked links that resolve to the same posting must not become two report rows; the first one wins
// and inherits the other's source label.
export function dedupeByFinalUrl(jobs) {
  const kept = new Map();
  const dropped = [];
  for (const job of jobs) {
    const key = sha256(canonicalUrl(job.finalUrl || job.url) || job.url);
    const existing = kept.get(key);
    if (!existing) {
      kept.set(key, job);
      continue;
    }
    if (isSearchCopy(job) !== isSearchCopy(existing)) {
      const [search, winner] = isSearchCopy(job) ? [job, existing] : [existing, job];
      kept.set(key, winner);
      dropped.push({ url: search.originalUrl || search.url, finalUrl: search.finalUrl || search.url, source: search.source, duplicateOf: winner.originalUrl || winner.url, search: true });
      continue;
    }
    const sources = [...new Set(`${existing.source}|${job.source}`.split('|').map(item => item.trim()).filter(Boolean))];
    kept.set(key, { ...existing, source: sources.join(' | ') });
    dropped.push({ url: job.originalUrl || job.url, finalUrl: job.finalUrl || job.url, source: job.source, duplicateOf: existing.originalUrl || existing.url });
  }
  return { jobs: [...kept.values()], dropped };
}

// Reviewed postings over the last `days` application dates, counted from the stored day payloads (the
// same 90 days the payloads are kept for): the other days' stored totals plus today's merged total. No
// longer history is kept, so the Run Summary says "last 90 days", not "all time".
export function usageParseEmptyWarning(count) {
  return createWarning('llm', 'usage log', `usage parse empty: ${Number(count)} successful Claude call(s) returned no readable modelUsage; their tokens are not counted in the usage log`);
}

// What happened to this run's postings, for the Run Summary and Run Details: scored by which engine and
// model (local scores counted apart), deferred (budget and quota), prefiltered and prescreened out, and expired.
export function runCounts({ evaluated = [], budget = {}, quotaDeferred = [], prefiltered = {}, expiredBacklogCount = 0, prescreenedOut = 0 }) {
  const scored = new Map();
  let local = 0;
  for (const job of evaluated) {
    if (job.semanticReviewed && job.scoringModel) {
      const key = `${job.scoringEngine || 'claude'} · ${job.scoringModel}`;
      scored.set(key, (scored.get(key) || 0) + 1);
    } else if (job.matchLevel === 'unreviewed' || job.scoringEngine === 'local_fallback') local += 1;
  }
  return {
    scoredByModel: [...scored.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
    localScores: local,
    deferred: { budget: (budget.deferred || []).length, quota: quotaDeferred.length },
    prescreenedOut: Number(prescreenedOut || 0),
    prefilteredOut: { title: (prefiltered.titleExcluded || []).length, location: (prefiltered.locationExcluded || []).length },
    expired: Number(expiredBacklogCount || 0),
  };
}

// One line for the report header when a quota limit cost the run something: postings went unreviewed
// (deferred, or left with local scores), or another engine (Codex) took over. A step down inside the
// Claude family (Fable to Opus) that still reviewed every posting is only a Run Details line. Null otherwise.
export function quotaNote(quota, deferredByQuota = 0) {
  // A signed-out Claude has its own banner and header line (meta.authExpired), not a quota line.
  const events = (quota?.events || []).filter(event => event.kind !== 'auth_expired' && (event.action !== 'skipped' || event.kind === 'modelWeeklyLimit'));
  if (!events.length) return null;
  const costly = events.some(event => ['deferred', 'fallback-engine', 'local-fallback'].includes(event.action));
  if (!deferredByQuota && !costly) return null;
  const takeover = [...events].reverse().find(event => event.action === 'fallback-engine' || event.action === 'downgraded');
  const who = takeover ? String(takeover.detail || '').replace(/^switched to /, '').replace(/ \(.*\)$/, '') : null;
  const limit = describeQuota([...events].reverse().find(event => event.kind !== 'model_unavailable') || events.at(-1));
  if (deferredByQuota) return `Quota: ${limit}. ${deferredByQuota} posting(s) were not reviewed because of it and wait for the next run${who ? `; ${who} took over the rest` : '; no engine took over'}.`;
  return `Quota: ${limit}. ${who ? `${who} took over` : 'The run continued'}; every posting was reviewed.`;
}

// How many postings a model reviewed this run, new ones and catch-up ones apart (a catch-up posting the
// engine deferred again is not counted).
export function reviewSplit(evaluated, budget) {
  const catchUrls = new Set((budget?.catchUp?.jobs || []).map(job => job.url));
  let reviewedNew = 0;
  let reviewedCatchUp = 0;
  for (const job of evaluated) {
    if (!job.semanticReviewed) continue;
    if (catchUrls.has(job.url)) reviewedCatchUp += 1;
    else reviewedNew += 1;
  }
  return { reviewedNew, reviewedCatchUp, candidates: budget?.catchUp?.candidates || 0, selected: budget?.catchUp?.reviewed || 0 };
}

export const REVIEWED_WINDOW_DAYS = 90;
export async function reviewedInLastDays(config, date, todayCount, now = new Date(), days = REVIEWED_WINDOW_DAYS) {
  const cutoff = new Date(now.getTime() - Number(days) * 24 * 60 * 60 * 1000).getTime();
  let total = Number(todayCount || 0);
  for (const other of await listReportPayloadDates(config)) {
    if (other === date) continue;
    const timestamp = new Date(`${other}T23:59:59Z`).getTime();
    if (!Number.isFinite(timestamp) || timestamp < cutoff) continue;
    try {
      total += payloadReviewedCount((await readPayloadFile(config.root, other))?.payload);
    } catch {}
  }
  return total;
}

function statePathFor(config) {
  return path.join(config.root, 'state', 'state.json');
}

// Atomic, keeping the three previous generations (state.json.1 … .3); the seen count is recorded for the
// next run's integrity check.
async function writeState(statePath, state) {
  // Compact: indentation alone made up a large share of the file once it held a hundred thousand entries.
  await writeJsonAtomic(statePath, state, { backups: STATE_BACKUP_GENERATIONS, indent: 0 });
  await recordSeenCount(path.dirname(path.dirname(statePath)), seenCountOf(state)).catch(error => console.warn(`Could not record the seen count in state/integrity.json: ${errorSummary(error)}`));
}

async function buildXlsx(payloadPath, xlsxPath, cwd) {
  const xlsxBuilder = fileURLToPath(new URL('./report-xlsx.mjs', import.meta.url));
  await execFileAsync(process.execPath, [xlsxBuilder, payloadPath, xlsxPath], { cwd, timeout: 2 * 60 * 1000 });
}

// One payload file per application date holds everything reported for that day so far. Every run merges
// its own findings into it and renders the report from the merged whole, so a rerun that finds nothing
// new reproduces the earlier report instead of replacing it with an empty one. `complete` flips to true
// once both the HTML and the XLSX exist; an incomplete file is rebuilt at the start of the next run.
export function reportPayloadPath(config, date) {
  return path.join(config.root, 'state', `${REPORT_PAYLOAD_PREFIX}${date}.json`);
}

// A payload past 30 days is stored gzipped (src/payload-store.mjs); either form is read here.
export async function readReportPayload(config, date) {
  const read = await readPayloadFile(config.root, date);
  if (!read) return null;
  const payload = read.payload;
  if (!payload?.meta?.date || !Array.isArray(payload.matches) || !Array.isArray(payload.reviewed)) {
    throw new Error('payload lacks meta.date, matches[], or reviewed[]');
  }
  return payload;
}

// The stored payload is slim (src/payload-store.mjs): full JDs only for the postings that went to the final
// review; the run keeps working on its full in-memory copy.
async function writeReportPayload(config, payload) {
  const stored = slimPayload(payload);
  const { file } = await writePayloadFile(config.root, stored);
  // The hub's Reports list and Status page read state/reports-index.json and state/status-summary.json
  // instead of the payloads; a failure here only costs the hub one payload read (it rebuilds a stale
  // entry), so it never fails the run.
  await updateReportsIndex(config.root, stored).catch(error => console.warn(`Could not update state/reports-index.json: ${errorSummary(error)}`));
  await updateStatusSummary(config.root, stored).catch(error => console.warn(`Could not update state/status-summary.json: ${errorSummary(error)}`));
  return file;
}

export async function listReportPayloadDates(config) {
  return (await listPayloadFiles(config.root)).map(item => item.date).sort();
}

// Payloads past 30 days are gzipped and, past the retention period (Settings → Pipeline, default 90 days,
// the same as the seen state), cut to their matches and Run Summary (src/payload-maintenance.mjs).
export async function compactAgedPayloads(config, now = new Date()) {
  return maintainPayloads(config.root, { now, retention: retentionDays(config), mode: 'aged' });
}

export { reportJobKey };

async function removeReportPayload(config, date) {
  await fs.rm(payloadFilePath(config.root, date), { force: true });
  await fs.rm(payloadFilePath(config.root, date, { gzip: true }), { force: true });
}

// When the same posting is reported twice in one day, keep the copy with more information: a semantic
// review beats a local score, a longer captured description beats a shorter one, and otherwise the newer
// copy wins.
export function preferReportJob(existing, incoming) {
  const rank = job => (job.semanticReviewed ? 2 : 0) + (String(job.description || '').length > 0 ? 1 : 0);
  if (rank(incoming) !== rank(existing)) return rank(incoming) > rank(existing) ? incoming : existing;
  const incomingLength = String(incoming.description || '').length;
  const existingLength = String(existing.description || '').length;
  return incomingLength >= existingLength ? incoming : existing;
}

export function mergeReviewedJobs(existing, incoming) {
  const merged = new Map(existing.map(job => [reportJobKey(job), job]));
  for (const job of incoming) {
    const key = reportJobKey(job);
    const current = merged.get(key);
    merged.set(key, current ? preferReportJob(current, job) : job);
  }
  return [...merged.values()];
}

async function renderReports(config, payload, options = {}) {
  const { meta, matches, reviewed } = payload;
  const paths = await writeReports(matches, reviewed, meta, config.outputDirectory);
  const result = {
    runDirectory: paths.runDirectory,
    htmlPath: paths.htmlPath,
    xlsxPath: null,
    attemptedXlsxPath: null,
    xlsxError: null,
    xlsxFailurePath: path.join(paths.runDirectory, 'XLSX-FAILED.txt'),
  };
  try {
    if (config.reports?.xlsx?.enabled !== false) {
      result.attemptedXlsxPath = path.join(paths.runDirectory, `${paths.reportBaseName}.xlsx`);
      try {
        await (options.xlsxBuilder || buildXlsx)(paths.payloadPath, result.attemptedXlsxPath, config.root);
        result.xlsxPath = result.attemptedXlsxPath;
      } catch (error) {
        result.xlsxError = error;
      }
    }
  } finally {
    await fs.rm(paths.temporaryDirectory, { recursive: true, force: true });
  }
  if (!result.xlsxError) await fs.rm(result.xlsxFailurePath, { force: true });
  return result;
}

async function markPayloadComplete(config, payload, state, successAt) {
  payload.complete = true;
  await writeReportPayload(config, payload);
  state.lastSuccessfulRun = successAt;
  await writeState(statePathFor(config), state);
}

// Payload files left incomplete by an earlier day (its XLSX failed, or the run died before rendering) are
// rebuilt here without collecting or scoring anything. The current application date is skipped because
// the normal flow below merges into it and renders it anyway.
export async function recoverIncompleteReports(config, state, options = {}) {
  const warnings = options.warnings || [];
  const recovered = [];
  for (const date of await listReportPayloadDates(config)) {
    if (date === options.currentDate) continue;
    let payload;
    try {
      payload = await readReportPayload(config, date);
    } catch (error) {
      warnings.push(createWarning('report', 'report payload', `Discarded an unreadable ${REPORT_PAYLOAD_PREFIX}${date}.json: ${errorSummary(error)}`));
      await removeReportPayload(config, date);
      continue;
    }
    if (!payload || payload.complete === true) continue;
    const rendered = await renderReports(config, payload, options).catch(error => ({ xlsxError: error, htmlPath: null, xlsxPath: null }));
    if (rendered.xlsxError) {
      warnings.push(createWarning('report', 'report payload', `Could not rebuild the ${date} reports from ${REPORT_PAYLOAD_PREFIX}${date}.json; it was kept for the next run: ${errorSummary(rendered.xlsxError)}`));
      recovered.push({ date, recovered: false, htmlPath: rendered.htmlPath, xlsxPath: null });
      continue;
    }
    await markPayloadComplete(config, payload, state, payload.meta.lastUpdatedAt || payload.meta.generatedAt || state.lastSuccessfulRun);
    warnings.push(createWarning('report', 'report payload', `Rebuilt the ${date} HTML and XLSX from ${REPORT_PAYLOAD_PREFIX}${date}.json (update #${payload.meta.runsToday || 1} of that day); no postings were collected or scored again`));
    recovered.push({ date, recovered: true, htmlPath: rendered.htmlPath, xlsxPath: rendered.xlsxPath });
  }
  return recovered;
}

// Second freshness check, after enrichment: a posting whose own publish time is known to the minute
// (board APIs, JSON-LD datePosted with a clock time) must fall inside the lookback window; day-level
// sources keep the lenient rule. Dropped postings are not marked seen, so a still-old posting is dropped
// again next run and a deferred one is never dropped.
export function applyFreshnessRecheck(jobs, cutoff, isDeferred = () => false) {
  const kept = [];
  const dropped = [];
  for (const job of jobs) {
    const precise = holdsToExactWindow(job) && !isDeferred(job);
    if (precise && new Date(job.postedAt) < cutoff) dropped.push(job);
    else kept.push(job);
  }
  return { jobs: kept, dropped };
}

// Run Details "Freshness": how board postings were judged (snapshot of the previous poll or posting dates),
// how many postings already on the board last night were left out, how many reviewed postings were carried
// over, and the posting dates corrected for lying in the future.
export function freshnessMeta({ sourceStats = [], evaluated = [], futureCorrections = [], includeCarriedOver = true } = {}) {
  const boards = (sourceStats || []).filter(stat => stat?.kind === 'ats' && !stat.skipped && stat.ok !== false);
  const fallbackReasons = {};
  for (const stat of boards.filter(item => item.freshnessRule === 'date')) {
    const reason = stat.snapshotReason || 'no snapshot';
    fallbackReasons[reason] = (fallbackReasons[reason] || 0) + 1;
  }
  return {
    snapshotBoards: boards.filter(stat => stat.freshnessRule === 'snapshot').length,
    dateBoards: boards.filter(stat => stat.freshnessRule === 'date').length,
    fallbackReasons,
    newSinceLastPoll: boards.reduce((sum, stat) => sum + Number(stat.newSinceLastPoll || 0), 0),
    snapshotExcluded: boards.reduce((sum, stat) => sum + Number(stat.snapshotExcluded || 0), 0),
    carriedOver: evaluated.filter(job => job.carriedOver).length,
    includeCarriedOver,
    futureCorrected: futureCorrections.length,
    futureCorrections: futureCorrections.slice(0, 50),
  };
}

// What the report and the hub show about quota handling: every event of this run, the model and engine
// that ended up scoring, and how many postings the refusal pushed to the next run.
export function summarizeQuota(events, policy, config, deferredCount = 0) {
  const last = events.length ? events[events.length - 1] : null;
  const configuredModel = resolveModelFor(config);
  const downgrade = [...events].reverse().find(event => event.action === 'downgraded');
  const fallback = [...events].reverse().find(event => event.action === 'fallback-engine');
  return {
    events,
    lastEvent: last,
    effectiveEngine: fallback ? policy.fallbackEngine : (normalizeEngineId(config.semanticMatching?.engine || 'claude') || 'claude'),
    effectiveModel: fallback ? null : downgrade ? String(downgrade.detail || '').replace(/^switched to /, '') : configuredModel,
    configuredModel,
    modelLadder: policy.modelLadder,
    fallbackEngine: policy.fallbackEngine,
    deferredByQuota: deferredCount,
    banner: bannerFor(events, deferredCount, config.timeZone || 'America/Chicago'),
  };
}

function resolveModelFor(config) {
  const semantic = config.semanticMatching || {};
  const engineId = normalizeEngineId(semantic.engine || 'claude') || 'claude';
  return resolveModel(semantic, engineId);
}

// A report banner only for an account-wide refusal (or a ladder that ran out), never for a wait that
// succeeded or a model downgrade, which Run Details already explains.
function bannerFor(events, deferredCount, timeZone) {
  const halted = [...events].reverse().find(event => event.action === 'deferred' || event.action === 'fallback-engine');
  if (!halted) return null;
  const parts = [describeQuota(halted, { timeZone })];
  if (halted.action === 'fallback-engine') parts.push(`the rest of the run was scored by ${halted.detail?.replace(/^switched to /, '') || 'the fallback engine'}`);
  else if (deferredCount) parts.push(`${deferredCount} posting(s) were deferred to the next run and are not lost`);
  return parts.join('; ');
}

export function finalizeCompany(job) {
  const resolved = resolveCompanyName(job);
  return { ...job, company: resolved.name || job.company || '', companySource: resolved.source, companyUncertain: resolved.uncertain, companyCandidates: resolved.candidates };
}

// How old a posting is, in hours, by its posting date (a date-only value counts as the end of that local
// day, so the age can read as zero for today's postings); only a posting with no date at all is aged by
// its discovery time.
export function postingAgeHours(job, now = new Date(), timeZone = null) {
  const basis = ageBasisInstant(job, timeZone);
  if (!basis) return null;
  const stamp = new Date(basis).getTime();
  return Number.isFinite(stamp) ? Math.max(0, (now.getTime() - stamp) / 3_600_000) : null;
}

// Freshness bucket: 0 for postings inside the lookback window (tonight's), 1 for anything older (the
// backlog), 2 for postings whose source gives no date at all (Oracle Cloud recruiting pages and the like),
// which rank after every dated posting.
export function freshnessBucket(job, now = new Date(), lookbackHours = 24, timeZone = null) {
  if (isUndated(job)) return 2;
  const age = postingAgeHours(job, now, timeZone);
  return age == null || age <= Number(lookbackHours) ? 0 : 1;
}

// How many nights an undated posting may be deferred before the pipeline stops carrying it.
export const UNDATED_DEFERRAL_NIGHTS = 2;

// Deferred postings that enrichment has now dated past the grace period leave the backlog unscored and
// unseen; the next collection drops them by the lookback window on its own.
export function applyBacklogExpiry(jobs, state, now = new Date(), maxAgeHours = 48, { timeZone = null } = {}) {
  const kept = [];
  const expired = [];
  for (const job of jobs) {
    const age = postingAgeHours(job, now, timeZone);
    if (deferredStatus(state, job).deferred && age != null && age > Number(maxAgeHours)) { clearDeferred(state, job); expired.push(job); }
    else kept.push(job);
  }
  return { jobs: kept, expired };
}

// Keeps the best `limit` local candidates for the engine (0 or a non-number means no limit). Ranking:
// the freshness bucket (tonight's postings, then last night's backlog, then postings with no date), then local
// best score with a bonus per deferral, and a twice-deferred posting ahead of its bucket-mates. An undated
// posting that misses the budget for the third night running is not deferred again: it is marked seen and
// reported as abandoned. Non-candidates (no role relevance or a hard blocker) never reach the engine and pass
// through as-is. With `rankByPrescreen` (an enforced prescreen), the prescreen score takes the local score's
// place inside each freshness bucket.
//
// Catch-up (2026-10-29): postings an earlier run held because the engine was unavailable (deferral reason
// 'auth' or 'quota', src/state.mjs CATCH_UP_REASONS) do not compete with this run's postings. They form a lane
// of their own after the main budget: only those whose posting date is at most `catchUpMaxAgeHours` (48) old,
// ranked the same way, at most `catchUpLimit` of them (semanticMatching.catchUpBudget, default 40, 0 = no
// limit); older ones expire unscored and unseen, the rest wait (same reason) for the next run. The engine
// reviews them after the run's own postings.
export function applyReviewBudget(jobs, state, configuredLimit, now = new Date(), { lookbackHours = 24, timeZone = null, undatedNights = UNDATED_DEFERRAL_NIGHTS, rankByPrescreen = false, catchUpLimit = DEFAULT_CATCH_UP_BUDGET, catchUpMaxAgeHours = CATCH_UP_MAX_AGE_HOURS } = {}) {
  const limit = configuredLimit == null || configuredLimit === '' ? DEFAULT_MAX_REVIEWED_PER_RUN : Math.max(0, Math.floor(Number(configuredLimit)) || 0);
  const catchLimit = catchUpBudgetOf(catchUpLimit);
  const candidates = jobs.filter(isSemanticCandidate);
  const others = jobs.filter(job => !isSemanticCandidate(job));
  const rankScore = job => (rankByPrescreen && Number.isFinite(job.prescreenScore) ? job.prescreenScore : Number(job.bestScore) || 0);
  const order = (a, b) => (a.bucket - b.bucket)
    || (Number(b.deferredCount >= 2) - Number(a.deferredCount >= 2))
    || (Number(isEarlyCareerPriority(b.job)) - Number(isEarlyCareerPriority(a.job)))
    || (rankScore(b.job) + 10 * b.deferredCount) - (rankScore(a.job) + 10 * a.deferredCount);
  const entries = candidates.map(job => {
    const status = deferredStatus(state, job);
    return { job, deferredCount: status.deferredCount, reason: status.reason, catchUp: CATCH_UP_REASONS.includes(status.reason), bucket: freshnessBucket(job, now, lookbackHours, timeZone) };
  });
  const ranked = entries.filter(entry => !entry.catchUp).sort(order);
  const kept = limit > 0 ? ranked.slice(0, limit) : ranked;
  const missed = limit > 0 ? ranked.slice(limit) : [];
  const abandoned = missed.filter(entry => entry.bucket === 2 && entry.deferredCount >= Number(undatedNights));
  const deferred = missed.filter(entry => !abandoned.includes(entry));
  // The catch-up lane.
  const lane = entries.filter(entry => entry.catchUp);
  const tooOld = entry => { const age = postingAgeHours(entry.job, now, timeZone); return age == null || age > Number(catchUpMaxAgeHours); };
  const catchExpired = lane.filter(tooOld);
  const catchRanked = lane.filter(entry => !tooOld(entry)).sort(order);
  const catchKept = catchLimit > 0 ? catchRanked.slice(0, catchLimit) : catchRanked;
  const catchWaiting = catchLimit > 0 ? catchRanked.slice(catchLimit) : [];
  const at = now.toISOString();
  for (const entry of [...kept, ...catchKept, ...catchExpired]) clearDeferred(state, entry.job);
  for (const entry of deferred) markDeferred(state, entry.job, at);
  for (const entry of catchWaiting) markDeferred(state, entry.job, at, entry.reason);
  for (const entry of abandoned) { clearDeferred(state, entry.job); markJobSeen(state, { ...entry.job, enrichment: 'undated_abandoned' }, at); }
  const ranking = [...ranked, ...catchRanked, ...catchExpired].map(entry => ({ url: entry.job.url, bucket: entry.bucket, bestScore: Number(entry.job.bestScore) || 0, deferredCount: entry.deferredCount, ...(entry.catchUp ? { catchUp: entry.reason } : {}), kept: kept.includes(entry) || catchKept.includes(entry), abandoned: abandoned.includes(entry), ...(catchExpired.includes(entry) ? { expired: true } : {}) }));
  return {
    jobs: [...others, ...kept.map(entry => entry.job), ...catchKept.map(entry => entry.job)], deferred: deferred.map(entry => entry.job), abandoned: abandoned.map(entry => entry.job),
    candidateCount: candidates.length, inWindowCount: ranked.filter(entry => entry.bucket === 0).length, undatedCount: ranked.filter(entry => entry.bucket === 2).length,
    reviewedCount: kept.length + catchKept.length, newReviewedCount: kept.length, limit, ranking,
    catchUp: { candidates: lane.length, reviewed: catchKept.length, waiting: catchWaiting.length, expired: catchExpired.length, limit: catchLimit, maxAgeHours: Number(catchUpMaxAgeHours), jobs: catchKept.map(entry => entry.job), waitingJobs: catchWaiting.map(entry => entry.job), expiredJobs: catchExpired.map(entry => entry.job) },
  };
}

// One entry per application date (a same-day rerun overwrites its own), last seven kept. Returns the
// alert when the in-window candidates have exceeded a positive budget on the last three nights.
export function recordBudgetHistory(state, { date, at, candidates, inWindow, limit, reviewed }) {
  const history = (Array.isArray(state.budgetHistory) ? state.budgetHistory : []).filter(entry => entry && entry.date !== date);
  history.push({ date, at, candidates: Number(candidates) || 0, inWindow: Number(inWindow) || 0, limit: Number(limit) || 0, reviewed: Number(reviewed) || 0 });
  history.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  state.budgetHistory = history.slice(-BUDGET_HISTORY_NIGHTS);
  const recent = state.budgetHistory.slice(-BUDGET_ALERT_NIGHTS);
  const over = recent.length === BUDGET_ALERT_NIGHTS && recent.every(entry => entry.limit > 0 && entry.inWindow > entry.limit);
  if (!over) return null;
  const curve = recent.map(entry => `${entry.date}: ${entry.inWindow}/${entry.limit}`).join(', ');
  return {
    nights: BUDGET_ALERT_NIGHTS,
    message: `Candidates inside the lookback window have exceeded the review budget for ${BUDGET_ALERT_NIGHTS} nights in a row (${curve}); raise semanticMatching.maxReviewedPerRun or tighten the prefilter`,
    history: state.budgetHistory,
  };
}

// The same requisition listed on several career-site paths (Workday multi-site postings): one company,
// one normalized title, one location, different URLs. The copy with the most description becomes the
// card; the others ride along as alternates. URL dedupe is untouched; this affects only the card and
// the review (one call instead of several).
const REQUISITION_ID = /\s*[\[(]?\b(?:R|JR|REQ|ID)?[-_ ]?\d{4,}[-_]?\d*\b[\])]?/gi;
function duplicateKey(job) {
  const company = String(job.company || '').toLowerCase().replace(/\b(?:inc|llc|ltd|corp|corporation|company|co|holdings|group|limited)\b\.?/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const title = String(job.title || '').toLowerCase().replace(REQUISITION_ID, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const location = normalizeLocation(job.location || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return company && title ? `${company}|${title}|${location}` : null;
}

export function mergeNearDuplicates(jobs) {
  const groups = new Map();
  const order = [];
  for (const job of jobs) {
    const key = duplicateKey(job);
    if (!key) { order.push({ primary: job, others: [] }); continue; }
    if (!groups.has(key)) { const group = { primary: job, others: [] }; groups.set(key, group); order.push(group); continue; }
    groups.get(key).others.push(job);
  }
  const merged = [];
  const report = [];
  let mergedCount = 0;
  for (const group of order) {
    if (!group.others.length) { merged.push(group.primary); continue; }
    const all = [group.primary, ...group.others];
    const best = [...all].sort((a, b) => String(b.description || '').length - String(a.description || '').length || String(a.postedAt || '').localeCompare(String(b.postedAt || '')))[0];
    const rest = all.filter(job => job !== best);
    const sources = [...new Set(all.flatMap(job => String(job.source || '').split(' | ')).map(item => item.trim()).filter(Boolean))];
    merged.push({ ...best, source: sources.join(' | '), alternates: [...(best.alternates || []), ...rest.map(job => ({ url: job.url, source: job.source || null, location: job.location || null }))] });
    mergedCount += rest.length;
    report.push({ primary: best.url, alternates: rest.map(job => job.url) });
  }
  return { jobs: merged, mergedCount, groups: report };
}

// Keeps the best `limit` local candidates for the engine

// Postings an earlier run scored only locally because Claude was signed out (before the run-start check
// deferred them: the 2026-10-28 and 10-29 nights marked them unreviewed and seen) go back into the queue
// once: their seen entries are forgotten and they are deferred with reason 'auth', so the next run collects
// them again and reviews them first. Only days whose payload shows the signed-out check, and only postings
// still inside the deferral window. Each day is handled once (state.authRequeue).
export async function requeueSignedOutPostings(config, state, { now = new Date(), maxAgeHours = 72, timeZone = null } = {}) {
  state.authRequeue = state.authRequeue && typeof state.authRequeue === 'object' && !Array.isArray(state.authRequeue) ? state.authRequeue : {};
  const oldest = new Date(now.getTime() - (Number(maxAgeHours) + 48) * 3_600_000).toISOString().slice(0, 10);
  const requeued = [];
  for (const date of await listReportPayloadDates(config)) {
    if (date < oldest || state.authRequeue[date]) continue;
    let payload;
    try { payload = await readReportPayload(config, date); } catch { continue; }
    if (!payload || !wasSignedOut(payload.meta)) continue;
    const at = now.toISOString();
    let count = 0;
    const seenKeys = new Set();
    for (const job of [...(payload.matches || []), ...(payload.reviewed || [])]) {
      if (!isNotReviewed(job) || job.semanticReviewed) continue;
      const key = canonicalUrl(job.url) || job.url;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const age = postingAgeHours(job, now, timeZone);
      if (age == null || age > Number(maxAgeHours)) continue;
      forgetSeen(state, job);
      markDeferred(state, job, at, 'auth');
      count += 1;
      requeued.push(job.url);
    }
    state.authRequeue[date] = { at, count };
  }
  return requeued;
}

// A day whose run met a signed-out Claude: meta.authExpired, or (runs before the run-start check counted it as
// auth_expired) the "authentication check failed … local fallback" warning carrying the signed-out status.
function wasSignedOut(meta) {
  if (meta?.authExpired) return true;
  return (meta?.warnings || []).some(warning => warning?.stage === 'llm' && /authentication check failed/i.test(String(warning.message || '')) && isAuthExpiredText(warning.message));
}

async function runPipeline(config, clock, options = {}) {
  const { now, runDate, applicationDate: date } = clock;
  // Watches for a sleep mid-run (the wall clock jumping ahead of the monotonic one); see collectAtsBoards.
  const runClock = options.runClock || createRunClock();
  const warnings = [];
  // Resume sync may recover an iCloud-evicted PDF; that disclosure belongs in the day's report.
  const resumeSync = await syncResumes(config, { warnings });
  const resumes = await loadResumes(config);
  const resumeTracks = enabledResumeTracks(config).map(track => ({ id: track.id, label: track.label }));
  const disabledTracks = (config.resumes?.tracks || []).filter(track => track.enabled === false).map(track => track.label);
  console.error(`Resume tracks: ${resumeTracks.map(track => track.label).join(', ')}${disabledTracks.length ? ` (disabled: ${disabledTracks.join(', ')})` : ''}`);
  await fs.mkdir(config.outputDirectory, { recursive: true });
  const statePath = statePathFor(config);
  const { state, seenDrop } = await loadState(config, statePath, { now, warnings, options });
  // On Pro, Fable is billed to paid usage credits from the first call: every chain of this run skips it
  // (src/engines/plan-models.mjs); config.json is left as it is.
  const configuredPlan = claudePlanOf(config, { detected: state.observedPlans?.claude?.type || null, now });
  const planConfig = planAdjustedConfig(config, configuredPlan);
  if (planConfig !== config) {
    const skipped = paidCreditModels(configuredPlan, normalizeCatalog(config));
    warnings.push(createWarning('llm', 'plan', `${PAID_CREDIT_WARNING}: skipped ${skipped.join(', ')} in every task; scoring starts at ${resolveModel(planConfig.semanticMatching || {}, 'claude')}`, 'info'));
    config = planConfig;
  }
  const cutoff = new Date(now.getTime() - config.lookbackHours * 60 * 60 * 1000);
  const debug = {};
  const prefs = config.preferences || {};

  const recoveredReports = await recoverIncompleteReports(config, state, { warnings, currentDate: date });
  if (recoveredReports.length) debug.recoveredReports = recoveredReports;
  // Baselines taken before in-window postings were exempt swallowed genuinely new postings; let them
  // through once. Idempotent: released entries are gone, so a later run finds nothing to release.
  const releasedBaselines = releaseRecentBaselines(state, now, BASELINE_RELEASE_HOURS);
  if (releasedBaselines) warnings.push(createWarning('collector', 'baseline', `released ${releasedBaselines} baseline postings for review`, 'info'));
  // The backlog only holds postings still worth reviewing: anything older than the lookback window plus
  // the grace period leaves the queue now (this also migrates queues written under the old one-week rule).
  const deferralMaxAgeHours = Number(config.lookbackHours || 24) + Number(config.deferralGraceHours ?? DEFAULT_DEFERRAL_GRACE_HOURS);
  const signedOutRequeue = await requeueSignedOutPostings(config, state, { now, maxAgeHours: CATCH_UP_MAX_AGE_HOURS, timeZone: config.timeZone }).catch(error => { warnings.push(createWarning('llm', 'Claude login', `could not requeue the postings a signed-out run left unreviewed: ${errorSummary(error)}`, 'info')); return []; });
  if (signedOutRequeue.length) warnings.push(createWarning('llm', 'Claude login', `requeued ${signedOutRequeue.length} posting(s) an earlier run left unreviewed while Claude was signed out; they are caught up after each run's new postings (catch-up budget) while at most ${CATCH_UP_MAX_AGE_HOURS} hours old`, 'info'));
  const staleBacklog = expireDeferred(state, now, deferralMaxAgeHours, { timeZone: config.timeZone, catchUpMaxAgeHours: CATCH_UP_MAX_AGE_HOURS });
  if (staleBacklog.removed) warnings.push(createWarning('llm', 'review budget', `expired ${staleBacklog.removed} backlog postings older than ${deferralMaxAgeHours} hours (not scored, not marked seen)`, 'info'));
  // Settings > Pipeline "Include carried-over postings" (semanticMatching.includeCarriedOver, default on).
  // Off: postings the review budget left behind are not carried into this or any later run (quota
  // deferrals still are; the report promised them).
  const includeCarriedOver = config.semanticMatching?.includeCarriedOver !== false;
  if (!includeCarriedOver) {
    const released = clearBudgetDeferrals(state);
    if (released.length) {
      staleBacklog.urls.push(...released);
      warnings.push(createWarning('llm', 'review budget', `carried-over postings are switched off: dropped ${released.length} posting(s) left over from an earlier run (not scored, not marked seen)`, 'info'));
    }
  }
  if (!prefs.graduationDate) {
    warnings.push(createWarning('eligibility', 'graduation window', 'preferences.graduationDate is not set, so the graduation-window hard filter is disabled and only the semantic review checks cohort wording'));
  }

  const sourceStats = [];
  const searchBoards = [];
  const collectedRaw = await collectEnabledSources(config, cutoff, {
    warnings, sourceStats, searchBoards, baseline: { state, now, lookbackHours: config.lookbackHours },
    ...(options.collectors ? { collectors: options.collectors } : {}),
    ...(options.readSearchKey ? { readSearchKey: options.readSearchKey } : {}),
    ...(options.searchFetchImpl ? { searchFetchImpl: options.searchFetchImpl } : {}),
  });
  const atsSources = await collectAtsBoardSources(config, state, collectedRaw, {
    now, warnings, sourceStats, searchBoards, clock: runClock,
    onRegistryRestored: restored => reportRestored('ats-boards.json', restored, { config, warnings, options }),
    ...(options.atsFetchImpl ? { fetchImpl: options.atsFetchImpl } : {}),
    ...(options.atsSleep ? { sleep: options.atsSleep } : {}),
    ...(options.atsRetryDelayMs != null ? { retryDelayMs: options.atsRetryDelayMs } : {}),
  });
  const networkOutage = atsSources.outage?.persisting
    ? { at: now.toISOString(), message: NETWORK_OUTAGE_MESSAGE, detail: networkOutageNotice(atsSources.outage), reason: atsSources.outage.reason, missing: atsSources.outage.missing, attempted: atsSources.outage.attempted, causes: atsSources.outage.causes }
    : null;
  if (networkOutage) {
    try {
      await (options.notify || notifyMessage)(`${NETWORK_OUTAGE_MESSAGE} Run it again from the hub once the Mac is online.`, { runner: options.notificationRunner });
    } catch (error) {
      console.warn(`Could not send the network-outage notification: ${errorSummary(error)}`);
    }
  }
  // A baseline is only safe once the seen marks are on disk; otherwise a crash before the final state
  // write would let the next run score a source's whole backlog.
  await writeState(statePath, state);
  // Search results that a list or an ATS board also returned are dropped (debug.searchDuplicates).
  const searchDuplicates = [];
  const collected = dedupe([...collectedRaw, ...atsSources.jobs], searchDuplicates).filter(job => {
    // A posting deferred by the review budget is due whatever its age.
    if (deferredStatus(state, job).deferred) return true;
    // The posting date decides (a date-only value as the end of its local day); the discovery time only
    // stands in for a posting with no date at all.
    const timestamp = ageBasisInstant(job, config.timeZone);
    return !timestamp || new Date(timestamp) >= cutoff;
  });
  // Title and location pre-screen: nothing is fetched or reviewed for a title outside the families (ATS
  // boards and other uncurated feeds), a title on the exclusion list (every source), or a location
  // already known to be outside the US. Dropped postings are not marked seen, so a config change takes
  // effect on the next run.
  const prefiltered = prefilterJobs(collected.filter(job => !isJobSeen(state, job)), prefs);
  for (const item of [...prefiltered.titleExcluded, ...prefiltered.locationExcluded]) clearDeferred(state, item);
  if (prefiltered.titleExcluded.length || prefiltered.locationExcluded.length) {
    warnings.push(createWarning('collector', 'prefilter', `skipped ${prefiltered.titleExcluded.length} postings by title and ${prefiltered.locationExcluded.length} by a non-US location before enrichment`, 'info'));
  }
  // Zapply list links are redirects: resolve them to the employer's posting before enrichment, so the
  // ATS-aware fetchers see the real URL and a posting listed both ways dedupes on it. An employer URL that
  // is already seen drops the Zapply copy too.
  const zapply = await resolveZapplyJobs(prefiltered.jobs, { network: config.network.fetchDescriptions !== false, userAgent: config.network.userAgent, concurrency: Number(config.network.concurrency || 3), fetchImpl: options.fetchImpl });
  if (zapply.failures.length) {
    warnings.push(createWarning('collector', 'Zapply', `could not resolve ${zapply.failures.length} Zapply link(s) to the employer posting; they are fetched through Zapply as before (${zapply.failures.slice(0, 3).map(item => item.reason).join('; ')}${zapply.failures.length > 3 ? '; …' : ''})`));
  }
  const unseenCandidates = dedupe(zapply.jobs, searchDuplicates).filter(job => {
    if (!job.zapplyUrl || !isJobSeen(state, job)) return true;
    markJobSeen(state, { url: job.zapplyUrl, enrichment: 'zapply_resolved' }, now.toISOString());
    return false;
  });
  // A posting the review budget deferred on an earlier run is carried over: it keeps the time it was first
  // found (and, for a board posting that was new since the last poll then, that basis) and is shown in the
  // report's "From Yesterday" group, never in the main list.
  const stamped = unseenCandidates.map(job => {
    const entry = deferredStatus(state, job).entry;
    if (!entry) return { ...job, originalUrl: job.originalUrl || job.url, discoveredAt: job.discoveredAt || now.toISOString() };
    const firstSeenAt = entry.firstSeenAt || entry.discoveredAt || entry.firstDeferredAt || now.toISOString();
    return {
      ...job,
      originalUrl: job.originalUrl || job.url,
      discoveredAt: entry.discoveredAt || job.discoveredAt || now.toISOString(),
      carriedOver: true,
      carriedReason: entry.reason || 'budget',
      firstSeenAt,
      ...(entry.freshnessBasis && !isNewSinceLastPoll(job) ? { freshnessBasis: entry.freshnessBasis, sourceFreshnessBasis: job.freshnessBasis || null } : {}),
    };
  });
  const minimumDescriptionCharacters = Number(config.minimumDescriptionCharacters) > 0 ? Number(config.minimumDescriptionCharacters) : DEFAULT_MINIMUM_DESCRIPTION_CHARACTERS;
  const enrichedCandidates = config.network.fetchDescriptions === false ? stamped : await mapLimit(
    stamped,
    Number(config.network.concurrency || 3),
    async job => {
      // A posting whose description came straight from a board or feed API needs no page fetch.
      if (job.enrichment === 'ats_api' || job.enrichment === 'source_api') return job;
      try {
        return await enrichJob(job, { ...config.network, minimumDescriptionCharacters }, options.fetchImpl);
      } catch (error) {
        return { ...job, enrichment: 'failed', enrichmentError: errorSummary(error) };
      }
    },
  );
  const unseenEnriched = enrichedCandidates.filter(job => {
    if (!isJobSeen(state, job)) return true;
    markJobSeen(state, job, now.toISOString());
    return false;
  });
  const deduped = dedupeByFinalUrl(unseenEnriched);
  for (const item of deduped.dropped.filter(entry => entry.search)) searchDuplicates.push({ url: item.url, source: item.source, keptSource: item.duplicateOf });
  if (searchDuplicates.length) debug.searchDuplicates = searchDuplicates;
  if (deduped.dropped.some(entry => !entry.search)) {
    debug.droppedDuplicateFinalUrls = deduped.dropped.filter(entry => !entry.search);
    for (const item of deduped.dropped.filter(entry => !entry.search)) console.warn(`Dropped ${item.url} (${item.source}): same final URL as ${item.duplicateOf}`);
  }
  const enriched = deduped.jobs.map(job => {
    if (job.enrichment !== 'failed') return withDescriptionStatus(job, { minimum: minimumDescriptionCharacters });
    const status = markJobSeen(state, job, now.toISOString());
    warnings.push(createWarning('enrichment', job.source || 'job posting', enrichmentWarningMessage(job, status)));
    return withDescriptionStatus({ ...job, enrichmentAttempts: status.attempts, enrichmentTerminal: status.completed }, { minimum: minimumDescriptionCharacters });
  });
  // A posting date later than the run is a misread time zone: it is cut to a date-only value on the run's
  // day (Run Details counts and lists them).
  const futureCorrections = [];
  const checkedAt = new Date(Math.max(now.getTime(), (options.clockNow ? options.clockNow() : new Date()).getTime()));
  const corrected = enriched.map(job => {
    const fixed = correctFutureTimestamp(job, { now, checkedAt, timeZone: config.timeZone });
    if (fixed !== job) futureCorrections.push({ source: job.source || 'unknown source', company: job.company || '', title: job.title || '', from: fixed.postedAtCorrection.from, to: fixed.postedAtCorrection.to, precision: fixed.postedAtCorrection.precision });
    return fixed;
  });
  if (futureCorrections.length) warnings.push(createWarning('collector', 'posting dates', `corrected ${futureCorrections.length} posting date(s) later than the run (time zone misread); they now show the run's date as a date-only value`, 'info'));
  const freshness = applyFreshnessRecheck(corrected, cutoff, job => deferredStatus(state, job).deferred);
  if (freshness.dropped.length) {
    warnings.push(createWarning('collector', 'freshness', `dropped ${freshness.dropped.length} postings after precise timestamps put them outside the ${config.lookbackHours}-hour window`, 'info'));
  }
  // A deferred posting whose enriched date now puts it past the grace period leaves the backlog here.
  const backlog = applyBacklogExpiry(freshness.jobs, state, now, deferralMaxAgeHours, { timeZone: config.timeZone });
  const expiredBacklogCount = staleBacklog.removed + backlog.expired.length;
  if (backlog.expired.length) warnings.push(createWarning('llm', 'review budget', `expired ${backlog.expired.length} backlog postings after enrichment dated them past ${deferralMaxAgeHours} hours`, 'info'));
  // The same requisition on several career-site paths (Workday multi-site postings) is one card and one
  // review; the extra links ride along as alternates and are marked seen with the primary.
  const merged = mergeNearDuplicates(backlog.jobs);
  if (merged.mergedCount) debug.nearDuplicates = merged.groups;
  // Full-time early-career postings are recognised from the title and the description; the mark only
  // weighs the review budget (like an internship), it never changes roleType or the score.
  const locallyEvaluated = merged.jobs.map(job => {
    const evaluated = evaluateJob(job, resumes, prefs);
    const early = detectEarlyCareer(evaluated, prefs);
    return early.level ? { ...evaluated, earlyCareer: early.level, earlyCareerSignal: early.signal } : evaluated;
  });
  // Prescreen: a light model scores every candidate against the resume digests. In shadow mode nothing is
  // dropped; once enforced, postings under the threshold are marked seen (prescreened_out) here and never
  // reach the budget, so they are never deferred. A failed prescreen keeps the local order.
  // A prescreen engine that is not signed in skips the stage with an info line (an injected engine is not probed).
  const prescreenConnected = options.prescreenEngine ? null : async engineId => (await (options.describeConnections || describeConnections)({ ...(config.semanticMatching || {}) }))[engineId]?.connected === true;
  const prescreen = await prescreenStage(locallyEvaluated, { config, state, resumes, tracks: resumeTracks, date, now, warnings, makeEngine: options.prescreenEngine || null, isConnected: prescreenConnected });
  if (prescreen.meta.status === 'ok' && prescreen.dropped.length) warnings.push(createWarning('llm', 'prescreen', `prescreened out ${prescreen.dropped.length} postings below ${prescreen.meta.threshold}; they are marked seen and listed in Run Details`, 'info'));
  // Review budget: tonight's postings first (freshness bucket), then local score (prescreen score when the
  // prescreen is enforced); the rest are deferred (not marked seen) and come back next run while they are
  // still inside the grace period.
  // Catch-up postings (held while the engine was unavailable) went through the same prescreen above; the budget
  // gives them their own lane after this run's postings.
  const budget = applyReviewBudget(prescreen.jobs, state, config.semanticMatching?.maxReviewedPerRun, now, { lookbackHours: config.lookbackHours, timeZone: config.timeZone, rankByPrescreen: prescreen.meta.status === 'ok' && prescreen.meta.mode === 'enforced', catchUpLimit: config.semanticMatching?.catchUpBudget });
  if (budget.catchUp.candidates) warnings.push(createWarning('llm', 'catch-up', `caught up ${budget.catchUp.reviewed} posting(s) held while the engine was unavailable, after this run's own postings (catch-up budget ${budget.catchUp.limit || 'no limit'})${budget.catchUp.waiting ? `; ${budget.catchUp.waiting} wait for the next run` : ''}${budget.catchUp.expired ? `; ${budget.catchUp.expired} past ${budget.catchUp.maxAgeHours} hours expired unreviewed` : ''}`, 'info'));
  if (budget.abandoned.length) warnings.push(createWarning('llm', 'review budget', `stopped carrying ${budget.abandoned.length} undated postings after ${UNDATED_DEFERRAL_NIGHTS} nights without a posting date (not scored)`, 'info'));
  debug.reviewBudget = { kept: budget.ranking.filter(item => item.kept).map(item => ({ url: item.url, bucket: item.bucket, bestScore: item.bestScore, deferredCount: item.deferredCount, ...(item.catchUp ? { catchUp: item.catchUp } : {}) })), deferred: budget.ranking.filter(item => !item.kept && !item.abandoned && !item.expired).map(item => ({ url: item.url, bucket: item.bucket, bestScore: item.bestScore, deferredCount: item.deferredCount, ...(item.catchUp ? { catchUp: item.catchUp } : {}) })), abandoned: budget.abandoned.map(job => job.url), expired: [...staleBacklog.urls, ...backlog.expired.map(job => job.url), ...budget.catchUp.expiredJobs.map(job => job.url)] };
  if (budget.deferred.length && !includeCarriedOver) {
    // Carry-over is off: nothing waits for the next run; the postings stay unseen and unscored.
    for (const job of budget.deferred) clearDeferred(state, job);
    warnings.push(createWarning('llm', 'review budget', `left ${budget.deferred.length} postings unreviewed (review limit ${budget.limit} per run); carried-over postings are switched off, so they are not carried to the next run`, 'info'));
  } else if (budget.deferred.length) {
    warnings.push(createWarning('llm', 'review budget', `deferred ${budget.deferred.length} postings to the next run (review limit ${budget.limit} per run); they are not marked as seen`, 'info'));
  }
  const budgetAlert = recordBudgetHistory(state, { date, at: now.toISOString(), candidates: budget.candidateCount - budget.catchUp.candidates, inWindow: budget.inWindowCount, limit: budget.limit, reviewed: budget.newReviewedCount });
  if (budgetAlert) warnings.push(createWarning('llm', 'review budget', budgetAlert.message));
  let evaluated;
  const quotaEvents = [];
  const quotaPolicy = normalizeQuotaPolicy(config.semanticMatching?.quotaPolicy);
  // Models the plan refused earlier are skipped until the plan changes or a week passes.
  const availabilityFile = availabilityPath(config.root);
  const availability = await readAvailability(availabilityFile);
  const observedPlan = state.observedPlans?.claude?.type || null;
  const droppedMarks = pruneAvailability(availability, { now, plan: observedPlan });
  if (droppedMarks.length) warnings.push(createWarning('llm', 'model availability', `retrying ${droppedMarks.map(item => `${item.model} (${item.reason})`).join(', ')}`, 'info'));
  // Weekly limits still running are skipped from the first call; expired ones are dropped first.
  // Weekly limits are held until the CLI's reset time, the owner's weekly reset, or 24 hours.
  const limitClock = { now, weeklyReset: weeklyResetOf(config), timeZone: config.timeZone || 'America/Chicago', graceMs: HOLD_GRACE_MS };
  let availabilityChanged = droppedMarks.length > 0 || pruneLimits(availability, limitClock).length > 0;
  const runUsage = [...prescreen.usage];
  let usageParseEmpty = 0;
  let planChange = null;
  try {
    evaluated = await applySubscriptionMatching(budget.jobs, resumes, prefs, {
      ...(config.semanticMatching || {}),
      warnings,
      quotaEvents,
      now: () => new Date(),
      plan: observedPlan,
      // The plan the CLI reports at the start of scoring may differ from the last one recorded.
      paidCreditModels: detected => paidCreditModels(claudePlanOf(config, { detected, now }), normalizeCatalog(config)),
      // A redacted copy of the last successful envelope (usage and modelUsage only) for fixture recording.
      envelopeLog: path.join(config.root, 'state', 'logs', 'claude-envelope-last.json'),
      unavailableModels: unavailableModelNames(availability),
      limitedModels: Object.values(availability.limits || {}),
      markUnavailable: (model, info) => { markModelUnavailable(availability, model, info); availabilityChanged = true; },
      recordUsage: (purpose, usage, info = {}) => {
        if (usage?.parseEmpty) usageParseEmpty += 1;
        // A successful call: the model is available, and the id the CLI reported is its resolved id.
        if (info.model) { markModelUsed(availability, info.model, { resolvedId: info.scoringModel, at: new Date().toISOString() }); availabilityChanged = true; }
        runUsage.push(...usageEntries(usage, { purpose, at: new Date().toISOString(), source: 'nightly' }));
      },
      onAuth: ({ engine: engineId, plan }) => {
        // The plan the CLI reports is remembered; a change gets a notification, a warning, and a banner.
        const change = recordObservedPlan(state, engineId, plan, now);
        if (change) {
          planChange = change;
          warnings.push(createWarning('plan', engineId, change.message, 'info'));
          if (pruneAvailability(availability, { now, plan }).length) availabilityChanged = true;
        }
      },
      // The Codex fallback only runs when the CLI is installed and signed in with a ChatGPT subscription.
      fallbackConnected: async engineId => (await describeConnections({ ...(config.semanticMatching || {}) }))[engineId]?.connected === true,
    });
  } catch (error) {
    warnings.push(createWarning('llm', config.semanticMatching?.engine || 'subscription', `Semantic matching failed; all jobs used local fallback: ${errorSummary(error)}`));
    evaluated = budget.jobs.map(localFallbackJob);
  }
  // Postings a quota refusal left unscored wait for the next run like budget deferrals: never seen, never unreviewed.
  const quotaDeferred = evaluated.filter(job => job.quotaDeferred);
  // A posting held back because Claude was signed out keeps reason 'auth': the first run after the login
  // works again reviews those first (applyReviewBudget).
  for (const job of quotaDeferred) markDeferred(state, job, now.toISOString(), job.authDeferred ? 'auth' : 'quota');
  const authDeferredCount = quotaDeferred.filter(job => job.authDeferred).length;
  evaluated = evaluated.filter(job => !job.quotaDeferred);
  // Weekly limits the run hit are shown on Settings until their reset time.
  // Only limits this run actually met are recorded (a skip of an already recorded limit is not new).
  for (const event of quotaEvents.filter(item => item.kind === 'modelWeeklyLimit' && item.model && item.action !== 'skipped')) {
    markWeeklyLimit(availability, event.model, { at: event.at, resetsAt: event.resetsAt, notice: event.message || null });
    availabilityChanged = true;
  }
  if (pruneLimits(availability, limitClock).length) availabilityChanged = true;
  if (availabilityChanged) await writeAvailability(availabilityFile, availability);
  // The CLI's own words for each limit event go to state/quota-notices.json for later calibration.
  const notices = quotaEvents.filter(event => event.message && event.action !== 'skipped' && event.kind !== 'auth_expired')
    .map(event => ({ at: event.at, source: 'nightly', kind: event.kind, model: event.model || null, engine: event.engine || null, action: event.action, text: event.message }));
  await appendQuotaNotices(quotaNoticesPath(config.root), notices, { now }).catch(error => warnings.push(createWarning('llm', 'quota notices', `could not record the limit notices: ${errorSummary(error)}`, 'info')));
  // A successful call whose usage could not be read is reported, never counted as zero.
  if (usageParseEmpty) warnings.push(usageParseEmptyWarning(usageParseEmpty));
  try {
    await appendUsage(usagePath(config.root), runUsage, { now });
  } catch (error) {
    warnings.push(createWarning('llm', 'usage log', `could not record subscription usage: ${errorSummary(error)}`, 'info'));
  }
  const quota = summarizeQuota(quotaEvents, quotaPolicy, config, quotaDeferred.length);
  if (planChange) {
    try {
      await (options.notify || notifyMessage)(planChange.message, { runner: options.notificationRunner });
    } catch (error) {
      console.warn(`Could not send the plan-change notification: ${errorSummary(error)}`);
    }
  }
  // An expired login is surfaced everywhere at once: the report, the hub, and a desktop notification.
  const authEvent = quotaEvents.find(event => event.kind === 'auth_expired') || null;
  const authTakeover = quotaEvents.find(event => event.kind === 'auth_expired' && event.action === 'fallback-engine') || null;
  const authExpired = authEvent ? { at: authEvent.at, notice: authEvent.notice || null, deferred: authDeferredCount, takenOverBy: authTakeover ? String(authTakeover.detail || '').replace(/^switched to /, '') || null : null, message: AUTH_EXPIRED_MESSAGE } : null;
  // No notification while no task names a Claude model (Engine Mode ChatGPT Only, src/engines/engine-mode.mjs).
  if (authExpired && claudeInUse(config)) {
    try {
      await (options.notifier || notifyAuthExpired)({ runner: options.notificationRunner });
    } catch (error) {
      console.warn(`Could not send the login-expired notification: ${errorSummary(error)}`);
    }
  }
  // Deterministic eligibility is applied after semantic review so the location gap survives the merge.
  evaluated = evaluated.map(job => annotateEligibility(job, prefs));
  // The company name is settled last: list name → board label → the scorer's employerName → cleaned
  // ATS entity → URL; nothing valid leaves the job marked uncertain for the card and the letter panel.
  evaluated = evaluated.map(job => finalizeCompany(job));
  // Postings whose Job Description is a page summary or otherwise cut, among those that get a card (this run's
  // matches and the postings no model reviewed): scored as usual, their cards link to the posting page instead
  // of showing the fragment, and the run notes them once (one info line, Run Details row).
  const incompleteDescriptions = incompleteDescriptionSummary(evaluated.filter(job => isEligible(job, config) || isNotReviewed(job)), { minimum: minimumDescriptionCharacters });
  if (incompleteDescriptions.count) warnings.push(createWarning('enrichment', 'job descriptions', incompleteDescriptions.message, 'info'));

  // Fold this run into whatever the day already holds; the report is rendered from the merged whole.
  let previous = null;
  try {
    previous = await readReportPayload(config, date);
  } catch (error) {
    warnings.push(createWarning('report', 'report payload', `Ignored an unreadable ${REPORT_PAYLOAD_PREFIX}${date}.json and started the day's report over: ${errorSummary(error)}`));
  }
  const reviewed = previous ? mergeReviewedJobs(previous.reviewed, evaluated) : evaluated;
  for (const warning of previous?.meta?.warnings || []) {
    if (!warnings.some(item => warningTextEquals(item, warning))) warnings.push(warning);
  }
  reviewed.sort((a, b) => b.bestScore - a.bestScore);
  const matches = reviewed.filter(job => isEligible(job, config));
  const exclusions = summarizeExclusions(reviewed);
  const exclusionWarning = exclusions.total
    ? createWarning('eligibility', 'hard filter', `Excluded ${exclusions.total} posting(s) deterministically: ${exclusions.counts.location} outside the United States, ${exclusions.counts.graduation} outside the graduation window. ${exclusions.examples.slice(0, 5).join('; ')}${exclusions.examples.length > 5 ? '; …' : ''}`)
    : null;
  // The day's totals supersede any exclusion summary carried over from an earlier run today.
  const finalWarnings = warnings.filter(warning => !(warning.stage === 'eligibility' && warning.source === 'hard filter'));
  if (exclusionWarning) finalWarnings.push(exclusionWarning);
  const timeZone = config.timeZone || 'America/Chicago';
  const runsToday = Number(previous?.meta?.runsToday || 0) + 1;
  // How this run was started (the launchd dispatcher and the hub set the variable; a bare `npm run run` is manual).
  const trigger = ['scheduled', 'catchup', 'manual', 'auto_catchup'].includes(process.env.DAILY_JOB_MATCH_ALERT_TRIGGER) ? process.env.DAILY_JOB_MATCH_ALERT_TRIGGER : 'manual';
  // Run Summary: this run's reviewed postings, and the total over the 90 days of stored payloads. The
  // counter an earlier version kept in state was seeded from the same payloads, so it is dropped.
  const reviewedLast90Days = await reviewedInLastDays(config, date, reviewed.length, now);
  // Prescreen recall: of this run's final matches, how many the threshold would have dropped.
  const runMatches = evaluated.filter(job => isEligible(job, config));
  const prescreenMeta = finishPrescreen(prescreen.meta, state, { matches: runMatches, date, now });
  delete state.reviewTotals;
  const meta = {
    generatedAt: now.toISOString(), date, applicationDate: date, runDate, timeZone, lookbackHours: config.lookbackHours,
    minimumMatchScore: config.minimumMatchScore, resumeSync, resumeTracks, collectedCount: collected.length,
    sourceCounts: sourceStats,
    newCount: reviewed.length, newThisRun: enriched.length, reviewedCount: reviewed.length, matchCount: matches.length,
    // Postings no model reviewed (the engine was unavailable): never matches; the report's Not reviewed group.
    notReviewedCount: splitReportJobs({ matches, reviewed }).notReviewed.length,
    candidateCount: budget.candidateCount, candidateInWindowCount: budget.inWindowCount, candidateUndatedCount: budget.undatedCount, reviewedThisRun: budget.reviewedCount, deferredCount: budget.deferred.length, expiredBacklogCount, undatedAbandonedCount: budget.abandoned.length, maxReviewedPerRun: budget.limit,
    datePrecision: datePrecisionSummary(reviewed),
    reviewedInRun: evaluated.length, reviewedLast90Days,
    runCounts: runCounts({ evaluated, budget, quotaDeferred, prefiltered, expiredBacklogCount, prescreenedOut: prescreen.dropped.length }),
    // Run Details "Reviewed": this run's postings and the catch-up lane, apart.
    catchUp: { ...reviewSplit(evaluated, budget), limit: budget.catchUp.limit, waiting: budget.catchUp.waiting, expired: budget.catchUp.expired, maxAgeHours: budget.catchUp.maxAgeHours },
    quotaNote: quotaNote(quota, quotaDeferred.length - authDeferredCount),
    // Run Details and the stats: postings whose Job Description was only a page summary or cut (jd-extract.mjs).
    incompleteDescriptions: { count: incompleteDescriptions.count, hosts: incompleteDescriptions.hosts },
    prefilter: { titleExcluded: prefiltered.titleExcluded, locationExcludedCount: prefiltered.locationExcluded.length, titleExcludedCount: prefiltered.titleExcluded.length, bySource: prefiltered.bySource },
    earlyCareerCount: locallyEvaluated.filter(job => job.earlyCareer).length,
    // Run Details "Candidates by role family": what reached the prescreen, the review, and the matches.
    roleFamilies: countByRoleFamily({ prescreen: locallyEvaluated, review: budget.jobs.filter(isSemanticCandidate), matched: runMatches }),
    usage: summarizeUsage(runUsage),
    prescreen: prescreenMeta,
    funnel: {
      candidates: prescreen.meta.candidates ?? budget.candidateCount,
      prescreened: prescreen.meta.status === 'ok' ? prescreen.meta.scored : 0,
      passed: prescreen.meta.status === 'ok' ? (prescreen.meta.mode === 'enforced' ? prescreen.meta.passed : prescreen.meta.candidates) : budget.candidateCount,
      reviewed: budget.reviewedCount, matched: runMatches.length,
    },
    budgetAlert, budgetHistory: (state.budgetHistory || []).slice(-BUDGET_HISTORY_NIGHTS),
    droppedAfterPreciseTimestamps: freshness.dropped.length,
    freshness: freshnessMeta({ sourceStats, evaluated, futureCorrections, includeCarriedOver }),
    quota,
    authExpired,
    networkOutage,
    // A seen state that lost most of its entries since the last write (src/state-integrity.mjs): report header
    // banner and Status banner. A rerun the same day keeps the first run's finding.
    ...(seenDrop || previous?.meta?.integrity ? { integrity: { seenDrop: seenDrop || previous.meta.integrity.seenDrop } } : {}),
    planChange,
    plan: state.observedPlans?.claude?.type || null,
    unavailableModels: Object.values(availability.models),
    warnings: finalWarnings,
    runsToday, firstGeneratedAt: previous?.meta?.firstGeneratedAt || now.toISOString(), lastUpdatedAt: now.toISOString(),
    trigger, completedAt: now.toISOString(), completedAtLocal: formatLocalDateTime(now, timeZone),
    eligibilityExclusions: exclusions.counts,
    excludedPostings: exclusions.examples,
    engine: normalizeEngineId(config.semanticMatching?.engine || 'claude') || String(config.semanticMatching?.engine),
    scoringModel: summarizeScoringModel(reviewed, normalizeEngineId(config.semanticMatching?.engine || 'claude') || 'claude'),
  };
  const payload = { meta, matches, reviewed, complete: false };

  // The payload is persisted before the postings are marked as seen, so a rerun can always rebuild the
  // day's report even though its postings will no longer be collected.
  await writeReportPayload(config, payload);
  for (const job of reviewed) {
    if (job.enrichment !== 'failed') markJobSeen(state, job, now.toISOString());
    for (const alternate of job.alternates || []) markJobSeen(state, { url: alternate.url, enrichment: 'near_duplicate' }, now.toISOString());
  }
  // The 90-day retention, every run; the count goes to Run Details.
  const seenPruned = pruneSeen(state, now, SEEN_RETENTION_DAYS);
  meta.seen = { entries: Object.keys(state.seen).length, pruned: seenPruned, retentionDays: SEEN_RETENTION_DAYS };
  await compactAgedPayloads(config, now).catch(error => console.warn(`Could not compact the older report payloads: ${errorSummary(error)}`));
  // A run this Mac's network cut short is recorded as incomplete for the hub's auto catch-up (see
  // src/hub/auto-catchup.mjs); any run that did collect clears the record.
  recordIncompleteRun(state, incompleteRunReason({ networkOutage, sourceStats }), { now, runDate, trigger });
  await writeState(statePath, state);

  const rendered = await renderReports(config, payload);
  const paths = { runDirectory: rendered.runDirectory, htmlPath: rendered.htmlPath, xlsxPath: rendered.xlsxPath };
  if (rendered.xlsxError) {
    const error = rendered.xlsxError;
    paths.xlsxFailurePath = rendered.xlsxFailurePath;
    paths.xlsxWarning = `XLSX generation failed; the HTML report and persisted seen state were preserved, and the day's payload stays in state/${REPORT_PAYLOAD_PREFIX}${date}.json so the next run rebuilds both files.`;
    finalWarnings.push(createWarning('report', 'XLSX', `${paths.xlsxWarning} ${errorSummary(error)}`));
    const failureText = [
      'Daily Job Match Alert XLSX generation failed.',
      `Generated at: ${now.toISOString()}`,
      `HTML report: ${paths.htmlPath}`,
      `Attempted XLSX: ${rendered.attemptedXlsxPath}`,
      `Day payload: ${reportPayloadPath(config, date)}`,
      '',
      error.stack || error.message || String(error),
      '',
    ].join('\n');
    try {
      await fs.writeFile(rendered.xlsxFailurePath, failureText);
    } catch (markerError) {
      paths.xlsxMarkerWarning = `Could not write XLSX-FAILED.txt: ${markerError.message}`;
      finalWarnings.push(createWarning('report', 'XLSX failure marker', paths.xlsxMarkerWarning));
    }
    try {
      await fs.writeFile(paths.htmlPath, buildHtml(matches, meta, { reviewed }));
      await writeWarningsFile(rendered.runDirectory, meta);
    } catch (htmlUpdateError) {
      console.warn(`Could not add the XLSX warning to the report files: ${errorSummary(htmlUpdateError)}`);
    }
    console.warn(`${paths.xlsxWarning} ${error.message}`);
  } else {
    // Only a run that left both files on disk counts as a success for the catch-up logic.
    await markPayloadComplete(config, payload, state, now.toISOString());
  }

  // This run's new matches, for the automatic cover letters that follow once the run lock is released.
  const thisRun = new Set(evaluated.map(job => canonicalUrl(job.url) || job.url));
  const newMatchUrls = matches.filter(job => thisRun.has(canonicalUrl(job.url) || job.url)).map(job => job.url);
  const summary = { meta, ...paths, newMatchUrls, ...(Object.keys(debug).length ? { debug } : {}) };
  console.log(JSON.stringify(summary, null, 2));
  if (rendered.xlsxError) throw rendered.xlsxError;
  return summary;
}

function warningTextEquals(left, right) {
  return left?.stage === right?.stage && left?.source === right?.source && left?.message === right?.message;
}

export async function main(options = {}) {
  const argv = options.argv || process.argv;
  const configPath = arg(argv, '--config', 'config.json');
  const config = await loadConfig(configPath);
  const clock = resolveRunDates(argv, config.timeZone || 'America/Chicago');
  const lock = await acquireRunLock(path.join(config.root, 'state', '.lock'), options.lockOptions);
  if (!lock.acquired) {
    console.warn(`Daily Job Match Alert is already running with PID ${lock.pid}; this invocation will exit.`);
    return { skipped: true, reason: 'active_lock', pid: lock.pid };
  }
  let summary;
  try {
    summary = await runPipeline(config, clock, options);
  } finally {
    try {
      await releaseRunLock(lock);
    } catch (error) {
      console.warn(`Could not release run lock; the next run will clear it as stale: ${errorSummary(error)}`);
    }
  }
  // The report is on disk and the run lock is free: cover letters for the new matches follow under their own
  // lock, so the report never waits for them (the same after Run Now).
  if (summary && options.autoLetters !== false) {
    try {
      summary.autoLetters = await runLettersPhase(config, configPath, summary, options);
    } catch (error) {
      console.warn(`Automatic cover letters failed: ${errorSummary(error)}`);
    }
  }
  // Then the night's backup of private/, state/, and config.json (src/backup.mjs: scheduled and catch-up runs
  // only, once per local day). A failure is a log line; the report is already written.
  if (summary && options.autoBackup !== false) {
    try {
      summary.backup = await autoBackupAfterRun(config, { trigger: summary.meta?.trigger, now: options.backupNow || new Date(), ...(options.backupDirectory ? { directory: options.backupDirectory } : {}) });
      if (summary.backup?.file) console.error(`Backup: ${summary.backup.file} (${summary.backup.files} files, ${summary.backup.bytes} bytes)`);
    } catch (error) {
      console.warn(`Backup failed: ${errorSummary(error)}`);
    }
  }
  return summary;
}

// Builds a headless hub context (no server) and runs the automatic letters pass; the outcome is added to
// the day's payload, its HTML report, and warnings.txt (the workbook is left as written).
export async function runLettersPhase(config, configPath, summary, options = {}) {
  const { runAutoLetters } = await import('./auto-letters.mjs');
  const ctx = options.lettersContext || (await import('./hub/server.mjs')).createHubContext({ configPath, now: options.lettersNow || (() => new Date()) });
  const date = summary.meta.date;
  const warnings = [];
  const outcome = await runAutoLetters({
    config, date, newMatchUrls: summary.newMatchUrls, ctx, lockOptions: options.lettersLockOptions, warnings,
    updateReport: async autoLetters => {
      const payload = await readReportPayload(config, date);
      if (!payload) return;
      payload.meta.autoLetters = autoLetters;
      for (const warning of warnings) if (!payload.meta.warnings.some(item => warningTextEquals(item, warning))) payload.meta.warnings.push(warning);
      await writeReportPayload(config, payload);
      if (summary.htmlPath) await fs.writeFile(summary.htmlPath, buildHtml(payload.matches, payload.meta, { reviewed: payload.reviewed }));
      if (summary.runDirectory) await writeWarningsFile(summary.runDirectory, payload.meta);
    },
  });
  // stderr: stdout carries the run summary as one JSON document.
  if (outcome.state !== 'off') console.error(`Automatic cover letters: ${outcome.generated ?? 0} generated, ${outcome.failed ?? 0} failed${outcome.stopReason ? ` (${outcome.stopReason})` : ''}`);
  else console.error(`Automatic cover letters skipped: ${outcome.reason}`);
  return outcome;
}

async function fatalReportContext(argv) {
  const configPath = path.resolve(arg(argv, '--config', 'config.json'));
  let outputDirectory = path.resolve('daily-reports');
  let timeZone = 'America/Chicago';
  try {
    const config = await loadConfig(configPath);
    outputDirectory = config.outputDirectory;
    timeZone = config.timeZone || timeZone;
  } catch {
    try {
      const raw = JSON.parse(await fs.readFile(configPath, 'utf8'));
      outputDirectory = resolveFrom(path.dirname(configPath), raw.outputDirectory || './daily-reports');
      timeZone = raw.timeZone || timeZone;
    } catch {}
  }
  const requestedNow = new Date(arg(argv, '--now', new Date().toISOString()));
  const now = Number.isNaN(requestedNow.getTime()) ? new Date() : requestedNow;
  let runDate;
  try {
    runDate = dateWithOffset(now, timeZone, 0);
  } catch {
    timeZone = 'UTC';
    runDate = dateWithOffset(now, timeZone, 0);
  }
  return { outputDirectory, now, runDate, timeZone };
}

export async function writeFatalErrorReport(error, options = {}) {
  const context = await fatalReportContext(options.argv || process.argv);
  await fs.mkdir(context.outputDirectory, { recursive: true });
  const reportPath = path.join(context.outputDirectory, `ERROR-${context.runDate}.html`);
  const warning = createWarning('pipeline', 'fatal error', errorSummary(error, 1000));
  const stack = String(error?.stack || error?.message || error || 'Unknown fatal error').slice(0, 12_000);
  const authNote = classifyEngineError(error)?.kind === 'auth_expired' ? `<p><strong>${htmlEscape(AUTH_EXPIRED_MESSAGE)}</strong></p>` : '';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Daily Job Match Alert failed — ${htmlEscape(context.runDate)}</title><style>:root{${RADIUS_TOKENS}}${SQUIRCLE_STYLES}body{margin:0;background:#f8fafc;color:#172033;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}.wrap{max-width:900px;margin:48px auto;padding:0 20px}.panel{background:#fff;border:1px solid #fecaca;border-left:6px solid #dc2626;border-radius:var(--r-lg);padding:24px;box-shadow:0 16px 48px #0f172a12;--in-r:max(var(--r-xs), calc(var(--r-lg) - 24px))}h1{margin:0 0 8px;font-size:28px}p{color:#475569}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#fff7ed;border-radius:var(--in-r);padding:16px;color:#7f1d1d}</style></head><body><main class="wrap"><section class="panel"><h1>Daily Job Match Alert did not complete</h1>${authNote}<p>${htmlEscape(warning.message)}</p><p>Run date: ${htmlEscape(context.runDate)} · Generated: ${htmlEscape(context.now.toISOString())}</p><pre>${htmlEscape(stack)}</pre><p>The scheduled catch-up path can retry this run. Existing reports and state were not deleted.</p></section></main></body></html>`;
  await fs.writeFile(reportPath, html);
  return reportPath;
}

// macOS notification with the given sentence; a no-op off macOS.
// DAILY_JOB_MATCH_ALERT_NOTIFY=off silences it (the chaos scenarios set it).
export async function notifyMessage(text, options = {}) {
  if ((options.platform || process.platform) !== 'darwin') return false;
  if ((options.env || process.env).DAILY_JOB_MATCH_ALERT_NOTIFY === 'off') return false;
  const runner = options.runner || execFileAsync;
  const safe = String(text || '').replace(/["\\]/g, ' ');
  await runner('osascript', ['-e', `display notification "${safe}" with title "Daily Job Match Alert"`], { timeout: 10_000 });
  return true;
}

// macOS notification for an expired Claude login; a no-op off macOS.
export async function notifyAuthExpired(options = {}) {
  return notifyMessage(AUTH_EXPIRED_NOTIFICATION, options);
}

// Remembers the plan each engine reported (state.observedPlans) and describes a change: the message is
// the notification, the warning, and the banner. The first observation is recorded silently.
export function recordObservedPlan(state, engineId, plan, now = new Date()) {
  if (!plan) return null;
  state.observedPlans = state.observedPlans && typeof state.observedPlans === 'object' ? state.observedPlans : {};
  const previous = state.observedPlans[engineId] || null;
  const type = String(plan).toLowerCase();
  state.observedPlans[engineId] = { type, at: now.toISOString(), previous: previous && previous.type !== type ? previous.type : previous?.previous || null, changedAt: previous && previous.type !== type ? now.toISOString() : previous?.changedAt || null };
  if (!previous || previous.type === type) return null;
  const label = engineId === 'claude' ? 'Claude' : engineId === 'codex' ? 'Codex' : engineId;
  return { engine: engineId, from: previous.type, to: type, at: now.toISOString(), message: `${label} plan changed: ${previous.type} → ${type}. Review the model ladder in Settings.` };
}

export async function notifyFatalError(options = {}) {
  if ((options.platform || process.platform) !== 'darwin') return false;
  const runner = options.runner || execFileAsync;
  await runner('osascript', [
    '-e',
    'display notification "A fatal error report was written. The catch-up runner will retry later." with title "Daily Job Match Alert"',
  ], { timeout: 10_000 });
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(async error => {
    console.error(error.stack || error.message);
    try {
      const fatalReportPath = await writeFatalErrorReport(error, { argv: process.argv });
      console.error(`Fatal error report: ${fatalReportPath}`);
    } catch (reportError) {
      console.error(`Could not write fatal error report: ${errorSummary(reportError)}`);
    }
    try {
      await notifyFatalError({ argv: process.argv });
    } catch {}
    process.exitCode = 1;
  });
}
