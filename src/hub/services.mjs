// Data layer for the hub. Reads pipeline artifacts (payloads, state, logs, Desktop folders) read-only;
// writes only config.json (through config-file.mjs, under the run lock) and the hub's own private
// directory (uploaded PDFs, hub-state.json, run logs). Every filesystem call goes through ctx.io so
// tests can point the hub at a temporary project.
import { PAID_CREDIT_WARNING, claudePlanOf, paidCreditModel, planAdjustedConfig } from '../engines/plan-models.mjs';
import { recentLetterStats } from '../cover-letter/recent.mjs';
import { OPENING_STYLES, RULES_VERSIONS, letterRulesSettings, normalizeAvailability, parseMonthYear } from '../cover-letter/availability.mjs';
import { LETTER_STAGES, effectiveStageModels, validateLetterAssignment } from '../engines/assignments.mjs';
import { ENGINE_MODES, claudeInUse, switchEngineMode } from '../engines/engine-mode.mjs';
import { autoLetterSettings, autoLetterSummary, lettersLockPath, readLettersStatus } from '../auto-letters.mjs';
import { DEFAULT_CATALOG, ENGINE_PROVIDER, PROVIDER_ENGINE, canonicalModelId, defaultModelId, findModel, normalizeCatalog, providerModels, validateLadder } from '../engines/catalog.mjs';
import path from 'node:path';
import { enabledResumeTracks, normalizeResumeConfig } from '../config.mjs';
import { TRACK_ID_PATTERN, defaultTrackLabel } from '../resume-tracks.mjs';
import { REPORT_TITLE } from '../report.mjs';
import { resolveFrom } from '../utils.mjs';
import { OVERDUE_GRACE_MS, localDate } from '../time-format.mjs';
import { ENGINE_DEFAULT_MODELS, ENGINE_IDS, ENGINE_LABELS, createEngine, normalizeEngineId, resolveModel } from '../engines/index.mjs';
import { readConfigFile, updateConfigFile } from './config-file.mjs';
import { readLockStatus } from './run.mjs';
import { MAXIMUM_ATTEMPTS, autoCatchUpEnabled } from './auto-catchup.mjs';
import { DORMANT_PROBE_GRACE_HOURS, boardLabel, nextDormantProbeAt, readRegistry, resumeBoard, writeRegistry } from '../collectors/ats-boards.mjs';
import { builtinSources } from '../collectors/catalog.mjs';
import { WEEKDAYS, availabilityPath, markModelUnavailable, markModelUsed, markWeeklyLimit, pruneAvailability, pruneLimits, readAvailability, weeklyResetOf, writeAvailability } from '../engines/model-availability.mjs';
import { classifyEngineError, humanizeEngineError } from '../engines/engine-errors.mjs';
import { planLabel } from '../engines/quota.mjs';
import { displayPlan, planView } from '../engines/plans.mjs';
import { appendUsage, describeTotals, readUsage, usageEntries, usagePath, usageWindow } from '../engines/usage.mjs';
import { quotaNoticesPath, readQuotaNotices } from '../engines/quota-notices.mjs';
import { describeQuota, normalizeQuotaPolicy } from '../engines/quota.mjs';
import { HubLockedError } from './config-file.mjs';
import { prescreenOverview } from '../prescreen.mjs';
import { DEFAULT_ELIGIBILITY_EXCLUDES, DEFAULT_TITLE_FAMILIES, NON_FAMILY_TERMS } from '../prefilter.mjs';
import { targetRoleFamilies } from '../role-families.mjs';
import { DEFAULT_SCHEDULE, configuredSchedule, installCommand, plannedSchedule } from '../schedule.mjs';
import { NO_TEXT_CODE, noSelectableTextMessage } from '../resume-sync.mjs';
import { connectionNoteLimit } from '../outreach/messages.mjs';
import { entryAsPayload, syncReportsIndex } from '../reports-index.mjs';
import { MAXIMUM_RETENTION_DAYS, MINIMUM_RETENTION_DAYS, listPayloadFiles, readPayloadFile, retentionDays } from '../payload-store.mjs';
import { loadStatusSummary, summaryAsPayload } from '../status-summary.mjs';
import { acquireRunLock, releaseRunLock } from '../lock.mjs';
import { readJsonWithBackups, writeJsonAtomic } from '../json-file.mjs';
import { readIntegrityRecord, seenCountOf, seenDrop, seenDropMessage } from '../state-integrity.mjs';
import { listBackups, resolveBackupDirectory } from '../backup.mjs';
import { catchUpBudgetOf } from '../state.mjs';

export const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const ERROR_FILE_PATTERN = /^ERROR-\d{4}-\d{2}-\d{2}\.html$/;
export const MAXIMUM_PDF_BYTES = 5 * 1024 * 1024;
export const KEEP_PDF_VERSIONS = 5;
const MODEL_PATTERN = /^[a-z0-9][a-z0-9._\-]{0,63}(\[1m\])?$/i;
const MATCH_LEVELS = ['high', 'medium', 'low'];

export class HubInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HubInputError';
    this.code = 'HUB_INPUT';
    this.status = 400;
  }
}

async function exists(io, file) {
  try { await io.stat(file); return true; } catch { return false; }
}

async function readJson(io, file, fallback = null) {
  try { return JSON.parse(await io.readFile(file, 'utf8')); } catch { return fallback; }
}

// state/state.json for the hub's read-only views (Status, the plan-change banner, Settings, auto catch-up)
// without its seen map, which is most of the file (tens of megabytes): parsed once per mtime and size, then
// shared. Callers treat the object as read-only. A state.json that does not parse is read from its newest
// readable backup (state.json.1 … .3; the hub never rewrites it, the next run restores it), and
// ctx.stateView keeps the seen count for the integrity banner.
export async function readStateView(ctx) {
  const file = path.join(ctx.root, 'state', 'state.json');
  const info = await ctx.io.stat(file).catch(() => null);
  if (!info) {
    ctx.stateView = { key: 'missing', value: {}, seenCount: 0, restored: null, missing: true };
    return {};
  }
  const key = `${info.mtimeMs}|${info.size}`;
  if (ctx.stateView?.key === key) return ctx.stateView.value;
  let read = { value: {}, restored: null };
  try { read = await readJsonWithBackups(file, { io: ctx.io, fallback: {} }); } catch {}
  const raw = read.value && typeof read.value === 'object' && !Array.isArray(read.value) ? read.value : {};
  const { seen, ...value } = raw;
  ctx.stateView = { key, value, seenCount: seenCountOf(raw), restored: read.restored, missing: false };
  return value;
}

// ---------------------------------------------------------------------------------------------- integrity

// The Status banner: state.json's seen entries against the count the pipeline recorded at its last write
// (live, from the cached state view), else the drop the newest run found; state.json read from a backup;
// and the files the hub's startup check found unparsable that still do not parse.
export async function integrityView(ctx, latest, timeZone) {
  await readStateView(ctx);
  const record = await readIntegrityRecord(ctx.root, ctx.io);
  const drop = (ctx.stateView ? seenDrop(record, ctx.stateView.seenCount, ctx.now()) : null) || latest?.meta?.integrity?.seenDrop || null;
  const corrupt = [];
  for (const file of ctx.integrity?.files || []) {
    if (file.ok || file.name === 'state.json') continue;
    try { JSON.parse(await ctx.io.readFile(path.join(ctx.root, 'state', file.name), 'utf8')); } catch (error) {
      if (error?.code !== 'ENOENT') corrupt.push({ name: file.name, error: file.error });
    }
  }
  const restored = ctx.stateView?.restored || null;
  if (!drop && !corrupt.length && !restored) return null;
  return {
    seenDrop: drop,
    message: drop ? seenDropMessage(drop, timeZone) : null,
    corrupt,
    stateRestored: restored,
  };
}

// ---------------------------------------------------------------------------------------------- backups

// The Runs card's Backup line: the newest zip in the backup directory (src/backup.mjs).
export async function backupView(ctx, config) {
  const directory = resolveBackupDirectory(config, { home: ctx.homedir });
  const backups = await listBackups(directory, ctx.io).catch(() => []);
  return { directory, latest: backups[0] || null, count: backups.length };
}

// ---------------------------------------------------------------------------------------------- reports

export async function listReportDates(ctx) {
  return (await listPayloadFiles(ctx.root, ctx.io)).map(item => item.date);
}

// Dates with their match counts for the Reports list, from state/reports-index.json (src/reports-index.mjs):
// only payloads whose mtime or size changed since the index entry was written are read.
export async function listReportSummaries(ctx) {
  const { entries } = await syncReportsIndex(ctx.root, { io: ctx.io, now: ctx.now() });
  return entries.map(entry => ({ date: entry.date, matchCount: entry.matchCount, complete: entry.complete === true }));
}

// The newest day's run fields (last run time, result, quota event, expired login) without its payload.
export async function latestReportSummary(ctx) {
  const { entries } = await syncReportsIndex(ctx.root, { io: ctx.io, now: ctx.now() });
  return entryAsPayload(entries[0] || null);
}

export function assertDate(value) {
  if (!DATE_PATTERN.test(String(value || ''))) throw new HubInputError('Invalid date');
  return String(value);
}

export async function readReportPayload(ctx, date) {
  assertDate(date);
  // Either form: a payload past 30 days is stored as .json.gz (src/payload-store.mjs).
  let payload = null;
  try { payload = (await readPayloadFile(ctx.root, date, ctx.io))?.payload || null; } catch {}
  if (!payload?.meta?.date || !Array.isArray(payload.matches)) return null;
  return payload;
}

export function desktopWorkbookPath(config, date) {
  return path.join(config.outputDirectory, date, `${REPORT_TITLE} - ${date}.xlsx`);
}

export function desktopCopyPath(config, date) {
  return path.join(config.outputDirectory, date, `${REPORT_TITLE} - ${date}.html`);
}

// ---------------------------------------------------------------------------------------------- hub state

function hubStatePath(ctx) {
  return path.join(ctx.hubDirectory, 'hub-state.json');
}

export async function readHubState(ctx) {
  const state = await readJson(ctx.io, hubStatePath(ctx), {});
  return { resumes: {}, ...(state && typeof state === 'object' ? state : {}) };
}

export async function writeHubState(ctx, state) {
  await writeJsonAtomic(hubStatePath(ctx), state, { io: ctx.io, mode: 0o600 });
}

