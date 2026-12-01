// Which roles and classes the built-in sources reach (2026-12-01). The built-in lists are mostly technical:
// software, data, AI/ML, product, quant, hardware, security and some business and operations. A role outside
// those (marketing, finance, sales) is reached only through Search Discovery. Shared by the setup wizard, which
// explains this and seeds sources.searchDiscovery.queries, and by npm run doctor, which flags an uncovered role
// while Search Discovery is off and a list whose year is not the owner's class.
import { HACKER_NEWS_SOURCE, REMOTEOK_SOURCE, githubLists, simplifyLists } from './catalog.mjs';

// The words that put a role in each domain, matched against a role family or a typed title word.
export const DOMAIN_TERMS = {
  software: /software|developer|engineer|\bswe\b|programm|back[\s-]?end|front[\s-]?end|full[\s-]?stack|devops|\bweb\b|mobile|cloud/i,
  data: /\bdata\b|analytic|analyst|scien|statistic|insight|\bbi\b|business intelligence|actuar|decision/i,
  'AI/ML': /\bai\b|\bml\b|machine learning|artificial intelligence|deep learning|\bnlp\b|\bllm|research|computer vision/i,
  product: /product|\bapm\b|program manager/i,
  quant: /quant|trading|trader/i,
  hardware: /hardware|electrical|embedded|firmware|robot/i,
  security: /security|cyber/i,
  business: /business|operations|consult|strateg/i,
};

// The wizard's role families and the domain each one lands in.
const FAMILY_DOMAINS = { data: 'data', 'AI/ML': 'AI/ML', software: 'software', 'product management': 'product', 'consulting/strategy': 'business' };

// Hacker News and RemoteOK: every level, tech postings, no class year.
const OPEN_FEEDS = [
  { id: 'hackerNewsHiring', name: HACKER_NEWS_SOURCE, roleType: 'any', domains: ['software', 'data', 'AI/ML'], season: null },
  { id: 'remoteOk', name: REMOTEOK_SOURCE, roleType: 'any', domains: ['software', 'data', 'AI/ML'], season: null },
];

// Every built-in source with its coverage, and whether it runs for this config.
export function coverageSources(config = {}) {
  const sources = config?.sources || {};
  return [
    ...simplifyLists(config),
    ...githubLists(config),
    ...OPEN_FEEDS.map(feed => ({ ...feed, enabled: sources[feed.id]?.enabled !== false })),
  ];
}

export function domainsOf(direction) {
  const value = String(direction || '').trim();
  if (FAMILY_DOMAINS[value]) return [FAMILY_DOMAINS[value]];
  return Object.keys(DOMAIN_TERMS).filter(domain => DOMAIN_TERMS[domain].test(value));
}

// The directions (role families or title words) no running built-in source covers.
export function uncoveredDirections(directions, config = {}) {
  const covered = new Set(coverageSources(config).filter(source => source.enabled).flatMap(source => source.domains));
  return [...new Set(directions.map(item => String(item || '').trim()).filter(Boolean))].filter(direction => !domainsOf(direction).some(domain => covered.has(domain)));
}

// A running list whose year is not the owner's class (a rolling list or one without a year never is): a new-grad list for another graduating year, or an
// internship list for a summer after graduation (unless a further program is planned). The fix names the key.
export function seasonMismatches(config = {}) {
  const year = Number(/^(\d{4})-/.exec(String(config?.preferences?.graduationDate || ''))?.[1]);
  if (!year) return [];
  const furtherStudy = Boolean(String(config?.preferences?.plannedProgram || '').trim());
  const out = [];
  for (const source of [...simplifyLists(config), ...githubLists(config)]) {
    if (!source.enabled || !/^\d{4}$/.test(String(source.season || ''))) continue;
    const season = Number(source.season);
    const off = source.roleType === 'new_grad' ? season !== year : season > year && !furtherStudy;
    if (!off) continue;
    const simplify = source.id.startsWith('simplify');
    out.push({
      id: source.id, name: source.name, season, year, roleType: source.roleType,
      fix: simplify ? `point sources.${source.id}.url at the ${year} list, or set sources.${source.id}.enabled to false` : `set sources.githubLists.lists.${source.id}.url to the ${year} list, or its enabled to false`,
    });
  }
  return out;
}
