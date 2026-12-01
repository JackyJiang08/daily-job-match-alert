// Cover-letter pages for the hub: the Settings material section, the Letters history, and the panel
// that generates, edits, and downloads one letter. Only file metadata is shown for the material; the
// copy never names directories, file-name templates, or configuration keys (tooltips may).
import { classifyEditorNotes } from '../cover-letter/notes.mjs';
import { formatLocalDateTime } from '../time-format.mjs';
import { roleLabel } from '../report.mjs';
import { htmlEscape } from '../utils.mjs';
import { looksLikeEntityCode } from '../posting-fields.mjs';
import { aliasText } from '../cover-letter/short-name.mjs';
import { SCORING_EVIDENCE_NOTE } from '../cover-letter/checks.mjs';
import { DA_TRACK_ID, DA_TRACK_LABEL } from './letters.mjs';
import { LETTER_CLOSING, letterPlainText, salutationFor } from '../cover-letter/plain-text.mjs';

// The labels of the three tracks the project started with. Only a fallback for data written before
// resumes.tracks carried labels (the legacy resumes layout, older letters and samples tagged with these ids);
// every other label comes from resumes.tracks.
export const TRACK_LABELS = { data: 'Data', llm: 'LLM', agent: 'AI Agent' };

// id → label from resumes.tracks, or {} for the legacy layout.
export function configTrackLabels(config = {}) {
  const tracks = Array.isArray(config?.resumes?.tracks) ? config.resumes.tracks : [];
  return Object.fromEntries(tracks.filter(track => track?.id).map(track => [String(track.id).toLowerCase(), String(track.label || track.id)]));
}

// The tracks a sample letter can be tagged with: config.coverLetter.sampleTracks (track ids, labelled from
// resumes.tracks); without the key, every track in resumes.tracks; TRACK_LABELS only for the legacy layout.
export function sampleTrackLabels(config = {}) {
  const ids = config?.coverLetter?.sampleTracks;
  const labels = configTrackLabels(config);
  if (!Array.isArray(ids)) return Object.keys(labels).length ? labels : TRACK_LABELS;
  return Object.fromEntries(ids.map(id => String(id || '').trim().toLowerCase()).filter(Boolean).map(id => [id, labels[id] || id]));
}

export const MAX_SAMPLE_COUNT = 10;

export function trackLabelOf(track, labels = TRACK_LABELS) {
  return labels[String(track || '').toLowerCase()] || TRACK_LABELS[String(track || '').toLowerCase()] || String(track || '');
}

export const LETTER_STYLES = `
.letter-head{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--space-4);align-items:start}
.letter-head .kv{margin:0}
.letter-controls{min-width:280px}
.para-row{display:grid;grid-template-columns:28px minmax(0,1fr);gap:var(--space-2);align-items:start;margin:0 0 var(--space-2)}
.para-row .num{font-size:var(--fs-meta);color:var(--ink-3);padding-top:15px;text-align:right;font-variant-numeric:tabular-nums}
.para{display:block;width:100%;min-height:88px;font:inherit;font-size:var(--fs-body);line-height:var(--lh);color:var(--ink);resize:vertical;box-sizing:border-box;margin:0}
.issues{margin:var(--space-2) 0 0;padding:0;list-style:none;font-size:var(--fs-meta)}
.issues li{padding:2px 0;color:var(--warn-ink)}
.letter-counts{font-size:var(--fs-meta);color:var(--ink-2);margin:0 0 var(--space-3)}
.letter-foot{font-size:var(--fs-meta);color:var(--ink-3);margin:var(--space-3) 0 0}
.letter-status{font-size:var(--fs-body);color:var(--ink-2);margin:var(--space-2) 0 0}
.letter-status.error{color:var(--bad-ink)}
.letter-status:empty{margin:0}
details.notes{margin:var(--space-2) 0 0;font-size:var(--fs-meta)}
details.notes>summary{cursor:pointer;color:var(--ink-2);font-weight:600}
.two-col{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 var(--space-4)}
.two-col .field input{min-width:0;width:100%}
.table-scroll{overflow-x:auto;margin:0 0 var(--space-3)}
table.material{border-collapse:collapse;width:100%;min-width:800px;table-layout:fixed;font-size:var(--fs-body)}
table.material td{padding:6px var(--space-2) 6px 0;border-bottom:1px solid var(--line);vertical-align:middle;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;height:46px}
table.material td.meta{font-size:var(--fs-meta);color:var(--ink-3)}
table.material td.actions{text-align:right;padding-right:0}
table.material .c-track{width:160px}table.material .c-chars{width:120px}table.material .c-time{width:170px}table.material .c-actions{width:190px}
table.material select{min-width:0;width:100%;max-width:150px}
table.material .file{vertical-align:middle}
table.material .file .file-name{max-width:100px}
.upload-row{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2) var(--space-4)}
.upload-row .track-for{display:inline-flex;align-items:center;gap:6px;font-size:var(--fs-meta);color:var(--ink-3)}
.upload-row .track-for select{min-width:140px}
.sample-limit{font-size:var(--fs-meta);color:var(--warn-ink);margin:0 0 var(--space-2)}
@media (max-width:760px){.two-col{grid-template-columns:1fr}.letter-head{grid-template-columns:1fr}.letter-controls{min-width:0}}
`;

function readable(value, timeZone) {
  return value ? htmlEscape(formatLocalDateTime(value, timeZone)) : '—';
}

function trackBadge(track, labels = TRACK_LABELS) {
  const label = trackLabelOf(track, labels);
  return label ? `<span class="badge" data-track-badge="${htmlEscape(String(track).toLowerCase())}">${htmlEscape(label)}</span>` : '';
}

function trackOptions(current, labels = TRACK_LABELS) {
  return [['', 'Not tagged'], ...Object.entries(labels)].map(([value, label]) => `<option value="${value}"${(current || '') === value ? ' selected' : ''}>${htmlEscape(label)}</option>`).join('');
}

// ---------------------------------------------------------------------------------------------- settings

