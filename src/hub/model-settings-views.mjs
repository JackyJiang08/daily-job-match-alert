// Markup for Settings → Subscriptions & Models (data from model-settings.mjs) and the tab bar. Full model
// ids everywhere; aliases are a grey secondary label.
import { formatLocalDateTime, formatLocalShort } from '../time-format.mjs';
import { formatTokens } from '../engines/usage.mjs';
import { htmlEscape } from '../utils.mjs';
import { STATUS_TONES } from './model-settings.mjs';
import { ENGINE_MODES, ENGINE_MODE_LABELS } from '../engines/engine-mode.mjs';

export const SETTINGS_TABS = [
  { id: 'models', label: 'Subscriptions & Models' },
  { id: 'pipeline', label: 'Pipeline' },
  { id: 'letters', label: 'Cover Letters' },
];

export function settingsTabs(active) {
  return `<nav class="tabs" aria-label="Settings sections">${SETTINGS_TABS.map(tab => `<a href="/settings?tab=${tab.id}"${tab.id === active ? ' aria-current="page" class="active"' : ''}>${htmlEscape(tab.label)}</a>`).join('')}</nav>`;
}

function aliasTag(alias) {
  return alias ? ` <span class="alias">${htmlEscape(alias)}</span>` : '';
}

export function statusBadge(status, text) {
  return `<span class="badge badge-${STATUS_TONES[status.state] || 'muted'}" data-model-state="${htmlEscape(status.state)}">${htmlEscape(text)}</span>`;
}

function tokens(totals) {
  return `${formatTokens(totals.input + totals.cacheRead + totals.cacheCreation)} in · ${formatTokens(totals.output)} out`;
}

// Optional: the weekday and local time the owner's Claude weekly limits reset. Without it a limit the CLI
// gave no reset time for is held for 24 hours only; no reset date is ever estimated.
const WEEKDAY_OPTIONS = [['mon', 'Monday'], ['tue', 'Tuesday'], ['wed', 'Wednesday'], ['thu', 'Thursday'], ['fri', 'Friday'], ['sat', 'Saturday'], ['sun', 'Sunday']];
function weeklyResetForm(value) {
  const days = `<option value=""${value ? '' : ' selected'}>Not set</option>${WEEKDAY_OPTIONS.map(([key, label]) => `<option value="${key}"${value?.day === key ? ' selected' : ''}>${label}</option>`).join('')}`;
  return `<form class="inline weekly-reset" method="post" action="/settings/plans/weekly-reset"><select name="day" class="control-input small-input" aria-label="Weekly reset day">${days}</select> <input type="time" name="time" class="control-input small-input" aria-label="Weekly reset time" value="${htmlEscape(value?.time || '')}"> <button class="btn secondary small" type="submit">Save</button></form><span class="muted">Optional, local time. Without it a limit with no reset time is held for 24 hours.</span>`;
}

const PLAN_SOURCE_LABELS = { auto: 'Auto', manual: 'Manual' };

