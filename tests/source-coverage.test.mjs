// Source coverage (2026-12-01): every built-in list carries domains, roleType and season; a list without an
// enabled flag of its own runs only for the role types the owner wants; the wizard explains roles the lists do
// not reach and seeds the search queries; a sales choice keeps sales titles; npm run doctor flags a list from
// another class and an uncovered role while Search Discovery is off.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { GITHUB_LISTS, SIMPLIFY_LISTS, githubLists, seasonFromUrl } from '../src/collectors/catalog.mjs';
import { coverageSources, seasonMismatches, uncoveredDirections } from '../src/collectors/coverage.mjs';
import { collectEnabledSources } from '../src/index.mjs';
import { SALES_EXCLUDE_TERMS, buildConfig, runSetup } from '../src/setup.mjs';
import { doctorText, runDoctor, sourceChecks } from '../src/doctor.mjs';
import { prefilterJobs } from '../src/prefilter.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const SIMPLIFY_INTERNSHIPS = 'https://raw.githubusercontent.com/SimplifyJobs/Summer2027-Internships/dev/README.md';
const SIMPLIFY_NEW_GRAD = 'https://raw.githubusercontent.com/SimplifyJobs/New-Grad-Positions/dev/README.md';

// The sources a config collects, with every collector replaced by a recorder (nothing is fetched).
async function collectedSources(config) {
  const calls = [];
  const stub = kind => async args => { calls.push(args?.source || kind); return []; };
  const collectors = Object.fromEntries(['simplify', 'emailFiles', 'himalaya', 'careerOps', 'githubList', 'hackerNewsHiring', 'remoteOk', 'searchDiscovery'].map(kind => [kind, stub(kind)]));
  await collectEnabledSources(config, new Date(0), { collectors, readSearchKey: async () => ({ apiKey: null, reason: 'no key in this test' }) });
  return calls;
}

const ownerShaped = roleTypes => ({
  preferences: { roleTypes },
  sources: { simplifyInternships: { enabled: true, url: SIMPLIFY_INTERNSHIPS }, simplifyNewGrad: { enabled: true, url: SIMPLIFY_NEW_GRAD }, emailFiles: { enabled: false } },
});

test('the catalog: every list names its domains, role type and season', () => {
  for (const list of [...GITHUB_LISTS, ...SIMPLIFY_LISTS]) {
    assert.ok(Array.isArray(list.domains) && list.domains.length, `${list.id} has domains`);
    assert.ok(['internship', 'new_grad'].includes(list.roleType), `${list.id} has a role type`);
  }
  for (const list of GITHUB_LISTS) assert.match(list.season, list.id.startsWith('jobright') ? /^rolling$/ : /^20\d{2}$/, `${list.id} has a season`);
  assert.equal(githubLists({ sources: { githubLists: { lists: { jobrightDataAnalysisNewGrad: { url: 'https://example.com/2027-Data-Analysis-New-Grad/README.md' } } } } }).find(list => list.id === 'jobrightDataAnalysisNewGrad').season, 'rolling', 'a rolling list stays rolling');
  assert.equal(seasonFromUrl(SIMPLIFY_INTERNSHIPS), '2027');
  assert.equal(seasonFromUrl(SIMPLIFY_NEW_GRAD), null, 'a list with no year has no season');
  assert.equal(githubLists({ sources: { githubLists: { lists: { vanshNewGrad: { url: 'https://example.com/New-Grad-2028/README.md' } } } } }).find(list => list.id === 'vanshNewGrad').season, '2028', 'an overridden URL carries its own year');
});