// ---------------------------------------------------------------------------------------------- resumes

function managedDirectoryFor(ctx, trackId) {
  return path.join(ctx.managedResumeDirectory, trackId);
}

function isManagedPath(ctx, trackId, absolutePath) {
  const directory = managedDirectoryFor(ctx, trackId);
  return typeof absolutePath === 'string' && absolutePath.startsWith(`${directory}${path.sep}`);
}

async function listVersions(ctx, trackId) {
  const directory = managedDirectoryFor(ctx, trackId);
  let names = [];
  try { names = await ctx.io.readdir(directory); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  const versions = [];
  for (const name of names.filter(item => /\.pdf$/i.test(item))) {
    const info = await ctx.io.stat(path.join(directory, name));
    versions.push({ name, path: path.join(directory, name), size: info.size, modifiedAt: info.mtime.toISOString() });
  }
  return versions.sort((a, b) => b.name.localeCompare(a.name));
}

export function assertTrackId(value) {
  const id = String(value || '').trim();
  if (!TRACK_ID_PATTERN.test(id)) throw new HubInputError('Track id must be letters, digits, "_" or "-" (for example "data", "llm", "agent")');
  return id;
}

function rawTracks(rawConfig) {
  const tracks = rawConfig?.resumes?.tracks;
  return Array.isArray(tracks) ? tracks : null;
}

export async function loadTracksView(ctx) {
  const { config: rawConfig } = await readConfigFile(ctx.configPath, ctx.io);
  const legacy = !rawTracks(rawConfig);
  let normalized;
  try {
    normalized = normalizeResumeConfig(rawConfig, ctx.root, { notify: () => {} });
  } catch (error) {
    return { legacy, tracks: [], error: error.message, autoRefresh: false };
  }
  const hubState = await readHubState(ctx);
  const sources = (await readJson(ctx.io, path.join(ctx.root, 'state', 'resume-sources.json'), {}))?.sources || {};
  const tracks = [];
  for (const track of normalized.tracks) {
    const record = hubState.resumes?.[track.id] || null;
    const versions = await listVersions(ctx, track.id);
    const pdfExists = track.pdf ? await exists(ctx.io, track.pdf) : false;
    let profile = { exists: false, characters: 0 };
    try {
      const text = await ctx.io.readFile(track.profile, 'utf8');
      profile = { exists: true, characters: text.length };
    } catch {}
    tracks.push({
      id: track.id,
      label: track.label,
      enabled: track.enabled,
      pdf: track.pdf,
      pdfName: track.pdf ? path.basename(track.pdf) : null,
      pdfExists,
      managed: isManagedPath(ctx, track.id, track.pdf),
      onDesktop: Boolean(track.pdf) && track.pdf.startsWith(`${path.join(ctx.homedir, 'Desktop')}${path.sep}`),
      versions,
      uploadedAt: record?.uploadedAt || (isManagedPath(ctx, track.id, track.pdf) ? versions.find(version => version.path === track.pdf)?.modifiedAt || null : null),
      extraction: record?.extraction || null,
      profile: { ...profile, path: track.profile },
      lastSync: sources[track.id]?.refreshedAt || null,
    });
  }
  return { legacy, tracks, error: null, autoRefresh: normalized.autoRefresh, pdftotextCommand: normalized.pdftotextCommand };
}

function safeFileName(name) {
  const base = path.basename(String(name || 'resume.pdf')).replace(/[^A-Za-z0-9._ -]+/g, '_').replace(/\s+/g, ' ').trim();
  const stem = base.replace(/\.pdf$/i, '') || 'resume';
  return `${stem.slice(0, 80)}.pdf`;
}

export function validatePdfUpload(file) {
  if (!file || !file.data?.length) throw new HubInputError('Choose a PDF file to upload');
  if (!/\.pdf$/i.test(String(file.filename || ''))) throw new HubInputError('Only .pdf files are accepted');
  if (file.data.length > MAXIMUM_PDF_BYTES) throw new HubInputError('The PDF is larger than the 5 MB limit');
  if (file.data.slice(0, 5).toString('latin1') !== '%PDF-') throw new HubInputError('The file does not look like a PDF (missing %PDF header)');
}

// displayName: the uploaded file's own name, used in the scanned-PDF sentence (the same one npm run
// resume:sync prints) in place of the stored copy's path.
async function checkExtraction(ctx, absolutePath, pdftotextCommand, displayName = path.basename(absolutePath)) {
  const checkedAt = ctx.now().toISOString();
  try {
    const text = await ctx.extractText(absolutePath, { pdftotextCommand, displayName });
    return { ok: true, characters: text.length, error: null, checkedAt };
  } catch (error) {
    const message = error?.code === NO_TEXT_CODE ? noSelectableTextMessage(displayName) : String(error?.message || error).slice(0, 300);
    return { ok: false, characters: 0, error: message, checkedAt };
  }
}

// Stores the PDF under private/resumes/<id>/, points the track at it, keeps the newest five versions,
// and records a trial text extraction so the card can say whether pdftotext will succeed tonight.
export async function uploadResumePdf(ctx, { trackId, file, create = false, label = '' }) {
  const id = assertTrackId(trackId);
  validatePdfUpload(file);
  const stamp = ctx.now().toISOString().replace(/[:.]/g, '-');
  const fileName = `${stamp}-${safeFileName(file.filename)}`;
  const directory = managedDirectoryFor(ctx, id);
  const absolutePath = path.join(directory, fileName);
  const relativePath = `./${path.relative(ctx.root, absolutePath).split(path.sep).join('/')}`;
  let pdftotextCommand = 'pdftotext';

  await updateConfigFile(ctx.configPath, config => {
    const tracks = rawTracks(config);
    if (!tracks) throw new HubInputError('config.json uses the legacy resumes layout; move to resumes.tracks before managing resumes from the hub');
    pdftotextCommand = config.resumes.pdftotextCommand || 'pdftotext';
    const existing = tracks.find(track => track?.id === id);
    if (create) {
      if (existing) throw new HubInputError(`A track with id "${id}" already exists`);
      tracks.push({ id, label: String(label || '').trim() || defaultTrackLabel(id), pdf: relativePath, enabled: true });
    } else {
      if (!existing) throw new HubInputError(`Unknown track "${id}"`);
      existing.pdf = relativePath;
    }
    return true;
  }, { fs: ctx.io, pidAlive: ctx.pidAlive });

  await ctx.io.mkdir(directory, { recursive: true });
  await ctx.io.writeFile(absolutePath, file.data, { mode: 0o600 });
  const versions = await listVersions(ctx, id);
  for (const stale of versions.slice(KEEP_PDF_VERSIONS)) await ctx.io.rm(stale.path, { force: true });

  const extraction = await checkExtraction(ctx, absolutePath, pdftotextCommand, path.basename(String(file.filename || fileName)));
  const hubState = await readHubState(ctx);
  hubState.resumes[id] = { uploadedAt: ctx.now().toISOString(), file: fileName, path: absolutePath, extraction };
  await writeHubState(ctx, hubState);
  return { id, fileName, path: absolutePath, extraction };
}

export async function setTrackEnabled(ctx, trackId, enabled) {
  const id = assertTrackId(trackId);
  await updateConfigFile(ctx.configPath, config => {
    const tracks = rawTracks(config);
    if (!tracks) throw new HubInputError('config.json uses the legacy resumes layout; move to resumes.tracks before managing resumes from the hub');
    const track = tracks.find(item => item?.id === id);
    if (!track) throw new HubInputError(`Unknown track "${id}"`);
    if (!enabled && !tracks.some(item => item !== track && item?.enabled !== false)) {
      throw new HubInputError('At least one track must stay enabled');
    }
    track.enabled = Boolean(enabled);
    return true;
  }, { fs: ctx.io, pidAlive: ctx.pidAlive });
  return { id, enabled: Boolean(enabled) };
}

// Points a managed track back at one of its kept versions.
export async function selectResumeVersion(ctx, trackId, fileName) {
  const id = assertTrackId(trackId);
  const name = path.basename(String(fileName || ''));
  const versions = await listVersions(ctx, id);
  const version = versions.find(item => item.name === name);
  if (!version) throw new HubInputError('Unknown version');
  const relativePath = `./${path.relative(ctx.root, version.path).split(path.sep).join('/')}`;
  await updateConfigFile(ctx.configPath, config => {
    const track = rawTracks(config)?.find(item => item?.id === id);
    if (!track) throw new HubInputError(`Unknown track "${id}"`);
    track.pdf = relativePath;
    return true;
  }, { fs: ctx.io, pidAlive: ctx.pidAlive });
  return { id, path: version.path };
}

// ---------------------------------------------------------------------------------------------- status

function tzOffsetMinutes(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(date);
  const value = type => Number(parts.find(part => part.type === type)?.value || 0);
  const asUtc = Date.UTC(value('year'), value('month') - 1, value('day'), value('hour') % 24, value('minute'), value('second'));
  return Math.round((asUtc - date.getTime()) / 60_000);
}

// Wall-clock hour:minute in the given zone on the day of `now` shifted by `dayOffset` days.
function scheduledInstant(now, zone, hour, minute, dayOffset) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const value = type => Number(parts.find(part => part.type === type)?.value || 0);
  const guess = Date.UTC(value('year'), value('month') - 1, value('day') + dayOffset, Number(hour), Number(minute));
  let instant = guess - tzOffsetMinutes(new Date(guess), zone) * 60_000;
  instant = guess - tzOffsetMinutes(new Date(instant), zone) * 60_000;
  return instant;
}

// Next wall-clock occurrence of hour:minute in the given zone strictly after `now`.
export function nextScheduledRun(now, timeZone, hour = DEFAULT_SCHEDULE.hour, minute = DEFAULT_SCHEDULE.minute) {
  const zone = timeZone || 'America/Chicago';
  for (let offset = 0; offset <= 2; offset += 1) {
    const instant = scheduledInstant(now, zone, hour, minute, offset);
    if (instant > now.getTime()) return new Date(instant);
  }
  return null;
}

// Most recent occurrence at or before `now`: the run that should already have happened.
export function previousScheduledRun(now, timeZone, hour = DEFAULT_SCHEDULE.hour, minute = DEFAULT_SCHEDULE.minute) {
  const zone = timeZone || 'America/Chicago';
  for (let offset = 0; offset >= -2; offset -= 1) {
    const instant = scheduledInstant(now, zone, hour, minute, offset);
    if (instant <= now.getTime()) return new Date(instant);
  }
  return null;
}