function subscriptionCard(card, { timeZone, connectionRow, refresh }) {
  const plan = card.plan;
  const providerKey = card.provider === 'anthropic' ? 'claude' : 'chatgpt';
  const engineName = card.provider === 'anthropic' ? 'Claude' : 'Codex';
  const source = plan.source === 'auto'
    ? `Detected automatically${plan.detectedSource ? ` from ${htmlEscape(plan.detectedSource)}` : ''}${card.checkedAt ? ` · checked ${htmlEscape(formatLocalDateTime(card.checkedAt, timeZone))}` : ''}`
    : plan.source === 'manual' ? 'Set manually' : 'Not detected';
  const pending = plan.pending ? `<p class="plan-change" data-plan-pending="${htmlEscape(plan.pending.effectiveDate)}">Switches to ${htmlEscape(plan.pending.plan.charAt(0).toUpperCase() + plan.pending.plan.slice(1))} on ${htmlEscape(plan.pending.dateLabel)}</p>` : '';
  const usage = card.usage
    ? `<ul class="plain-list sub-usage">${card.usage.tokensByModel.map(item => `<li><span class="mono">${htmlEscape(item.model)}</span> ${htmlEscape(tokens(item.totals))}</li>`).join('')}</ul>`
    : '<span class="muted">—</span>';
  const limit = card.lastLimit
    ? `${htmlEscape(card.lastLimit.text)} <span class="muted">· ${htmlEscape(formatLocalDateTime(card.lastLimit.at, timeZone))}${card.lastLimit.action ? ` · ${htmlEscape(card.lastLimit.action)}` : ''}</span>${card.lastLimit.resetsAt ? `<br><span class="muted">Expected to reset ${htmlEscape(formatLocalDateTime(card.lastLimit.resetsAt, timeZone))}</span>` : ''}`
    : '<span class="muted">None recorded</span>';
  const manualForm = plan.source === 'auto' ? '' : `<form class="inline plan-manual" method="post" action="/settings/plans"><input type="hidden" name="provider" value="${providerKey}"><label><span class="muted">Set plan</span> <input type="text" name="plan" class="control-input small-input" value="${htmlEscape(plan.manual || '')}" placeholder="${providerKey === 'claude' ? 'max' : 'plus'}" pattern="[A-Za-z][A-Za-z0-9_-]{0,31}"></label> <button class="btn secondary small" type="submit">Save</button></form>`;
  return `<article class="card sub-card" data-provider="${card.provider}">
    <div class="sub-plan">
      <div class="sub-head"><h3>${htmlEscape(card.name)}</h3>${refresh}</div>
      <p class="plan-name" data-plan-name="${providerKey}">${htmlEscape(plan.label)} <span class="badge badge-muted" data-plan-source="${htmlEscape(plan.source || 'unknown')}">${htmlEscape(PLAN_SOURCE_LABELS[plan.source] || 'Unknown')}</span></p>
      <p class="plan-meta">${source}</p>
      ${pending}
      ${manualForm}
    </div>
    <div class="sub-details">
      <dl class="conn">${connectionRow(engineName, card.engine, card.connection)}</dl>
      <dl class="kv sub-kv">
        ${card.connection?.version ? `<dt>CLI</dt><dd>${engineName} CLI ${htmlEscape(card.connection.version)}</dd>` : ''}
        <dt>Last 7 Days</dt><dd data-plan-usage="${card.engine}">${usage}</dd>
        <dt>Last Limit</dt><dd data-last-limit="${card.engine}">${limit}</dd>
        ${card.weeklyReset ? `<dt>Weekly Reset</dt><dd data-weekly-reset>${weeklyResetForm(card.weeklyReset.value)}</dd>` : ''}
      </dl>
    </div>
  </article>`;
}

function modelRow(model, { timeZone }) {
  const version = model.newVersion
    ? `<span class="mono">${htmlEscape(model.newVersion)}</span><br><span class="new-version" data-new-version="${htmlEscape(model.newVersion)}">New version: ${htmlEscape(model.newVersion)}</span>`
    : model.version ? `<span class="mono">${htmlEscape(model.version)}</span>` : '<span class="muted">—</span>';
  const used = model.usedBy.length ? model.usedBy.map(item => `<span class="stage${item.primary ? ' primary' : ''}" title="${htmlEscape(item.stage)}${item.primary ? '' : ' (fallback)'}">${htmlEscape(SHORT_STAGE[item.stage] || item.stage)}</span>`).join(' ') : '<span class="muted">—</span>';
  const test = `<form class="inline test-form" method="post" action="/settings/models/test" data-test-model="${htmlEscape(model.id)}"><input type="hidden" name="model" value="${htmlEscape(model.id)}"><input type="hidden" name="confirm" value="1"><button class="link-button" type="submit" title="Send one short prompt to ${htmlEscape(model.id)}">Test</button></form>`;
  return `<tr data-model="${htmlEscape(model.id)}"><td><span class="mono">${htmlEscape(model.id)}</span><br>${model.alias ? `<span class="alias">${htmlEscape(model.alias)}</span> · ` : ''}${test}</td><td>${version}</td><td>${statusBadge(model.status, model.statusText)}</td><td class="nowrap" title="${model.status.lastUsedAt ? htmlEscape(formatLocalDateTime(model.status.lastUsedAt, timeZone)) : ''}">${model.status.lastUsedAt ? htmlEscape(formatLocalShort(model.status.lastUsedAt, timeZone)) : '<span class="muted">Never</span>'}</td><td>${used}</td></tr>`;
}

