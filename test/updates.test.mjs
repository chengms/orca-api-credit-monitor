import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { createUpdateCheck, newestRelease, readReleases, RELEASES_API, UPDATE_INTERVAL_MS } from '../lib/updates.mjs';
import { releasesTransport, costsTransport } from '../lib/proxy.mjs';

const published_at = '2026-12-10T00:00:00Z';
const entry = (tag, extra) => ({ tag_name: tag, draft: false, prerelease: tag.includes('-preview'), published_at, ...extra });

test('announces only higher published versions and orders versions numerically', () => {
  assert.deepEqual(newestRelease([
    entry('v0.1.9-preview'), entry('v9.9.9', { draft: true }), entry('v0.1.10-preview.2'),
    entry('v10.0.0', { published_at: null }), entry('v0.1.10-preview.1'),
    entry('v20.0.0/../../example'), entry('v0.1.10-preview', { prerelease: false })
  ], '0.1.3'), { tag: 'v0.1.10-preview.2', preview: true });
  assert.deepEqual(newestRelease([entry('v0.1.4-preview'), entry('v0.1.4')], '0.1.3'),
    { tag: 'v0.1.4', preview: false });
  assert.equal(newestRelease([entry('v0.1.3-preview'), entry('v0.1.3')], '0.1.3'), null);
  assert.throws(() => newestRelease({ data: [] }, '0.1.3'));
});

test('queries the exact public API without credentials and rejects redirects or oversized responses', async () => {
  const args = { current: '0.1.3', now: Date.parse(published_at), signal: new AbortController().signal };
  const found = await readReleases({ ...args, fetchImpl: async (url, options) => {
    assert.equal(url, RELEASES_API + '?per_page=20');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers.Authorization, undefined);
    assert.equal(options.headers['OpenAI-Organization'], undefined);
    return Response.json([entry('v0.1.4')]);
  } });
  assert.equal(found.tag, 'v0.1.4');
  await assert.rejects(readReleases({ ...args, fetchImpl: async () => new Response(null, {
    status: 301, headers: { location: 'https://example.invalid/' } }) }), /http/);
  await assert.rejects(readReleases({ ...args, fetchImpl: async () => new Response(' '.repeat(600_000)) }), /response/);
  await assert.rejects(readReleases({ ...args, fetchImpl: async () => new Response(null, {
    status: 429, headers: { 'retry-after': '3600' } }) }), { message: 'rate_limited', wait: 3600_000 });
});

test('releases transport strips sensitive headers and ordinary costs transport refuses GitHub', async () => {
  let called = 0;
  const deps = { createAgent: () => ({ destroy() {} }), httpsRequest: (url, opts) => {
    called++;
    assert.equal(url.href, RELEASES_API + '?per_page=20');
    assert.equal(opts.servername, 'api.github.com');
    assert.equal(opts.rejectUnauthorized, true);
    assert.deepEqual(Object.keys(opts.headers).sort(), ['Accept', 'User-Agent']);
    const req = new EventEmitter();
    req.end = () => req.emit('response', Object.assign(Readable.from([Buffer.from('[]')]), { statusCode: 200, headers: {} }));
    return req;
  } };
  const transport = releasesTransport({}, deps);
  const options = { method: 'GET', redirect: 'manual', headers: { Authorization: 'forbidden', 'OpenAI-Organization': 'forbidden' } };
  const res = await transport.fetchImpl(RELEASES_API + '?per_page=20', options);
  assert.equal(await new Response(res.body).text(), '[]');
  await assert.rejects(transport.fetchImpl('https://example.invalid/', options));
  await assert.rejects(costsTransport({}, deps).fetchImpl(RELEASES_API, options));
  assert.equal(called, 1);
});

test('coalesces requests, retains earlier findings on error and honors independent backoff', async () => {
  let timestamp = Date.parse(published_at), calls = 0;
  const updates = createUpdateCheck({ current: '0.1.3', now: () => timestamp, onChange() {},
    fetchLatest: async () => {
      if (++calls === 2) throw Object.assign(new Error('rate_limited'), { wait: 3600_000 });
      return { tag: 'v0.1.4', preview: false };
    } });
  const first = updates.check();
  assert.equal(first, updates.check(true));
  await first;
  assert.equal(updates.current().latest.tag, 'v0.1.4');
  const earlier = updates.current().checkedAt;
  await updates.check();
  assert.equal(calls, 1);
  timestamp += UPDATE_INTERVAL_MS;
  await updates.check();
  assert.equal(updates.current().error, 'rate_limited');
  assert.equal(updates.current().checkedAt, earlier);
  assert.equal(updates.current().latest.tag, 'v0.1.4');
  await updates.check(true);
  assert.equal(calls, 2);
  timestamp += 3600_000;
  await updates.check(true);
  assert.equal(updates.current().error, null);
  updates.stop();
  await updates.check(true);
  assert.equal(calls, 3);
});