// The plist's hour and minute when the LaunchAgent is installed; otherwise config.schedule (source 'config')
// or the 18:00 default (source 'default'), with the command that would install it.
export async function installedSchedule(ctx, config = {}) {
  const plist = path.join(ctx.homedir, 'Library', 'LaunchAgents', 'com.dailyjobmatchalert.daily.plist');
  try {
    const text = await ctx.io.readFile(plist, 'utf8');
    const hour = /<key>Hour<\/key>\s*<integer>(\d+)<\/integer>/.exec(text)?.[1];
    const minute = /<key>Minute<\/key>\s*<integer>(\d+)<\/integer>/.exec(text)?.[1];
    if (hour != null) return { hour: Number(hour), minute: Number(minute || 0), installed: true, path: plist };
  } catch {}
  const planned = plannedSchedule(config);
  return { ...planned, installed: false, path: plist, source: configuredSchedule(config) ? 'config' : 'default', command: installCommand(planned) };
}

// What the sidebar and Status show for Next Run, from one place so the two agree:
//   notScheduled  no LaunchAgent and no run yet: "Not Scheduled" with the install command
//   at            the missed slot while it is due or overdue, otherwise the next slot
//   next          the next slot (Status names it under a missed one)
export function nextRunView(now, timeZone, schedule, lastRunAt, running = false) {
  const next = nextScheduledRun(now, timeZone, schedule.hour, schedule.minute);
  const slot = slotState(now, timeZone, schedule, lastRunAt, running);
  const notScheduled = !schedule.installed && !lastRunAt && !running;
  return {
    notScheduled,
    command: schedule.installed ? null : schedule.command || installCommand(schedule),
    at: notScheduled ? null : running ? (next ? next.toISOString() : null) : (slot.missedSlotAt || (next ? next.toISOString() : null)),
    next: next ? next.toISOString() : null,
    missedSlotAt: notScheduled ? null : slot.missedSlotAt,
    dueNow: !notScheduled && slot.dueNow,
    overdue: !notScheduled && slot.overdue,
  };
}

// Small summary for the sidebar of every page: last run time and result, next run time. When the most
// recent scheduled time passed (plus a grace period) without a completed run, the sidebar shows that
// missed time as overdue instead of the following occurrence.
// The hub's view of Claude's login: expired when this process saw a login failure and nothing has cleared
// it, or when the newest run reported one and no later clear happened.
// reviewedByFallback: the newest run met the sign-out and Codex still reviewed every posting (none deferred,
// none left with local scores only, by options.notReviewedCount when the caller knows it).
export function claudeAuthView(ctx, latest, { notReviewedCount = 0 } = {}) {
  const own = ctx.authState?.claude || {};
  const fromRun = latest?.meta?.authExpired || null;
  const runAt = fromRun ? String(fromRun.at || latest?.meta?.completedAt || '') : '';
  const runStillCurrent = Boolean(fromRun) && (!own.clearedAt || String(own.clearedAt) < runAt);
  const reviewedByFallback = Boolean(fromRun?.takenOverBy) && !Number(fromRun.deferred || 0) && !Number(notReviewedCount || 0);
  if (own.expired) return { expired: true, at: own.at, notice: own.notice, source: own.source || 'hub', reviewedByFallback };
  if (runStillCurrent) return { expired: true, at: runAt || null, notice: fromRun.notice || null, source: 'nightly run', reviewedByFallback };
  return { expired: false, at: null, notice: null, source: null, reviewedByFallback: false };
}

// Applies the hub's expired flag on top of the CLI probe: "Signed out" is a distinct state from "Not
// connected" (the CLI may still say it is logged in while calls fail).
export function annotateConnections(connections, auth) {
  if (!connections || !auth?.expired) return connections;
  return { ...connections, claude: { ...(connections.claude || {}), connected: false, sessionExpired: true, hint: 'claude auth login --claudeai', reason: auth.notice || 'The last call to Claude failed to authenticate' } };
}

// The plans the CLIs report, from the cached probe; nulls when the probe is unavailable.
export async function currentPlans(ctx, config) {
  try {
    const status = await ctx.connections.status({ commands: configuredCliCommands(config) });
    return { claude: status?.claude?.plan || null, codex: status?.codex?.plan || null, claudeConnected: status?.claude?.connected === true, codexConnected: typeof status?.codex?.connected === 'boolean' ? status.codex.connected : null };
  } catch { return { claude: null, codex: null, claudeConnected: false, codexConnected: null }; }
}

// The config a letter call runs with: on a plan that bills a model to paid usage credits (Fable on Pro),
// every chain skips it (src/engines/plan-models.mjs). config.json is not touched.
export async function planConfigFor(ctx, config) {
  const plans = await currentPlans(ctx, config);
  return planAdjustedConfig(config, claudePlanOf(config, { detected: plans.claude, now: ctx.now() }));
}

// The sidebar's Models lines (src/engines/assignments.mjs effectiveStageModels): the task assignments of
// Settings → Subscriptions & Models, past any model held by a weekly limit, a missing plan, a model the plan
// bills to paid usage credits (Fable on Pro), a signed-out Claude, or a disconnected Codex. Nothing is written.
export async function sidebarModels(ctx, config, { claudeSignedOut = false, codexConnected = null, claudePlan = null } = {}) {
  let record = null;
  try { record = await readAvailability(availabilityPath(ctx.root), ctx.io); } catch { record = null; }
  return effectiveStageModels(config, { record, now: ctx.now(), claudeSignedOut, codexConnected, claudePlan });
}

// A plan change worth a banner: reported by the newest run (meta.planChange), or seen by the hub's own
// probe against the plan the pipeline last recorded. Cleared once Settings is opened after it.
export async function planChangeView(ctx, config, latest, plans) {
  const state = await readStateView(ctx);
  const recorded = state.observedPlans?.claude?.type || null;
  let change = latest?.meta?.planChange || null;
  if (plans?.claude && recorded && plans.claude !== recorded && (!change || change.to !== plans.claude)) {
    change = { engine: 'claude', from: recorded, to: plans.claude, at: ctx.now().toISOString(), source: 'hub probe', message: `Claude plan changed: ${recorded} → ${plans.claude}. Review the model ladder in Settings.` };
    const key = `${change.from}→${change.to}`;
    if (!ctx.planNotices.has(key)) { ctx.planNotices.add(key); await ctx.notify?.(change.message).catch(() => {}); }
  }
  if (!change) return null;
  if (ctx.planReviewedAt && String(ctx.planReviewedAt) >= String(change.at || '')) return null;
  return change;
}

// Model availability marks for the hub: pruned the same way the pipeline prunes them, but never written
// here except by markModelUnavailableInHub and clearModelAvailability (both under the run lock).
export async function modelAvailabilityView(ctx, plan) {
  const record = await readAvailability(availabilityPath(ctx.root), ctx.io);
  pruneAvailability(record, { now: ctx.now(), plan });
  const config = await ctx.loadConfig().catch(() => ({}));
  pruneLimits(record, { now: ctx.now(), weeklyReset: weeklyResetOf(config), timeZone: config.timeZone || 'America/Chicago' });
  return { models: record.models, unavailable: Object.keys(record.models), limited: Object.keys(record.limits || {}), plan: plan || null };
}

async function withRunLock(ctx, work) {
  const lock = await acquireRunLock(ctx.runManager.lockPath, { pidAlive: ctx.pidAlive });
  if (!lock.acquired) throw new HubLockedError(lock.pid);
  try { return await work(); } finally { await releaseRunLock(lock); }
}

export async function markModelUnavailableInHub(ctx, model, info) {
  return withRunLock(ctx, async () => {
    const file = availabilityPath(ctx.root);
    const record = await readAvailability(file, ctx.io);
    const { markModelUnavailable } = await import('../engines/model-availability.mjs');
    markModelUnavailable(record, model, info);
    await writeAvailability(file, record, ctx.io);
    return record;
  });
}

// Re-check Models forgets the not-on-plan and unknown-model marks; weekly limits (which clear at their
// reset time) and the last-used history stay.
export async function clearModelAvailability(ctx) {
  return withRunLock(ctx, async () => {
    const file = availabilityPath(ctx.root);
    const record = await readAvailability(file, ctx.io);
    record.models = {};
    await writeAvailability(file, record, ctx.io);
    return { cleared: true };
  });
}

// Any other change to the availability record from the hub, under the run lock. While the nightly run
// holds the lock the update is skipped (the run writes the same file); the caller logs nothing secret.
export async function updateAvailabilityInHub(ctx, mutate) {
  try {
    return await withRunLock(ctx, async () => {
      const file = availabilityPath(ctx.root);
      const record = await readAvailability(file, ctx.io);
      mutate(record);
      await writeAvailability(file, record, ctx.io);
      return record;
    });
  } catch (error) {
    if (error instanceof HubLockedError) return null;
    throw error;
  }
}

// Whether the most recent scheduled slot was missed: "due now" inside the grace period, "overdue" after it.
// A slot never counts as missed while a run holds the lock.
export function slotState(now, timeZone, schedule, lastRunAt, running = false) {
  const previous = previousScheduledRun(now, timeZone, schedule.hour, schedule.minute);
  const lastRunTime = lastRunAt ? new Date(lastRunAt).getTime() : NaN;
  const missed = !running && Boolean(previous) && (Number.isNaN(lastRunTime) || lastRunTime < previous.getTime());
  const overdue = missed && now.getTime() - previous.getTime() >= OVERDUE_GRACE_MS;
  return { missedSlotAt: missed ? previous.toISOString() : null, dueNow: missed && !overdue, overdue };
}

// A run in progress: the lock is held by a live process; its start is the lock file's write time.
export async function runningState(ctx) {
  const lockPath = ctx.runManager?.lockPath;
  if (!lockPath) return { running: false, since: null, pid: null };
  const lock = await readLockStatus(lockPath, ctx.pidAlive, ctx.io).catch(() => ({ locked: false }));
  if (!lock.locked) return { running: false, since: null, pid: null };
  let since = null;
  try { since = (await ctx.io.stat(lockPath)).mtime.toISOString(); } catch {}
  return { running: true, since, pid: lock.pid };
}