const MODEL_HEAD = '<tr><th>Model</th><th>Current Version</th><th>On This Plan</th><th>Last Used</th><th>Used By</th></tr>';
// Stage names in the narrow "Used by" column; the full name is the tooltip.
const SHORT_STAGE = { 'Cover Letter Draft': 'Letter Draft', 'Cover Letter Editor': 'Letter Editor' };

function modelsTable(card, options) {
  const shown = card.models.filter(model => !model.folded);
  const folded = card.models.filter(model => model.folded);
  const more = folded.length
    ? `<details class="all-models"><summary>Show All Models (${folded.length} More)</summary><div class="table-scroll"><table class="plain models-table">${MODEL_HEAD}${folded.map(model => modelRow(model, options)).join('')}</table></div></details>`
    : '';
  return `<article class="card model-card" data-provider="${card.provider}"><h3>${htmlEscape(card.name)} Models</h3><div class="table-scroll"><table class="plain models-table">${MODEL_HEAD}${shown.map(model => modelRow(model, options)).join('')}</table></div>${more}</article>`;
}

// " (Paid Credits on Pro)" after a model the Claude plan bills to paid usage credits (Fable on Pro).
function paidSuffix(view, id) {
  return view?.paidModels?.has(id) && view.paidLabel ? ` (${htmlEscape(view.paidLabel)})` : '';
}

// One select with every registry model, grouped by provider; the script keeps it to the chosen engine.
function modelOptions(catalog, selected, view = null) {
  const group = (provider, label) => `<optgroup label="${label}" data-provider="${provider}">${catalog.filter(entry => entry.provider === provider).map(entry => `<option value="${htmlEscape(entry.id)}" data-provider="${provider}" data-efforts="${htmlEscape((entry.efforts || []).join(' '))}"${entry.id === selected ? ' selected' : ''}>${htmlEscape(entry.id)}${entry.alias ? ` (${htmlEscape(entry.alias)})` : ''}${paidSuffix(view, entry.id)}</option>`).join('')}</optgroup>`;
  return group('anthropic', 'Claude') + group('openai', 'ChatGPT');
}

function effortOptions(catalog, model, selected) {
  const efforts = catalog.find(entry => entry.id === model)?.efforts || [];
  return [`<option value=""${selected ? '' : ' selected'}>CLI default</option>`, ...efforts.map(effort => `<option value="${htmlEscape(effort)}"${effort === selected ? ' selected' : ''}>${htmlEscape(effort)}</option>`)].join('');
}

function chainTags(row, catalog, editable, view = null) {
  const tags = row.chain.slice(1).map(step => `<li class="tag${step.blocked ? ' off' : ''}" data-id="${htmlEscape(step.model)}"><span class="mono">${htmlEscape(step.model)}</span>${step.blocked ? ` <span class="why">· ${htmlEscape(step.reason)}</span>` : ''}${editable ? `<input type="hidden" name="fallback_${row.stage}" value="${htmlEscape(step.model)}"><button type="button" class="tag-x" aria-label="Remove ${htmlEscape(step.model)}">×</button>` : ''}</li>`).join('');
  const add = editable ? `<select class="chain-add control-input" aria-label="Add a fallback model to ${htmlEscape(row.label)}"><option value="">+ Add</option>${catalog.map(entry => `<option value="${htmlEscape(entry.id)}">${htmlEscape(entry.id)}${paidSuffix(view, entry.id)}</option>`).join('')}</select>` : '';
  const head = row.chain[0] ? `<span class="tag head${row.chain[0].blocked ? ' off' : ''}"><span class="mono">${htmlEscape(row.chain[0].model)}</span>${row.chain[0].blocked ? ` <span class="why">· ${htmlEscape(row.chain[0].reason)}</span>` : ''}</span><span class="arrow" aria-hidden="true">→</span>` : '';
  return `<div class="chain-edit" data-stage="${row.stage}">${head}<ol class="chain-tags">${tags}</ol>${add}</div>`;
}