const MATERIAL_COLUMNS = '<colgroup><col class="c-name"><col class="c-track"><col class="c-chars"><col class="c-time"><col class="c-actions"></colgroup>';

function fileChooser(name, accept, label, { multiple = false, disabled = false, empty = '' } = {}) {
  return `<label class="file"><input type="file" name="${name}" accept="${accept}"${multiple ? ' multiple' : ''}${disabled ? ' disabled' : ''}><span class="btn secondary${multiple ? '' : ' small'}">${label}</span><span class="file-name">${empty}</span></label>`;
}

// The playbook and every sample share one row layout: name · track · characters · uploaded · actions.
// Remove buttons post to their own route through formaction, so the section stays one form.
function playbookRow(profile, timeZone) {
  const playbook = profile.playbook;
  if (!playbook?.file) {
    return `<div class="table-scroll"><table class="material" id="playbook-row">${MATERIAL_COLUMNS}<tr data-playbook="none">
      <td colspan="4"><span class="muted">No playbook yet. Upload your writing rules and evidence library as a .md or .txt file.</span></td>
      <td class="actions">${fileChooser('playbook', '.md,.txt,text/markdown,text/plain', 'Choose Playbook…')}</td>
    </tr></table></div>`;
  }
  return `<div class="table-scroll"><table class="material" id="playbook-row">${MATERIAL_COLUMNS}<tr data-playbook="${htmlEscape(playbook.file)}">
      <td><span class="mono">${htmlEscape(playbook.originalName || playbook.file)}</span></td>
      <td class="meta"></td>
      <td class="meta">${Number(playbook.characters || 0).toLocaleString('en-US')} characters</td>
      <td class="meta">${readable(playbook.uploadedAt, timeZone)}</td>
      <td class="actions">${fileChooser('playbook', '.md,.txt,text/markdown,text/plain', 'Replace')} <button class="btn secondary small" type="submit" formaction="/settings/cover-letter/remove-playbook" formnovalidate>Remove</button></td>
    </tr></table></div>`;
}

function sampleRows(samples, timeZone, labels = TRACK_LABELS) {
  if (!samples.length) return '<p class="muted">No sample letters yet (optional). The three closest to the chosen track go into each letter.</p>';
  return `<div class="table-scroll"><table class="material" id="sample-rows">${MATERIAL_COLUMNS}${samples.map(sample => `<tr data-sample="${htmlEscape(sample.file)}">
      <td><span class="mono">${htmlEscape(sample.originalName || sample.file)}</span></td>
      <td><select name="track" class="control-input sample-track" data-file="${htmlEscape(sample.file)}" aria-label="Track for ${htmlEscape(sample.originalName || sample.file)}">${trackOptions(sample.track, labels)}</select></td>
      <td class="meta">${Number(sample.characters || 0).toLocaleString('en-US')} characters</td>
      <td class="meta">${readable(sample.uploadedAt, timeZone)}</td>
      <td class="actions"><button class="btn secondary small" type="submit" name="file" value="${htmlEscape(sample.file)}" formaction="/settings/cover-letter/remove-sample" formnovalidate>Remove</button></td>
    </tr>`).join('')}</table></div>`;
}

// Settings → Cover Letters "Letter Rules": which rule set writes letters (v1 Basic or v2 Recommended),
// the opening style, and the availability window the v2 prompts and checks use.
export function letterRulesSettingsCard(rules = {}) {
  const availability = rules.availability || {};
  const option = (value, label, current) => `<option value="${htmlEscape(value)}"${value === current ? ' selected' : ''}>${htmlEscape(label)}</option>`;
  const check = (name, on, label) => `<label class="check"><input type="checkbox" name="${name}"${on ? ' checked' : ''}> ${label}</label>`;
  return `<article class="card" id="letter-rules"><h2>Letter Rules</h2>
    <form method="post" action="/settings/letter-rules">
      <label class="field"><span>Rules Version (v2: availability, candid paragraph for core gaps, number and scenario checks, no B5 fallback)</span><select name="rulesVersion" class="control-input">${option('v1', 'v1 (Basic)', rules.rulesVersion)}${option('v2', 'v2 (Recommended)', rules.rulesVersion)}</select></label>
      <label class="field"><span>Opening Style</span><select name="openingStyle" class="control-input">${option('limit-writing-to', 'Limit "I am writing to" (at most 30 percent of the last 7 days)', rules.openingStyle)}${option('ban-writing-to', 'Ban "I am writing to"', rules.openingStyle)}</select></label>
      <label class="field"><span>Available Full Time From (Month and Year)</span><input type="text" name="fullTimeFrom" class="control-input" value="${htmlEscape(availability.fullTimeFrom || '')}" placeholder="June 2027" required></label>
      <div class="field">${check('springTerm', availability.springTerm, 'A Spring Term Is Possible')}${check('mastersInternship', availability.mentionMasters?.internship !== false, "Mention the Master's Plan in Internship Letters")}${check('mastersNewGrad', availability.mentionMasters?.newGrad === true, "Mention the Master's Plan in New Grad Letters")}</div>
      <button class="btn" type="submit">Save</button>
      <p class="form-foot">Without a spring term, no letter names a term or start date before the full-time date, and v2 skips the automatic letter for a posting whose term starts earlier (its card shows Term Conflict; you can still generate one).</p>
    </form></article>`;
}

// Settings → Cover Letters: whether letters are written automatically after each run, and how many.
export function autoLettersSettingsCard(settings = {}) {
  return `<article class="card" id="auto-letters"><h2>Automatic Letters</h2>
    <form method="post" action="/settings/letters-auto" class="auto-letters-form">
      <div class="field"><label class="check"><input type="checkbox" name="autoGenerate"${settings.enabled === false ? '' : ' checked'}> Write Cover Letters for New High Matches After Each Run</label></div>
      <label class="field"><span>Letters Per Run (0 = no limit; best scores first; postings with a letter or an uncertain company are skipped)</span><input type="number" name="maxPerRun" class="control-input" min="0" max="500" step="1" value="${Number(settings.maxPerRun ?? 0)}" required></label>
      <button class="btn" type="submit">Save</button>
      <p class="form-foot">Uses the Cover letter draft and editor assignments under Subscriptions &amp; Models. The report is written first; letters follow.</p>
    </form></article>`;
}