// True when the newest thing the hub knows about is a five-hour limit being waited out.
export function waitingOnQuota(ctx, latest) {
  const events = [latest?.meta?.quota?.lastEvent || null, ctx.quotaLog?.last || null].filter(Boolean);
  events.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  return events[0]?.kind === 'fiveHourLimit';
}

export async function sidebarSummary(ctx, config) {
  const latest = await latestReportSummary(ctx);
  const schedule = await installedSchedule(ctx, config);
  const now = ctx.now();
  const timeZone = config.timeZone || 'America/Chicago';
  const lastRunAt = latest?.meta?.completedAt || latest?.meta?.lastUpdatedAt || latest?.meta?.generatedAt || null;
  const running = await runningState(ctx);
  const nextRun = nextRunView(now, timeZone, schedule, lastRunAt, running.running);
  const claudeAuth = claudeAuthView(ctx, latest);
  const plans = await currentPlans(ctx, config);
  return {
    lastRunAt,
    lastResult: latest ? (latest.complete === true ? 'success' : 'incomplete') : null,
    // While a run holds the lock the slot it is filling is shown as "Running since", never as due or overdue.
    nextRunAt: nextRun.at,
    overdue: !running.running && nextRun.overdue,
    // No LaunchAgent and no run yet: "Not Scheduled", the install command on hover and on Status.
    notScheduled: nextRun.notScheduled,
    installCommand: nextRun.command,
    running: running.running,
    runningSince: running.since,
    waitingOnQuota: waitingOnQuota(ctx, latest),
    claudeAuth,
    plans,
    // False while no task names a Claude model: the Login line reads "Claude · Not Used".
    claudeInUse: claudeInUse(config),
    // Two lines for the sidebar: "Claude Max → Pro Oct 26" and "ChatGPT Plus".
    planLines: await sidebarPlanLines(ctx, config, now, timeZone),
    // Up to three lines: Review, Prescreen, CoverLetter and the model each would use now.
    models: await sidebarModels(ctx, config, { claudeSignedOut: claudeAuth.expired === true, codexConnected: plans.codexConnected, claudePlan: claudePlanOf(config, { detected: plans.claude, now }) }),
  };
}

// A signed-out CLI reports no plan: the plan the last run recorded (state.observedPlans) stands in, so both
// lines stay.
async function sidebarPlanLines(ctx, config, now, timeZone) {
  const plans = await currentPlans(ctx, config);
  const observed = (await readStateView(ctx).catch(() => ({}))).observedPlans || {};
  return {
    claude: planView('claude', { detected: plans.claude || observed.claude?.type || null, config, now, timeZone }),
    chatgpt: planView('chatgpt', { detected: plans.codex || observed.codex?.type || null, config, now, timeZone }),
  };
}

// Reads state/reports-index.json (dates, match and warning counts) and state/status-summary.json (the
// newest run's fields), never a whole payload once both are current. `timer` (src/hub/report-timing.mjs)
// records the index, summary, and remaining status stages for the Hub card.
export async function buildStatusView(ctx, config, timer = null) {
  const phase = (name, fn) => (timer ? timer.phase(name, fn) : fn());
  const now = ctx.now();
  const { entries } = await phase('index', () => syncReportsIndex(ctx.root, { io: ctx.io, now }));
  const { summary } = await phase('summary', () => loadStatusSummary(ctx.root, entries[0] || null, { io: ctx.io, now }));
  return phase('status', () => statusViewFrom(ctx, config, { now, entries, latest: summaryAsPayload(summary) }));
}

async function statusViewFrom(ctx, config, { now, entries, latest }) {
  const state = await readStateView(ctx);
  const latestDate = entries[0]?.date || null;
  const lastUpdatedAt = latest?.meta?.completedAt || latest?.meta?.lastUpdatedAt || latest?.meta?.generatedAt || null;

  const lastRun = {
    at: lastUpdatedAt,
    date: latestDate,
    // Written by the pipeline itself (scheduled / catchup / manual); older payloads carry none.
    trigger: latest?.meta?.trigger || null,
    engine: latest?.meta?.engine || null,
    scoringModel: latest?.meta?.scoringModel || null,
    matchCount: latest?.meta?.matchCount ?? latest?.matches?.length ?? null,
    candidateCount: latest?.meta?.candidateCount ?? null,
    reviewedThisRun: latest?.meta?.reviewedThisRun ?? null,
    deferredCount: latest?.meta?.deferredCount ?? null,
    maxReviewedPerRun: latest?.meta?.maxReviewedPerRun ?? null,
    funnel: latest?.meta?.funnel || null,
    stageUsage: stageUsageLine(latest?.meta?.usage),
    prescreen: latest?.meta?.prescreen || null,
    prescreenOverview: prescreenOverview(config, state),
    runsToday: latest?.meta?.runsToday ?? null,
    complete: latest?.complete === true,
    lastSuccessfulRun: state.lastSuccessfulRun || null,
    result: latest ? (latest.complete === true ? 'success' : 'incomplete (xlsx missing; rebuilt on the next run)') : 'no report yet',
  };
  const schedule = await installedSchedule(ctx, config);
  const lock = await readLockStatus(ctx.runManager.lockPath, ctx.pidAlive, ctx.io);
  const availability = await ctx.runManager.availability();
  const running = await runningState(ctx);
  const nextRun = nextRunView(now, config.timeZone || 'America/Chicago', schedule, lastUpdatedAt, running.running);
  const plans = await currentPlans(ctx, config);

  const days = [];
  for (const entry of entries.slice(0, 7)) {
    const file = path.join(config.outputDirectory, entry.date, 'warnings.txt');
    const text = await ctx.io.readFile(file, 'utf8').catch(() => null);
    days.push({ date: entry.date, count: entry.valid ? Number(entry.warningsCount || 0) : 0, matchCount: entry.valid ? (entry.metaMatchCount ?? null) : null, warningsFile: file, warningsText: text });
  }

  const errors = [];
  try {
    for (const name of await ctx.io.readdir(config.outputDirectory)) {
      if (!ERROR_FILE_PATTERN.test(name)) continue;
      const file = path.join(config.outputDirectory, name);
      const info = await ctx.io.stat(file);
      errors.push({ name, path: file, modifiedAt: info.mtime.toISOString() });
    }
  } catch {}
  errors.sort((a, b) => b.name.localeCompare(a.name));

  return {
    now: now.toISOString(),
    today: localDate(now, config.timeZone || 'America/Chicago'),
    timeZone: config.timeZone || 'America/Chicago',
    lastRun,
    nextRun: { at: nextRun.at, next: nextRun.next, missedSlotAt: nextRun.missedSlotAt, notScheduled: nextRun.notScheduled, command: nextRun.command, source: schedule.source || 'plist', hour: schedule.hour, minute: schedule.minute, installed: schedule.installed, plist: schedule.path },
    lock: { ...lock, path: ctx.runManager.lockPath },
    running,
    waitingOnQuota: waitingOnQuota(ctx, latest),
    missedSlotAt: nextRun.missedSlotAt, dueNow: nextRun.dueNow, overdue: nextRun.overdue,
    runNow: availability,
    run: ctx.runManager.status(),
    days,
    errors,
    sources: await sourcesView(ctx, config, latest),
    autoLetters: { ...(await autoLettersView(ctx)), settings: autoLetterSettings(config) },
    letterVariety: await letterVarietyView(ctx, config),
    quota: { ...quotaView(ctx, config, latest, state), notices: (await readQuotaNotices(quotaNoticesPath(ctx.root), ctx.io).catch(() => [])).slice(-5).reverse(), plans, modelAvailability: await modelAvailabilityView(ctx, plans.claude || state.observedPlans?.claude?.type || null), usage: usageWindow(await readUsage(usagePath(ctx.root), ctx.io).catch(() => ({ entries: [] })), { now: ctx.now(), timeZone: config.timeZone, days: 7 }) },
    claudeAuth: claudeAuthView(ctx, latest, { notReviewedCount: entries[0]?.notReviewedCount || 0 }),
    claudeInUse: claudeInUse(config),
    planChange: await planChangeView(ctx, config, latest, plans),
    autoCatchUp: {
      enabled: autoCatchUpEnabled(config),
      record: state.incompleteRun && typeof state.incompleteRun === 'object' ? state.incompleteRun : null,
      resolved: state.lastIncompleteRun && typeof state.lastIncompleteRun === 'object' ? state.lastIncompleteRun : null,
      ...(ctx.autoCatchUp ? await ctx.autoCatchUp.status(state) : { running: false, nextCheckAt: null, attempts: 0, maximumAttempts: MAXIMUM_ATTEMPTS, lastCheck: null }),
    },
    outputDirectory: config.outputDirectory,
    backup: await backupView(ctx, config),
    integrity: await integrityView(ctx, latest, config.timeZone || 'America/Chicago'),
    hub: { timings: ctx.reportTimings ? ctx.reportTimings.recent() : [], cache: ctx.reportCache ? ctx.reportCache.stats() : null },
  };
}

// ---------------------------------------------------------------------------------------------- quota

// The Quota card: the most recent limit event (from the newest payload or from a cover-letter attempt
// in this hub process, whichever is later), the model and engine now in effect, and how many postings
// wait in the deferral queue.
export function quotaView(ctx, config, latest, state) {
  const timeZone = config.timeZone || 'America/Chicago';
  const policy = normalizeQuotaPolicy(config.semanticMatching?.quotaPolicy);
  const runQuota = latest?.meta?.quota || null;
  const candidates = [runQuota?.lastEvent ? { ...runQuota.lastEvent, source: 'nightly run' } : null, ctx.quotaLog?.last || null].filter(Boolean);
  candidates.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  const last = candidates[0] || null;
  return {
    lastEvent: last ? { ...last, description: describeQuota(last, { timeZone }) } : null,
    effectiveEngine: runQuota?.effectiveEngine || (normalizeEngineId(config.semanticMatching?.engine || 'claude') || 'claude'),
    // Payloads written before the registry stored aliases ("opus"); they are shown as registry ids.
    effectiveModel: runQuota ? (runQuota.effectiveModel ? canonicalModelId(runQuota.effectiveModel, null, DEFAULT_CATALOG) : null) : (resolveModel(config.semanticMatching || {}, normalizeEngineId(config.semanticMatching?.engine || 'claude') || 'claude') || null),
    configuredModel: runQuota?.configuredModel ? canonicalModelId(runQuota.configuredModel, null, DEFAULT_CATALOG) : resolveModel(config.semanticMatching || {}, normalizeEngineId(config.semanticMatching?.engine || 'claude') || 'claude') || null,
    deferredCount: Object.keys(state?.deferred && typeof state.deferred === 'object' ? state.deferred : {}).length,
    deferredByQuota: runQuota?.deferredByQuota || 0,
    budgetAlert: latest?.meta?.budgetAlert || null,
    budgetHistory: Array.isArray(state?.budgetHistory) ? state.budgetHistory.slice(-7) : (latest?.meta?.budgetHistory || []),
    expiredBacklogCount: latest?.meta?.expiredBacklogCount ?? null,
    modelLadder: policy.modelLadder,
    fallbackEngine: policy.fallbackEngine,
    runDate: latest?.meta?.date || null,
  };
}