function engineSelect(row) {
  const options = [['claude', 'claude'], ['codex', 'codex'], ...(row.engine === 'local_only' ? [['local_only', 'local only (no model)']] : [])];
  return `<select name="${row.stage}_engine" class="control-input engine-select" aria-label="${htmlEscape(row.label)} engine">${options.map(([value, label]) => `<option value="${value}"${value === row.engine ? ' selected' : ''}>${label}</option>`).join('')}</select>`;
}

// The Task assignments form: one row per stage with inline engine, model, and effort, and the fallback
// chain as editable tags. Scoring's chain is the model ladder (plus Codex on a weekly account limit or a signed-out Claude);
// Supplemental follows Scoring; Prescreen has no chain (a failed prescreen keeps the local order).
export function assignmentsForm(view, settings) {
  const { catalog } = view;
  const rows = view.stages.map(row => {
    const editable = ['scoring', 'letterDraft', 'letterEditor'].includes(row.stage);
    if (row.linked) return `<tr data-stage="supplemental"><th scope="row">${htmlEscape(row.label)}</th><td colspan="3"><span class="muted">Follows Scoring (${htmlEscape(row.engine)} · <span class="mono">${htmlEscape(row.model || '—')}</span>)</span></td><td>${chainTags(row, catalog, false, view)}</td></tr>`;
    const editorSwitch = row.stage === 'letterEditor' ? `<label class="check small"><input type="checkbox" name="editorReview"${settings.editorReview ? ' checked' : ''}> Run the Editor Pass</label>` : '';
    if (row.engine === null) {
      return `<tr data-stage="${row.stage}"><th scope="row">${htmlEscape(row.label)}${editorSwitch ? `<br>${editorSwitch}` : ''}</th><td colspan="3"><span class="muted">${row.stage === 'prescreen' ? 'No prescreen (Scoring is local only)' : 'Placeholder engine (Scoring is local only)'}</span> ${engineSelect({ ...row, engine: 'local_only' })}<input type="hidden" name="${row.stage}_placeholder" value="1"></td><td><span class="muted">—</span></td></tr>`;
    }
    const model = `<select name="${row.stage}_model" class="control-input model-select" aria-label="${htmlEscape(row.label)} model">${modelOptions(catalog, row.model, view)}</select>`;
    const effort = `<select name="${row.stage}_effort" class="control-input effort-select" aria-label="${htmlEscape(row.label)} effort"${row.engine === 'codex' ? '' : ' disabled'}>${effortOptions(catalog, row.model, row.effort)}</select>`;
    const editor = editorSwitch;
    const chain = row.stage === 'prescreen' ? `<span class="muted">None: on failure the local order is kept${row.off ? ' · prescreen off (<a href="/settings?tab=pipeline#prescreen">Pipeline</a>)' : ''}</span>` : editable ? chainTags(row, catalog, true, view) : '';
    const paid = row.paidWarning ? `<br><span class="badge badge-warn" data-paid-credits="${row.stage}">${htmlEscape(row.paidWarning)}</span>` : '';
    return `<tr data-stage="${row.stage}"${row.off ? ' class="stage-off"' : ''}><th scope="row">${htmlEscape(row.label)}${paid}${editor ? `<br>${editor}` : ''}</th><td>${engineSelect(row)}</td><td>${model}</td><td>${effort}</td><td>${chain}</td></tr>`;
  }).join('');
  return `<form method="post" action="/settings/assignments" id="assignments-form" class="card assignments-card">
    <h2>Task Assignments</h2>
    <input type="hidden" name="assignmentsPresent" value="1"><input type="hidden" name="editorReviewPresent" value="1">
    <div class="table-scroll"><table class="plain assignments"><tr><th>Stage</th><th>Engine</th><th>Model</th><th>Effort</th><th>Fallback Chain</th></tr>${rows}</table></div>
    <p class="form-foot">Scoring's chain is the model ladder; a ChatGPT model at its end takes over the review on a weekly account limit or when Claude is signed out (at the run-start login check or mid-run), as long as Codex is signed in. A Codex step that is not connected is skipped and noted in the letter's Editor notes.</p>
    <button class="btn" type="submit">Save Assignments</button>
  </form>`;
}