test('all three role types collect exactly the sources they did before the change', async () => {
  assert.deepEqual(await collectedSources(ownerShaped(['internship', 'new_grad', 'entry_level'])), [
    'SimplifyJobs Summer Internships', 'SimplifyJobs New Grad',
    'Jobright Data Analysis Internships', 'Jobright Data Analysis New Grad', 'Jobright Software Engineer Internships', 'Jobright Software Engineer New Grad',
    'vanshb03 Summer 2027 Internships', 'vanshb03 New Grad 2027',
    'Zapply Internships 2027', 'Zapply New Grad Jobs 2027', 'Zapply ML Internships 2027', 'Zapply New Grad Data Science 2027',
    'zshah101 Tech Internships 2027', 'hackerNewsHiring', 'remoteOk',
  ]);
  assert.deepEqual(await collectedSources({ sources: {} }), await collectedSources({ preferences: { roleTypes: [] }, sources: {} }), 'no role types means every list');
});

test('internship only: no new-grad list is collected; an enabled flag in config.json wins', async () => {
  const config = ownerShaped(['internship']);
  config.sources.simplifyNewGrad.enabled = false;
  const names = await collectedSources(config);
  const newGrad = GITHUB_LISTS.filter(list => list.roleType === 'new_grad').map(list => list.name);
  assert.ok(names.includes('Zapply Internships 2027') && names.includes('SimplifyJobs Summer Internships'));
  assert.deepEqual(names.filter(name => newGrad.includes(name) || name === 'SimplifyJobs New Grad'), []);
  const lists = githubLists(config);
  assert.ok(lists.filter(list => list.roleType === 'new_grad').every(list => list.offForRoleType && !list.enabled));

  config.sources.githubLists = { lists: { vanshNewGrad: { enabled: true }, zapplyInternships: { enabled: false } } };
  const tuned = await collectedSources(config);
  assert.ok(tuned.includes('vanshb03 New Grad 2027'), 'enabled: true keeps a list on for any role type');
  assert.ok(!tuned.includes('Zapply Internships 2027'), 'enabled: false keeps a list off');
  assert.ok(!tuned.includes('Zapply New Grad Jobs 2027'));

  const newGradOnly = await collectedSources({ preferences: { roleTypes: ['entry_level'] }, sources: {} });
  assert.ok(newGradOnly.includes('vanshb03 New Grad 2027') && !newGradOnly.includes('vanshb03 Summer 2027 Internships'), 'entry level reads the new-grad lists');
});

function answers(lines) {
  const input = new PassThrough();
  input.end(`${lines.join('\n')}\n`);
  return input;
}

function sink() {
  const output = new PassThrough();
  let text = '';
  output.on('data', chunk => { text += chunk; });
  return { output, text: () => text };
}