export function coverLetterSettingsSection({ profile, readiness, timeZone, trackLabels = TRACK_LABELS }) {
  const samples = profile.samples || [];
  const atLimit = samples.length >= MAX_SAMPLE_COUNT;
  const state = readiness.ready
    ? '<span class="badge badge-good" data-letter-ready="yes">Ready to Generate</span>'
    : `<span class="badge badge-warn" data-letter-ready="no">Missing: ${htmlEscape(readiness.missing.join(', '))}</span>`;
  return `<article class="card" id="cover-letters"><h2>Cover Letters</h2>
  <p class="muted">Stored privately on this Mac and never shared. ${state}</p>
  <form method="post" action="/settings/cover-letter" enctype="multipart/form-data">
    <fieldset class="group"><legend>Contact Block</legend>
      <div class="two-col">
        <label class="field"><span>Name</span><input type="text" name="name" class="control-input" value="${htmlEscape(profile.name || '')}" placeholder="Jane Doe" required></label>
        <label class="field"><span>Phone</span><input type="text" name="phone" class="control-input" value="${htmlEscape(profile.phone || '')}" placeholder="555-0100"></label>
        <label class="field"><span>Email</span><input type="text" name="email" class="control-input" value="${htmlEscape(profile.email || '')}" placeholder="jane@example.com"></label>
        <label class="field"><span>Signature Name</span><input type="text" name="signatureName" class="control-input" value="${htmlEscape(profile.signatureName || '')}" placeholder="Jane Doe"></label>
        <label class="field"><span>File Name Prefix (letters are saved as Prefix_Cover_Letter_Company.pdf)</span><input type="text" name="fileNamePrefix" class="control-input" value="${htmlEscape(profile.fileNamePrefix || '')}" placeholder="JaneDoe" pattern="[A-Za-z0-9]{1,60}" title="Letters and digits only"></label>
      </div>
    </fieldset>
    <fieldset class="group" id="company-short-names"><legend>Company Short Names</legend>
      <p class="muted" style="margin:0 0 var(--space-2)">One per line, full name = short name (for example: PricewaterhouseCoopers = PwC). A name listed here is used in the salutation, the file name, and the body after the first mention, ahead of the short name the model picks.</p>
      <div class="text-frame"><textarea name="companyAliases" class="control-input" rows="5" spellcheck="false" placeholder="Hewlett Packard Enterprise = HPE&#10;The Procter &amp; Gamble Company = P&amp;G">${htmlEscape(aliasText(profile.companyAliases))}</textarea></div>
    </fieldset>
    <fieldset class="group"><legend>Playbook</legend>
      <p class="muted" style="margin:0 0 var(--space-2)">Your writing rules and evidence library; Replace swaps the whole file.</p>
      ${playbookRow(profile, timeZone)}
    </fieldset>
    <fieldset class="group"><legend>Sample Letters</legend>
      <p class="muted" style="margin:0 0 var(--space-2)">Style references only; up to ${MAX_SAMPLE_COUNT}. Change a sample's track here and it saves at once. Uploading a file with the same name replaces the old version.</p>
      ${sampleRows(samples, timeZone, trackLabels)}
      ${atLimit ? `<p class="sample-limit" data-sample-limit="reached">Sample limit reached (${MAX_SAMPLE_COUNT}). Remove one to add another.</p>` : ''}
      <div class="upload-row">
        ${fileChooser('sample', '.pdf,.docx,.md,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/markdown,text/plain', 'Choose Samples…', { multiple: true, disabled: atLimit, empty: 'No files chosen' })}
        <label class="track-for"><span>Track for These Files</span><select name="sampleTrack" class="control-input" aria-label="Track for these files">${trackOptions('', trackLabels)}</select></label>
      </div>
    </fieldset>
    <button class="btn" type="submit">Save Cover Letter Material</button>
  </form></article>`;
}

export const SAMPLE_TRACK_SCRIPT = `
(function () {
  document.querySelectorAll('select.sample-track').forEach(function (select) {
    select.addEventListener('change', function () {
      var row = select.closest('tr');
      var body = new URLSearchParams({ file: select.dataset.file, track: select.value }).toString();
      select.disabled = true;
      fetch('/settings/cover-letter/sample-track', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body })
        .then(function (r) { return r.json().then(function (data) { if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status)); return data; }); })
        .then(function () { if (row) { row.classList.add('saved'); setTimeout(function () { row.classList.remove('saved'); }, 800); } })
        .catch(function (error) { window.alert('Could not save the track: ' + error.message); })
        .then(function () { select.disabled = false; });
    });
  });
  document.querySelectorAll('.file input[type=file][multiple]').forEach(function (input) {
    input.addEventListener('change', function () {
      var name = input.closest('.file').querySelector('.file-name');
      if (name) name.textContent = input.files && input.files.length ? (input.files.length === 1 ? input.files[0].name : input.files.length + ' files chosen') : 'No files chosen';
    });
  });
})();
`;

// ---------------------------------------------------------------------------------------------- letters list
// Each row ends with Open CoverLetter, Download CoverLetter and Edit Letter (the editor panel at
// /letters/<date>/<folder>/edit; its only entry point, the report cards do not link it).