// ---------------------------------------------------------------------------------------------- sources

export function atsRegistryPath(ctx) {
  return path.join(ctx.root, 'state', 'ats-boards.json');
}

// One row per source for the Status page: the built-in collectors from config, then every ATS board in
// state/ats-boards.json. "New this run" comes from the newest payload's per-source counts.
export async function sourcesView(ctx, config, latest) {
  const counts = new Map((latest?.meta?.sourceCounts || []).map(item => [item.name, item]));
  const ranAt = latest?.meta?.completedAt || latest?.meta?.lastUpdatedAt || null;
  const rows = [];
  for (const { id, name: label, enabled, offReason = null } of builtinSources(config)) {
    const stat = counts.get(label) || null;
    rows.push({
      key: id, label, kind: 'builtin', enabled, offReason,
      lastSuccessAt: stat?.ok ? ranAt : null, newCount: stat ? Number(stat.count || 0) : null, jobCount: null,
      baselineCount: stat?.baseline ? Number(stat.jobCount || 0) : null, dormant: false, error: stat?.ok === false ? stat.error || 'failed' : null, skipped: stat?.skipped || null, consecutiveFailures: 0,
    });
  }
  const registry = await readJson(ctx.io, atsRegistryPath(ctx), null);
  const boards = Object.values(registry?.boards || {}).filter(board => board && typeof board === 'object');
  // A dormant board's next probe is the first nightly run once its 30 days are up (src/collectors/ats-boards.mjs).
  const schedule = boards.some(board => board.dormant) ? await installedSchedule(ctx) : null;
  const probeRun = board => {
    const due = nextDormantProbeAt(board);
    if (!due) return null;
    const from = new Date(Math.max(Date.parse(due) - DORMANT_PROBE_GRACE_HOURS * 60 * 60 * 1000, ctx.now().getTime()));
    return nextScheduledRun(from, config.timeZone || 'America/Chicago', schedule.hour, schedule.minute)?.toISOString() || due;
  };
  boards.sort((a, b) => boardLabel(a).localeCompare(boardLabel(b)));
  for (const board of boards) {
    const label = boardLabel(board);
    const stat = counts.get(label) || null;
    rows.push({
      key: board.key, label, kind: board.kind, enabled: board.enabled !== false,
      lastSuccessAt: board.lastSuccessAt || null, newCount: stat ? Number(stat.count || 0) : (board.lastNewCount ?? null), jobCount: board.lastJobCount ?? null,
      baselineCount: board.baselineCount ?? null, baselinedAt: board.baselinedAt || null, dormant: board.dormant === true, dormantSince: board.dormantSince || null, quiet: board.quiet === true, lastNewAt: board.lastNewAt || null,
      nextProbeAt: probeRun(board), lastProbeAt: board.lastProbeAt || null, lastProbeResult: board.lastProbeResult || null, resumedAt: board.resumedBy === 'probe' ? board.resumedAt || null : null,
      error: board.lastError || null, skipped: stat?.skipped || null, consecutiveFailures: Number(board.consecutiveFailures || 0), boardUrl: board.boardUrl || null, origin: board.origin || null,
      // Unreachable during a network outage on this Mac: the reason shows, but it is not the board's failure.
      outage: stat?.outage === true ? (stat.error || board.lastOutageError || 'network unavailable') : null,
    });
  }
  return rows;
}

// Clears a board's dormant flag and failure count so the next run polls it again. Takes the run lock
// because the pipeline rewrites the same file while it runs.
export async function resumeAtsBoard(ctx, key) {
  const file = atsRegistryPath(ctx);
  const lock = await acquireRunLock(ctx.runManager.lockPath, { pidAlive: ctx.pidAlive });
  if (!lock.acquired) throw new HubLockedError(lock.pid);
  try {
    const registry = await readRegistry(file, ctx.io);
    const board = resumeBoard(registry, key);
    if (!board) throw new HubInputError(`Unknown source "${key}"`);
    await writeRegistry(file, registry, ctx.io);
    return { key: board.key, label: boardLabel(board) };
  } finally {
    await releaseRunLock(lock);
  }
}

export async function readErrorReport(ctx, config, name) {
  if (!ERROR_FILE_PATTERN.test(String(name || ''))) throw new HubInputError('Invalid error report name');
  return ctx.io.readFile(path.join(config.outputDirectory, name), 'utf8');
}

// ---------------------------------------------------------------------------------------------- settings

// The model dropdowns list the registry: full ids, with the alias the CLI also accepts in brackets.
function choicesFromCatalog(catalog) {
  const choices = {};
  for (const engine of ENGINE_IDS) choices[engine] = providerModels(catalog, ENGINE_PROVIDER[engine]).map(entry => ({ value: entry.id, label: entry.alias ? `${entry.id} (${entry.alias})` : entry.id }));
  return choices;
}

// "prescreen 2 calls · 40k in · 3k out; review 3 calls · …" for the Status funnel.
function stageUsageLine(usage) {
  const byPurpose = usage?.byPurpose || {};
  const parts = ['prescreen', 'review', 'supplemental'].filter(purpose => byPurpose[purpose]?.calls).map(purpose => `${purpose} ${describeTotals(byPurpose[purpose])}`);
  return parts.length ? parts.join('; ') : null;
}

export async function readSettings(ctx) {
  const { config } = await readConfigFile(ctx.configPath, ctx.io);
  const semantic = config.semanticMatching && typeof config.semanticMatching === 'object' ? config.semanticMatching : {};
  const engine = normalizeEngineId(semantic.engine) === 'codex' ? 'codex' : 'claude';
  const catalog = normalizeCatalog(config);
  const models = {};
  for (const id of ENGINE_IDS) models[id] = resolveModel({ ...semantic, catalog }, id) || ENGINE_DEFAULT_MODELS[id];
  return {
    minimumMatchScore: config.minimumMatchScore ?? 60,
    maxReviewedPerRun: semantic.maxReviewedPerRun == null ? 60 : Number(semantic.maxReviewedPerRun),
    catchUpBudget: catchUpBudgetOf(semantic.catchUpBudget),
    includeCarriedOver: semantic.includeCarriedOver !== false,
    autoCatchUp: autoCatchUpEnabled(config),
    titleFamilies: Array.isArray(config.preferences?.titleFamilies) ? config.preferences.titleFamilies.map(String) : [...DEFAULT_TITLE_FAMILIES],
    targetRoleFamilies: targetRoleFamilies(config.preferences),
    excludeTitleTerms: Array.isArray(config.preferences?.excludeTitleTerms) ? config.preferences.excludeTitleTerms.map(String) : [...DEFAULT_ELIGIBILITY_EXCLUDES],
    modelLadder: normalizeQuotaPolicy({ ...(semantic.quotaPolicy || {}), catalog }).modelLadder.join(', '),
    reasoningEffort: semantic.reasoningEffort ? String(semantic.reasoningEffort) : '',
    catalog,
    fallbackEngine: normalizeQuotaPolicy(semantic.quotaPolicy).fallbackEngine,
    acceptedMatchLevels: Array.isArray(semantic.acceptedMatchLevels) ? semantic.acceptedMatchLevels : ['high'],
    engine,
    engines: ENGINE_IDS.map(id => ({ id, label: ENGINE_LABELS[id] })),
    model: models[engine],
    models,
    modelChoices: choicesFromCatalog(catalog),
    xlsxRequired: config.reports?.xlsx?.required === true,
    payloadRetentionDays: retentionDays(config),
    editorReview: config.coverLetter?.editorReview !== false,
    autoLetters: autoLetterSettings(config),
    outreach: { connectionNoteLimit: connectionNoteLimit(config) },
    letterRules: letterRulesSettings(config),
    prescreen: prescreenOverview(config, await readStateView(ctx)),
    hubPort: Number(config.hub?.port || 4747),
  };
}

export const MAXIMUM_TAGS = 80;
const MAXIMUM_TAG_LENGTH = 60;

