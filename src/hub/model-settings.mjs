// The data behind Settings → Subscriptions & Models: one card per subscription (connection, plan with its
// source and detection time, a scheduled change, CLI path and version, seven days of tokens per model, the
// latest limit event and its expected reset), a compact table of registry models per provider (the release
// the alias resolves to, availability on the current plan, last use, the stages that use it), and the
// task assignments with their fallback chains. Built from what the hub already keeps: the connection probes,
// state/model-availability.json, state/usage.json, quota events, and config.json. Nothing here calls a model.
import { ENGINE_PROVIDER, PROVIDER_ENGINE, PROVIDER_LABELS, findModel, newerRelease, normalizeCatalog, providerModels } from '../engines/catalog.mjs';
import { STAGE_LABELS, stageAssignments, stageChain } from '../engines/assignments.mjs';
import { WEEKDAY_LABELS, modelKey, modelStatus, weeklyResetOf } from '../engines/model-availability.mjs';
import { describeQuota, planLabel } from '../engines/quota.mjs';
import { planView, displayPlan } from '../engines/plans.mjs';
import { formatLocalDateTime } from '../time-format.mjs';
import { usageWindow } from '../engines/usage.mjs';
import { PAID_CREDIT_WARNING, paidCreditModel } from '../engines/plan-models.mjs';
import { claudeInUse, engineModeOf } from '../engines/engine-mode.mjs';

export const STATUS_LABELS = {
  available: 'Available', not_verified: 'Not Verified', weekly_limit: 'Weekly Limit', not_on_plan: 'Unavailable', unknown_model: 'Unknown Model',
};
// paid_credits is not a recorded state: the Claude table shows it for a model the plan bills to paid usage
// credits (Fable on Pro), whatever the availability record says.
export const STATUS_TONES = { available: 'good', not_verified: 'muted', weekly_limit: 'warn', not_on_plan: 'bad', unknown_model: 'bad', paid_credits: 'warn' };
const BLOCKING = new Set(['not_on_plan', 'unknown_model', 'weekly_limit']);

// "Available", "Unavailable on Pro", "Weekly Limit Until Oct 8, 2026, 9:00 AM" (the CLI's reset time, or
// "(Weekly Reset)" for the owner's), "Weekly Limit Since … · No Reset Time Given" (never an estimated
// date), "Unknown Model", "Not Verified".
export function statusText(status, timeZone, plan = null) {
  if (status.state === 'weekly_limit') {
    if (status.resetsAt) return `Weekly Limit Until ${formatLocalDateTime(status.resetsAt, timeZone)}${status.resetSource === 'weekly_reset' ? ' (Weekly Reset)' : ''}`;
    return `Weekly Limit Since ${formatLocalDateTime(status.at, timeZone)} · No Reset Time Given`;
  }
  if (status.state === 'not_on_plan') return `Unavailable on ${planLabel(status.plan || plan)}`;
  return STATUS_LABELS[status.state] || status.state;
}

// A step the plan bills to paid usage credits (Fable on Pro) is blocked too: runs skip it before any call.
function step(catalog, record, entry, { now, timeZone, plan, weeklyReset = null }) {
  const status = modelStatus(record, entry.model, { now, weeklyReset, timeZone });
  const paid = entry.engine === 'claude' && paidCreditModel(entry.model, plan, catalog);
  return { ...entry, alias: findModel(catalog, entry.model)?.alias || null, status, paid, blocked: paid || BLOCKING.has(status.state), reason: paid ? `Paid Credits on ${planLabel(plan)}` : BLOCKING.has(status.state) ? statusText(status, timeZone, plan) : null };
}

// The latest limit event for an engine: from this hub's own log or the newest run, with the reset time a
// recorded weekly limit adds.
function lastLimitFor(engine, events, record, timeZone) {
  const own = (events || []).filter(event => event && (event.engine === engine || (!event.engine && engine === 'claude')) && event.kind !== 'auth_expired');
  own.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  const event = own[0];
  if (!event) return null;
  const limit = event.model ? record?.limits?.[modelKey(event.model)] : null;
  const resetsAt = event.resetsAt || limit?.resetsAt || null;
  return { at: event.at, text: describeQuota(event, { timeZone }), resetsAt, action: event.action || null, source: event.source || 'nightly run' };
}