export function lettersPage({ letters, timeZone = 'America/Chicago', trackLabels = TRACK_LABELS }) {
  const sorted = [...letters].sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.savedAt || '').localeCompare(String(a.savedAt || '')));
  const rows = sorted.length
    ? `<div class="table-wrap"><table class="plain letters-table"><tr><th>Date</th><th>Company</th><th>Role</th><th>Track</th><th>Engine</th><th>Pages</th><th>Generated</th><th>Notes</th><th>File</th><th>Actions</th></tr>${sorted.map(letter => `<tr>
      <td class="nowrap">${htmlEscape(letter.date)}</td>
      <td><a href="/letters/${letter.date}/${letter.slug}">${htmlEscape(letter.company)}</a>${looksLikeEntityCode(letter.company) ? ' <span class="badge badge-warn" data-badge="company-suspect" title="The salutation may not name the employer; open the letter and use Rename Company">Check Company Name</span>' : ''}</td>
      <td>${htmlEscape(letter.jobTitle || '')}</td>
      <td>${trackBadge(letter.track, trackLabels) || htmlEscape(letter.trackLabel || '')}</td>
      <td class="nowrap">${htmlEscape(letter.engine || '')}${letter.model ? `<br><span class="mono">${htmlEscape(letter.model)}</span>` : ''}</td>
      <td>${letter.pdf ? `${letter.pdf.pages}${letter.pdf.layout && letter.pdf.layout !== 'letter-1in' ? ' <span class="badge badge-warn" data-badge="layout">Reduced Layout</span>' : ''}` : '—'}</td>
      <td>${readable(letter.createdAt || letter.savedAt, timeZone)}</td>
      <td>${Array.isArray(letter.editorNotes) ? letter.editorNotes.length : 0}</td>
      <td class="file"><span class="mono">${htmlEscape(letter.pdfFileName || '')}</span></td>
      <td class="actions"><a class="btn secondary small" href="/letters/${letter.date}/${letter.slug}">Open CoverLetter</a> ${letter.pdfFileName && letter.pdf ? `<a class="btn secondary small" href="/letters/${letter.date}/${letter.slug}/${encodeURIComponent(letter.pdfFileName)}">Download CoverLetter</a> ` : ''}<a class="btn secondary small" href="/letters/${letter.date}/${letter.slug}/edit" data-letter-edit title="The editor: track, short name, Rename Company &amp; Re-render, Save &amp; Render">Edit Letter</a></td>
    </tr>`).join('')}</table></div>`
    : '<p class="muted">No cover letters yet. Open a report and use Generate Cover Letter on a job card.</p>';
  return `<h1 class="hub-title">Letters</h1><p class="hub-sub">Letters you generate are kept on this Mac. Reopen one to edit or download it again.</p><article class="card">${rows}</article>`;
}

// ---------------------------------------------------------------------------------------------- panel

function paragraphEditor(paragraphs) {
  return paragraphs.map((paragraph, index) => `<div class="para-row"><span class="num">${index + 1}</span><div class="text-frame"><textarea class="para" name="paragraph" data-index="${index}">${htmlEscape(paragraph)}</textarea></div></div>`).join('');
}

function countsLine(record) {
  if (!record) return '';
  const words = Number(record.wordCount || 0);
  const pages = record.pdf ? ` · ${record.pdf.pages} page${record.pdf.pages === 1 ? '' : 's'}` : '';
  return `${words} words · ${(record.paragraphs || []).length} paragraphs${pages}`;
}

function footLine(record, engineLabel, labels = TRACK_LABELS) {
  if (!record) return `Engine: ${engineLabel}`;
  const samples = (record.samplesUsed || []).map(sample => `${sample.name}${sample.track ? ` (${trackLabelOf(sample.track, labels)})` : ''}`).join(', ');
  return `${samples ? `Samples used: ${samples} · ` : 'No samples used · '}${passLine(record)}${record.pdf ? ` · PDF via ${record.pdf.renderer}` : ''}`;
}

// "Draft: codex · gpt-5.6-sol · medium effort · Editor: codex · gpt-5.6-sol · high effort"
export function passLine(record) {
  const pass = (engine, model, effort) => `${engine}${model ? ` · ${model}` : ''}${effort ? ` · ${effort} effort` : ''}`;
  const draft = `${record.reviewEngine || record.reviewModel ? 'Draft' : 'Engine'}: ${pass(record.engine, record.model, record.effort)}`;
  return record.reviewEngine || record.reviewModel ? `${draft} · Editor: ${pass(record.reviewEngine || record.engine, record.reviewModel, record.reviewEffort)}` : draft;
}

