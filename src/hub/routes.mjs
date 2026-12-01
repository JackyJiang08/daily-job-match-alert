// HTTP routing for the hub. GET renders pages; every state change is a POST whose Host and Origin must
// be this machine. Path parameters are validated against strict patterns before they touch the
// filesystem, and request bodies are capped just above the 5 MB upload limit.
import { reviewBadge } from '../cover-letter/notes.mjs';
import { enabledResumeTracks } from '../config.mjs';
import { buildReportView, reviewReportJobs } from '../report.mjs';
import { jobDescriptionHtml } from '../jd-html.mjs';
import { assembleLetter } from '../cover-letter/compose.mjs';
import { contactedByJob, markCopied, outreachPanelHtml, outreachSettingsView, peopleHtml, validateOutreachSettings } from './outreach.mjs';
import { OUTREACH_SCRIPT } from './outreach-views.mjs';
import path from 'node:path';
import { resolvePayloadFile } from '../payload-store.mjs';
import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import { ASSET_CACHE_CONTROL, ASSET_PATTERN, readAsset } from './assets.mjs';
import { renderReportBody } from '../report-components.mjs';
import { HubLockedError } from './config-file.mjs';
import { parseMultipart } from './multipart.mjs';
import {
  HubInputError, annotateConnections, assertDate, buildStatusView, claudeAuthView, clearModelAvailability, configuredCliCommands, desktopCopyPath, desktopWorkbookPath, listReportSummaries, loadTracksView, modelAvailabilityView, readErrorReport,
  autoLettersView, latestReportSummary, readReportPayload, readSettings, resumeAtsBoard, saveAssignments, saveAutoLetters, saveEngineMode, saveLetterRules, saveOutreachSettings, validateLetterRules, savePrescreen, saveWeeklyReset, saveCliPath, saveSettings, selectResumeVersion, setTrackEnabled, sidebarSummary, uploadResumePdf, ModelTestBusyError, savePlan, testModel,
} from './services.mjs';
import { localDate } from '../time-format.mjs';
import { LETTER_SCRIPT, ONECLICK_SCRIPT, SAMPLE_TRACK_SCRIPT, TRACK_LABELS, configTrackLabels, letterPanel, lettersPage, sampleTrackLabels, trackLabelOf } from './letter-views.mjs';
import { todayTarget } from './views.mjs';
import { letterRulesSettings, postingTermConflict, termConflictBadge } from '../cover-letter/availability.mjs';
import { businessRoleTrack, clearLetterReview, findLetterJob, generateLetter, generateOutreachMessages, initialShortName, jobIdOf, letterCompanyFor, letterEngineFor, markLetterReviewSeen, oneClickLetter, regenerateLetter, renameLetter, saveLetter, updateSalutations } from './letters.mjs';
import { letterDocument, letterSheet, letterViewOf } from './letter-page.mjs';
import { LetterBusyError } from './letter-jobs.mjs';
import { QuotaError, describeQuota } from '../engines/quota.mjs';
import { AuthExpiredError, EngineError, humanizeEngineError } from '../engines/engine-errors.mjs';
import { LetterInputError } from '../cover-letter/store.mjs';
import { displayCompanyName } from '../posting-fields.mjs';
import { REPORTS_SCRIPT, SETTINGS_SCRIPT, STATUS_SCRIPT, renderHubPage, reportsPage, resumesPage, settingsPage, statusPage } from './views.mjs';
import { modelSettingsView } from './model-settings.mjs';
import { MODEL_SETTINGS_SCRIPT } from './model-settings-views.mjs';
import { availabilityPath, normalizeAvailability, pruneAvailability, pruneLimits, readAvailability, weeklyResetOf } from '../engines/model-availability.mjs';
import { readUsage, usagePath } from '../engines/usage.mjs';
import { isLetterCandidate, splitReportJobs } from '../review-status.mjs';

const MAXIMUM_BODY_BYTES = 6 * 1024 * 1024;
const GZIP_MINIMUM_BYTES = 1024;

