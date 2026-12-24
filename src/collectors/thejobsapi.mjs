import { canonicalUrl, cleanText, isoDate, normalizeLocation } from '../utils.mjs';
import { THE_JOBS_API_SOURCE } from './catalog.mjs';
import { roleTypeFromText } from './hn-hiring.mjs';
import { readSearchKey } from './search-discovery.mjs';

function posting(item) {
  if (item?.status !== 'active' || !Array.isArray(item.locations)) return null;
  if (typeof item.title !== 'string' || typeof item.organization !== 'string') return null;
  const title = cleanText(item.title);
  const company = cleanText(item.organization);
  const roleType = roleTypeFromText(title);
  const places = item.locations.filter(place => place?.country === 'US');
  const url = [item.url, item.apply_url].filter(link => typeof link === 'string')
    .map(canonicalUrl).find(link => /^https?:\/\//i.test(link));
  if (!company || !roleType || !places.length || !url) return null;
  const labels = places.map(place => place.label).filter(label => typeof label === 'string' && label);
  const location = normalizeLocation(labels.join(' / ') || 'United States');
  const postedAt = typeof item.posted_at === 'string' ? isoDate(item.posted_at) : null;
  return {
    source: THE_JOBS_API_SOURCE, sourceKind: 'public_json_feed',
    title, company, roleType, url, finalUrl: url,
    location: item.remote ? `Remote · ${location}` : location,
    postedAt, freshnessBasis: 'thejobsapi_posted_at',
    postedAtPrecision: postedAt && !postedAt.endsWith('T00:00:00.000Z') ? 'datetime' : 'date',
    description: cleanText(item.description_text || '').slice(0, 50000),
    enrichment: 'source_api',
  };
}

export async function collectTheJobsApi({ config, userAgent, fetchImpl = fetch, readKey = readSearchKey }) {
  const { mode, country = 'US' } = config.sources.theJobsApi;
  if (country !== 'US') throw new Error('Only US jobs are supported');
  const sample = mode === 'sample';
  if (!sample && mode !== 'account') throw new Error('Choose sample or account mode');
  const url = new URL(sample ? 'https://api.thejobsapi.com/v1/demo/jobs' : 'https://api.thejobsapi.com/v1/jobs');
  const headers = { 'user-agent': userAgent, accept: 'application/json' };
  if (!sample) {
    const { apiKey, reason } = await readKey(config, 'thejobsapi');
    if (!apiKey) throw new Error(reason);
    headers.authorization = `Bearer ${apiKey}`;
    url.searchParams.set('country', 'US');
    url.searchParams.set('title', 'intern OR internship OR "new grad" OR "new graduate" OR junior OR "entry level"');
    url.searchParams.set('description', 'text');
    url.searchParams.set('window', '24h');
  }

  // The sample has no Boolean search. Apply the same early-career rules locally in both modes.
  let remaining = sample ? 500 : 50;
  const jobs = new Map();
  const cursors = new Set();
  for (let page = 0; page < (sample ? 5 : 2) && remaining > 0; page++) {
    const limit = Math.min(remaining, sample ? 100 : 25);
    url.searchParams.set('limit', limit);
    const response = await fetchImpl(url.href, {
      headers, redirect: 'error', signal: AbortSignal.timeout(15000),
    }).catch(() => { throw new Error('Search timed out or could not connect'); });
    if (response.status === 429) {
      const body = await response.json().catch(() => null);
      throw new Error(body?.quota_exceeded ? 'Search allowance exhausted (HTTP 429)' : 'Search rate limited (HTTP 429)');
    }
    if (!response.ok) throw new Error(`Search returned HTTP ${response.status}`);
    const data = await response.json().catch(() => null);
    if (!Array.isArray(data?.jobs) || data.jobs.length > limit) throw new Error('Invalid jobs response');
    if (sample && page === 0 && Number.isInteger(data.sample?.size)) {
      remaining = Math.min(remaining, Math.max(0, data.sample.size));
    }
    for (const item of data.jobs.slice(0, remaining)) {
      let job;
      try { job = posting(item); } catch { continue; }
      if (job && !jobs.has(job.url)) jobs.set(job.url, job);
    }
    remaining -= data.jobs.length;
    const cursor = data.next_cursor;
    if (!cursor) break;
    if (typeof cursor !== 'string' || cursors.has(cursor)) throw new Error('Invalid search cursor');
    cursors.add(cursor);
    url.searchParams.set('cursor', cursor);
  }
  return [...jobs.values()];
}