// A tag list from the Settings editor: one hidden field per tag plus the add box (its text is split on
// commas, so a word typed without pressing Enter is kept). Trimmed, deduplicated ignoring case, in order.
export function tagListField(form, name) {
  const typed = [].concat(form[name] ?? []).map(String);
  const added = String(form[`${name}Add`] ?? '').split(/[,\n]/);
  const seen = new Set();
  const tags = [];
  for (const raw of [...typed, ...added]) {
    const tag = raw.replace(/\s+/g, ' ').trim();
    if (!tag || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    tags.push(tag);
  }
  return tags;
}

function tagListErrors(tags, label) {
  const errors = [];
  if (!tags.length) errors.push(`${label} needs at least one entry`);
  if (tags.length > MAXIMUM_TAGS) errors.push(`${label} takes at most ${MAXIMUM_TAGS} entries`);
  const long = tags.find(tag => tag.length > MAXIMUM_TAG_LENGTH);
  if (long) errors.push(`${label}: "${long.slice(0, 20)}…" is longer than ${MAXIMUM_TAG_LENGTH} characters`);
  return errors;
}

export function validateSettings(form, { catalog = DEFAULT_CATALOG } = {}) {
  const errors = [];
  const minimumMatchScore = Number(form.minimumMatchScore);
  if (!Number.isInteger(minimumMatchScore) || minimumMatchScore < 0 || minimumMatchScore > 100) errors.push('Minimum match score must be a whole number from 0 to 100');
  const levels = (Array.isArray(form.acceptedMatchLevels) ? form.acceptedMatchLevels : [form.acceptedMatchLevels]).filter(Boolean).map(String);
  if (!levels.length || levels.some(level => !MATCH_LEVELS.includes(level))) errors.push('Accepted match levels must include at least one of high, medium, low');
  // The engine field is optional: a form without it leaves semanticMatching.engine untouched.
  const engineGiven = form.engine != null && String(form.engine).trim() !== '';
  const engine = engineGiven ? String(form.engine).trim().toLowerCase() : null;
  if (engineGiven && !ENGINE_IDS.includes(engine)) errors.push('Engine must be claude or codex');
  const modelKey = engine || 'claude';
  // The form carries one <select> per engine plus an optional custom box; "__custom__" selects the box.
  const selected = String(form[`model_${modelKey}`] ?? form.model ?? '').trim();
  const custom = String(form[`modelCustom_${modelKey}`] ?? form.modelCustom ?? '').trim();
  // Stored as the registry's full id (an alias from an older client maps to its entry); a custom name stays as typed.
  const typed = selected === '__custom__' ? custom : selected;
  // The Pipeline tab carries no model at all; the model then stays as it is (Task assignments sets it).
  const modelGiven = typed !== '' || engineGiven;
  const model = !modelGiven ? undefined : MODEL_PATTERN.test(typed) ? canonicalModelId(typed, ENGINE_PROVIDER[modelKey] || null, catalog) : typed;
  if (modelGiven && !MODEL_PATTERN.test(model || '')) errors.push(`Model must be a registry id such as ${defaultModelId(engine === 'codex' ? 'codex' : 'claude', catalog)} or a custom model name`);
  const hubPort = Number(form.hubPort);
  if (!Number.isInteger(hubPort) || hubPort < 1024 || hubPort > 65535) errors.push('Hub port must be a whole number from 1024 to 65535');
  // Optional: a form without the field leaves semanticMatching.maxReviewedPerRun untouched; 0 means no limit.
  const budgetGiven = form.maxReviewedPerRun != null && String(form.maxReviewedPerRun).trim() !== '';
  const maxReviewedPerRun = budgetGiven ? Number(form.maxReviewedPerRun) : null;
  if (budgetGiven && (!Number.isInteger(maxReviewedPerRun) || maxReviewedPerRun < 0 || maxReviewedPerRun > 5000)) errors.push('Max reviewed per run must be a whole number from 0 (no limit) to 5000');
  // Optional: the catch-up lane after the run's new postings (applyReviewBudget); 0 means no limit.
  const catchUpGiven = form.catchUpBudget != null && String(form.catchUpBudget).trim() !== '';
  const catchUpBudget = catchUpGiven ? Number(form.catchUpBudget) : null;
  if (catchUpGiven && (!Number.isInteger(catchUpBudget) || catchUpBudget < 0 || catchUpBudget > 5000)) errors.push('Catch-up budget must be a whole number from 0 (no limit) to 5000');
  // Optional as well: how long a payload keeps more than its matches and Run Summary (src/payload-store.mjs).
  const retentionGiven = form.payloadRetentionDays != null && String(form.payloadRetentionDays).trim() !== '';
  const payloadRetentionDays = retentionGiven ? Number(form.payloadRetentionDays) : null;
  if (retentionGiven && (!Number.isInteger(payloadRetentionDays) || payloadRetentionDays < MINIMUM_RETENTION_DAYS || payloadRetentionDays > MAXIMUM_RETENTION_DAYS)) errors.push(`Payload retention must be a whole number of days from ${MINIMUM_RETENTION_DAYS} to ${MAXIMUM_RETENTION_DAYS}`);
  // Quota policy fields are optional too; quotaPresent marks a form that carries the fallback checkbox.
  // The ladder comes from the reorderable list (one modelLadder value per checked row, in order; ladderPresent
  // marks the form) or, from older callers, a comma-separated string. Every step must be a Claude model in
  // the registry, with no repeats and at least one step.
  const ladderListed = form.ladderPresent != null;
  const ladderGiven = ladderListed || (form.modelLadder != null && String(form.modelLadder).trim() !== '');
  let modelLadder = null;
  if (ladderGiven) {
    const checked = ladderListed ? [].concat(form.modelLadder ?? []).map(String) : String(form.modelLadder);
    const result = validateLadder(checked, { catalog, provider: 'anthropic' });
    errors.push(...result.errors);
    modelLadder = result.ladder;
  }
  // Reasoning effort only applies to a Codex scoring model, and only an effort the registry lists for it.
  const effortGiven = form.reasoningEffort != null;
  const reasoningEffort = effortGiven ? String(form.reasoningEffort).trim().toLowerCase() : undefined;
  if (effortGiven && reasoningEffort && engine === 'codex') {
    const entry = findModel(catalog, model, 'openai');
    if (entry?.efforts && !entry.efforts.includes(reasoningEffort)) errors.push(`${entry.id} accepts the efforts ${entry.efforts.join(', ')}`);
  }
  const fallbackEngine = form.quotaPresent != null ? ((form.fallbackEngine === 'on' || form.fallbackEngine === 'true' || form.fallbackEngine === 'codex' || form.fallbackEngine === true) ? 'codex' : null) : undefined;
  const xlsxRequired = form.xlsxRequired === 'on' || form.xlsxRequired === 'true' || form.xlsxRequired === true;
  // Only the settings form carries the flag; a form without it (older callers) leaves the config value alone.
  const editorReview = form.editorReviewPresent != null ? (form.editorReview === 'on' || form.editorReview === 'true' || form.editorReview === true) : null;
  // Only the Pipeline tab carries "Include carried-over postings"; other forms leave it alone.
  const includeCarriedOver = form.pipelinePresent != null ? (form.includeCarriedOver === 'on' || form.includeCarriedOver === 'true' || form.includeCarriedOver === true) : null;
  const autoCatchUp = form.pipelinePresent != null ? (form.autoCatchUp === 'on' || form.autoCatchUp === 'true' || form.autoCatchUp === true) : null;
  // Role scope: only a form with the roleScopePresent marker (Settings > Pipeline) changes the two lists.
  let titleFamilies = null;
  let roleFamilies = null;
  let excludeTitleTerms = null;
  if (form.roleScopePresent != null) {
    titleFamilies = tagListField(form, 'titleFamilies');
    roleFamilies = tagListField(form, 'targetRoleFamilies');
    errors.push(...tagListErrors(titleFamilies, 'Title families'), ...tagListErrors(roleFamilies, 'Target role families'));
    const lone = titleFamilies.find(tag => NON_FAMILY_TERMS.has(tag.toLowerCase()));
    if (lone) errors.push(`"${lone}" is not a title family on its own; it passes beside a family word (Associate Consultant, Associate Product Manager)`);
    // Excluded title words may be empty (nothing excluded by title).
    if (form.excludeTermsPresent != null) {
      excludeTitleTerms = tagListField(form, 'excludeTitleTerms');
      errors.push(...tagListErrors(excludeTitleTerms, 'Excluded title words').filter(error => !/needs at least one entry/.test(error)));
    }
  }
  if (errors.length) throw new HubInputError(errors.join('; '));
  return { minimumMatchScore, acceptedMatchLevels: MATCH_LEVELS.filter(level => levels.includes(level)), engine, model, xlsxRequired, editorReview, hubPort, maxReviewedPerRun, catchUpBudget, payloadRetentionDays, includeCarriedOver, autoCatchUp, titleFamilies, excludeTitleTerms, targetRoleFamilies: roleFamilies, modelLadder, fallbackEngine, reasoningEffort };
}

// "Save this path to config": pins the resolved binary as semanticMatching.<engine>Command.
export async function saveCliPath(ctx, engineId, binaryPath) {
  const engine = String(engineId || '').toLowerCase();
  if (!ENGINE_IDS.includes(engine)) throw new HubInputError('Engine must be claude or codex');
  const candidate = String(binaryPath || '').trim();
  if (!path.isAbsolute(candidate)) throw new HubInputError('The CLI path must be absolute');
  try {
    const info = await ctx.io.stat(candidate);
    if (!info.isFile()) throw new Error('not a file');
  } catch {
    throw new HubInputError(`No executable found at ${candidate}`);
  }
  await updateConfigFile(ctx.configPath, config => {
    config.semanticMatching = config.semanticMatching && typeof config.semanticMatching === 'object' ? config.semanticMatching : {};
    config.semanticMatching[`${engine}Command`] = candidate;
    return true;
  }, { fs: ctx.io, pidAlive: ctx.pidAlive });
  return { engine, path: candidate };
}

export function configuredCliCommands(config) {
  const semantic = config?.semanticMatching || {};
  return { claudeCommand: semantic.claudeCommand || null, codexCommand: semantic.codexCommand || null };
}

export async function saveSettings(ctx, form) {
  const { config: current } = await readConfigFile(ctx.configPath, ctx.io);
  const settings = validateSettings(form, { catalog: normalizeCatalog(current) });
  await updateConfigFile(ctx.configPath, config => {
    config.minimumMatchScore = settings.minimumMatchScore;
    config.semanticMatching = config.semanticMatching && typeof config.semanticMatching === 'object' ? config.semanticMatching : {};
    config.semanticMatching.acceptedMatchLevels = settings.acceptedMatchLevels;
    if (settings.maxReviewedPerRun != null) config.semanticMatching.maxReviewedPerRun = settings.maxReviewedPerRun;
    if (settings.catchUpBudget != null) config.semanticMatching.catchUpBudget = settings.catchUpBudget;
    if (settings.includeCarriedOver != null) config.semanticMatching.includeCarriedOver = settings.includeCarriedOver;
    if (settings.titleFamilies || settings.targetRoleFamilies || settings.excludeTitleTerms) {
      config.preferences = config.preferences && typeof config.preferences === 'object' ? config.preferences : {};
      if (settings.titleFamilies) config.preferences.titleFamilies = settings.titleFamilies;
      if (settings.targetRoleFamilies) config.preferences.targetRoleFamilies = settings.targetRoleFamilies;
      // A config without excludeTitleTerms is left without it while the list is still the default: the final
      // eligibility check (match.mjs) applies the list only when the key is present, so writing the default
      // would change what passes.
      const unchangedDefault = !Array.isArray(config.preferences.excludeTitleTerms) && settings.excludeTitleTerms
        && settings.excludeTitleTerms.join('\n') === DEFAULT_ELIGIBILITY_EXCLUDES.join('\n');
      if (settings.excludeTitleTerms && !unchangedDefault) config.preferences.excludeTitleTerms = settings.excludeTitleTerms;
    }
    if (settings.autoCatchUp != null) config.autoCatchUp = { ...(config.autoCatchUp && typeof config.autoCatchUp === 'object' ? config.autoCatchUp : {}), enabled: settings.autoCatchUp };
    if (settings.modelLadder || settings.fallbackEngine !== undefined) {
      config.semanticMatching.quotaPolicy = config.semanticMatching.quotaPolicy && typeof config.semanticMatching.quotaPolicy === 'object' ? config.semanticMatching.quotaPolicy : {};
      if (settings.modelLadder) config.semanticMatching.quotaPolicy.modelLadder = settings.modelLadder;
      if (settings.fallbackEngine !== undefined) config.semanticMatching.quotaPolicy.fallbackEngine = settings.fallbackEngine;
    }
    if (settings.engine) config.semanticMatching.engine = settings.engine;
    if (settings.model !== undefined) config.semanticMatching.model = settings.model;
    if (settings.reasoningEffort !== undefined) {
      if (settings.reasoningEffort && (settings.engine || normalizeEngineId(config.semanticMatching.engine)) === 'codex') config.semanticMatching.reasoningEffort = settings.reasoningEffort;
      else delete config.semanticMatching.reasoningEffort;
    }
    const activeEngine = settings.engine || normalizeEngineId(config.semanticMatching.engine);
    if (settings.model !== undefined && ENGINE_IDS.includes(activeEngine)) {
      config.semanticMatching.models = config.semanticMatching.models && typeof config.semanticMatching.models === 'object' ? config.semanticMatching.models : {};
      config.semanticMatching.models[activeEngine] = settings.model;
    }
    config.reports = config.reports && typeof config.reports === 'object' ? config.reports : {};
    config.reports.xlsx = config.reports.xlsx && typeof config.reports.xlsx === 'object' ? config.reports.xlsx : {};
    config.reports.xlsx.required = settings.xlsxRequired;
    if (settings.payloadRetentionDays != null) config.reports.payloadRetentionDays = settings.payloadRetentionDays;
    config.hub = config.hub && typeof config.hub === 'object' ? config.hub : {};
    if (settings.editorReview != null) {
      config.coverLetter = config.coverLetter && typeof config.coverLetter === 'object' ? config.coverLetter : {};
      config.coverLetter.editorReview = settings.editorReview;
    }
    config.hub.port = settings.hubPort;
    return true;
  }, { fs: ctx.io, pidAlive: ctx.pidAlive });
  return settings;
}

export { enabledResumeTracks, resolveFrom };

// ---- Settings: manual plans and the per-model Test button

// config.plans.<claude|chatgpt>.manual; an empty value clears it.
export async function savePlan(ctx, form) {
  const provider = String(form.provider || '').trim();
  if (!['claude', 'chatgpt'].includes(provider)) throw new HubInputError('Plan provider must be claude or chatgpt');
  const value = String(form.plan || '').trim().toLowerCase();
  if (value && !/^[a-z][a-z0-9_-]{0,31}$/.test(value)) throw new HubInputError('A plan name is one word such as plus, pro, or max');
  await updateConfigFile(ctx.configPath, config => {
    config.plans = config.plans && typeof config.plans === 'object' ? config.plans : {};
    config.plans[provider] = config.plans[provider] && typeof config.plans[provider] === 'object' ? config.plans[provider] : {};
    if (value) config.plans[provider].manual = value;
    else delete config.plans[provider].manual;
    return true;
  }, { fs: ctx.io, pidAlive: ctx.pidAlive });
  return { provider, plan: value || null };
}

// Settings > Subscriptions > Claude: the weekly reset (weekday and local HH:MM), or clear it.
export async function saveWeeklyReset(ctx, form) {
  const day = String(form.day || '').trim().toLowerCase().slice(0, 3);
  const time = String(form.time || '').trim();
  if (day && !WEEKDAYS.includes(day)) throw new HubInputError('Pick a weekday for the weekly reset');
  if (day && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new HubInputError('The weekly reset time is a local time such as 17:00');
  await updateConfigFile(ctx.configPath, config => {
    config.plans = config.plans && typeof config.plans === 'object' ? config.plans : {};
    config.plans.claude = config.plans.claude && typeof config.plans.claude === 'object' ? config.plans.claude : {};
    if (day) config.plans.claude.weeklyReset = { day, time };
    else delete config.plans.claude.weeklyReset;
    return true;
  }, { fs: ctx.io, pidAlive: ctx.pidAlive });
  return day ? { day, time } : null;
}

export const TEST_PROMPT = 'Reply with OK';

export class ModelTestBusyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ModelTestBusyError';
    this.code = 'MODEL_TEST_BUSY';
    this.status = 409;
  }
}