// If-None-Match may list several tags or "*"; weak tags (W/"…") compare by their value.
export function etagMatches(header, etag) {
  if (!header) return false;
  const wanted = String(header).split(',').map(item => item.trim().replace(/^W\//, ''));
  return wanted.includes('*') || wanted.includes(etag);
}
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function hostIsLocal(hostHeader) {
  const host = String(hostHeader || '').trim().toLowerCase();
  if (!host) return false;
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
  return LOCAL_HOSTS.has(name);
}

export function originIsLocal(originHeader) {
  if (originHeader == null || originHeader === '') return true;
  try {
    const url = new URL(String(originHeader));
    return url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function requestIsLocal(headers) {
  return hostIsLocal(headers.host) && originIsLocal(headers.origin) && (!headers.referer || originIsLocal(new URL(headers.referer, 'http://127.0.0.1').origin));
}

function readBody(request, limit = MAXIMUM_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        const error = new Error('Request body is too large');
        error.status = 413;
        request.destroy();
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

export function parseBody(buffer, contentType) {
  const type = String(contentType || '').toLowerCase();
  if (type.startsWith('multipart/form-data')) return parseMultipart(buffer, contentType);
  const fields = {};
  const params = new URLSearchParams(buffer.toString('utf8'));
  for (const [key, value] of params) {
    if (key in fields) fields[key] = [].concat(fields[key], value);
    else fields[key] = value;
  }
  return { fields, files: [] };
}

export function createHubHandler(ctx) {
  const send = (response, status, body, type = 'text/html; charset=utf-8') => {
    response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin' });
    response.end(body);
  };
  // A 200 page or text: ETag from the body, 304 when the browser already has it, gzip when it asks.
  // Returns the sizes for the timing log.
  const sendCacheable = (response, status, body, type, cacheControl) => {
    const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    const etag = `"${createHash('sha1').update(buffer).digest('base64url')}"`;
    const headers = { 'content-type': type, 'cache-control': cacheControl, etag, vary: 'Accept-Encoding', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin' };
    const request = response.req;
    if (etagMatches(request?.headers?.['if-none-match'], etag)) {
      response.writeHead(304, headers);
      response.end();
      return { bytes: buffer.length, encodedBytes: 0, notModified: true };
    }
    if (buffer.length >= GZIP_MINIMUM_BYTES && /\bgzip\b/i.test(String(request?.headers?.['accept-encoding'] || ''))) {
      const gzipped = zlib.gzipSync(buffer, { level: 6 });
      response.writeHead(status, { ...headers, 'content-encoding': 'gzip', 'content-length': gzipped.length });
      response.end(request?.method === 'HEAD' ? undefined : gzipped);
      return { bytes: buffer.length, encodedBytes: gzipped.length, notModified: false };
    }
    response.writeHead(status, { ...headers, 'content-length': buffer.length });
    response.end(request?.method === 'HEAD' ? undefined : buffer);
    return { bytes: buffer.length, encodedBytes: null, notModified: false };
  };
  const json = (response, status, value) => send(response, status, JSON.stringify(value), 'application/json; charset=utf-8');
  const redirect = (response, location, message = null, kind = 'notice') => {
    // The query string must precede any #fragment, or browsers fold the notice into the fragment.
    const [base, fragment] = String(location).split('#');
    const target = message ? `${base}${base.includes('?') ? '&' : '?'}${kind}=${encodeURIComponent(message)}${fragment ? `#${fragment}` : ''}` : location;
    response.writeHead(303, { location: target, 'cache-control': 'no-store' });
    response.end();
  };
  // A quota refusal reaches the card or the panel as a plain sentence, the reset time when the CLI gave
  // one, and whether the Codex engine is signed in and can take over.
  async function codexAvailable() {
    const config = await ctx.loadConfig().catch(() => ({}));
    try { return (await ctx.connections.status({ commands: configuredCliCommands(config) }))?.codex?.connected === true; } catch { return false; }
  }
  async function quotaReply(quota) {
    const config = await ctx.loadConfig().catch(() => ({}));
    const timeZone = config.timeZone || 'America/Chicago';
    return { kind: quota.kind, model: quota.model || null, resetsAt: quota.resetsAt || null, message: describeQuota(quota, { timeZone }), codexAvailable: await codexAvailable() };
  }
  // Every page carries the sidebar summary; config is re-read per request so nothing is cached in-process.
  const page = async (response, status, options, timer = null) => {
    const config = await ctx.loadConfig().catch(() => ({}));
    const timeZone = config.timeZone || 'America/Chicago';
    const summarize = () => sidebarSummary(ctx, config).catch(() => null);
    const sidebar = timer ? await timer.phase('sidebar', summarize) : await summarize();
    const html = renderHubPage({ port: ctx.port, timeZone, sidebar, now: ctx.now(), ...options });
    const sent = status === 200 ? sendCacheable(response, status, html, 'text/html; charset=utf-8', 'private, no-cache') : (send(response, status, html), { bytes: Buffer.byteLength(html), encodedBytes: null, notModified: false });
    timer?.finish({ status: sent.notModified ? 304 : status, ...sent });
  };

  // Model-reviewed high matches of a report that have no letter and a trusted company name.
  function missingLetterJobs(matches, lettersByJob) {
    return (matches || []).filter(job => isLetterCandidate(job) && !lettersByJob.has(jobIdOf(job)) && job.companyUncertain !== true && !letterCompanyFor(job).uncertain);
  }

  // The parts of the day page that depend only on the payload file: the matches and meta, the
  // eligibility/location re-check, and each card's full JD. Read once per payload mtime and size.
  async function reportDay(date, timer = null) {
    // The plain or the gzipped file (src/payload-store.mjs); either one's mtime and size key the day.
    const info = (await resolvePayloadFile(ctx.root, date, ctx.io))?.info;
    if (!info) return null;
    const key = ctx.reportCache.dayKey(date, info);
    const cached = ctx.reportCache.getDay(key);
    if (cached) return cached;
    const phase = (name, fn) => (timer ? timer.phase(name, fn) : fn());
    const payload = await phase('payload', () => readReportPayload(ctx, date));
    if (!payload) return null;
    // Postings no model reviewed (an older payload kept some among its matches) render in their own folded group.
    const { matches, notReviewed } = splitReportJobs(payload);
    const review = await phase('review', () => reviewReportJobs(matches));
    // A JD loads on demand by card id; an id two cards share keeps its text in the page.
    const descriptions = new Map();
    const shared = new Set();
    for (const job of [...matches, ...notReviewed]) {
      const id = jobIdOf(job);
      if (descriptions.has(id)) shared.add(id);
      else descriptions.set(id, job);
    }
    return ctx.reportCache.setDay(key, { key, date, meta: payload.meta, matches, notReviewed, review, descriptions, shared });
  }

  // Changes the hub cannot see through its own writes: the automatic letters pass (another process) and
  // the letter folders on disk. Cheap stats only.
  async function lettersVersion(date, autoStatus) {
    const lettersRoot = path.join(ctx.root, 'private', 'cover-letters');
    const stamp = async file => (await ctx.io.stat(file).catch(() => null))?.mtimeMs ?? 0;
    return [
      ctx.reportCache.versions.letters,
      await stamp(path.join(ctx.root, 'state', 'letters-auto.json')),
      await stamp(lettersRoot),
      await stamp(path.join(lettersRoot, date)),
      autoStatus?.running ? `running:${(autoStatus.pending || []).join(',')}` : 'idle',
    ].join('|');
  }

  async function configVersion() {
    const info = await ctx.io.stat(ctx.configPath).catch(() => null);
    return `${ctx.reportCache.versions.config}|${info?.mtimeMs ?? 0}`;
  }

  // The first-run steps (an empty Reports page): has every enabled track a resume text, and has the owner
  // chosen roles (title families or target role families in config.json)?
  async function onboardingState(config) {
    const tracks = enabledResumeTracks(config);
    const sizes = await Promise.all(tracks.map(track => ctx.io.stat(track.profile).then(info => info.size).catch(() => 0)));
    const preferences = config.preferences || {};
    return { resumesReady: tracks.length > 0 && sizes.every(size => size >= 250), rolesChosen: Array.isArray(preferences.titleFamilies) || Array.isArray(preferences.targetRoleFamilies) };
  }

  async function getReports(url, response) {
    const timer = ctx.reportTimings.start(url.pathname);
    const config = await ctx.loadConfig();
    const timeZone = config.timeZone || 'America/Chicago';
    const dates = await timer.phase('index', () => listReportSummaries(ctx));
    const today = localDate(ctx.now(), timeZone);
    const match = /^\/reports\/(\d{4}-\d{2}-\d{2})$/.exec(url.pathname);
    // No date in the URL: open the calendar-today report when it exists, otherwise the newest one.
    const selected = match ? assertDate(match[1]) : todayTarget(dates, today).date;
    let reportBody = null;
    let desktopPath = null;
    let missingLetters = null;
    let tabTitle = null;
    if (selected) {
      const day = await reportDay(selected, timer);
      if (!day) {
        await page(response, 404, { active: 'reports', title: 'Reports', content: reportsPage({ dates, selected: null, reportBody: null, desktopPath: null, today, timeZone }), error: `No report payload for ${selected}` }, timer);
        return;
      }
      // Postings the automatic letters pass is still working through (state/letters-auto.json).
      const autoStatus = await timer.phase('letters', () => autoLettersView(ctx));
      // Message to Recruiters: the cards show "Contacted Nov 8", so that mark is part of the render key.
      const contacted = await contactedByJob(ctx, timeZone);
      const renderKey = [day.key, await timer.phase('letters', () => lettersVersion(selected, autoStatus)), await configVersion(), timeZone, contacted.version].join('#');
      let rendered = ctx.reportCache.getRender(renderKey);
      timer.note('cache', rendered ? 'hit' : 'miss');
      if (!rendered) {
        const lettersByJob = await timer.phase('letters', () => ctx.letterStore.lettersByJob().catch(() => new Map()));
        const pending = new Set(autoStatus?.running ? autoStatus.pending : []);
        // Every card gets Message to Recruiters (the drawer, src/hub/outreach-views.mjs) and, once a message is copied there,
        // "Contacted Nov 8". The action row keeps one order: Open Posting, Download CoverLetter, Open CoverLetter,
        // Message to Recruiters (Generate CoverLetter stands in for the two letter actions).
        const reach = id => ({ button: true, label: 'Message to Recruiters', data: { reach: '1', date: selected, job: id } });
        const contactedBadge = id => (contacted.labels.has(id) ? [{ key: 'contacted', label: contacted.labels.get(id), tone: 'note', title: 'A message was copied in the Message to Recruiters panel' }] : []);
        const flags = id => ({ contacted: contacted.labels.has(id) ? '1' : '0' });
        // v2 rules: a posting whose own term starts before the owner is available gets "Term Conflict" (no automatic
        // letter; the Generate button stays).
        const letterRules = letterRulesSettings(config);
        const termBadge = job => {
          if (letterRules.rulesVersion !== 'v2') return [];
          const conflict = postingTermConflict(job, { availability: letterRules.availability, graduationDate: config.preferences?.graduationDate });
          return conflict ? [termConflictBadge(conflict, letterRules.availability)] : [];
        };
        const decorate = job => {
          const id = jobIdOf(job);
          const letter = lettersByJob.get(id);
          if (!letter && pending.has(id)) {
            return { flags: flags(id), actions: [{ button: true, disabled: true, label: 'Letter Generating…', data: { autoletter: '1', job: id } }, reach(id)], badges: [...contactedBadge(id), { key: 'letter-generating', label: 'Letter Generating…', tone: 'note', title: 'The automatic cover-letter pass after the nightly run is writing this letter' }] };
          }
          // A saved letter gets Download CoverLetter (once rendered) and Open CoverLetter. "Check N Details" at
          // the end of the posting line (a link to the letter page) appears only when the editor flagged something
          // the owner must confirm; how the letter was made (engines, fallbacks, applied fixes) stays in the
          // letter page's footer. Without a letter the card carries a one-click button that the page script
          // drives (ONECLICK_SCRIPT).
          const openUrl = letter ? `/letters/${letter.date}/${letter.slug}` : null;
          // A direct download: the PDF route answers with content-disposition attachment and the short-name file name.
          const download = letter?.pdf && letter.pdfFileName ? [{ href: `${openUrl}/${encodeURIComponent(letter.pdfFileName)}`, label: 'Download CoverLetter', download: letter.pdfFileName }] : [];
          const check = letter ? reviewBadge(letter.editorNotes, { cleared: Boolean(letter.reviewClearedAt) }) : null;
          // Grey once the letter page has been opened (record.reviewSeenAt); a new save starts over.
          return {
            flags: flags(id),
            actions: letter
              // Open CoverLetter opens a new tab, so the report stays where it was for checking the JD.
              ? [...download, { href: openUrl, label: 'Open CoverLetter', newTab: true }, reach(id)]
              : [{ button: true, label: 'Generate CoverLetter', data: { oneclick: '1', date: selected, job: id } }, reach(id)],
            badges: [...contactedBadge(id), ...(letter ? [] : termBadge(job))],
            check: check ? { label: check.label, title: check.title, href: openUrl, seen: Boolean(letter.reviewSeenAt) } : null,
          };
        };
        const lazy = { src: card => (day.shared.has(card.id) ? null : `/reports/${selected}/jd/${card.id}`) };
        const { view, body } = await timer.phase('render', () => {
          const built = buildReportView(day.matches, { timeZone, ...day.meta }, { embedded: true, decorate, marks: { contacted: true }, review: day.review, notReviewed: day.notReviewed || [], lazyDescription: lazy });
          return { view: built, body: renderReportBody(built) };
        });
        rendered = ctx.reportCache.setRender(renderKey, { reportBody: body, tabTitle: view.tabTitle, missingCount: missingLetterJobs(day.matches, lettersByJob).length, letterCount: [...lettersByJob.values()].filter(letter => letter.date === selected).length });
      }
      reportBody = rendered.reportBody;
      tabTitle = rendered.tabTitle;
      desktopPath = desktopCopyPath(config, selected);
      missingLetters = { count: rendered.missingCount, letters: rendered.letterCount || 0, running: Boolean(autoStatus?.running), done: autoStatus?.done || 0, planned: autoStatus?.planned || 0 };
    }
    await page(response, 200, { active: 'reports', title: tabTitle || 'Reports', content: reportsPage({ dates, selected, reportBody, desktopPath, today, missingLetters, timeZone, onboarding: dates.length ? null : await onboardingState(config) }), script: REPORTS_SCRIPT + ONECLICK_SCRIPT + OUTREACH_SCRIPT, notice: url.searchParams.get('notice') || '', error: url.searchParams.get('error') || '' }, timer);
  }

  // GET /reports/<date>/jd/<card id>: the full Job Description of one card as the markup the Desktop report
  // embeds (cleaned posting HTML, or the text by its line breaks; src/jd-html.mjs). 404 when the posting is
  // not (or no longer) in that day's report.
  async function getJobDescription(date, id, response) {
    const day = await reportDay(assertDate(date));
    if (!day || !day.descriptions.has(id)) return send(response, 404, 'Not found', 'text/plain; charset=utf-8');
    return sendCacheable(response, 200, jobDescriptionHtml(day.descriptions.get(id)), 'text/html; charset=utf-8', 'private, no-cache');
  }

  async function getResumes(url, response) {
    const tracksView = await loadTracksView(ctx);
    const timeZone = (await ctx.loadConfig()).timeZone || 'America/Chicago';
    await page(response, 200, { active: 'resumes', title: 'Resumes', content: resumesPage({ tracksView, timeZone }), notice: url.searchParams.get('notice') || '', error: url.searchParams.get('error') || '' });
  }

  // Timed like the Reports pages (index, status summary, the other status data, render, sidebar), so the
  // Hub card shows what the Status page costs.
  async function getStatus(url, response) {
    const timer = ctx.reportTimings.start(url.pathname);
    const config = await ctx.loadConfig();
    const status = await buildStatusView(ctx, config, timer);
    const content = await timer.phase('render', () => statusPage({ status, timeZone: status.timeZone }).replace('id="run-card"', `id="run-card" data-time-zone="${status.timeZone}"`));
    await page(response, 200, { active: 'status', title: 'Status', content, script: STATUS_SCRIPT, notice: url.searchParams.get('notice') || '', error: url.searchParams.get('error') || '' }, timer);
  }

  async function getSettings(url, response) {
    const settings = await readSettings(ctx);
    const config = await ctx.loadConfig().catch(() => ({}));
    settings.outreach = await outreachSettingsView(ctx, config).catch(() => settings.outreach);
    const probed = ctx.connections ? await ctx.connections.status({ commands: configuredCliCommands(config) }).catch(() => null) : null;
    const latest = await latestReportSummary(ctx);
    const connections = annotateConnections(probed, claudeAuthView(ctx, latest));
    const timeZone = config.timeZone || 'America/Chicago';
    const readiness = await ctx.letterStore.readiness();
    // Opening Settings counts as reviewing a plan change.
    ctx.planReviewedAt = ctx.now().toISOString();
    const modelAvailability = await modelAvailabilityView(ctx, connections?.claude?.plan || null);
    // Plans, model status, stage assignments, and seven days of usage for the subscription section.
    const record = await readAvailability(availabilityPath(ctx.root), ctx.io).catch(() => normalizeAvailability(null));
    // The same pruning the runs apply: marks from another plan or older than 7 days, and limits past reset.
    pruneAvailability(record, { now: ctx.now(), plan: connections?.claude?.plan || null });
    pruneLimits(record, { now: ctx.now(), weeklyReset: weeklyResetOf(config), timeZone: config.timeZone || 'America/Chicago' });
    const usage = await readUsage(usagePath(ctx.root), ctx.io).catch(() => ({ entries: [] }));
    // Limit events for the subscription cards: the newest run's and this hub's own (cover letters).
    const events = [...(latest?.meta?.quota?.events || []).map(event => ({ ...event, source: 'nightly run' })), ...(ctx.quotaLog?.last ? [{ ...ctx.quotaLog.last, source: ctx.quotaLog.last.source || 'hub' }] : [])];
    const modelView = modelSettingsView({ config, settings, connections, record, events, usage: { entries: usage.entries, options: { now: ctx.now(), timeZone, days: 7 } }, now: ctx.now(), timeZone });
    const tab = url.searchParams.get('tab') || 'models';
    await page(response, 200, { active: 'settings', title: 'Settings', content: settingsPage({ settings, connections, timeZone, modelAvailability, modelView, tab, coverLetter: { profile: readiness.profile, readiness, trackLabels: sampleTrackLabels(config) } }), script: SETTINGS_SCRIPT + SAMPLE_TRACK_SCRIPT + MODEL_SETTINGS_SCRIPT, notice: url.searchParams.get('notice') || '', error: url.searchParams.get('error') || '' });
  }

  // Read-only pass-through of the Desktop folder's own files: the HTML report and the workbook.
  async function getDesktop(date, kind, response) {
    const config = await ctx.loadConfig();
    const file = kind === 'xlsx' ? desktopWorkbookPath(config, date) : desktopCopyPath(config, date);
    let content;
    try {
      content = await ctx.io.readFile(file);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      return send(response, 404, `No Desktop ${kind === 'xlsx' ? 'workbook' : 'report'} for ${date} at ${file}`, 'text/plain; charset=utf-8');
    }
    if (kind === 'xlsx') {
      response.writeHead(200, {
        'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'content-disposition': `attachment; filename="Daily Job Match Alert - ${date}.xlsx"`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      return response.end(content);
    }
    return send(response, 200, content);
  }

  async function getLetters(url, response) {
    const config = await ctx.loadConfig();
    const letters = await ctx.letterStore.listLetters();
    await page(response, 200, { active: 'letters', title: 'Letters', content: lettersPage({ letters, timeZone: config.timeZone || 'America/Chicago', trackLabels: { ...TRACK_LABELS, ...configTrackLabels(config) } }), notice: url.searchParams.get('notice') || '', error: url.searchParams.get('error') || '' });
  }

  async function getLetterPanel(url, response, { date, jobId, existing = null }) {
    const config = await ctx.loadConfig();
    const readiness = await ctx.letterStore.readiness();
    const { job, id, tracks } = await findLetterJob(ctx, date, jobId);
    const selectedTrack = url.searchParams.get('track') || existing?.record?.track || job.recommendedTrack || tracks[0]?.id || '';
    const engine = letterEngineFor(ctx, config);
    const companyGuess = letterCompanyFor(job);
    const shownJob = { ...job, company: companyGuess.name };
    const confirm = url.searchParams.get('confirm') === '1' || (!existing && companyGuess.uncertain);
    // The Company Short Name field: the saved letter's name, else the alias or the cleaned company name.
    const shortGuess = initialShortName(job, readiness.profile?.companyAliases || []).name;
    // The parts around the body for the copy buttons: a saved letter keeps the date it was written on.
    const record = existing?.record || null;
    const parts = assembleLetter({ profile: readiness.profile || {}, company: '', paragraphs: [], now: record?.createdAt ? new Date(record.createdAt) : ctx.now(), timeZone: record?.timeZone || config.timeZone || 'America/Chicago' });
    const copy = { name: parts.name, contact: parts.contact, date: parts.date, signature: parts.signature };
    const content = letterPanel({ copy, date, jobId: id, job: shownJob, tracks, selectedTrack, company: existing?.record?.company || shortGuess || companyGuess.name || '', readiness, existing, engineLabel: `${engine.label} · ${engine.model}`, confirmCompany: confirm, companyUncertain: companyGuess.uncertain, ruleTrack: businessRoleTrack(config) });
    await page(response, 200, { active: 'letters', title: `Cover letter · ${companyGuess.name || job.title}`, content, script: LETTER_SCRIPT, error: url.searchParams.get('error') || '', notice: confirm ? `Confirm the company name${companyGuess.name ? ` (best guess: ${companyGuess.name})` : ''}, then Regenerate` : (url.searchParams.get('notice') || '') });
  }

  // Open CoverLetter: the letter on its own page (src/hub/letter-page.mjs), with Copy and Regenerate only.
  async function letterView(existing) {
    const readiness = await ctx.letterStore.readiness();
    return letterViewOf(existing, { profile: readiness.profile || {}, assemble: assembleLetter, now: ctx.now() });
  }

  async function getLetterPage(date, existing, response) {
    const seen = await markLetterReviewSeen(ctx, existing, date).catch(() => existing);
    send(response, 200, letterDocument({ date, slug: existing.slug, view: await letterView(seen) }));
  }

  async function getLetterDownload(date, slug, fileName, response) {
    const file = await ctx.letterStore.resolveDownload(date, slug, decodeURIComponent(fileName));
    if (!file) return send(response, 404, 'No such letter file', 'text/plain; charset=utf-8');
    const content = await ctx.io.readFile(file);
    if (file.endsWith('.pdf')) {
      response.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename="${path.basename(file)}"`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      return response.end(content);
    }
    return send(response, 200, content, 'text/markdown; charset=utf-8');
  }

  async function handlePost(url, request, response) {
    if (!requestIsLocal(request.headers)) {
      json(response, 403, { error: 'POST requests are accepted only from this machine (Host/Origin must be 127.0.0.1 or localhost)' });
      return;
    }
    const body = parseBody(await readBody(request), request.headers['content-type']);
    const { fields, files } = body;
    switch (url.pathname) {
      case '/resumes/upload': {
        const result = await uploadResumePdf(ctx, { trackId: fields.trackId, file: files.find(file => file.field === 'file') });
        // A scanned PDF: the same sentence npm run resume:sync prints, as an error.
        if (!result.extraction.ok && /has almost no selectable text/.test(result.extraction.error || '')) redirect(response, '/resumes', result.extraction.error, 'error');
        else redirect(response, '/resumes', `${result.id}: stored ${result.fileName}; ${result.extraction.ok ? `${result.extraction.characters} characters extracted` : `extraction check failed (${result.extraction.error})`}`);
        return;
      }
      case '/resumes/add': {
        const result = await uploadResumePdf(ctx, { trackId: fields.trackId, label: fields.label, file: files.find(file => file.field === 'file'), create: true });
        redirect(response, '/resumes', `Added track ${result.id} with ${result.fileName}`);
        return;
      }
      case '/resumes/toggle': {
        const result = await setTrackEnabled(ctx, fields.trackId, fields.enabled === 'true');
        redirect(response, '/resumes', `${result.id} is now ${result.enabled ? 'enabled' : 'disabled'}`);
        return;
      }
      case '/resumes/select': {
        const result = await selectResumeVersion(ctx, fields.trackId, fields.file);
        redirect(response, '/resumes', `${result.id} now uses ${result.path}`);
        return;
      }
      case '/settings': {
        await saveSettings(ctx, fields);
        redirect(response, '/settings?tab=pipeline', 'Settings saved to config.json');
        return;
      }
      case '/settings/letters-auto': {
        const saved = await saveAutoLetters(ctx, fields);
        redirect(response, '/settings?tab=letters#auto-letters', saved.enabled ? (saved.maxPerRun > 0 ? `Automatic cover letters on: up to ${saved.maxPerRun} per run` : 'Automatic cover letters on: every new high match') : 'Automatic cover letters off');
        return;
      }
      case '/settings/prescreen': {
        const saved = await savePrescreen(ctx, fields);
        redirect(response, '/settings?tab=pipeline#prescreen', !saved.enabled ? 'Prescreen off' : saved.enforce ? `Prescreen enforced: postings below ${saved.threshold} are skipped` : `Prescreen in shadow mode (threshold ${saved.threshold}); nothing is dropped`);
        return;
      }
      case '/settings/assignments': {
        await saveAssignments(ctx, fields);
        ctx.connections?.reset?.();
        redirect(response, '/settings?tab=models#assignments-form', 'Task assignments saved to config.json');
        return;
      }
      case '/settings/engine-mode': {
        const outcome = await saveEngineMode(ctx, fields);
        ctx.connections?.reset?.();
        const message = outcome.mode === 'chatgpt-only'
          ? (outcome.changed ? 'Engine Mode: ChatGPT Only. The previous assignments were saved to config.json' : 'Engine Mode is already ChatGPT Only')
          : (outcome.changed ? 'Engine Mode: Custom. The saved assignments were restored' : 'No saved assignments to restore; nothing changed');
        redirect(response, '/settings?tab=models#engine-mode', message);
        return;
      }
      case '/settings/plans/weekly-reset': {
        const saved = await saveWeeklyReset(ctx, fields);
        redirect(response, '/settings', saved ? `Claude weekly reset saved: ${saved.day} ${saved.time}` : 'Claude weekly reset cleared');
        return;
      }
      case '/settings/plans': {
        const saved = await savePlan(ctx, fields);
        redirect(response, '/settings', saved.plan ? `Saved the ${saved.provider === 'claude' ? 'Claude' : 'ChatGPT'} plan as ${saved.plan} (manual)` : `Cleared the manual ${saved.provider === 'claude' ? 'Claude' : 'ChatGPT'} plan`);
        return;
      }
      case '/settings/models/test': {
        try {
          const result = await testModel(ctx, await ctx.loadConfig(), fields);
          if (result.ok) redirect(response, '/settings', `${result.model} answered${result.resolvedId ? `; the CLI reported ${result.resolvedId}` : ''}`);
          else redirect(response, '/settings', `${result.model}: ${result.message}`, 'error');
        } catch (error) {
          if (error instanceof ModelTestBusyError) { redirect(response, '/settings', error.message, 'error'); return; }
          throw error;
        }
        return;
      }
      case '/settings/models/recheck': {
        await clearModelAvailability(ctx);
        redirect(response, '/settings', 'Model availability marks cleared; every model is tried again on the next call');
        return;
      }
      case '/settings/connections/refresh': {
        // A manual refresh re-probes the CLIs and forgets the expired flag until a call fails again.
        ctx.authState?.clear?.();
        if (ctx.connections?.reset) ctx.connections.reset();
        redirect(response, fields.back === 'status' ? '/status' : '/settings', 'Connections refreshed');
        return;
      }
      case '/settings/cli-path': {
        const result = await saveCliPath(ctx, fields.engine, fields.path);
        if (ctx.connections?.reset) ctx.connections.reset();
        redirect(response, '/settings', `Saved ${result.path} as semanticMatching.${result.engine}Command`);
        return;
      }
      case '/outreach/messages': {
        json(response, 200, await generateOutreachMessages(ctx, { date: assertDate(fields.date), jobId: fields.job }));
        return;
      }
      case '/outreach/people': {
        json(response, 200, await peopleHtml(ctx, { date: assertDate(fields.date), jobId: fields.job }));
        return;
      }
      case '/outreach/copied': {
        json(response, 200, await markCopied(ctx, { jobId: fields.job, person: fields.person }));
        return;
      }
      case '/settings/letter-rules': {
        const saved = await saveLetterRules(ctx, validateLetterRules(fields, (await ctx.loadConfig()).preferences?.graduationDate));
        redirect(response, '/settings?tab=letters#letter-rules', `Letter rules saved: ${saved.rulesVersion}, ${saved.openingStyle}, available full time from ${saved.availability.fullTimeFrom}`);
        return;
      }
      case '/letters/clear-review': {
        json(response, 200, await clearLetterReview(ctx, { date: assertDate(fields.date), slug: fields.slug }));
        return;
      }
      case '/settings/outreach': {
        const saved = await saveOutreachSettings(ctx, validateOutreachSettings(fields));
        redirect(response, '/settings?tab=letters#reach-out', `Message to Recruiters saved: notes up to ${saved.connectionNoteLimit} characters, people search ${saved.peopleSearch.enabled ? `on, up to ${saved.peopleSearch.monthlyCap} a month` : 'off'}`);
        return;
      }
      case '/letters/regenerate': {
        const date = assertDate(fields.date);
        const letterSlug = String(fields.slug || '');
        if (!/^[A-Za-z0-9]{1,80}$/.test(letterSlug)) throw new HubInputError('Invalid letter');
        const autoRunning = await autoLettersView(ctx);
        if (autoRunning?.running) { json(response, 409, { error: `Automatic cover letters are being written (${autoRunning.done} of ${autoRunning.planned}); try again when they finish` }); return; }
        const readiness = await ctx.letterStore.readiness();
        if (!readiness.ready) throw new HubInputError(`Cover-letter material is incomplete (${readiness.missing.join(', ')}); upload it under Settings first`);
        const existing = await ctx.letterStore.loadLetter(date, letterSlug);
        if (!existing) throw new HubInputError('Letter not found');
        // Through the one-click runner, so the report's Generate CoverLetter buttons wait while it runs.
        ctx.letterJobs.start({ date, jobId: existing.record.jobId || letterSlug, company: existing.record.company || null, run: async () => {
          const saved = await regenerateLetter(ctx, { date, slug: letterSlug });
          return { company: saved.record.company, slug: saved.slug, openUrl: `/letters/${date}/${saved.slug}`, downloadUrl: saved.downloadUrl };
        } });
        const done = await ctx.letterJobs.settle();
        if (done.state !== 'ready') { json(response, done.quota ? 429 : done.errorKind === 'auth_expired' ? 401 : done.errorKind === 'input' ? 400 : 502, { error: done.error || 'Regenerate failed; details in the hub log' }); return; }
        const fresh = await ctx.letterStore.loadLetter(date, done.result.slug);
        json(response, 200, { slug: done.result.slug, openUrl: done.result.openUrl, downloadUrl: done.result.downloadUrl, sheet: letterSheet(await letterView(fresh)) });
        return;
      }
      case '/letters/generate': {
        json(response, 200, await generateLetter(ctx, { date: assertDate(fields.date), jobId: fields.job, trackId: fields.track || null, company: fields.company, companyEdited: fields.companyEdited === '1', engine: fields.engine || null }));
        return;
      }
      case '/letters/oneclick': {
        const date = assertDate(fields.date);
        // The automatic pass after a run holds the letters lock; a manual letter waits for it.
        const autoRunning = await autoLettersView(ctx);
        if (autoRunning?.running) { json(response, 409, { error: `Automatic cover letters are being written (${autoRunning.done} of ${autoRunning.planned}); try again when they finish`, state: 'busy' }); return; }
        const readiness = await ctx.letterStore.readiness();
        if (!readiness.ready) throw new HubInputError(`Cover-letter material is incomplete (${readiness.missing.join(', ')}); upload it under Settings first`);
        const { job, id } = await findLetterJob(ctx, date, fields.job);
        const engineChoice = fields.engine ? String(fields.engine).toLowerCase() : null;
        // An uncertain company name never becomes a salutation on its own: the panel asks for it first.
        const company = letterCompanyFor(job);
        if (company.uncertain) {
          json(response, 200, { state: 'confirm', reason: `The company name for this posting is uncertain${company.name ? ` (best guess: ${company.name})` : ''}; confirm it before generating`, company: company.name || '', panelUrl: `/letters/new?date=${date}&job=${id}&confirm=1` });
          return;
        }
        const started = ctx.letterJobs.start({ date, jobId: id, company: displayCompanyName(job) || job.company || null, run: () => oneClickLetter(ctx, { date, jobId: id, engine: engineChoice }) });
        json(response, 202, started);
        return;
      }
      case '/letters/missing': {
        const date = assertDate(fields.date);
        const autoRunning = await autoLettersView(ctx);
        if (autoRunning?.running) { redirect(response, `/reports/${date}`, `Cover letters are already being written (${autoRunning.done} of ${autoRunning.planned})`, 'error'); return; }
        if (ctx.letterJobs.busy()) { redirect(response, `/reports/${date}`, 'A cover letter is generating; try again when it finishes', 'error'); return; }
        const readiness = await ctx.letterStore.readiness();
        if (!readiness.ready) throw new HubInputError(`Cover-letter material is incomplete (${readiness.missing.join(', ')}); upload it under Settings first`);
        const payload = await readReportPayload(ctx, date);
        if (!payload) throw new HubInputError(`No report payload for ${date}`);
        const lettersByJob = await ctx.letterStore.lettersByJob().catch(() => new Map());
        const count = missingLetterJobs(payload.matches, lettersByJob).length;
        if (!count) { redirect(response, `/reports/${date}`, 'Every high match on this date already has a letter (or needs its company confirmed)'); return; }
        const config = await ctx.loadConfig();
        const { runAutoLetters } = await import('../auto-letters.mjs');
        // The pass runs in the background; the redirect waits only until it holds the letters lock and has
        // written its plan, so the cards already say "Letter generating…".
        let markStarted;
        const started = new Promise(resolve => { markStarted = resolve; });
        const warnings = [];
        ctx.missingLetters = runAutoLetters({ config, date, ctx, mode: 'missing', warnings, onStarted: () => markStarted() })
          .then(outcome => { console.error(`[cover-letter] Generate Missing Letters ${date}: ${outcome.generated ?? 0} generated, ${outcome.failed ?? 0} failed${outcome.stopReason ? ` (${outcome.stopReason})` : ''}${outcome.reason ? ` (${outcome.reason})` : ''}`); return outcome; })
          .catch(error => { console.error(`[cover-letter] Generate Missing Letters ${date} failed: ${String(error?.stack || error)}`); return { state: 'stopped' }; })
          .finally(() => markStarted());
        await started;
        redirect(response, `/reports/${date}`, `Writing ${count} missing cover letter(s) in the background; the cards update as they finish`);
        return;
      }
      case '/letters/update-salutations': {
        const date = assertDate(fields.date);
        const autoRunning = await autoLettersView(ctx);
        if (autoRunning?.running) { redirect(response, `/reports/${date}`, `Cover letters are being written (${autoRunning.done} of ${autoRunning.planned}); try again when they finish`, 'error'); return; }
        if (ctx.letterJobs.busy()) { redirect(response, `/reports/${date}`, 'A cover letter is generating; try again when it finishes', 'error'); return; }
        const outcome = await updateSalutations(ctx, { date });
        const parts = [`Updated ${outcome.updated.length} salutation(s)`];
        if (outcome.updated.length) parts.push(outcome.updated.slice(0, 6).map(item => `${item.from} → ${item.to}`).join(', ') + (outcome.updated.length > 6 ? ', …' : ''));
        if (outcome.unchanged) parts.push(`${outcome.unchanged} already used the short name`);
        if (outcome.skipped.length) parts.push(`skipped ${outcome.skipped.map(item => `${item.company} (${item.reason})`).join(', ')}`);
        redirect(response, `/reports/${date}`, `${parts.join('; ')}. No engine was called; the letter bodies are unchanged.`);
        return;
      }
      case '/letters/rename': {
        const letterSlug = String(fields.slug || '');
        if (!/^[A-Za-z0-9]{1,80}$/.test(letterSlug)) throw new HubInputError('Invalid letter');
        json(response, 200, await renameLetter(ctx, { date: assertDate(fields.date), slug: letterSlug, company: fields.company }));
        return;
      }
      case '/letters/save': {
        let issues = [];
        try { issues = JSON.parse(fields.issues || '[]'); } catch { issues = []; }
        let editorNotes = [];
        try { editorNotes = JSON.parse(fields.editorNotes || '[]'); } catch { editorNotes = []; }
        let samplesUsed = [];
        try { samplesUsed = JSON.parse(fields.samplesUsed || '[]'); } catch { samplesUsed = []; }
        let rules = null;
        try { rules = JSON.parse(fields.rules || 'null'); } catch { rules = null; }
        json(response, 200, await saveLetter(ctx, { date: assertDate(fields.date), jobId: fields.job, trackId: fields.track || null, company: fields.company, paragraphs: [].concat(fields.paragraph || []), engine: fields.engine, model: fields.model, issues: Array.isArray(issues) ? issues : [], editorNotes: Array.isArray(editorNotes) ? editorNotes.map(String) : [], samplesUsed: Array.isArray(samplesUsed) ? samplesUsed : [], shortNameSource: fields.shortNameSource || null, rules: rules && rules.version === 'v2' ? rules : null }));
        return;
      }
      case '/settings/cover-letter': {
        await ctx.letterStore.saveProfileFields(fields);
        const notes = ['Contact block saved'];
        const playbook = files.find(file => file.field === 'playbook' && file.data?.length);
        if (playbook) { const saved = await ctx.letterStore.savePlaybook(playbook); notes.push(`playbook ${saved.originalName} (${saved.characters} characters)`); }
        // Every file chosen in this batch gets the "Track for these files" tag; rows can be retagged later.
        const samples = files.filter(file => file.field === 'sample' && file.data?.length);
        const labels = sampleTrackLabels(await ctx.loadConfig().catch(() => ({})));
        for (const sample of samples) {
          const saved = await ctx.letterStore.saveSample(sample, { track: fields.sampleTrack || null, allowed: Object.keys(labels) });
          notes.push(`${saved.replaced ? 'replaced' : 'added'} sample ${saved.originalName}${saved.track ? ` as ${trackLabelOf(saved.track, labels)}` : ''} (${saved.characters} characters)`);
        }
        redirect(response, '/settings?tab=letters#cover-letters', notes.join('; '));
        return;
      }
      case '/settings/cover-letter/remove-playbook': {
        await ctx.letterStore.removePlaybook();
        redirect(response, '/settings?tab=letters#cover-letters', 'Playbook removed');
        return;
      }
      case '/settings/cover-letter/remove-sample': {
        await ctx.letterStore.removeSample(fields.file);
        redirect(response, '/settings?tab=letters#cover-letters', 'Sample removed');
        return;
      }
      case '/settings/cover-letter/sample-track': {
        const labels = sampleTrackLabels(await ctx.loadConfig().catch(() => ({})));
        const sample = await ctx.letterStore.setSampleTrack(fields.file, fields.track || null, Object.keys(labels));
        json(response, 200, { file: sample.file, track: sample.track, trackLabel: sample.track ? trackLabelOf(sample.track, labels) : null });
        return;
      }
      case '/status/sources/resume': {
        const result = await resumeAtsBoard(ctx, fields.board);
        redirect(response, '/status', `${result.label} will be polled again on the next run`);
        return;
      }
      case '/run': {
        if (fields.confirm !== 'yes') {
          json(response, 400, { error: 'Confirmation is required' });
          return;
        }
        try {
          await ctx.runManager.start();
        } catch (error) {
          if (error?.code === 'RUN_UNAVAILABLE') {
            json(response, 409, { error: error.message, ...(await buildStatusView(ctx, await ctx.loadConfig())) });
            return;
          }
          throw error;
        }
        json(response, 202, await buildStatusView(ctx, await ctx.loadConfig()));
        return;
      }
      default:
        json(response, 404, { error: 'Not found' });
    }
  }

  return async function handle(request, response) {
    const url = new URL(request.url || '/', 'http://127.0.0.1');
    try {
      if (request.method === 'GET' || request.method === 'HEAD') {
        if (url.pathname === '/') return redirect(response, '/reports');
        if (url.pathname === '/reports' || /^\/reports\/\d{4}-\d{2}-\d{2}$/.test(url.pathname)) return await getReports(url, response);
        const jdMatch = /^\/reports\/(\d{4}-\d{2}-\d{2})\/jd\/([a-f0-9]{16})$/.exec(url.pathname);
        if (jdMatch) return await getJobDescription(jdMatch[1], jdMatch[2], response);
        const assetMatch = ASSET_PATTERN.exec(url.pathname);
        if (assetMatch) {
          const asset = readAsset(assetMatch[1]);
          if (!asset) return send(response, 404, 'Not found', 'text/plain; charset=utf-8');
          return sendCacheable(response, 200, asset.body, asset.type, ASSET_CACHE_CONTROL);
        }
        if (url.pathname === '/resumes') return await getResumes(url, response);
        if (url.pathname === '/status') return await getStatus(url, response);
        if (url.pathname === '/status/run.json') return json(response, 200, await buildStatusView(ctx, await ctx.loadConfig()));
        const errorMatch = /^\/status\/error\/(ERROR-\d{4}-\d{2}-\d{2}\.html)$/.exec(url.pathname);
        if (errorMatch) return send(response, 200, await readErrorReport(ctx, await ctx.loadConfig(), errorMatch[1]));
        const desktopMatch = /^\/desktop\/(\d{4}-\d{2}-\d{2})(\/xlsx)?$/.exec(url.pathname);
        if (desktopMatch) return await getDesktop(assertDate(desktopMatch[1]), desktopMatch[2] ? 'xlsx' : 'html', response);
        if (url.pathname === '/settings') return await getSettings(url, response);
        if (url.pathname === '/letters') return await getLetters(url, response);
        if (url.pathname === '/letters/oneclick.json') {
          const status = ctx.letterJobs.status();
          return json(response, 200, status.quota || status.errorKind === 'auth_expired' ? { ...status, codexAvailable: await codexAvailable() } : status);
        }
        if (url.pathname === '/outreach/panel') return send(response, 200, await outreachPanelHtml(ctx, { date: assertDate(url.searchParams.get('date')), jobId: url.searchParams.get('job') }));
        if (url.pathname === '/letters/new') return await getLetterPanel(url, response, { date: assertDate(url.searchParams.get('date')), jobId: url.searchParams.get('job') });
        const letterOpen = /^\/letters\/(\d{4}-\d{2}-\d{2})\/([A-Za-z0-9]{1,80})$/.exec(url.pathname);
        if (letterOpen) {
          const existing = await ctx.letterStore.loadLetter(letterOpen[1], letterOpen[2]);
          if (!existing) return await page(response, 404, { active: 'letters', title: 'Not Found', content: '<h1 class="hub-title">Letter Not Found</h1>' });
          return await getLetterPage(letterOpen[1], existing, response);
        }
        // The editor (track, short name, Rename Company & Re-render, Save & Render) for a saved letter; no page links here.
        const letterEdit = /^\/letters\/(\d{4}-\d{2}-\d{2})\/([A-Za-z0-9]{1,80})\/edit$/.exec(url.pathname);
        if (letterEdit) {
          const existing = await ctx.letterStore.loadLetter(letterEdit[1], letterEdit[2]);
          if (!existing) return await page(response, 404, { active: 'letters', title: 'Not Found', content: '<h1 class="hub-title">Letter Not Found</h1>' });
          return await getLetterPanel(url, response, { date: letterEdit[1], jobId: existing.record.jobId, existing });
        }
        const letterFile = /^\/letters\/(\d{4}-\d{2}-\d{2})\/([A-Za-z0-9]{1,80})\/([^/]{1,200})$/.exec(url.pathname);
        if (letterFile) return await getLetterDownload(letterFile[1], letterFile[2], letterFile[3], response);
        if (url.pathname === '/healthz') return json(response, 200, { ok: true });
        return await page(response, 404, { active: '', title: 'Not Found', content: '<h1 class="hub-title">Not Found</h1>' });
      }
      if (request.method === 'POST') {
        await handlePost(url, request, response);
        // A Settings save can change what a report page shows (time zone, output folder, tracks).
        if (url.pathname.startsWith('/settings') && response.statusCode < 400) ctx.reportCache.invalidate('config');
        return;
      }
      return send(response, 405, 'Method not allowed', 'text/plain; charset=utf-8');
    } catch (error) {
      const wantsJson = (url.pathname.startsWith('/outreach/') && request.method === 'POST') || url.pathname === '/run' || url.pathname === '/letters/generate' || url.pathname === '/letters/regenerate' || url.pathname === '/letters/save' || url.pathname === '/letters/clear-review' || url.pathname === '/letters/rename' || url.pathname === '/letters/oneclick' || url.pathname === '/settings/cover-letter/sample-track' || url.pathname.endsWith('.json');
      const letterRoute = url.pathname.startsWith('/letters/') || url.pathname === '/outreach/messages';
      const status = error instanceof HubInputError || error instanceof LetterInputError ? 400 : error instanceof HubLockedError || error instanceof LetterBusyError ? 409 : error instanceof QuotaError ? 429 : error instanceof AuthExpiredError ? 401 : error instanceof EngineError ? 502 : Number(error?.status) || 500;
      // Letter routes never echo an engine's raw text: a humanized line goes out, the raw text to the log.
      const humanized = letterRoute && (status === 500 || status === 502 || status === 401) ? humanizeEngineError(error) : null;
      const message = humanized ? humanized.message : status === 500 ? `Hub error: ${error?.message || error}` : String(error.message || error);
      if (status === 500 || status === 502 || status === 401) console.error(error?.raw ? `${error.message}\n${error.raw}` : (error?.stack || error));
      if (wantsJson) return json(response, status, { error: message, ...(humanized ? { kind: humanized.kind, codexAvailable: humanized.codexSuggested ? await codexAvailable() : false } : {}), ...(error instanceof LetterBusyError ? { job: error.job } : {}), ...(error instanceof QuotaError ? { quota: await quotaReply(error.quota) } : {}) });
      const back = url.pathname.startsWith('/resumes') ? '/resumes' : url.pathname.startsWith('/settings/cover-letter') ? '/settings#cover-letters' : url.pathname.startsWith('/settings') ? '/settings' : url.pathname.startsWith('/status') ? '/status' : url.pathname.startsWith('/letters') ? '/letters' : '/reports';
      if (request.method === 'POST' && status !== 403) return redirect(response, back, message, 'error');
      return await page(response, status, { active: '', title: 'Error', content: '<h1 class="hub-title">Error</h1>', error: message });
    }
  };
}