// Engine Mode: two segments at the top of the tab. ChatGPT Only moves every task to Codex and saves the
// assignments it replaces; Custom puts them back (src/engines/engine-mode.mjs). Shown as Custom after any
// edit, with the saved copy still restorable.
export function engineModeSwitch(view, { timeZone } = {}) {
  const mode = view.engineMode?.mode || 'custom';
  const savedAt = view.engineMode?.savedAt || null;
  const segments = ENGINE_MODES.map(value => `<button type="submit" name="mode" value="${value}" class="segment${value === mode ? ' active' : ''}" aria-pressed="${value === mode}" data-engine-mode="${value}">${htmlEscape(ENGINE_MODE_LABELS[value])}</button>`).join('');
  const saved = savedAt ? ` · Saved Assignments From ${htmlEscape(formatLocalDateTime(savedAt, timeZone))}` : '';
  const note = mode === 'chatgpt-only'
    ? `Every task runs on ChatGPT through Codex; no fallback chain names a Claude model.${savedAt ? ' Custom restores the assignments saved at the switch.' : ''}`
    : savedAt ? 'Custom: the Task Assignments below were edited after switching. Click Custom to restore the saved assignments.' : 'Custom: each task uses the engine and model set in Task Assignments.';
  return `<form method="post" action="/settings/engine-mode" class="engine-mode" id="engine-mode" data-mode="${mode}"><span class="engine-mode-label">Engine Mode</span><div class="segmented" role="group" aria-label="Engine Mode">${segments}</div><span class="muted engine-mode-note">${htmlEscape(note)}${savedAt ? `<span class="nowrap">${saved}</span>` : ''}</span></form>`;
}

export function subscriptionsAndModels(view, { timeZone, connectionRow, refresh, checked = '' }) {
  return `${engineModeSwitch(view, { timeZone })}<section id="subscriptions"><h2 class="section-title">Subscriptions <span class="section-note">${checked.replace(/<\/?p[^>]*>/g, '')}</span></h2><div class="pair-grid">${view.cards.map(card => subscriptionCard(card, { timeZone, connectionRow, refresh })).join('')}</div></section>
  <section id="models"><h2 class="section-title">Models <form method="post" action="/settings/models/recheck" class="inline"><button class="link-button" type="submit" title="Forget every unavailable and unknown-model mark; the next call tries those models again">Re-check Models</button></form></h2><div class="pair-grid">${view.cards.map(card => modelsTable(card, { timeZone })).join('')}</div></section>`;
}

