// The catalog of built-in sources: which GitHub lists exist, what each is called, and whether config
// switched it on. Shared by the pipeline (to build collectors) and the hub (to list sources on Status)
// so both agree on names and enabled state.
//
// Every GitHub list below was checked on 2026-09-18 with the GitHub API: the repository exists, its
// default branch README holds a posting table, and it was pushed within the last 30 days.
//
// Coverage (2026-12-01, from each repository's description and README sections): domains are the kinds of
// role a list carries (software, data, AI/ML, product, quant, hardware, security, business), roleType the
// level it lists, and season the graduating class or internship summer its name carries (null for a list
// with no year). Jobright's four lists are 'rolling' (2026-12-01): the repositories keep the year they were
// opened in their names but carry postings from the current day, so their year is no class. A list switches on by itself only when its roleType is one of preferences.roleTypes (a
// new_grad list also serves entry_level); an enabled flag written under sources.githubLists.lists wins.
export const GITHUB_LISTS = [
  { id: 'jobrightDataAnalysisInternship', name: 'Jobright Data Analysis Internships', repo: 'jobright-ai/2026-Data-Analysis-Internship', branch: 'master', format: 'jobright', roleType: 'internship', domains: ['data'], season: 'rolling' },
  { id: 'jobrightDataAnalysisNewGrad', name: 'Jobright Data Analysis New Grad', repo: 'jobright-ai/2026-Data-Analysis-New-Grad', branch: 'master', format: 'jobright', roleType: 'new_grad', domains: ['data'], season: 'rolling' },
  { id: 'jobrightSoftwareEngineerInternship', name: 'Jobright Software Engineer Internships', repo: 'jobright-ai/2026-Software-Engineer-Internship', branch: 'master', format: 'jobright', roleType: 'internship', domains: ['software'], season: 'rolling' },
  { id: 'jobrightSoftwareEngineerNewGrad', name: 'Jobright Software Engineer New Grad', repo: 'jobright-ai/2026-Software-Engineer-New-Grad', branch: 'master', format: 'jobright', roleType: 'new_grad', domains: ['software'], season: 'rolling' },
  { id: 'vanshInternships', name: 'vanshb03 Summer 2027 Internships', repo: 'vanshb03/Summer2027-Internships', branch: 'dev', format: 'vansh', roleType: 'internship', domains: ['software', 'quant', 'product'], season: '2027' },
  { id: 'vanshNewGrad', name: 'vanshb03 New Grad 2027', repo: 'vanshb03/New-Grad-2027', branch: 'dev', format: 'vansh', roleType: 'new_grad', domains: ['software', 'quant', 'product'], season: '2027' },
  { id: 'zapplyInternships', name: 'Zapply Internships 2027', repo: 'zapplyjobs/Internships-2027', branch: 'main', format: 'zapply', roleType: 'internship', domains: ['software', 'data', 'AI/ML', 'hardware', 'product', 'business'], season: '2027' },
  { id: 'zapplyNewGrad', name: 'Zapply New Grad Jobs 2027', repo: 'zapplyjobs/New-Grad-Jobs-2027', branch: 'main', format: 'zapply', roleType: 'new_grad', domains: ['software', 'data', 'AI/ML', 'security', 'hardware', 'business'], season: '2027' },
  { id: 'zapplyMlInternships', name: 'Zapply ML Internships 2027', repo: 'zapplyjobs/awesome-ml-internships-2027', branch: 'main', format: 'zapply', roleType: 'internship', domains: ['AI/ML', 'data'], season: '2027' },
  { id: 'zapplyNewGradDataScience', name: 'Zapply New Grad Data Science 2027', repo: 'zapplyjobs/New-Grad-Data-Science-Jobs-2027', branch: 'main', format: 'zapply', roleType: 'new_grad', domains: ['data', 'AI/ML', 'quant'], season: '2027' },
  { id: 'zshahTechInternships', name: 'zshah101 Tech Internships 2027', repo: 'zshah101/Automated-List-Of-Summer-2027-and-Fall-2026-Tech-Internships', branch: 'main', format: 'zshah', roleType: 'internship', domains: ['software'], season: '2027' },
];

