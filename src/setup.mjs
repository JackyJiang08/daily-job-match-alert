// npm run setup: a first-run wizard (2026-11-19; materials, schedule and engines 2026-12-01). It asks for the
// owner's name, email and phone, school, graduation, home state and time zone, the roles to look for, the role
// types, one to four resume tracks, the title words those tracks suggest, a folder of sample letters, checks the
// claude and codex CLIs, and the nightly run time; then writes config.json (from config.example.json, with
// schedule { hour, minute } and the engine setup the signed-in CLIs allow) and the cover-letter material through
// the hub's own store (profile, playbook, samples). It never overwrites a file: when config.json exists it
// prints one line and stops, unless --force-new names a --config path that does not exist yet; private/ files
// that exist are left as they are. On macOS it offers to install the nightly and hub LaunchAgents, and it ends
// with a checklist that uses the hub's readiness check.
//
//   npm run setup
//   npm run setup -- --force-new --config other.json
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { US_STATES } from './candidate-profile.mjs';
import { DEFAULT_TARGET_ROLE_FAMILIES } from './role-families.mjs';
import { ENTRY_PROGRAM_TERMS } from './prefilter.mjs';
import { resolveFrom } from './utils.mjs';
import { createLetterStore, MAX_SAMPLES, SAMPLE_EXTENSIONS } from './cover-letter/store.mjs';
import { switchEngineMode } from './engines/engine-mode.mjs';
import { lightestModelId, normalizeCatalog } from './engines/catalog.mjs';
import { installCommand, scheduleClock, timeZoneMatches, timeZoneNote } from './schedule.mjs';
import { uncoveredDirections } from './collectors/coverage.mjs';

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EXISTS_MESSAGE = 'config.json already exists, nothing changed';
export const MAX_TRACKS = 4;

// Title words that put a posting in each role family (the prefilter's title families).
export const FAMILY_TITLE_WORDS = {
  data: ['data', 'analytics', 'analyst', 'scientist', 'business intelligence', 'BI', 'insights', 'statistic', 'quantitative', 'quant', 'decision', 'actuarial'],
  'AI/ML': ['machine learning', 'ML', 'AI', 'research', 'applied scientist'],
  software: ['software engineer', 'developer', 'data engineer', 'forward deployed engineer', 'solutions engineer'],
  'product management': ['product manager', 'associate product manager', 'APM', 'product analyst', 'program manager'],
  'consulting/strategy': ['consultant', 'consulting', 'strategy', 'strategist', 'business analyst'],
};

export const ROLE_TYPE_CHOICES = [
  { label: 'Internship', roleTypes: ['internship'] },
  { label: 'New Grad', roleTypes: ['new_grad', 'entry_level'] },
  { label: 'Both', roleTypes: ['internship', 'new_grad', 'entry_level'] },
];

function parseArgs(argv) {
  const args = { forceNew: false, config: 'config.json' };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--force-new') args.forceNew = true;
    else if (argv[index] === '--config') args.config = argv[index + 1] || args.config, index += 1;
  }
  return args;
}

async function exists(file, io) {
  return io.stat(file).then(() => true, () => false);
}

export function trackIdOf(name, taken = []) {
  const base = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/^(\d)/, 't$1').slice(0, 24) || 'track';
  let id = base;
  for (let n = 2; taken.includes(id); n += 1) id = `${base}-${n}`;
  return id;
}