export const MODEL_SETTINGS_STYLES = `
.tabs{display:flex;gap:var(--space-1);overflow-x:auto;border-bottom:1px solid var(--line);margin:0 0 var(--space-4)}
.tabs a{flex:0 0 auto;padding:var(--space-2) var(--space-3);white-space:nowrap;text-decoration:none;color:var(--ink-2);border-bottom:2px solid transparent;margin-bottom:-1px;font-weight:600}
.tabs a.active{color:var(--accent);border-bottom-color:var(--accent)}
.section-title{font-size:var(--fs-title);margin:var(--space-2) 0 var(--space-2);display:flex;align-items:baseline;gap:var(--space-3);flex-wrap:wrap}
.section-note{font-size:var(--fs-meta);font-weight:400;color:var(--ink-2)}
.pair-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--space-3);align-items:start}
.sub-card,.model-card{margin:0;padding:var(--space-3);--in-r:max(var(--r-xs), calc(var(--r-lg) - var(--space-3)))}
.sub-card{display:grid;grid-template-columns:minmax(0,0.9fr) minmax(0,1.3fr);gap:var(--space-3)}
.sub-details .conn{margin:0;font-size:var(--fs-meta)}
.sub-details .kv{font-size:var(--fs-meta);gap:2px var(--space-3)}
.nowrap{white-space:nowrap}
.sub-head{display:flex;justify-content:space-between;align-items:center}
.sub-head h3,.model-card h3{margin:0}
.plan-name{margin:2px 0 0;font-size:var(--fs-title);font-weight:700;line-height:1.2}
.plan-name .badge{vertical-align:middle;font-size:var(--fs-meta)}
.plan-meta{margin:0 0 var(--space-1);font-size:var(--fs-meta);color:var(--ink-2)}
.plan-change{margin:0 0 var(--space-1);font-weight:600;color:var(--warn-ink)}
.sub-kv{margin-top:var(--space-1)}
.sub-usage{margin:0;padding-left:0;list-style:none}
.small-input{width:7em;min-height:28px;padding:3px 7px}
.alias{color:var(--ink-3);font-size:var(--fs-meta);font-weight:400}
.models-table td,.models-table th,.assignments td,.assignments th{font-size:var(--fs-body);vertical-align:top;padding:4px 6px}
.models-table th{font-size:var(--fs-meta)}
.models-table .mono,.assignments .mono{white-space:nowrap}
.models-table .mono{font-size:var(--fs-meta)}
.models-table th{letter-spacing:.02em}
.row-action{text-align:right}
.link-button{background:none;border:0;padding:0;color:var(--accent);font:inherit;font-size:var(--fs-meta);cursor:pointer;text-decoration:underline;text-underline-offset:2px}
.new-version{display:inline-block;font-size:var(--fs-meta);font-weight:600;color:var(--warn-ink)}
.stage{display:inline-block;font-size:var(--fs-meta);border:1px solid var(--line-2);border-radius:var(--in-r, var(--r-xs));padding:0 6px;margin:1px 0;color:var(--ink-2)}
.models-table td:last-child{min-width:7.5em}
.stage.primary{border-color:var(--accent);color:var(--accent)}
.badge-muted{background:var(--line);color:var(--ink-2)}
.all-models summary{cursor:pointer;font-size:var(--fs-meta);color:var(--accent);margin-top:var(--space-1)}
.assignments-card{margin-top:var(--space-3);padding:var(--space-3);--in-r:max(var(--r-xs), calc(var(--r-lg) - var(--space-3)))}
.assignments-card h2{margin:0 0 var(--space-2)}
.assignments select.control-input{min-height:30px;padding:3px 26px 3px 8px;font-size:var(--fs-body)}
.chain-edit{display:flex;flex-wrap:wrap;align-items:center;gap:4px}
.chain-tags{display:contents;list-style:none;margin:0;padding:0}
.tag{display:inline-flex;align-items:center;gap:4px;font-size:var(--fs-meta);background:var(--accent-soft);border-radius:var(--r-pill);padding:2px 10px}
.tag.head{background:var(--line)}
.tag.off{background:var(--line);color:var(--ink-3)}
.tag.off .mono{text-decoration:line-through}
.tag-x{border:0;background:none;color:var(--ink-2);cursor:pointer;font-size:var(--fs-body);line-height:1;padding:0 2px}
.chain-edit .arrow{color:var(--ink-3)}
.chain-add{width:6.5em;min-height:26px !important;font-size:var(--fs-meta) !important}
.check.small{font-size:var(--fs-meta);font-weight:400}
.engine-mode{display:flex;align-items:center;flex-wrap:wrap;gap:var(--space-2) var(--space-3);margin:0 0 var(--space-3)}
.engine-mode-label{font-weight:600}
.segmented{display:inline-flex;padding:2px;gap:2px;background:var(--line);border-radius:var(--r-sm);--in-r:max(var(--r-xs), calc(var(--r-sm) - 2px))}
.segment{min-height:calc(var(--control-height) - 4px);padding:0 var(--space-3);border:0;background:none;color:var(--ink-2);font:inherit;font-weight:600;border-radius:var(--in-r);cursor:pointer}
.segment.active{background:var(--surface);color:var(--accent);box-shadow:0 1px 2px rgba(0,0,0,.12)}
.engine-mode-note{font-size:var(--fs-meta)}
.stage-off{opacity:.65}
@media (max-width:1000px){.pair-grid{grid-template-columns:1fr}}
@media (max-width:640px){
  .sub-card{grid-template-columns:1fr}
  /* Task Assignments: one stacked block per stage instead of a table wider than the phone. */
  table.assignments,table.assignments tbody{display:block}
  table.assignments tr:first-child{display:none}
  table.assignments tr{display:grid;grid-template-columns:1fr 1fr;gap:var(--space-2);padding:var(--space-3) 0;border-bottom:1px solid var(--line)}
  table.assignments td{display:block;border:0;padding:0;min-width:0}
  table.assignments td:first-child,table.assignments td:last-child{grid-column:1/-1}
  table.assignments select.control-input{width:100%;max-width:100%}
}
`;