// One short fixed prompt to one registry model, on request only (never in bulk). Refused while a cover
// letter is generating or the nightly run (or anything else) holds the run lock; the lock is held for the
// call so the availability file is not written twice. A success marks the model Available with the id
// the CLI reported; a refusal becomes Not on plan, Unknown model, or Weekly limit; anything else is
// reported without a mark.
export async function testModel(ctx, config, form) {
  if (String(form.confirm || '') !== '1') throw new HubInputError('Confirm the test call first');
  const catalog = normalizeCatalog(config);
  const entry = findModel(catalog, String(form.model || ''));
  if (!entry) throw new HubInputError('Pick a model from the registry to test');
  const plans = await currentPlans(ctx, config);
  const claudePlan = claudePlanOf(config, { detected: plans.claude, now: ctx.now() });
  if (paidCreditModel(entry.id, claudePlan, catalog)) throw new HubInputError(`${PAID_CREDIT_WARNING}: ${entry.id} is not tested on ${displayPlan(claudePlan)}`);
  if (ctx.letterJobs?.busy?.()) throw new ModelTestBusyError('A cover letter is generating; test the model after it finishes');
  const lettersLock = await readLockStatus(lettersLockPath(ctx.root), ctx.pidAlive, ctx.io).catch(() => ({ locked: false }));
  if (lettersLock.locked) throw new ModelTestBusyError(`Automatic cover letters hold the letters lock (PID ${lettersLock.pid}); test the model after they finish`);
  const lock = await acquireRunLock(ctx.runManager.lockPath, { pidAlive: ctx.pidAlive });
  if (!lock.acquired) throw new ModelTestBusyError(`The nightly run holds the run lock${lock.pid ? ` (PID ${lock.pid})` : ''}; test the model after it finishes`);
  const now = () => ctx.now().toISOString();
  const file = availabilityPath(ctx.root);
  try {
    const engineId = PROVIDER_ENGINE[entry.provider];
    const engine = ctx.makeTestEngine
      ? ctx.makeTestEngine({ engine: engineId, model: entry.id })
      : createEngine(engineId, { ...(config.semanticMatching || {}), model: entry.id, homedir: ctx.homedir });
    const record = await readAvailability(file, ctx.io);
    try {
      const response = await engine.generateText(TEST_PROMPT, { timeoutMs: 120_000 });
      const resolvedId = response?.usage?.models?.length
        ? [...response.usage.models].sort((a, b) => (b.output - a.output) || (b.input - a.input))[0].model
        : response?.scoringModel || null;
      markModelUsed(record, entry.id, { resolvedId, at: now() });
      await writeAvailability(file, record, ctx.io);
      if (response?.usage?.models?.length) await appendUsage(usagePath(ctx.root), usageEntries(response.usage, { purpose: 'test', at: now(), source: 'hub' }), { now: ctx.now(), io: ctx.io }).catch(() => {});
      if (engineId === 'claude') ctx.authState?.clear?.();
      return { ok: true, model: entry.id, resolvedId, state: 'available' };
    } catch (error) {
      const verdict = classifyEngineError(error, { now: ctx.now() });
      console.error(`[model-test] ${entry.id} failed: ${String(error?.raw || error?.message || error).slice(0, 500)}`);
      if (verdict?.kind === 'model_unavailable') {
        markModelUnavailable(record, entry.id, { plan: null, at: now(), notice: verdict.notice, kind: verdict.reason || 'not_on_plan' });
        await writeAvailability(file, record, ctx.io);
        return { ok: false, model: entry.id, state: verdict.reason || 'not_on_plan', message: humanizeEngineError(error).message };
      }
      if (verdict?.kind === 'modelWeeklyLimit') {
        markWeeklyLimit(record, entry.id, { at: now(), resetsAt: verdict.quota?.resetsAt || null, notice: verdict.notice });
        await writeAvailability(file, record, ctx.io);
        return { ok: false, model: entry.id, state: 'weekly_limit', message: humanizeEngineError(error).message };
      }
      if (verdict?.kind === 'auth_expired') ctx.authState?.expire?.(verdict.notice);
      return { ok: false, model: entry.id, state: null, message: humanizeEngineError(error).message };
    }
  } finally {
    await releaseRunLock(lock);
  }
}

// ---- Settings → Task assignments