// copy { name, contact, date, signature }: the parts around the body for the two copy buttons (the body and the
// salutation's company come from the page as it is edited).
export function letterPanel({ date, jobId, job, tracks, selectedTrack, company, readiness, existing, engineLabel, confirmCompany = false, companyUncertain = false, copy = null, ruleTrack = { id: DA_TRACK_ID, label: DA_TRACK_LABEL } }) {
  const trackOptions = tracks.map(track => `<option value="${htmlEscape(track.id)}"${track.id === selectedTrack ? ' selected' : ''}>${htmlEscape(track.label)}${track.id === job.recommendedTrack ? ' (recommended)' : ''}</option>`).join('');
  const notReady = readiness.ready ? '' : `<div class="flash error">Add your contact block and a playbook under <a href="/settings?tab=letters#cover-letters">Settings → Cover Letters</a> first (missing: ${htmlEscape(readiness.missing.join(', '))}).</div>`;
  const record = existing?.record || null;
  const paragraphs = record?.paragraphs || [];
  const issues = (record?.issues || []).map(issue => `<li data-kind="${htmlEscape(issue.kind)}">${htmlEscape(issue.message)}</li>`).join('');
  // Editor notes split in two: what the owner must check before sending (shown open), and how the letter
  // was made (engines, fallbacks, applied fixes), which only goes in the footer.
  const levels = classifyEditorNotes(record?.editorNotes || []);
  // "Regenerate With DA Resume": offered when the scorer's reasons cite experience only the DA resume carries.
  const hasDa = Boolean(ruleTrack?.id) && tracks.some(track => track.id === ruleTrack.id);
  const daOffer = hasDa && (record?.track || selectedTrack) !== ruleTrack.id && levels.needsReview.some(note => note.includes(SCORING_EVIDENCE_NOTE));
  const savedRules = record?.rulesVersion === 'v2' ? { version: 'v2', candidParagraphIndex: record.candidParagraphIndex ?? -1, candidGaps: record.candidGaps || [], openingForbidden: record.openingForbidden === true } : null;
  const notes = levels.needsReview.map(note => `<li>${htmlEscape(note)}</li>`).join('');
  const infoNotes = levels.info.map(note => `<li>${htmlEscape(note)}</li>`).join('');
  const download = record?.pdfFileName && record.pdf
    ? `<a class="btn" id="download-link" href="/letters/${date}/${existing.slug}/${encodeURIComponent(record.pdfFileName)}">Download PDF</a>`
    : '<a class="btn" id="download-link" hidden href="#">Download PDF</a>';
  const companyHint = companyUncertain || confirmCompany
    ? `<p class="letter-status" id="company-hint" data-company-uncertain="${companyUncertain ? 'yes' : 'no'}">${companyUncertain ? 'No source gave a usable employer name; type the company as it should appear in the salutation, then Regenerate.' : 'Confirm the company name before generating.'}</p>`
    : '';
  // The letter as plain text for an application form: the whole letter, or from "Dear …" to the signature.
  const copyRow = `<div class="row letter-copy" id="letter-copy"${paragraphs.length ? '' : ' hidden'} data-letter="${htmlEscape(JSON.stringify(copy || {}))}"><button class="btn" id="copy-full" type="button">Copy Full Letter</button><button class="btn secondary" id="copy-salutation" type="button">Copy From Salutation</button><span class="letter-status" id="copy-status" role="status"></span></div>`;
  return `<h1 class="hub-title">Cover Letter</h1>
  ${copyRow}
  ${notReady}
  <article class="card letter-head" id="letter-panel" data-date="${htmlEscape(date)}" data-job="${htmlEscape(jobId)}" data-ready="${readiness.ready ? 'yes' : 'no'}" data-slug="${htmlEscape(existing?.slug || '')}" data-company-uncertain="${companyUncertain ? 'yes' : 'no'}" data-da-track="${hasDa ? htmlEscape(ruleTrack.id) : ''}" data-rules="${htmlEscape(JSON.stringify(savedRules))}">
    <dl class="kv">
      <dt>Role</dt><dd>${htmlEscape(job.title || '')}</dd>
      <dt>Company</dt><dd>${htmlEscape(job.company || 'Company not resolved')}</dd>
      <dt>Location</dt><dd>${htmlEscape(job.location || 'Location not stated')} · ${htmlEscape(roleLabel(job.roleType))}</dd>
      <dt>Report</dt><dd><a href="/reports/${htmlEscape(date)}">${htmlEscape(date)}</a></dd>
    </dl>
    <div class="letter-controls">
      <label class="field"><span>Resume Track</span><select id="letter-track" class="control-input">${trackOptions}</select></label>
      <label class="field"><span>Company Short Name</span><input type="text" id="letter-company" class="control-input" value="${htmlEscape(company)}" required title="Used in &quot;Dear … Recruiting Team,&quot;, the file name, and the body after the first mention. A name typed here is kept on Regenerate; Rename Company &amp; Re-render applies it to the saved letter."></label>
      ${companyHint}
      <div class="row">
        <button class="btn${paragraphs.length ? ' secondary' : ''}" id="generate-button" type="button"${readiness.ready ? '' : ' disabled'}>Regenerate</button>
        <button class="btn secondary" id="save-button" type="button"${paragraphs.length ? '' : ' hidden'}>Save &amp; Render PDF</button>
        <button class="btn secondary" id="rename-button" type="button"${existing?.slug ? '' : ' hidden'} title="Replace the salutation and the file name and render the PDF again; the model is not called">Rename Company &amp; Re-render</button>
        <button class="btn secondary" id="codex-button" type="button" hidden>Generate With Codex</button>
        <button class="btn secondary" id="da-button" type="button"${daOffer ? '' : ' hidden'} title="The scorer's reasons cite experience that is only on the ${htmlEscape(ruleTrack.label)} resume">Regenerate With ${htmlEscape(ruleTrack.label)} Resume</button>
        ${download}
      </div>
      <p class="letter-status" id="letter-status"></p>
    </div>
  </article>
  <article class="card" id="letter-editor" data-state="${paragraphs.length ? 'editing' : 'empty'}">
    <h2>Body</h2>
    <p class="muted">The header, date, greeting, and sign-off are added for you; edit the paragraphs here, switch the track and Regenerate, or render the PDF again.</p>
    <p class="letter-counts" id="letter-counts">${htmlEscape(countsLine(record))}</p>
    <p class="muted" id="letter-empty"${paragraphs.length ? ' hidden' : ''}>No draft yet. Regenerate writes one with the selected track and company name.</p>
    <div id="paragraphs">${paragraphEditor(paragraphs)}</div>
    <ul class="issues" id="letter-issues">${issues}</ul>
    <details class="notes" id="editor-notes" open${notes ? '' : ' hidden'}><summary>Check Before Sending</summary><ul class="issues" id="editor-notes-list">${notes}</ul><p class="row"><button class="btn secondary" id="clear-review" type="button"${existing?.slug && !record?.reviewClearedAt ? '' : ' hidden'}>Mark Details Checked</button><span class="letter-status" id="review-status">${record?.reviewClearedAt ? 'Details marked as checked.' : ''}</span></p></details>
    <p class="letter-foot" id="letter-foot">${htmlEscape(footLine(record, engineLabel, { ...TRACK_LABELS, ...Object.fromEntries((tracks || []).map(track => [String(track.id).toLowerCase(), track.label || track.id])) }))}</p>
    <ul class="letter-foot foot-notes" id="letter-info-notes"${infoNotes ? '' : ' hidden'}>${infoNotes}</ul>
  </article>`;
}