export const MODEL_SETTINGS_SCRIPT = `
(function(){
  document.querySelectorAll('.chain-edit').forEach(function(box){
    var stage = box.getAttribute('data-stage');
    var list = box.querySelector('.chain-tags');
    box.addEventListener('click', function(event){
      var x = event.target.closest('.tag-x');
      if (x) x.closest('.tag').remove();
    });
    var add = box.querySelector('.chain-add');
    if (add) add.addEventListener('change', function(){
      var id = add.value;
      add.value = '';
      if (!id || list.querySelector('[data-id="' + id + '"]')) return;
      var li = document.createElement('li');
      li.className = 'tag';
      li.setAttribute('data-id', id);
      li.innerHTML = '<span class="mono"></span><input type="hidden" name="fallback_' + stage + '"><button type="button" class="tag-x">×</button>';
      li.querySelector('.mono').textContent = id;
      li.querySelector('input').value = id;
      li.querySelector('.tag-x').setAttribute('aria-label', 'Remove ' + id);
      list.appendChild(li);
    });
  });
  document.querySelectorAll('tr[data-stage]').forEach(function(row){
    var engine = row.querySelector('.engine-select');
    var model = row.querySelector('.model-select');
    var effort = row.querySelector('.effort-select');
    if (!engine || !model) return;
    var sync = function(){
      var provider = engine.value === 'codex' ? 'openai' : 'anthropic';
      var current = model.options[model.selectedIndex];
      model.querySelectorAll('option').forEach(function(option){ option.hidden = option.getAttribute('data-provider') !== provider; });
      if (!current || current.getAttribute('data-provider') !== provider) {
        var first = model.querySelector('option[data-provider="' + provider + '"]');
        if (first) first.selected = true;
      }
      if (effort) {
        var chosen = model.options[model.selectedIndex];
        var efforts = (chosen && chosen.getAttribute('data-efforts') || '').split(' ').filter(Boolean);
        var keep = effort.value;
        effort.innerHTML = '<option value="">CLI default</option>' + efforts.map(function(value){ return '<option value="' + value + '">' + value + '</option>'; }).join('');
        effort.value = efforts.indexOf(keep) >= 0 ? keep : '';
        effort.disabled = provider !== 'openai';
      }
    };
    engine.addEventListener('change', sync);
    model.addEventListener('change', sync);
    sync();
  });
  document.querySelectorAll('form[data-test-model]').forEach(function(form){
    form.addEventListener('submit', function(event){
      var model = form.getAttribute('data-test-model');
      if (!window.confirm('Send one short test prompt ("Reply with OK") to ' + model + '? It uses a little of your subscription.')) event.preventDefault();
    });
  });
})();
`;