test('npm run setup, marketing and finance: the coverage note, and the roles lead the search queries', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'coverage-setup-'));
  try {
    const { output, text } = sink();
    // name, email, phone, school, graduation, state, time zone, roles, role types (internship), one track and
    // its PDF (no suggestion is asked: the track name is a chosen word), the sample folder, the run time.
    const lines = ['Jane Doe', 'jane@example.com', '', '', '2028-05', '', '', 'marketing, finance', '1', '1', 'Marketing', '', '', ''];
    const result = await runSetup({ root, input: answers(lines), output, describeConnections: async () => ({}), defaultTimeZone: 'UTC' });
    assert.equal(result.stopped, false);
    assert.match(text(), /The built-in sources mostly cover tech, data, product and consulting roles; they carry few or no marketing, finance postings\./);
    assert.match(text(), /turn on Search Discovery \(sources\.searchDiscovery\.enabled: true in config\.json\) and put a Brave or Tavily key in private\/search\.json/);
    const config = JSON.parse(await fs.readFile(path.join(root, 'config.json'), 'utf8'));
    assert.deepEqual(config.sources.searchDiscovery.queries.slice(0, 2), ['intern marketing 2028', 'intern finance 2028']);
    assert.equal(config.sources.searchDiscovery.enabled, false, 'the wizard does not switch it on');
    assert.equal(config.sources.simplifyInternships.enabled, true);
    assert.equal(config.sources.simplifyNewGrad.enabled, false, 'internship only leaves the Simplify new-grad list off');
    assert.ok(config.preferences.prefilterExcludeTitleTerms.includes('sales'), 'other roles keep the exclusions');
    assert.ok(Object.values(config.sources.githubLists.lists).every(list => !('enabled' in list)), 'the lists follow the role types');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a covered choice prints no note; sales keeps sales titles in', async () => {
  const example = JSON.parse(await fs.readFile(path.join(ROOT, 'config.example.json'), 'utf8'));
  const base = { name: 'A', school: '', graduationDate: '2027-05', homeState: '', timeZone: 'UTC', families: ['data'], keywords: [], roleTypes: ['internship', 'new_grad', 'entry_level'], tracks: [{ id: 'a', label: 'A', pdf: '' }] };
  const data = buildConfig(example, base);
  assert.deepEqual(data.preferences.prefilterExcludeTitleTerms, example.preferences.prefilterExcludeTitleTerms);
  assert.deepEqual(uncoveredDirections(data.preferences.targetRoleFamilies, data), []);
  const sales = buildConfig(example, { ...base, families: [], keywords: ['sales', 'business development'] });
  for (const term of SALES_EXCLUDE_TERMS) assert.ok(!sales.preferences.prefilterExcludeTitleTerms.includes(term), `${term} is gone`);
  assert.ok(sales.preferences.prefilterExcludeTitleTerms.includes('technician'), 'the rest of the list stays');
  assert.ok(sales.sources.searchDiscovery.queries[0].includes('sales'));
  const job = { title: 'Sales Development Representative', company: 'Example Corp', source: 'Example Board', sourceKind: 'ats', atsKind: 'greenhouse', location: 'Chicago, IL' };
  assert.equal(prefilterJobs([job], sales.preferences).jobs.length, 1, 'a sales title passes for a sales choice');
  assert.equal(prefilterJobs([job], data.preferences).titleExcluded[0]?.rule, 'exclude: sales', 'and is still dropped for a data choice');
});