export function modelSettingsView({ config = {}, settings = {}, connections = null, record, usage = null, events = [], now = new Date(), timeZone = 'America/Chicago' }) {
  const catalog = normalizeCatalog(config);
  const assignments = stageAssignments(config);
  const weeklyReset = weeklyResetOf(config);
  const claudePlan = planView('claude', { detected: connections?.claude?.plan || null, detectedSource: connections?.claude?.planSource || null, config, now, timeZone });
  const chatgptPlan = planView('chatgpt', { detected: connections?.codex?.plan || null, detectedSource: connections?.codex?.planSource || null, config, now, timeZone });
  const planFor = provider => (provider === 'anthropic' ? claudePlan : chatgptPlan);

  const stages = ['scoring', 'supplemental', 'letterDraft', 'letterEditor', 'prescreen'].map(stage => {
    const assignment = assignments[stage];
    const chain = stageChain(assignment, catalog).map(entry => step(catalog, record, entry, { now, timeZone, plan: planFor(ENGINE_PROVIDER[entry.engine])?.plan, weeklyReset }));
    // The config names a model this plan bills to paid credits: a warning beside the task (config.json is
    // not changed; the run skips the model).
    const paidWarning = !assignment?.linked && chain.some(item => item.paid) ? PAID_CREDIT_WARNING : null;
    return { stage, label: STAGE_LABELS[stage], ...assignment, chain, paidWarning, off: (stage === 'letterEditor' && settings.editorReview === false) || (stage === 'prescreen' && config.prescreen?.enabled === false) };
  });
  const usedBy = id => stages.filter(row => !row.reserved && !row.linked && !row.off && row.chain.some(item => modelKey(item.model) === modelKey(id)))
    .map(row => ({ stage: row.label, primary: modelKey(row.model) === modelKey(id) }));

  const card = provider => {
    const engine = PROVIDER_ENGINE[provider];
    const connection = connections?.[engine] || null;
    const plan = planFor(provider);
    const window = usage?.entries ? usageWindow({ entries: usage.entries.filter(entry => entry.engine === engine) }, usage.options) : null;
    const tokensByModel = window?.total?.calls ? Object.entries(window.byModel).map(([model, totals]) => ({ model, totals })).sort((a, b) => (b.totals.input + b.totals.output) - (a.totals.input + a.totals.output)) : [];
    const models = providerModels(catalog, provider).map(entry => {
      const recorded = modelStatus(record, entry.id, { now, weeklyReset, timeZone });
      // On Pro, Fable reads "Paid Credits on Pro" (warn) instead of its availability: runs never call it.
      const paid = provider === 'anthropic' && paidCreditModel(entry.id, plan.plan, catalog);
      const status = paid ? { ...recorded, state: 'paid_credits' } : recorded;
      const stagesUsing = usedBy(entry.id);
      return {
        ...entry, status, paid, statusText: paid ? `Paid Credits on ${planLabel(plan.plan)}` : statusText(status, timeZone, plan.plan), usedBy: stagesUsing,
        version: status.resolvedId || null, newVersion: newerRelease(entry, status.resolvedId, catalog),
        // Models nobody uses and nothing has called fold under "Show all models".
        folded: !status.lastUsedAt && !stagesUsing.length && recorded.state === 'not_verified',
      };
    });
    return {
      provider, engine, name: PROVIDER_LABELS[provider], connection, plan, checkedAt: connections?.checkedAt || null,
      usage: window?.total?.calls ? { total: window.total, tokensByModel } : null,
      lastLimit: lastLimitFor(engine, events, record, timeZone), models,
      // The owner's weekly reset (Claude only): limits without a CLI reset time are held until it.
      weeklyReset: provider === 'anthropic' ? { value: weeklyReset, label: weeklyReset ? `${WEEKDAY_LABELS[weeklyReset.day]} ${weeklyReset.time}` : null } : null,
    };
  };
  // The models a plan bills to paid usage credits, for the " (Paid Credits on Pro)" suffix in every Model select.
  const paidLabel = claudePlan.plan ? `Paid Credits on ${planLabel(claudePlan.plan)}` : null;
  const paidModels = new Set(catalog.filter(entry => entry.provider === 'anthropic' && paidCreditModel(entry.id, claudePlan.plan, catalog)).map(entry => entry.id));
  const engineMode = { mode: engineModeOf(config), savedAt: config.models?.savedAssignments?.savedAt || null, claudeInUse: claudeInUse(config) };
  return { catalog, cards: [card('anthropic'), card('openai')], stages, assignments, displayPlan, paidModels, paidLabel, engineMode };
}
