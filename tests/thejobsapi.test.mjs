import assert from 'node:assert/strict';
import test from 'node:test';
import { builtinSources } from '../src/collectors/catalog.mjs';
import { collectTheJobsApi } from '../src/collectors/thejobsapi.mjs';
import { collectEnabledSources } from '../src/index.mjs';

const config = mode => ({ sources: {
  githubLists: { enabled: false }, hackerNewsHiring: { enabled: false }, remoteOk: { enabled: false },
  theJobsApi: { enabled: true, mode },
} });
const job = {
  status: 'active', title: 'Software Intern', organization: 'Acme', url: 'https://example.org/1',
  locations: [{ country: 'US', label: 'Austin, TX' }], posted_at: '2026-10-01T13:00:00Z',
  description_text: 'Work on <b>software.</b>',
};

test('off by default, opt-in failures become collector warnings', async () => {
  const settings = config('account');
  delete settings.sources.theJobsApi;
  assert.ok(!builtinSources(settings).some(source => source.id === 'theJobsApi'));
  assert.ok(builtinSources(config('sample')).some(source => source.id === 'theJobsApi' && source.enabled));
  const warnings = [];
  const readSearchKey = async () => ({ apiKey: null, reason: 'missing account key' });
  await collectEnabledSources(settings, new Date(), { warnings, readSearchKey });
  assert.equal(warnings.length, 0);
  await collectEnabledSources(config('account'), new Date(), { warnings, readSearchKey });
  assert.match(JSON.stringify(warnings), /missing account key/);
});

test('sample needs no key, respects the sample size and follows even an empty page', async () => {
  const requests = [];
  const results = await collectTheJobsApi({
    config: config('sample'), readKey: () => assert.fail('sample read a key'),
    fetchImpl: async (url, init) => {
      requests.push([url, init.headers.authorization]);
      return Response.json(requests.length === 1
        ? { jobs: [], sample: { size: 2 }, next_cursor: 'a+b' }
        : { jobs: [job, { ...job, url: job.url + '?utm_source=test' }], next_cursor: 'more' });
    },
  });
  assert.deepEqual(requests, [
    ['https://api.thejobsapi.com/v1/demo/jobs?limit=100', undefined],
    ['https://api.thejobsapi.com/v1/demo/jobs?limit=2&cursor=a%2Bb', undefined],
  ]);
  assert.equal(results.length, 1);
  assert.equal(results[0].roleType, 'internship');
  assert.equal(results[0].description, 'Work on software.');
  assert.equal(results[0].postedAt, '2026-10-01T13:00:00.000Z');
});

test('account limits requests and rejects unsafe, foreign and unrelated postings', async () => {
  let calls = 0;
  const jobs = await collectTheJobsApi({
    config: config('account'), readKey: async (_, name) => ({ apiKey: name + '-test' }),
    fetchImpl: async (url, init) => {
      const request = new URL(url);
      assert.equal(request.pathname, '/v1/jobs');
      assert.equal(request.searchParams.get('country'), 'US');
      assert.equal(request.searchParams.get('limit'), '25');
      assert.equal(init.headers.authorization, 'Bearer thejobsapi-test');
      assert.equal(init.redirect, 'error');
      assert.ok(!url.includes('thejobsapi-test'));
      return Response.json({ next_cursor: String(++calls), jobs: [
        null, { ...job, title: 'Senior Developer' }, { ...job, locations: [{ country: 'GB' }] },
        { ...job, url: 'javascript:void(0)' }, { ...job, status: 'expired' },
        { ...job, title: 'Junior Developer', url: null, apply_url: job.url },
      ] });
    },
  });
  assert.equal(calls, 2);
  assert.deepEqual(jobs.map(item => item.title), ['Junior Developer']);
});

test('invalid settings, HTTP errors and timeouts never fall back or echo private data', async () => {
  for (const value of [{ mode: 'other' }, { mode: 'account', country: 'CA' }]) {
    await assert.rejects(collectTheJobsApi({ config: { sources: { theJobsApi: value } } }), /US jobs|Choose/);
  }
  for (const status of [401, 402, 403, 502, 503, 504, null]) {
    let calls = 0;
    await assert.rejects(collectTheJobsApi({
      config: config('account'), readKey: async () => ({ apiKey: 'private-test' }),
      fetchImpl: async () => {
        calls++;
        if (!status) throw new Error('private-test');
        return new Response('private-test', { status });
      },
    }), { message: status ? 'Search returned HTTP ' + status : 'Search timed out or could not connect' });
    assert.equal(calls, 1);
  }
});

test('neither kind of 429 is retried', async () => {
  for (const quota_exceeded of [true, false]) {
    let calls = 0;
    await assert.rejects(collectTheJobsApi({
      config: config('sample'),
      fetchImpl: async () => {
        calls++;
        return Response.json({ quota_exceeded }, { status: 429, headers: { 'retry-after': '30' } });
      },
    }), quota_exceeded ? /allowance/ : /rate limited/);
    assert.equal(calls, 1);
  }
});