// Scoring: engine, model, effort, and a fallback chain that is the model ladder (Claude models after the
// scoring model) with an optional ChatGPT model at the end for a weekly account limit or a signed-out Claude. Cover letter draft
// and editor: their own engine, model, effort, and chain. The editor pass switch rides along.
export function validateAssignments(form, { catalog = DEFAULT_CATALOG } = {}) {
  const errors = [];
  const values = {};
  const scoringEngine = normalizeEngineId(form.scoring_engine);
  if (form.scoring_engine != null) {
    if (!['claude', 'codex', 'local_only'].includes(scoringEngine)) errors.push('Scoring: engine must be claude or codex');
    if (scoringEngine === 'local_only') values.scoring = { engine: 'local_only' };
    else if (scoringEngine) {
      const provider = ENGINE_PROVIDER[scoringEngine];
      const entry = findModel(catalog, form.scoring_model, provider);
      if (!entry) errors.push(`Scoring: ${form.scoring_model || 'the model'} is not a ${scoringEngine === 'codex' ? 'ChatGPT' : 'Claude'} model in the registry`);
      const effort = form.scoring_effort ? String(form.scoring_effort).toLowerCase() : null;
      if (effort && scoringEngine === 'codex' && entry?.efforts && !entry.efforts.includes(effort)) errors.push(`Scoring: ${entry.id} accepts the efforts ${entry.efforts.join(', ')}`);
      const chain = [].concat(form.fallback_scoring ?? []).map(String).filter(Boolean);
      const ladderSteps = [];
      let codexStep = null;
      for (const item of chain) {
        const step = findModel(catalog, item);
        if (!step) { errors.push(`Scoring: ${item} is not in the model registry`); continue; }
        if (step.provider === 'openai') {
          if (scoringEngine === 'codex') { errors.push('Scoring: on Codex the chain takes no ChatGPT fallback'); continue; }
          if (codexStep) { errors.push('Scoring: only one ChatGPT model can end the chain'); continue; }
          codexStep = step.id;
          continue;
        }
        if (codexStep) { errors.push('Scoring: the ChatGPT model must be the last step of the chain'); continue; }
        if (scoringEngine === 'codex') { errors.push('Scoring: on Codex the chain takes no Claude steps (the ladder is Claude only)'); continue; }
        if (step.id === entry?.id || ladderSteps.includes(step.id)) { errors.push(`Scoring: ${step.id} appears twice in the chain`); continue; }
        ladderSteps.push(step.id);
      }
      values.scoring = { engine: scoringEngine, model: entry?.id || null, effort: scoringEngine === 'codex' ? effort : null, ladder: scoringEngine === 'claude' && entry ? [entry.id, ...ladderSteps] : null, codexFallback: scoringEngine === 'claude' ? codexStep : undefined };
    }
  }
  // The prescreen has no fallback chain: a failed prescreen keeps the local order for the night.
  for (const stage of [...LETTER_STAGES, 'prescreen']) {
    if (form[`${stage}_engine`] == null || form[`${stage}_placeholder`] != null) continue;
    const result = validateLetterAssignment(stage, { engine: form[`${stage}_engine`], model: form[`${stage}_model`], effort: form[`${stage}_effort`], fallback: stage === 'prescreen' ? [] : form[`fallback_${stage}`] }, { catalog });
    errors.push(...result.errors);
    values[stage] = result.value;
  }
  const editorReview = form.editorReviewPresent != null ? (form.editorReview === 'on' || form.editorReview === 'true' || form.editorReview === true) : null;
  if (errors.length) throw new HubInputError(errors.join('; '));
  return { ...values, editorReview };
}

export async function saveAssignments(ctx, form) {
  const { config: current } = await readConfigFile(ctx.configPath, ctx.io);
  const values = validateAssignments(form, { catalog: normalizeCatalog(current) });
  await updateConfigFile(ctx.configPath, config => {
    config.semanticMatching = config.semanticMatching && typeof config.semanticMatching === 'object' ? config.semanticMatching : {};
    const semantic = config.semanticMatching;
    if (values.scoring?.engine === 'local_only') semantic.engine = 'local_only';
    else if (values.scoring) {
      semantic.engine = values.scoring.engine;
      semantic.model = values.scoring.model;
      semantic.models = semantic.models && typeof semantic.models === 'object' ? semantic.models : {};
      semantic.models[values.scoring.engine] = values.scoring.model;
      if (values.scoring.effort) semantic.reasoningEffort = values.scoring.effort;
      else delete semantic.reasoningEffort;
      if (values.scoring.ladder || values.scoring.codexFallback !== undefined) {
        semantic.quotaPolicy = semantic.quotaPolicy && typeof semantic.quotaPolicy === 'object' ? semantic.quotaPolicy : {};
        if (values.scoring.ladder) semantic.quotaPolicy.modelLadder = values.scoring.ladder;
        if (values.scoring.codexFallback !== undefined) {
          semantic.quotaPolicy.fallbackEngine = values.scoring.codexFallback ? 'codex' : null;
          if (values.scoring.codexFallback) {
            semantic.models = semantic.models && typeof semantic.models === 'object' ? semantic.models : {};
            semantic.models.codex = values.scoring.codexFallback;
          }
        }
      }
    }
    for (const stage of [...LETTER_STAGES, 'prescreen']) {
      if (!values[stage]) continue;
      config.models = config.models && typeof config.models === 'object' ? config.models : {};
      config.models.assignments = config.models.assignments && typeof config.models.assignments === 'object' ? config.models.assignments : {};
      config.models.assignments[stage] = values[stage];
    }
    if (values.editorReview != null) {
      config.coverLetter = config.coverLetter && typeof config.coverLetter === 'object' ? config.coverLetter : {};
      config.coverLetter.editorReview = values.editorReview;
    }
    return true;
  }, { fs: ctx.io, pidAlive: ctx.pidAlive });
  return values;
}

// Settings → Engine Mode (src/engines/engine-mode.mjs): written like Save Assignments, under the run lock.
export async function saveEngineMode(ctx, form) {
  const mode = String(form.mode || '');
  if (!ENGINE_MODES.includes(mode)) throw new HubInputError('Engine Mode must be ChatGPT Only or Custom');
  let outcome = { changed: false, mode };
  await updateConfigFile(ctx.configPath, config => {
    outcome = switchEngineMode(config, mode, ctx.now());
    return outcome.changed;
  }, { fs: ctx.io, pidAlive: ctx.pidAlive });
  return outcome;
}

// ---- automatic cover letters (src/auto-letters.mjs)

// The latest automatic pass: running (the letters lock is held by a live process) or finished, with the
// postings still pending while it runs.
// Status "Letter Variety": how often the last 7 days' letters share an opening (first six words) and a closing
// sentence, and the share of "I am writing to" openings against the opening style's limit.
export async function letterVarietyView(ctx, config) {
  const letters = await ctx.letterStore.listLetters().catch(() => []);
  const stats = recentLetterStats(letters, { now: ctx.now() });
  return { ...stats, openingStyle: letterRulesSettings(config).openingStyle, rulesVersion: letterRulesSettings(config).rulesVersion };
}

export async function autoLettersView(ctx) {
  const status = await readLettersStatus(ctx.root, ctx.io);
  if (!status) return null;
  const lock = await readLockStatus(lettersLockPath(ctx.root), ctx.pidAlive, ctx.io).catch(() => ({ locked: false }));
  const running = status.state === 'running' && lock.locked;
  const finished = new Set([...(status.generated || []), ...(status.failed || [])].map(item => item.jobId));
  return {
    ...autoLetterSummary(status), state: running ? 'running' : status.state === 'running' ? 'interrupted' : status.state, running,
    current: running ? status.current : null,
    pending: running ? (status.planned || []).map(item => item.jobId).filter(id => !finished.has(id)) : [],
    done: (status.generated || []).length + (status.failed || []).length, generatedList: status.generated || [], failedList: status.failed || [],
  };
}

// Pipeline tab: the prescreen switch, threshold, and the owner's confirmation that ends the shadow period.
// Enforcing is refused until the shadow nights are done.
export async function savePrescreen(ctx, form) {
  const on = value => value === 'on' || value === 'true' || value === true;
  const threshold = Number(form.threshold);
  if (!Number.isInteger(threshold) || threshold < 0 || threshold > 100) throw new HubInputError('Prescreen threshold must be a whole number from 0 to 100');
  const enabled = on(form.enabled);
  const enforce = on(form.enforce);
  const { config: current } = await readConfigFile(ctx.configPath, ctx.io);
  const overview = prescreenOverview(current, await readStateView(ctx));
  if (enforce && !overview.canEnforce) throw new HubInputError(`The prescreen can be enforced after ${overview.shadowRuns} shadow nights; ${overview.shadowRunsDone} done so far`);
  await updateConfigFile(ctx.configPath, config => {
    config.prescreen = { ...(config.prescreen && typeof config.prescreen === 'object' ? config.prescreen : {}), enabled, threshold, enforce };
    return true;
  }, { fs: ctx.io, pidAlive: ctx.pidAlive });
  return { enabled, threshold, enforce };
}

// Settings > Cover Letters "Message to Recruiters": config.outreach { connectionNoteLimit, peopleSearch:
// { enabled, monthlyCap } }. The older searchCandidates switch is dropped on save (peopleSearch replaces it).
export async function saveOutreachSettings(ctx, settings) {
  await updateConfigFile(ctx.configPath, config => {
    const outreach = config.outreach && typeof config.outreach === 'object' ? config.outreach : {};
    delete outreach.searchCandidates;
    config.outreach = { ...outreach, ...settings, peopleSearch: { ...(outreach.peopleSearch && typeof outreach.peopleSearch === 'object' ? outreach.peopleSearch : {}), ...settings.peopleSearch } };
    return true;
  }, { fs: ctx.io, pidAlive: ctx.pidAlive });
  return settings;
}

// Settings > Cover Letters "Letter Rules": config.coverLetter.rulesVersion, openingStyle, and availability.
export function validateLetterRules(form, graduationDate = null) {
  const on = value => value === 'on' || value === 'true' || value === true;
  const rulesVersion = String(form.rulesVersion || '');
  if (!RULES_VERSIONS.includes(rulesVersion)) throw new HubInputError(`Rules version must be ${RULES_VERSIONS.join(' or ')}`);
  const openingStyle = String(form.openingStyle || '');
  if (!OPENING_STYLES.includes(openingStyle)) throw new HubInputError(`Opening style must be ${OPENING_STYLES.join(' or ')}`);
  const from = parseMonthYear(form.fullTimeFrom);
  if (!from) throw new HubInputError('Full-time availability must be a month and year, such as June 2027');
  const availability = normalizeAvailability({ fullTimeFrom: from.label, springTerm: on(form.springTerm), mentionMasters: { internship: on(form.mastersInternship), newGrad: on(form.mastersNewGrad) } }, graduationDate);
  return { rulesVersion, openingStyle, availability };
}

export async function saveLetterRules(ctx, values) {
  await updateConfigFile(ctx.configPath, config => {
    config.coverLetter = config.coverLetter && typeof config.coverLetter === 'object' ? config.coverLetter : {};
    Object.assign(config.coverLetter, values);
    return true;
  }, { fs: ctx.io, pidAlive: ctx.pidAlive });
  return values;
}

export async function saveAutoLetters(ctx, form) {
  const enabled = form.autoGenerate === 'on' || form.autoGenerate === 'true' || form.autoGenerate === true;
  const max = Number(form.maxPerRun);
  if (!Number.isInteger(max) || max < 0 || max > 500) throw new HubInputError('Letters per run must be a whole number from 0 (no limit) to 500');
  await updateConfigFile(ctx.configPath, config => {
    config.coverLetter = config.coverLetter && typeof config.coverLetter === 'object' ? config.coverLetter : {};
    config.coverLetter.autoGenerate = { enabled, maxPerRun: max };
    return true;
  }, { fs: ctx.io, pidAlive: ctx.pidAlive });
  return { enabled, maxPerRun: max };
}