export function monthAfter(graduationDate) {
  const [year, month] = String(graduationDate).split('-').map(Number);
  const next = new Date(Date.UTC(month === 12 ? year + 1 : year, month % 12, 1));
  return next.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function validTimeZone(zone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

// "1, 3, sports analytics" → families [data, software] and keywords [sports analytics].
export function parseRoleAnswer(answer, families = DEFAULT_TARGET_ROLE_FAMILIES) {
  const picked = [];
  const keywords = [];
  for (const part of String(answer || '').split(',').map(item => item.trim()).filter(Boolean)) {
    const number = /^\d+$/.test(part) ? Number(part) : null;
    if (number && families[number - 1]) {
      if (!picked.includes(families[number - 1])) picked.push(families[number - 1]);
    } else if (!keywords.some(item => item.toLowerCase() === part.toLowerCase())) {
      keywords.push(part);
    }
  }
  return { families: picked, keywords };
}

function familiesOf(answers) {
  return answers.families.length ? answers.families : answers.keywords.length ? [] : [...DEFAULT_TARGET_ROLE_FAMILIES];
}

// The prefilter's title words for the chosen families and typed keywords.
export function titleWordsFor(families, keywords) {
  return [...new Set([...families.flatMap(family => FAMILY_TITLE_WORDS[family] || []), ...keywords, ...ENTRY_PROGRAM_TERMS])];
}

const TRACK_FILLER = /\b(resumes?|cv|tracks?|roles?|jobs?|positions?|internships?|interns?|new grad|entry level|full[- ]time)\b/gi;
const TITLE_NOUNS = 'Analyst|Engineer|Scientist|Manager|Associate|Assistant|Specialist|Coordinator|Consultant|Developer|Researcher|Designer|Strategist|Marketer|Accountant|Planner|Writer|Editor';

// Title words a track suggests that the role choices do not already cover: the track's name ("Marketing" →
// "marketing"), then job titles in its resume text ("Marketing Analyst", the field of "Finance Intern"). A
// suggestion is covered when a title word already appears in it as a whole word, since that word lets such
// postings through already. At most eight.
export function suggestTitleWords(tracks, existingWords = [], resumeTexts = {}) {
  const covered = text => existingWords.some(word => new RegExp(`\\b${String(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text));
  const out = [];
  const add = phrase => {
    const value = String(phrase || '').replace(TRACK_FILLER, ' ').replace(/[^A-Za-z0-9&/+ -]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!value || value.length < 2 || out.includes(value) || covered(value)) return;
    out.push(value);
  };
  for (const track of tracks) add(track.label);
  const titlePattern = new RegExp(`\\b((?:[A-Z][A-Za-z&]+ ){0,2}(?:${TITLE_NOUNS}))\\b|\\b([A-Z][A-Za-z&]+(?: [A-Z][A-Za-z&]+)?) Intern(?:ship)?\\b`, 'g');
  for (const track of tracks) {
    for (const match of String(resumeTexts[track.id] || '').matchAll(titlePattern)) add(match[1] || match[2]);
  }
  return out.slice(0, 8);
}

// The engine setup the signed-in CLIs allow (config mutated):
//   Codex only   Engine Mode "ChatGPT Only" (src/engines/engine-mode.mjs), so Custom later restores the example
//   Claude only  Prescreen on the registry's lightest Claude model; both letter stages on Claude Opus 5.5 with
//                no Codex fallback
//   both, none   the example's setup (Claude scores; letters and the prescreen run on Codex)
export const CLAUDE_LETTER_MODEL = 'claude-opus-5-5';
export function applySignedInEngines(config, connections, now = new Date()) {
  const claude = connections?.claude?.connected === true;
  const codex = connections?.codex?.connected === true;
  if (codex && !claude) {
    switchEngineMode(config, 'chatgpt-only', now);
    return 'chatgpt-only';
  }
  if (claude && !codex) {
    const catalog = normalizeCatalog(config);
    config.models = config.models || {};
    config.models.assignments = {
      ...(config.models.assignments || {}),
      letterDraft: { engine: 'claude', model: CLAUDE_LETTER_MODEL, effort: null, fallback: [] },
      letterEditor: { engine: 'claude', model: CLAUDE_LETTER_MODEL, effort: null, fallback: [] },
      prescreen: { engine: 'claude', model: lightestModelId('anthropic', catalog), effort: null, fallback: [] },
    };
    return 'claude-only';
  }
  return claude ? 'both' : 'none';
}

// The words a sales choice removes from prefilterExcludeTitleTerms; every other choice keeps the list.
export const SALES_EXCLUDE_TERMS = ['sales', 'account manager'];
const choosesSales = words => words.some(word => /\bsales\b/i.test(word));

// What the wizard prints when the chosen roles fall outside the built-in lists.
export function coverageNote(uncovered) {
  return `The built-in sources mostly cover tech, data, product and consulting roles; they carry few or no ${uncovered.join(', ')} postings. `
    + 'To widen the search, turn on Search Discovery (sources.searchDiscovery.enabled: true in config.json) and put a Brave or Tavily key in private/search.json. '
    + 'Your searchDiscovery.queries already include these roles; nothing is searched until you turn it on.';
}

// The config a new owner starts from: config.example.json with the answers in place.
export function buildConfig(example, answers) {
  const config = structuredClone(example);
  const year = Number(answers.graduationDate.slice(0, 4));
  const families = familiesOf(answers);
  const titleWords = titleWordsFor(families, answers.keywords);
  config.timeZone = answers.timeZone;
  config.preferences = {
    ...config.preferences,
    roleTypes: answers.roleTypes,
    graduationDate: answers.graduationDate,
    cohortYear: year,
    homeState: answers.homeState,
    plannedProgram: '',
    titleFamilies: titleWords,
    targetRoleFamilies: [...families, ...answers.keywords],
    prefilterExcludeOverrides: (config.preferences?.prefilterExcludeOverrides || []).map(item => (/^\d{4}$/.test(item) ? String(year) : item)),
  };
  if (choosesSales([...families, ...answers.keywords])) {
    config.preferences.prefilterExcludeTitleTerms = (config.preferences.prefilterExcludeTitleTerms || []).filter(term => !SALES_EXCLUDE_TERMS.includes(String(term).toLowerCase()));
  }
  config.resumes = {
    ...config.resumes,
    autoRefresh: answers.tracks.some(track => track.pdf),
    tracks: answers.tracks.map(track => ({ id: track.id, label: track.label, ...(track.pdf ? { pdf: track.pdf } : {}), enabled: true })),
  };
  config.coverLetter = {
    ...config.coverLetter,
    availability: { fullTimeFrom: monthAfter(answers.graduationDate), springTerm: false, mentionMasters: { internship: false, newGrad: false } },
    rulesVersion: 'v2',
    businessRoleTrack: null,
    sampleTracks: answers.tracks.map(track => track.id),
  };
  if (answers.engine) config.semanticMatching = { ...config.semanticMatching, engine: answers.engine };
  if (answers.runTime) config.schedule = { hour: answers.runTime.hour, minute: answers.runTime.minute };
  config.outreach = { ...config.outreach, ...(answers.school ? { profile: { schools: [answers.school] } } : {}) };
  // The SimplifyJobs lists follow the role types (config.json switches them on, so the wizard writes the
  // choice); the GitHub lists follow them by themselves. Roles no built-in list covers lead the search queries.
  const wantsNewGrad = answers.roleTypes.includes('new_grad') || answers.roleTypes.includes('entry_level');
  config.sources = {
    ...config.sources,
    simplifyInternships: { ...config.sources?.simplifyInternships, enabled: answers.roleTypes.includes('internship') },
    simplifyNewGrad: { ...config.sources?.simplifyNewGrad, enabled: wantsNewGrad },
  };
  const uncovered = uncoveredDirections([...families, ...answers.keywords], config);
  const queryWords = [...new Set([...uncovered, ...answers.keywords, ...families.flatMap(family => (FAMILY_TITLE_WORDS[family] || []).slice(0, 2))])].filter(word => !/^[A-Z]{2,4}$/.test(word)).slice(0, 9);
  const level = answers.roleTypes.includes('internship') && !wantsNewGrad ? 'intern' : 'new grad';
  config.sources.searchDiscovery = { ...config.sources?.searchDiscovery, queries: queryWords.map(word => `${level} ${word} ${year}`) };
  // The example's plan block names one owner's scheduled change; a new owner's plans are detected.
  config.plans = { plansNote: config.plans?.plansNote, claude: {}, chatgpt: { manual: '' } };
  return config;
}

// Questions are read from `input` one line at a time (a terminal or, in tests, a stream of answers).
function lineReader(input, output) {
  const rl = readline.createInterface({ input, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  let closed = false;
  return {
    async ask(question, { fallback = '' } = {}) {
      output.write(question);
      if (closed) throw new SetupAborted();
      const { value, done } = await lines.next();
      if (done) { closed = true; throw new SetupAborted(); }
      output.write(input.isTTY ? '' : '\n');
      return String(value).trim() || fallback;
    },
    close: () => rl.close(),
  };
}

export class SetupAborted extends Error {
  constructor() { super('Setup stopped before every question was answered; nothing was written'); }
}

async function askValid(reader, question, check, problem, options = {}) {
  for (;;) {
    const answer = await reader.ask(question, options);
    const value = check(answer);
    if (value !== undefined) return value;
    reader.output.write(`  ${problem}\n`);
  }
}

// Writes a file only when nothing is there ('wx'); returns whether it was written.
async function writeNew(file, content, io) {
  await io.mkdir(path.dirname(file), { recursive: true });
  try {
    await io.writeFile(file, content, { flag: 'wx' });
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
}

async function isDirectory(directory, io) {
  return io.stat(directory).then(info => info.isDirectory(), () => false);
}

// Up to MAX_SAMPLES files with a sample extension, by name, from one folder (not its subfolders).
export async function sampleFilesIn(directory, io = fs) {
  const names = (await io.readdir(directory)).filter(name => !name.startsWith('.') && SAMPLE_EXTENSIONS.includes(name.toLowerCase().split('.').pop()));
  return names.sort((a, b) => a.localeCompare(b)).slice(0, MAX_SAMPLES).map(name => path.join(directory, name));
}

const yes = answer => !/^n(o)?$/i.test(String(answer || '').trim());

// options: describeConnections() for the CLI check; extractText(pdfPath) for PDF samples and the resume titles
// (pdftotext from the command line); runInstall(script, args) runs a scripts/ installer and is only passed by
// the command line on macOS (tests pass a stand-in, so nothing is installed); platform; now.
export async function runSetup({ argv = [], root = PROJECT, input = process.stdin, output = process.stdout, io = fs, describeConnections = null, defaultTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, machineTimeZone = defaultTimeZone, extractText = null, runInstall = null, platform = process.platform, now = () => new Date() } = {}) {
  const args = parseArgs(argv);
  const target = path.resolve(root, args.config);
  const hasConfig = await exists(path.join(root, 'config.json'), io);
  if ((hasConfig && !args.forceNew) || await exists(target, io)) {
    output.write(`${hasConfig && !args.forceNew ? EXISTS_MESSAGE : `${path.relative(root, target) || target} already exists, nothing changed`}\n`);
    return { written: [], skipped: [], stopped: true };
  }
  const reader = lineReader(input, output);
  reader.output = output;
  const red = text => (output.isTTY ? `\x1b[31m${text}\x1b[0m` : text);
  try {
    output.write('Daily Job Match Alert setup. Press Enter to keep a [default].\n\n');
    const name = await askValid(reader, 'Your full name: ', answer => answer || undefined, 'A name is needed for the letters.');
    const email = await askValid(reader, 'Email (for the letter header): ', answer => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(answer) ? answer : undefined), 'Write an email address such as name@example.com.');
    const phone = await reader.ask('Phone (Enter to skip): ');
    const school = await reader.ask('School (Enter to skip): ');
    const graduationDate = await askValid(reader, 'Graduation month (YYYY-MM, e.g. 2027-05): ', answer => (/^\d{4}-(0[1-9]|1[0-2])$/.test(answer) ? answer : undefined), 'Write it as YYYY-MM.');
    const homeState = await askValid(reader, 'Home state (two letters, e.g. CA; Enter to skip): ', answer => {
      if (!answer) return '';
      const code = answer.toUpperCase();
      return US_STATES[code] ? code : Object.keys(US_STATES).find(key => US_STATES[key].toLowerCase() === answer.toLowerCase());
    }, 'Use a US state code such as CA or NY.');
    const timeZone = await askValid(reader, `Time zone [${defaultTimeZone}]: `, answer => (validTimeZone(answer) ? answer : undefined), 'Use an IANA name such as America/New_York.', { fallback: defaultTimeZone });
    if (machineTimeZone && !timeZoneMatches(timeZone, machineTimeZone)) output.write(`  ${timeZoneNote(machineTimeZone, timeZone)}\n`);
    output.write(`\nRoles to look for:\n${DEFAULT_TARGET_ROLE_FAMILIES.map((family, index) => `  ${index + 1}) ${family}`).join('\n')}\n`);
    const roles = await askValid(reader, 'Pick numbers, or type job title words, separated by commas [1,2,3,4,5]: ', answer => {
      const parsed = parseRoleAnswer(answer);
      return parsed.families.length || parsed.keywords.length ? parsed : undefined;
    }, 'Pick at least one number or type a title word.', { fallback: '1,2,3,4,5' });
    output.write(`\nRole types: ${ROLE_TYPE_CHOICES.map((choice, index) => `${index + 1}) ${choice.label}`).join('  ')}\n`);
    const roleTypes = await askValid(reader, 'Choose 1, 2 or 3 [3]: ', answer => ROLE_TYPE_CHOICES[Number(answer) - 1]?.roleTypes, 'Choose 1, 2 or 3.', { fallback: '3' });
    const count = await askValid(reader, `\nHow many resume tracks (1-${MAX_TRACKS}) [1]: `, answer => (/^[1-4]$/.test(answer) ? Number(answer) : undefined), `Choose 1 to ${MAX_TRACKS}.`, { fallback: '1' });
    const tracks = [];
    for (let index = 1; index <= count; index += 1) {
      const label = await askValid(reader, `Track ${index} name (e.g. Data Analyst): `, answer => answer || undefined, 'A track needs a name.');
      const pdf = await reader.ask(`Track ${index} resume PDF path (Enter to upload later in the hub): `);
      if (pdf && !await exists(resolveFrom(root, pdf), io)) output.write('  That file was not found; the path is kept, and the hub can take an upload instead.\n');
      tracks.push({ id: trackIdOf(label, tracks.map(track => track.id)), label, pdf });
    }

    // Tracks and title words are separate settings; the wizard lines them up once.
    const resumeTexts = {};
    if (extractText) {
      for (const track of tracks) {
        const file = track.pdf ? resolveFrom(root, track.pdf) : null;
        if (file && await exists(file, io)) resumeTexts[track.id] = await extractText(file).catch(() => '');
      }
    }
    const suggested = suggestTitleWords(tracks, titleWordsFor(familiesOf(roles), roles.keywords), resumeTexts);
    output.write('\nTracks are the resumes each posting is scored against. Title words decide which postings are collected at all.\n');
    let extraWords = [];
    if (suggested.length) {
      output.write(`Suggested title words from your tracks: ${suggested.join(', ')}\n`);
      const answer = await reader.ask('Press Enter to add them, type your own list separated by commas, or type none: ');
      extraWords = !answer ? suggested : /^none$/i.test(answer) ? [] : answer.split(',').map(item => item.trim()).filter(Boolean);
    } else {
      output.write('Your role choices already cover the titles your tracks suggest.\n');
    }
    const keywords = [...roles.keywords];
    for (const word of extraWords) if (!keywords.some(item => item.toLowerCase() === word.toLowerCase())) keywords.push(word);
    const uncovered = uncoveredDirections([...familiesOf({ families: roles.families, keywords }), ...keywords], {
      preferences: { roleTypes },
      sources: { simplifyInternships: { enabled: roleTypes.includes('internship') }, simplifyNewGrad: { enabled: roleTypes.some(type => type !== 'internship') } },
    });
    if (uncovered.length) output.write(`\n${coverageNote(uncovered)}\n`);
    if (choosesSales([...roles.families, ...keywords])) output.write('Sales titles stay in: "sales" and "account manager" are left out of prefilterExcludeTitleTerms.\n');

    const samplesFolder = await askValid(reader, '\nFolder with sample cover letters (.pdf, .docx, .md, .txt; Enter to skip): ', answer => answer, 'That folder was not found.', { fallback: '' });
    let sampleDirectory = samplesFolder ? resolveFrom(root, samplesFolder) : null;
    if (sampleDirectory && !await isDirectory(sampleDirectory, io)) {
      output.write('  That folder was not found; upload samples later under Settings → Cover Letters.\n');
      sampleDirectory = null;
    }

    output.write('\nScoring engines (your Claude or ChatGPT subscription, through its CLI):\n');
    const connections = describeConnections ? await describeConnections().catch(() => null) : null;
    const line = (title, entry) => (entry?.connected ? `  ✓ ${title}: signed in` : entry?.installed ? `  ✗ ${title}: not signed in. Run: ${entry.hint}` : `  ✗ ${title}: not installed. Run: ${entry?.hint || 'see docs/troubleshooting.md'}`);
    output.write(`${line('Claude Code', connections?.claude)}\n${line('Codex', connections?.codex)}\n`);
    const runTime = await askValid(reader, '\nNightly run time (HH:MM, 24-hour) [18:00]: ', answer => {
      const match = /^(\d{1,2}):(\d{2})$/.exec(answer);
      return match && Number(match[1]) < 24 && Number(match[2]) < 60 ? { hour: Number(match[1]), minute: Number(match[2]) } : undefined;
    }, 'Write it as HH:MM, such as 18:00.', { fallback: '18:00' });
    // The installers read <project>/config.json, so they are offered only for that file on macOS.
    const real = async directory => fs.realpath(directory).catch(() => directory);
    const ownConfig = path.join(await real(path.dirname(target)), path.basename(target)) === path.join(await real(PROJECT), 'config.json');
    const canInstall = platform === 'darwin' && typeof runInstall === 'function' && ownConfig;
    const installNightly = canInstall ? yes(await reader.ask('\nInstall the nightly schedule now? [Y/n] ')) : false;
    const installHub = canInstall ? yes(await reader.ask('Keep the hub running in the background? [Y/n] ')) : false;

    const example = JSON.parse(await io.readFile(path.join(PROJECT, 'config.example.json'), 'utf8'));
    const config = buildConfig(example, { name, school, graduationDate, homeState, timeZone, families: roles.families, keywords, roleTypes, tracks, runTime });
    const engineSetup = applySignedInEngines(config, connections, now());
    const base = path.dirname(target);
    const written = [];
    const skipped = [];
    const relative = file => path.relative(root, file) || file;
    (await writeNew(target, `${JSON.stringify(config, null, 2)}\n`, io) ? written : skipped).push(relative(target));

    // Cover-letter material through the hub's store, so profile.json records the playbook and the samples
    // exactly as an upload in Settings would. An existing profile.json (or playbook) is left alone.
    const material = path.join(base, 'private', 'cover-letter');
    const store = createLetterStore({ root: base, io, now, extractText: extractText ? file => extractText(file, { minimumCharacters: 50 }) : null });
    const samples = { imported: [], failed: [] };
    const profileFile = path.join(material, 'profile.json');
    if (await exists(profileFile, io)) {
      skipped.push(relative(profileFile));
    } else {
      await store.saveProfileFields({ name, signatureName: name, email, phone });
      written.push(relative(profileFile));
      const playbookFile = path.join(material, 'playbook.md');
      if (await exists(playbookFile, io) || await exists(path.join(material, 'playbook.txt'), io)) {
        skipped.push(relative(playbookFile));
      } else {
        await store.savePlaybook({ filename: 'playbook.md', data: await io.readFile(path.join(PROJECT, 'cover-letter', 'playbook.example.md')) });
        written.push(relative(playbookFile));
      }
      if (sampleDirectory) {
        for (const file of await sampleFilesIn(sampleDirectory, io)) {
          try {
            await store.saveSample({ filename: path.basename(file), data: await io.readFile(file) }, { track: null });
            samples.imported.push(path.basename(file));
          } catch (error) {
            samples.failed.push(`${path.basename(file)} (${error.message})`);
          }
        }
      }
    }
    output.write(`\nWrote ${written.join(', ') || 'nothing'}${skipped.length ? `; kept the existing ${skipped.join(', ')}` : ''}.\n`);

    const installed = { nightly: false, hub: false };
    if (installNightly) installed.nightly = await runInstall('install-launchd.sh', [String(runTime.hour), String(runTime.minute)]).then(() => true, error => (output.write(`  The nightly schedule was not installed (${error.message}).\n`), false));
    if (installHub) installed.hub = await runInstall('install-hub-launchd.sh', []).then(() => true, error => (output.write(`  The hub was not installed (${error.message}).\n`), false));

    // The checklist: the letter material by the hub's own readiness check, then samples, engines, resumes.
    const readiness = await store.readiness();
    const checklist = [];
    const item = (ok, text) => checklist.push(ok === true ? `  ✓ ${text}` : ok === false ? red(`  ✗ ${text}`) : `  – ${text}`);
    item(readiness.ready, readiness.ready ? 'Cover letter material: ready (playbook, name, contact)' : `Cover letter material: missing ${readiness.missing.join(', ')}. Add it under Settings → Cover Letters`);
    item(samples.imported.length ? true : null, samples.imported.length ? `Sample letters: ${samples.imported.length} imported (tag their tracks under Settings → Cover Letters)` : 'Sample letters: none yet; upload them later under Settings → Cover Letters');
    if (samples.failed.length) item(false, `Sample letters not imported: ${samples.failed.join('; ')}`);
    const engineText = {
      'chatgpt-only': 'Engines: Codex is signed in; every task runs on ChatGPT (Engine Mode: ChatGPT Only)',
      'claude-only': 'Engines: Claude Code is signed in; scoring, letters and the prescreen run on Claude',
      both: 'Engines: Claude scores; letters and the prescreen run on Codex',
      none: 'Engines: neither CLI is signed in. Sign in to Claude Code (claude auth login --claudeai) or Codex (codex login), then run npm run doctor',
    }[engineSetup];
    item(engineSetup !== 'none', engineText);
    item(tracks.some(track => track.pdf) ? true : null, tracks.some(track => track.pdf) ? 'Resumes: run npm run resume:sync to extract the text' : 'Resumes: upload a PDF per track in the hub under Resumes');
    const clock = scheduleClock(runTime);
    item(installed.nightly ? true : null, installed.nightly ? `Nightly run: installed for ${clock}` : `Nightly run: not scheduled yet; ${installCommand(runTime)} runs it every night at ${clock}`);
    output.write(`\nChecklist:\n${checklist.join('\n')}\n`);

    output.write(`\nNext:\n${tracks.some(track => track.pdf) ? '  npm run resume:sync            extract the resume text\n' : '  npm run hub, then Resumes      upload a PDF per track\n'}`);
    if (!installed.hub) output.write('  npm run hub                    open http://127.0.0.1:4747\n');
    else output.write('  open http://127.0.0.1:4747     the hub is running in the background\n');
    if (!installed.nightly) output.write(`  ${installCommand(runTime)}   run every night at ${clock}\n`);
    if (!installed.hub && platform === 'darwin') output.write('  zsh scripts/install-hub-launchd.sh   keep the hub running in the background\n');
    output.write('  npm run doctor                 check everything is in place\n');
    return { written, skipped, stopped: false, config, runTime, samples, engineSetup, readiness: { ready: readiness.ready, missing: readiness.missing }, installed };
  } catch (error) {
    if (error instanceof SetupAborted) {
      output.write(`\n${error.message}\n`);
      return { written: [], skipped: [], stopped: true };
    }
    throw error;
  } finally {
    reader.close();
  }
}

// The command line: the real CLI check, pdftotext, and on macOS the installers (run with zsh, output shown).
function runInstaller(script, args) {
  return new Promise((resolve, reject) => {
    const child = spawn('zsh', [path.join(PROJECT, 'scripts', script), ...args], { cwd: PROJECT, stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('error', reject);
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`${script} exited with code ${code}`))));
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { describeConnections } = await import('./engines/index.mjs');
  const { extractPdfText } = await import('./resume-sync.mjs');
  await runSetup({ argv: process.argv.slice(2), root: process.cwd(), describeConnections: () => describeConnections({}), extractText: (file, options = {}) => extractPdfText(file, { minimumCharacters: 0, ...options }), runInstall: runInstaller });
}