export const LETTER_SCRIPT = `
var LETTER_CLOSING = ${JSON.stringify(LETTER_CLOSING)};
${salutationFor.toString()}
${letterPlainText.toString()}
(function () {
  var panel = document.getElementById('letter-panel');
  if (!panel) return;
  var TRACKS = { data: 'Data', llm: 'LLM', agent: 'AI Agent' };
  var generate = document.getElementById('generate-button');
  var save = document.getElementById('save-button');
  var download = document.getElementById('download-link');
  var status = document.getElementById('letter-status');
  var editor = document.getElementById('letter-editor');
  var box = document.getElementById('paragraphs');
  var issues = document.getElementById('letter-issues');
  var counts = document.getElementById('letter-counts');
  var foot = document.getElementById('letter-foot');
  var notesBox = document.getElementById('editor-notes');
  var emptyHint = document.getElementById('letter-empty');
  var notesList = document.getElementById('editor-notes-list');
  var state = { engine: null, model: null, issues: [], editorNotes: [], samplesUsed: [], pages: null, shortNameSource: null, rules: null };
  try { state.rules = JSON.parse(panel.dataset.rules || 'null'); } catch (e) { state.rules = null; }
  var daButton = document.getElementById('da-button');
  function offerDa(notes) {
    if (!daButton) return;
    var daTrack = panel.dataset.daTrack;
    var cites = (notes || []).some(function (note) { return note.indexOf(${JSON.stringify(SCORING_EVIDENCE_NOTE)}) >= 0; });
    daButton.hidden = !(daTrack && cites && document.getElementById('letter-track').value !== daTrack);
  }
  // A short name the owner typed (or confirmed for an uncertain company) is sent as fixed; otherwise the
  // alias table and the model choose it, and the field shows what they chose.
  var companyInput = document.getElementById('letter-company');
  var companyBase = companyInput.value;
  var companyTyped = panel.dataset.companyUncertain === 'yes';
  companyInput.addEventListener('input', function () { companyTyped = companyInput.value.trim() !== companyBase.trim(); });
  function say(text, error) { status.textContent = text || ''; status.className = 'letter-status' + (error ? ' error' : ''); }
  function form(fields) { var params = new URLSearchParams(); Object.keys(fields).forEach(function (key) { [].concat(fields[key]).forEach(function (value) { params.append(key, value); }); }); return params.toString(); }
  function post(url, fields) {
    return fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form(fields) }).then(function (r) { return r.json().then(function (data) { if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status)); return data; }); });
  }
  function paragraphs() { return Array.prototype.map.call(box.querySelectorAll('textarea'), function (area) { return area.value; }).filter(function (text) { return text.trim(); }); }
  function fill(list) {
    box.innerHTML = '';
    list.forEach(function (text, index) {
      var row = document.createElement('div'); row.className = 'para-row';
      var num = document.createElement('span'); num.className = 'num'; num.textContent = String(index + 1);
      var area = document.createElement('textarea'); area.className = 'para'; area.name = 'paragraph'; area.dataset.index = String(index); area.value = text;
      var frame = document.createElement('div'); frame.className = 'text-frame'; frame.appendChild(area);
      row.appendChild(num); row.appendChild(frame); box.appendChild(row);
    });
  }
  function words(list) { return list.join(' ').split(/\\s+/).filter(Boolean).length; }
  function showCounts(list, pages) { counts.textContent = words(list) + ' words · ' + list.length + ' paragraphs' + (pages != null ? ' · ' + pages + ' page' + (pages === 1 ? '' : 's') : ''); }
  function showFoot(result) {
    var samples = (result.samplesUsed || []).map(function (s) { return s.name + (s.track ? ' (' + (TRACKS[s.track] || s.track) + ')' : ''); }).join(', ');
    foot.textContent = (samples ? 'Samples used: ' + samples + ' · ' : 'No samples used · ') + 'Engine: ' + (result.engineLabel || result.engine) + (result.model ? ' · ' + result.model : '') + (result.downgradeNote ? ' · ' + result.downgradeNote : '') + (result.reviewed ? (result.revisionAdopted ? ' · editor revision applied' : ' · editor pass: no changes') : '');
  }
  function render(result) {
    fill(result.paragraphs);
    issues.innerHTML = '';
    (result.issues || []).forEach(function (issue) { var item = document.createElement('li'); item.dataset.kind = issue.kind; item.textContent = issue.message; issues.appendChild(item); });
    if (notesList) { notesList.innerHTML = ''; (result.notesNeedReview || []).forEach(function (note) { var item = document.createElement('li'); item.textContent = note; notesList.appendChild(item); }); }
    if (notesBox) notesBox.hidden = !(result.notesNeedReview && result.notesNeedReview.length);
    var infoList = document.getElementById('letter-info-notes');
    if (infoList) { infoList.innerHTML = ''; (result.notesInfo || []).forEach(function (note) { var item = document.createElement('li'); item.textContent = note; infoList.appendChild(item); }); infoList.hidden = !(result.notesInfo && result.notesInfo.length); }
    if (result.company) { companyInput.value = result.company; companyBase = result.company; companyTyped = result.shortNameSource === 'owner'; }
    state.shortNameSource = result.shortNameSource || null;
    state.engine = result.engine; state.model = result.model; state.issues = result.issues || []; state.editorNotes = result.editorNotes || []; state.samplesUsed = result.samplesUsed || []; state.pages = null;
    state.rules = result.rules && result.rules.version === 'v2' ? result.rules : null;
    if (result.track && result.track.id) document.getElementById('letter-track').value = result.track.id;
    offerDa(result.notesNeedReview);
    var clear = document.getElementById('clear-review'); if (clear) clear.hidden = true;
    showCounts(result.paragraphs, null);
    showFoot(result);
    editor.dataset.state = 'editing'; if (emptyHint) emptyHint.hidden = true; save.hidden = false; download.hidden = true; generate.textContent = 'Regenerate';
    copyRow.hidden = false;
  }
  // Copy Full Letter / Copy From Salutation: the letter as it stands on the page (edited paragraphs, the
  // Company Short Name field) as plain text, built by src/cover-letter/plain-text.mjs.
  var copyRow = document.getElementById('letter-copy');
  var copyStatus = document.getElementById('copy-status');
  var copyParts = {};
  try { copyParts = JSON.parse(copyRow.getAttribute('data-letter') || '{}'); } catch (e) { copyParts = {}; }
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    return new Promise(function (resolve, reject) {
      var area = document.createElement('textarea'); area.value = text; area.setAttribute('readonly', '');
      area.style.position = 'fixed'; area.style.opacity = '0'; document.body.appendChild(area); area.select();
      var ok = false; try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(area);
      if (ok) resolve(); else reject(new Error('copy refused'));
    });
  }
  function copyLetter(from, label) {
    var parts = { name: copyParts.name, contact: copyParts.contact, date: copyParts.date, signature: copyParts.signature, company: companyInput.value, paragraphs: paragraphs() };
    copyText(letterPlainText(parts, from)).then(function () {
      copyStatus.className = 'letter-status'; copyStatus.textContent = label + ' copied to the clipboard.';
    }).catch(function () {
      copyStatus.className = 'letter-status error'; copyStatus.textContent = 'Could not copy; select the text and copy it by hand.';
    });
  }
  document.getElementById('copy-full').addEventListener('click', function () { copyLetter('top', 'Full letter'); });
  document.getElementById('copy-salutation').addEventListener('click', function () { copyLetter('salutation', 'Letter from the salutation'); });
  box.addEventListener('input', function () { showCounts(paragraphs(), state.pages); });
  var codexButton = document.getElementById('codex-button');
  function postGenerate(engine) {
    var fields = { date: panel.dataset.date, job: panel.dataset.job, track: document.getElementById('letter-track').value, company: companyInput.value, companyEdited: companyTyped ? '1' : '' };
    if (engine) fields.engine = engine;
    return fetch('/letters/generate', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form(fields) }).then(function (r) { return r.json().then(function (data) { data.httpStatus = r.status; return data; }); });
  }
  function runGenerate(engine) {
    generate.disabled = true; if (codexButton) codexButton.hidden = true; say('Generating…');
    postGenerate(engine)
      .then(function (data) {
        if (data.httpStatus !== 200) {
          var quota = data.quota || null;
          var offerCodex = (quota && quota.codexAvailable) || (data.kind === 'auth_expired' && data.codexAvailable);
          say(quota ? quota.message + (!quota.codexAvailable ? '. Try again after the reset, or sign in to Codex to generate with ChatGPT.' : '') : (data.error || 'Generation failed (unknown error); details in the hub log'), true);
          if (offerCodex && codexButton) codexButton.hidden = false;
          return;
        }
        render(data);
        say(data.downgradeNote ? 'Draft ready (' + data.downgradeNote + '). Edit the paragraphs, then save and render the PDF.' : 'Draft ready. Edit the paragraphs, then save and render the PDF.');
      })
      .catch(function (error) { say(error.message, true); })
      .then(function () { generate.disabled = false; });
  }
  generate.addEventListener('click', function () { runGenerate(null); });
  var rename = document.getElementById('rename-button');
  if (rename) rename.addEventListener('click', function () {
    if (!panel.dataset.slug) return;
    rename.disabled = true; say('Renaming and rendering…');
    post('/letters/rename', { date: panel.dataset.date, slug: panel.dataset.slug, company: document.getElementById('letter-company').value })
      .then(function (result) {
        panel.dataset.slug = result.slug;
        download.href = result.downloadUrl; download.hidden = false;
        if (window.history && window.history.replaceState) window.history.replaceState(null, '', result.openUrl);
        say('Renamed. The salutation and the file name now use ' + result.record.company + ' (' + result.pdfFileName + ').');
      })
      .catch(function (error) { say(error.message, true); })
      .then(function () { rename.disabled = false; });
  });
  if (codexButton) codexButton.addEventListener('click', function () { runGenerate('codex'); });
  if (daButton) daButton.addEventListener('click', function () { document.getElementById('letter-track').value = panel.dataset.daTrack; daButton.hidden = true; runGenerate(null); });
  var clearButton = document.getElementById('clear-review');
  if (clearButton) clearButton.addEventListener('click', function () {
    if (!panel.dataset.slug) return;
    clearButton.disabled = true;
    post('/letters/clear-review', { date: panel.dataset.date, slug: panel.dataset.slug })
      .then(function () { clearButton.hidden = true; document.getElementById('review-status').textContent = 'Details marked as checked.'; })
      .catch(function (error) { say(error.message, true); })
      .then(function () { clearButton.disabled = false; });
  });
  save.addEventListener('click', function () {
    save.disabled = true; say('Rendering PDF…');
    post('/letters/save', { date: panel.dataset.date, job: panel.dataset.job, track: document.getElementById('letter-track').value, company: document.getElementById('letter-company').value, paragraph: paragraphs(), engine: state.engine || '', model: state.model || '', issues: JSON.stringify(state.issues), editorNotes: JSON.stringify(state.editorNotes), samplesUsed: JSON.stringify(state.samplesUsed), shortNameSource: companyTyped ? 'owner' : (state.shortNameSource || ''), rules: state.rules ? JSON.stringify(state.rules) : '' })
      .then(function (result) {
        download.href = result.downloadUrl; download.hidden = false;
        panel.dataset.slug = result.slug; var renameButton = document.getElementById('rename-button'); if (renameButton) renameButton.hidden = false;
        if (result.paragraphs && (result.pdf.condensed || state.rules)) fill(result.paragraphs);
        if (result.notesNeedReview) {
          notesList.innerHTML = ''; result.notesNeedReview.forEach(function (note) { var item = document.createElement('li'); item.textContent = note; notesList.appendChild(item); });
          notesBox.hidden = !result.notesNeedReview.length;
          var clearAfter = document.getElementById('clear-review'); if (clearAfter) clearAfter.hidden = !result.notesNeedReview.length;
          offerDa(result.notesNeedReview);
        }
        state.pages = result.pdf.pages;
        showCounts(result.paragraphs || paragraphs(), result.pdf.pages);
        var note = result.pdf.note ? ' ' + result.pdf.note + '.' : '';
        say('Saved. ' + result.pdf.pages + ' page' + (result.pdf.pages === 1 ? '' : 's') + '.' + note, result.pdf.pages > 1);
      })
      .catch(function (error) { say(error.message, true); })
      .then(function () { save.disabled = false; });
  });
})();
`;