test('npm run doctor: a list from another class and an uncovered role are flagged with the key to change', async () => {
  const classOf2028 = { preferences: { graduationDate: '2028-05', roleTypes: ['new_grad'] }, sources: {} };
  const off = seasonMismatches(classOf2028);
  assert.ok(off.some(item => item.id === 'vanshNewGrad' && item.season === 2027));
  const [seasons] = sourceChecks(classOf2028);
  assert.equal(seasons.ok, false);
  assert.match(seasons.detail, /vanshb03 New Grad 2027 is the 2027 new-grad list, and you graduate in 2028/);
  assert.match(seasons.fix, /sources\.githubLists\.lists\.vanshNewGrad\.url to the 2028 list, or its enabled to false/);
  const simplify = seasonMismatches({ preferences: { graduationDate: '2026-05', roleTypes: ['internship'] }, sources: { simplifyInternships: { enabled: true, url: SIMPLIFY_INTERNSHIPS } } });
  assert.ok(simplify.some(item => item.id === 'simplifyInternships' && /sources\.simplifyInternships\.url/.test(item.fix)), 'a summer internship after graduation');
  assert.deepEqual(seasonMismatches({ preferences: { graduationDate: '2026-05', plannedProgram: "a master's program", roleTypes: ['internship'] }, sources: { githubLists: { enabled: false } } }), []);
  const fits = sourceChecks({ preferences: { graduationDate: '2027-05', roleTypes: ['internship'] }, sources: {} });
  assert.equal(fits[0].ok, true, 'internship lists for 2026 and 2027 fit the class of 2027');

  const marketing = { preferences: { graduationDate: '2027-05', targetRoleFamilies: ['data', 'marketing'] }, sources: {} };
  const coverage = sourceChecks(marketing).find(item => item.title === 'Role coverage');
  assert.equal(coverage.ok, false);
  assert.match(coverage.detail, /no built-in source covers marketing, and Search Discovery is off/);
  assert.match(coverage.fix, /sources\.searchDiscovery\.enabled to true/);
  marketing.sources.searchDiscovery = { enabled: true };
  assert.equal(sourceChecks(marketing).find(item => item.title === 'Role coverage').ok, true);
  assert.ok(coverageSources({}).some(source => source.id === 'hackerNewsHiring'));

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'coverage-doctor-'));
  try {
    await fs.writeFile(path.join(root, 'config.json'), JSON.stringify({ timeZone: 'UTC', ...classOf2028, preferences: { ...classOf2028.preferences, targetRoleFamilies: ['finance'] }, resumes: { tracks: [{ id: 'a', label: 'A' }] } }));
    const result = await runDoctor({ root, nodeVersion: '22.1.0', run: async () => ({ ok: true, output: 'pdftotext\n' }), homedir: root, machineTimeZone: 'UTC', describeConnections: async () => ({ claude: { installed: true, connected: true } }) });
    const text = doctorText(result);
    assert.match(text, /^✗ List seasons: .*Fix: set sources\.githubLists\.lists\./m);
    assert.match(text, /^✗ Role coverage: no built-in source covers finance, and Search Discovery is off\. Fix: /m);
    assert.equal(result.ok, true, 'both are advice, not failures');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Status: a list off for its role type says Role Type Not Selected; one switched off in config.json says Off in Config', async () => {
  const { builtinSources } = await import('../src/collectors/catalog.mjs');
  const rows = builtinSources({ preferences: { roleTypes: ['internship'] }, sources: { githubLists: { lists: { vanshInternships: { enabled: false } } } } });
  const reason = id => rows.find(row => row.id === id).offReason;
  assert.equal(reason('vanshNewGrad'), 'role-type');
  assert.equal(reason('vanshInternships'), 'config');
  assert.equal(reason('simplifyNewGrad'), 'config');
  assert.equal(reason('zapplyInternships'), null);

  const { prepareReportProject, startReportHub } = await import('./helpers/report-hub.mjs');
  const root = await prepareReportProject();
  const file = path.join(root, 'config.json');
  const config = JSON.parse(await fs.readFile(file, 'utf8'));
  config.preferences = { ...config.preferences, roleTypes: ['internship'] };
  config.sources = { ...config.sources, githubLists: { enabled: true, lists: { vanshInternships: { enabled: false } } } };
  await fs.writeFile(file, JSON.stringify(config));
  const hub = await startReportHub(root);
  try {
    const page = (await hub.request('/status')).text;
    const cell = id => new RegExp(`<tr data-source="${id}"><td>[^<]+</td><td>(.*?)</td>`).exec(page)?.[1];
    assert.equal(cell('vanshNewGrad'), '<span class="badge badge-muted" data-badge="disabled">Disabled</span> <span class="muted" data-off-reason="role-type">· Role Type Not Selected</span>');
    assert.equal(cell('vanshInternships'), '<span class="badge badge-muted" data-badge="disabled">Disabled</span> <span class="muted" data-off-reason="config">· Off in Config</span>');
    assert.equal(cell('zapplyInternships'), '<span class="badge badge-good" data-badge="enabled">Enabled</span>');
    assert.equal(cell('himalaya'), '<span class="badge badge-muted" data-badge="disabled">Disabled</span>', 'other sources keep the plain badge');
  } finally {
    await hub.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('doctor: a rolling list never counts against the class year', () => {
  const config = { preferences: { graduationDate: '2027-05', roleTypes: ['internship', 'new_grad', 'entry_level'] }, sources: {} };
  assert.deepEqual(seasonMismatches(config), [], 'the Jobright lists are rolling; every other list is 2027');
  assert.ok(seasonMismatches({ ...config, preferences: { ...config.preferences, graduationDate: '2028-05' } }).every(item => !item.id.startsWith('jobright')));
});