// The two SimplifyJobs lists. Their URLs live in config.json (sources.simplify*), so the season is read from
// the configured URL; they run only when config.json switches them on.
export const SIMPLIFY_LISTS = [
  { id: 'simplifyInternships', name: 'SimplifyJobs Summer Internships', roleType: 'internship', domains: ['software', 'data', 'AI/ML', 'quant', 'product', 'hardware'] },
  { id: 'simplifyNewGrad', name: 'SimplifyJobs New Grad', roleType: 'new_grad', domains: ['software', 'data', 'AI/ML', 'quant', 'product', 'hardware'] },
];

export const HACKER_NEWS_SOURCE = 'Hacker News Who is Hiring';
export const THE_JOBS_API_SOURCE = 'The Jobs API';
export const REMOTEOK_SOURCE = 'RemoteOK';
export const SEARCH_SOURCE_NAME = 'Search discovery';

function rawUrl(list) {
  return `https://raw.githubusercontent.com/${list.repo}/${list.branch}/README.md`;
}

// Whether preferences.roleTypes asks for a list's level: an internship list for "internship", a new-grad list
// for "new_grad" or "entry_level". No roleTypes means every level.
export function wantsRoleType(config, roleType) {
  const wanted = Array.isArray(config?.preferences?.roleTypes) ? config.preferences.roleTypes : [];
  if (!wanted.length) return true;
  return roleType === 'new_grad' ? wanted.includes('new_grad') || wanted.includes('entry_level') : wanted.includes(roleType);
}

// The year a list's name or URL carries ("New-Grad-2027", "Summer2027"), or null.
export function seasonFromUrl(url) {
  return /(?:^|[^0-9])(20\d{2})(?![0-9])/.exec(String(url || ''))?.[1] || null;
}

// Built-in lists merged with config.sources.githubLists.lists[<id>] overrides ({ enabled, url }).
// The whole group can be switched off with config.sources.githubLists.enabled: false. Without an enabled
// flag of its own a list follows preferences.roleTypes (offForRoleType marks one left off that way).
export function githubLists(config) {
  const group = config?.sources?.githubLists;
  const groupEnabled = group?.enabled !== false;
  const overrides = group?.lists && typeof group.lists === 'object' ? group.lists : {};
  return GITHUB_LISTS.map(list => {
    const override = overrides[list.id] && typeof overrides[list.id] === 'object' ? overrides[list.id] : {};
    const own = typeof override.enabled === 'boolean' ? override.enabled : null;
    const offForRoleType = own === null && !wantsRoleType(config, list.roleType);
    return { ...list, url: override.url || rawUrl(list), season: list.season === 'rolling' ? 'rolling' : (override.url && seasonFromUrl(override.url)) || list.season, enabled: groupEnabled && (own ?? !offForRoleType), offForRoleType: groupEnabled && offForRoleType };
  });
}

// The SimplifyJobs lists as config.json sets them: enabled only when switched on, season from the URL.
export function simplifyLists(config) {
  return SIMPLIFY_LISTS.map(list => {
    const settings = config?.sources?.[list.id] || {};
    return { ...list, url: settings.url || '', season: seasonFromUrl(settings.url), enabled: settings.enabled === true };
  });
}

// Every built-in source with its display name and enabled state, in the order the pipeline runs them. A list
// that is off carries offReason: 'role-type' (its level is not in preferences.roleTypes) or 'config'.
export function builtinSources(config) {
  const sources = config?.sources || {};
  return [
    ...simplifyLists(config).map(list => ({ id: list.id, name: list.name, enabled: list.enabled, offReason: list.enabled ? null : 'config' })),
    ...githubLists(config).map(list => ({ id: list.id, name: list.name, enabled: list.enabled, offReason: list.enabled ? null : list.offForRoleType ? 'role-type' : 'config' })),
    { id: 'hackerNewsHiring', name: HACKER_NEWS_SOURCE, enabled: sources.hackerNewsHiring?.enabled !== false },
    { id: 'remoteOk', name: REMOTEOK_SOURCE, enabled: sources.remoteOk?.enabled !== false },
    ...(sources.theJobsApi?.enabled === true ? [{ id: 'theJobsApi', name: THE_JOBS_API_SOURCE, enabled: true }] : []),
    { id: 'searchDiscovery', name: SEARCH_SOURCE_NAME, enabled: sources.searchDiscovery?.enabled === true },
    { id: 'emailFiles', name: 'Email files', enabled: sources.emailFiles?.enabled === true },
    { id: 'himalaya', name: 'Himalaya job-alert mailbox', enabled: sources.himalaya?.enabled === true },
    { id: 'careerOps', name: 'career-ops history', enabled: sources.careerOps?.enabled === true },
  ];
}
