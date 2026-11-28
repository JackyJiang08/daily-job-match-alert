// Engine Mode (2026-11-27): one switch at the top of Settings → Subscriptions & Models.
//
//   ChatGPT Only  every task runs on Codex: Scoring on the registry's default ChatGPT model at medium effort,
//                 Cover Letter Draft / Editor and Prescreen keep their model and effort when they already run
//                 on Codex (else the stage's Codex default), and every fallback chain loses its Claude steps.
//   Custom        the assignments from before the switch, restored key by key.
//
// Switching to ChatGPT Only copies the keys it changes into config.models.savedAssignments first; Custom puts
// them back and drops the copy. The mode is never stored: it reads ChatGPT Only while a copy exists and the
// current assignments are exactly what ChatGPT Only makes of it, so any edit in Task Assignments shows Custom
// (and the copy stays, ready to restore).
import { DEFAULT_CATALOG, defaultModelId, findModel, normalizeCatalog } from './catalog.mjs';
import { LETTER_STAGES, STAGES, defaultLetterAssignment, defaultPrescreenAssignment, stageAssignments, stageChain } from './assignments.mjs';

export const ENGINE_MODES = ['chatgpt-only', 'custom'];
export const ENGINE_MODE_LABELS = { 'chatgpt-only': 'ChatGPT Only', custom: 'Custom' };
export const CHATGPT_ONLY_SCORING_EFFORT = 'medium';

// The keys an assignment touches: semanticMatching's engine and models (scoring), and the three stages of
// models.assignments. quotaPolicy is not touched (a Codex scoring stage has no ladder).
const SEMANTIC_KEYS = ['engine', 'model', 'models', 'reasoningEffort'];
const ASSIGNED_STAGES = [...LETTER_STAGES, 'prescreen'];

const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// The copy savedAssignments holds: only the keys that exist, so absence is restored as absence.
export function snapshotAssignments(config = {}, now = new Date()) {
  const semantic = isObject(config.semanticMatching) ? config.semanticMatching : {};
  const saved = { savedAt: now.toISOString(), semanticMatching: {}, assignments: {} };
  for (const key of SEMANTIC_KEYS) if (Object.hasOwn(semantic, key)) saved.semanticMatching[key] = clone(semantic[key]);
  const assignments = isObject(config.models?.assignments) ? config.models.assignments : null;
  saved.hadAssignments = Boolean(assignments);
  for (const stage of ASSIGNED_STAGES) if (assignments && Object.hasOwn(assignments, stage)) saved.assignments[stage] = clone(assignments[stage]);
  saved.hadModels = isObject(config.models);
  return saved;
}

// Puts a snapshot back in place (config is mutated). A key that existed keeps its position in the file.
export function restoreAssignments(config, saved) {
  config.semanticMatching = isObject(config.semanticMatching) ? config.semanticMatching : {};
  const semantic = config.semanticMatching;
  for (const key of SEMANTIC_KEYS) {
    if (Object.hasOwn(saved.semanticMatching || {}, key)) semantic[key] = clone(saved.semanticMatching[key]);
    else delete semantic[key];
  }
  if (isObject(config.models)) {
    if (saved.hadAssignments) {
      config.models.assignments = isObject(config.models.assignments) ? config.models.assignments : {};
      for (const stage of ASSIGNED_STAGES) {
        if (Object.hasOwn(saved.assignments || {}, stage)) config.models.assignments[stage] = clone(saved.assignments[stage]);
        else delete config.models.assignments[stage];
      }
    } else {
      delete config.models.assignments;
    }
  }
  return config;
}

// ChatGPT Only applied to config (mutated): see the header.
export function applyChatGptOnly(config) {
  const catalog = normalizeCatalog(config);
  const current = stageAssignments(config);
  config.semanticMatching = isObject(config.semanticMatching) ? config.semanticMatching : {};
  const semantic = config.semanticMatching;
  semantic.engine = 'codex';
  semantic.models = isObject(semantic.models) ? semantic.models : {};
  semantic.models.codex = defaultModelId('codex', catalog);
  semantic.reasoningEffort = CHATGPT_ONLY_SCORING_EFFORT;
  config.models = isObject(config.models) ? config.models : {};
  config.models.assignments = isObject(config.models.assignments) ? config.models.assignments : {};
  for (const stage of ASSIGNED_STAGES) {
    const now = current[stage];
    const base = now?.engine === 'codex' ? now : stage === 'prescreen' ? defaultPrescreenAssignment(catalog) : defaultLetterAssignment(stage, catalog);
    config.models.assignments[stage] = { engine: 'codex', model: base.model, effort: base.effort || null, fallback: (base.fallback || []).filter(id => findModel(catalog, id)?.provider === 'openai') };
  }
  return config;
}

// Whether any stage names a Claude model, as its own model or anywhere in its fallback chain.
export function claudeInUse(config = {}) {
  const catalog = normalizeCatalog(config);
  const assignments = stageAssignments(config);
  return STAGES.some(stage => stageChain(assignments[stage], catalog).some(step => step.engine === 'claude'));
}

const shape = (config, catalog = DEFAULT_CATALOG) => {
  const assignments = stageAssignments(config);
  return STAGES.map(stage => stageChain(assignments[stage], catalog).map(step => [step.engine, step.model, step.effort || null]));
};

// 'chatgpt-only' while the saved copy exists and nothing was edited since the switch; 'custom' otherwise.
export function engineModeOf(config = {}) {
  const saved = config.models?.savedAssignments;
  if (!isObject(saved)) return 'custom';
  const target = applyChatGptOnly(restoreAssignments(clone(config), saved));
  const catalog = normalizeCatalog(config);
  return JSON.stringify(shape(config, catalog)) === JSON.stringify(shape(target, catalog)) ? 'chatgpt-only' : 'custom';
}

// The switch itself (config mutated). Returns { changed, mode, restored, savedAt }.
//   chatgpt-only: already in it → nothing. Otherwise the current assignments are saved first, unless a copy
//                 exists and nothing in the current ones uses Claude (an edited ChatGPT Only: the copy from
//                 before the first switch is the one worth keeping).
//   custom:       the saved copy is restored and removed; without one nothing changes.
export function switchEngineMode(config, mode, now = new Date()) {
  if (!ENGINE_MODES.includes(mode)) throw new Error(`Unknown engine mode: ${mode}`);
  const saved = isObject(config.models?.savedAssignments) ? config.models.savedAssignments : null;
  if (mode === 'chatgpt-only') {
    if (engineModeOf(config) === 'chatgpt-only') return { changed: false, mode };
    const keep = saved && !claudeInUse(config) ? saved : snapshotAssignments(config, now);
    applyChatGptOnly(config);
    config.models.savedAssignments = keep;
    return { changed: true, mode, savedAt: keep.savedAt };
  }
  if (!saved) return { changed: false, mode, restored: false };
  restoreAssignments(config, saved);
  delete config.models.savedAssignments;
  if (!saved.hadModels && isObject(config.models) && !Object.keys(config.models).length) delete config.models;
  return { changed: true, mode, restored: true, savedAt: saved.savedAt };
}