// Drives the one-click buttons on job cards: start a background generation, poll its state, download
// the PDF when it is ready, and swap the button for Download CoverLetter and Open CoverLetter. One letter at a time:
// every other button is disabled while one is generating, on this page or another.
export const ONECLICK_SCRIPT = `
(function () {
  // While the automatic pass is writing letters, refresh the page every 30 seconds to pick them up.
  if (document.querySelector('[data-autoletter]')) setTimeout(function () { window.location.reload(); }, 30000);
  var buttons = Array.prototype.slice.call(document.querySelectorAll('button[data-oneclick]'));
  if (!buttons.length) return;
  var BUSY_TITLE = 'Another cover letter is generating; wait for it to finish';
  var active = null;
  function post(url, fields) {
    var params = new URLSearchParams(); Object.keys(fields).forEach(function (key) { params.append(key, fields[key]); });
    return fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: params.toString() }).then(function (r) { return r.json().then(function (data) { data.httpStatus = r.status; return data; }); });
  }
  function cardOf(button) { return button.closest('.job'); }
  function noteOn(button, text) {
    var actions = button.closest('.actions');
    var note = actions && actions.querySelector('.letter-note');
    if (!note && actions) { note = document.createElement('span'); note.className = 'meta letter-note'; note.setAttribute('data-letter-note', ''); actions.appendChild(note); }
    if (note) { note.textContent = text || ''; note.hidden = !text; }
  }
  function setBusy(busy, job) {
    buttons.forEach(function (button) {
      if (button.dataset.state === 'generating' || button.dataset.state === 'ready') return;
      button.disabled = busy;
      button.title = busy ? BUSY_TITLE : '';
    });
  }
  function matching(job) {
    return buttons.find(function (button) { return job && button.dataset.date === job.date && button.dataset.job === job.jobId; }) || null;
  }
  function markGenerating(button) {
    button.dataset.state = 'generating'; button.disabled = true; button.textContent = 'Generating…'; button.title = '';
    noteOn(button, '');
  }
  function markReady(button, result) {
    button.dataset.state = 'ready';
    var open = document.createElement('a'); open.className = 'btn secondary'; open.href = result.openUrl; open.target = '_blank'; open.rel = 'noopener noreferrer'; open.textContent = 'Open CoverLetter';
    var download = document.createElement('a'); download.className = 'btn secondary'; download.href = result.downloadUrl; download.setAttribute('download', decodeURIComponent(result.downloadUrl.split('/').pop() || '')); download.textContent = 'Download CoverLetter';
    button.replaceWith(download, open);
    buttons = buttons.filter(function (item) { return item !== button; });
    var card = open.closest('.job');
    var meta = card && card.querySelector('.job-meta');
    // Only a letter with details to confirm gets "Check N Details" at the end of the posting line (a link to the
    // letter page, the items on hover).
    if (meta && result.checkBadge && !meta.querySelector('[data-badge="letter-check"]')) { var check = document.createElement('a'); check.className = 'badge badge-warn job-check'; check.setAttribute('data-badge', 'letter-check'); check.href = result.openUrl; check.textContent = result.checkBadge.label; check.title = result.checkBadge.title; meta.appendChild(check); }
    var anchor = document.createElement('a'); anchor.href = result.downloadUrl; anchor.download = ''; anchor.hidden = true; document.body.appendChild(anchor); anchor.click(); anchor.remove();
  }
  function markFailed(button, message, quota) {
    button.dataset.state = ''; button.disabled = false; button.textContent = 'Generate CoverLetter'; button.title = '';
    // message is already a humanized line from the hub; quota carries the reset and the Codex option.
    noteOn(button, (quota && quota.message ? quota.message : (message || 'Generation failed (unknown error); details in the hub log')) + (quota && !quota.codexAvailable && quota.kind && quota.kind !== 'auth_expired' ? '. Try again after the reset, or sign in to Codex to generate with ChatGPT.' : ''));
    var actions = button.closest('.actions');
    var old = actions && actions.querySelector('[data-codex]');
    if (old) old.remove();
    if (quota && quota.codexAvailable && actions) {
      var codex = document.createElement('button'); codex.type = 'button'; codex.className = 'btn secondary small'; codex.setAttribute('data-codex', '1'); codex.textContent = 'Generate With Codex';
      codex.addEventListener('click', function () { codex.remove(); start(button, 'codex'); });
      button.insertAdjacentElement('afterend', codex);
    }
  }
  function poll() {
    fetch('/letters/oneclick.json', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (job) {
      var button = matching(job);
      if (job.state === 'generating') {
        if (button && button.dataset.state !== 'generating') markGenerating(button);
        setBusy(true, job);
        setTimeout(poll, 1500);
        return;
      }
      if (button && button.dataset.state === 'generating') {
        if (job.state === 'ready' && job.result) markReady(button, job.result);
        else markFailed(button, job.error, job.quota || job.errorKind === 'auth_expired' ? { kind: job.quota ? job.quota.kind : 'auth_expired', message: job.error, codexAvailable: job.codexAvailable === true } : null);
      }
      active = null;
      setBusy(false, null);
    }).catch(function () { setTimeout(poll, 3000); });
  }
  function start(button, engine) {
    if (button.disabled) return;
    markGenerating(button);
    setBusy(true, null);
    var fields = { date: button.dataset.date, job: button.dataset.job };
    if (engine) fields.engine = engine;
    post('/letters/oneclick', fields).then(function (data) {
      if (data.state === 'confirm' && data.panelUrl) { window.location.href = data.panelUrl; return; }
      if (data.httpStatus !== 202) { markFailed(button, data.error, data.quota || (data.kind === 'auth_expired' ? { kind: 'auth_expired', message: data.error, codexAvailable: data.codexAvailable === true } : null)); if (data.httpStatus === 409) { setBusy(true, data.job); setTimeout(poll, 1500); } else { setBusy(false, null); } return; }
      active = data.id;
      setTimeout(poll, 1000);
    }).catch(function (error) { markFailed(button, error.message); setBusy(false, null); });
  }
  buttons.forEach(function (button) { button.addEventListener('click', function () { start(button, null); }); });
  poll();
})();
`;
