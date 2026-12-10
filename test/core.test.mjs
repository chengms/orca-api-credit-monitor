import assert from 'node:assert/strict';
import test from 'node:test';
import { COSTS_URL, CostsError, validateConfig, cycleIdentity, readCosts, estimateBalance, retryDelayMs, shouldNotify } from '../lib/core.mjs';

const start = '2026-12-07T08:00:00+08:00';
const end = '2027-01-07T08:00:00+08:00';
const isoz = '2026-12-10T00:00:00.000Z';
const now = Date.parse(isoz);
const config = { grantUsd: '100', cycleStart: start, cycleEnd: end, organization: 'org-test' };
const adminKey = 'dummy-admin-key-for-tests';
const bucket = (day, amounts) => ({
  object: 'bucket',
  start_time: Date.parse('2026-12-' + String(day).padStart(2, '0') + 'T00:00:00Z') / 1000,
  end_time: Date.parse('2026-12-' + String(day + 1).padStart(2, '0') + 'T00:00:00Z') / 1000,
  results: amounts.map(value => ({ object: 'organization.costs.result', amount: { value, currency: 'usd' } })),
});
const result = (data, next_page = null) => ({ object: 'page', data, has_more: next_page !== null, next_page });
const json = payload => new Response(JSON.stringify(payload), { status: 200 });
const args = { config, now, adminKey };
const costs = costsUsd => ({ costsUsd, fetchedAt: isoz });

test('validates explicit date offsets and preserves canonical cycle/organization identity', () => {
  const valid = validateConfig({ ...config, grantUsd: 100.010, unused: 'ignored' });
  assert.deepEqual(valid, { grantUsd: '100.01', cycleStart: '2026-12-07T00:00:00.000Z',
    cycleEnd: '2027-01-07T00:00:00.000Z', organization: 'org-test' });
  assert.equal(cycleIdentity(valid), cycleIdentity({ ...config, grantUsd: '500' }));
  assert.notEqual(cycleIdentity(valid), cycleIdentity({ ...config, organization: 'org-other' }));
});
test('rejects missing offsets, impossible dates, negative/zero grants, invalid orgs and misdated calibration', () => {
  for (const patch of [{ cycleStart: '2026-12-07T08:00' }, { cycleStart: '2026-02-30T00:00:00Z' },
    { cycleStart: '2026-12-07T24:00:00Z' }, { cycleEnd: start }, { cycleEnd: '2028-01-07T00:00:00Z' },
    { organization: 'org-a\r\nheader: injected' }, { grantUsd: -1 }, { grantUsd: 0 },
    { grantUsd: Infinity }, { calibration: { balanceUsd: 101, costsUsd: 0, at: start } },
    { calibration: { balanceUsd: 10, costsUsd: 0, at: end } }]) {
    assert.throws(() => validateConfig({ ...config, ...patch }), { code: 'config' });
  }
});
test('makes only fixed HTTPS GET, filters period precisely and pages without float drift', async () => {
  let calls = 0;
  const ret = await readCosts({ ...args, fetchImpl: async (link, init) => {
    const target = new URL(link);
    assert.equal(target.origin + target.pathname, COSTS_URL);
    assert.equal(target.searchParams.get('start_time'), String(Date.parse(start) / 1000));
    assert.equal(target.searchParams.get('end_time'), String(now / 1000));
    assert.equal(target.searchParams.get('bucket_width'), '1d');
    assert.equal(target.searchParams.get('limit'), '31');
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers.Authorization, 'Bearer ' + adminKey);
    assert.equal(init.headers['OpenAI-Organization'], 'org-test');
    assert.equal(init.body, undefined);
    calls++;
    if (calls === 1) {
      assert.equal(target.searchParams.has('page'), false);
      return json(result([bucket(7, [0.1, 0.2, 1e-8])], 'token?opaque=https://other.example/'));
    }
    assert.equal(target.searchParams.get('page'), 'token?opaque=https://other.example/');
    assert.equal(target.searchParams.size, 5);
    return json(result([bucket(8, [-0.01])]));
  }});
  assert.equal(calls, 2);
  assert.deepEqual(ret, { costsUsd: '0.29000001', fetchedAt: isoz });
});
test('does not request costs for a future/expired cycle or missing key', async () => {
  const fetchImpl = async () => assert.fail('must not fetch');
  for (const at of [Date.parse(start) - 1, Date.parse(start), Date.parse(end), Date.parse(end) + 1000]) {
    await assert.rejects(readCosts({ ...args, now: at, fetchImpl }), { code: 'period' });
  }
  await assert.rejects(readCosts({ ...args, adminKey: '', fetchImpl }), { code: 'key' });
});
test('never follows redirects or emits a secret returned in an error body, header or thrown error', async () => {
  const cases = [
    [async () => new Response(adminKey, { status: 302, headers: { Location: 'https://example.test' } }), 'redirect'],
    [async () => new Response(adminKey, { status: 401 }), 'unauthorized'],
    [async () => new Response(adminKey, { status: 403 }), 'unauthorized'],
    [async () => { throw new Error(adminKey); }, 'network'],
    [async () => new Response(adminKey, { status: 200 }), 'response']
  ];
  for (const [fetchImpl, code] of cases) {
    await assert.rejects(readCosts({ ...args, fetchImpl }), e => {
      assert.ok(e instanceof CostsError);
      assert.equal(e.code, code);
      assert.ok(!JSON.stringify(e).includes(adminKey));
      assert.ok(!e.stack.includes(adminKey));
      assert.equal(e.cause, undefined);
      return true;
    });
  }
});
test('honors Retry-After in seconds and HTTP dates and caps exponential retries', async () => {
  for (const [status, header, expected, code] of [[429, '7200', 7_200_000, 'rate_limited'],
    [503, new Date(now + 360_000).toUTCString(), 360_000, 'unavailable']]) {
    await assert.rejects(readCosts({ ...args, fetchImpl: async () => new Response('', { status,
      headers: { 'Retry-After': header } }) }), e => {
      assert.equal(e.code, code);
      assert.equal(e.retryAfterMs, expected);
      assert.equal(retryDelayMs(1, e.retryAfterMs), expected);
      return true;
    });
  }
  assert.equal(retryDelayMs(1), 300_000);
  assert.equal(retryDelayMs(2), 600_000);
  assert.equal(retryDelayMs(10), 3_600_000);
});
test('enforces overall timeout and aborts even if fetch never settles', async () => {
  let signal;
  await assert.rejects(readCosts({ ...args, timeoutMs: 15, fetchImpl: (_url, init) => {
    signal = init.signal;
    return new Promise(() => {});
  }}), { code: 'timeout' });
  assert.ok(signal.aborted);
});
test('rejects incomplete, duplicate, malformed and unsupported currency totals', async () => {
  const duplicate = bucket(7, [1]);
  const eur = bucket(7, [1]);
  eur.results[0].amount.currency = 'EUR';
  for (const [first, next] of [[{}, {}], [result([duplicate], 'repeating'), result([bucket(8, [0])], 'repeating')],
    [result([duplicate], 'next'), result([duplicate])], [result([eur]), {}],
    [{ ...result([]), has_more: true }, {}], [result([{ results: [] }]), {}],
    [result([bucket(6, [1])]), {}], [result([bucket(10, [1])]), {}],
    [result([duplicate, { ...duplicate, start_time: duplicate.start_time + 1 }]), {}]]) {
    let page = 0;
    await assert.rejects(readCosts({ ...args, fetchImpl: async () => json(page++ === 0 ? first : next) }),
      { code: 'response' });
  }
  await assert.rejects(readCosts({ ...args, fetchImpl: async () => new Response('x', { status: 200,
    headers: { 'Content-Length': '2097153' } }) }), { code: 'response' });
});
test('rejects oversized actual body and caps pagination', async () => {
  await assert.rejects(readCosts({ ...args, fetchImpl: async () => new Response(' '.repeat(2_097_153)) }), { code: 'response' });
  let pages = 0;
  await assert.rejects(readCosts({ ...args, fetchImpl: async () => json(result([], String(++pages))) }), { code: 'response' });
  assert.equal(pages, 20);
});
test('empty successful API result is estimated zero use; missing or invalid costs are unknown', async () => {
  const data = await readCosts({ ...args, fetchImpl: async () => json(result([])) });
  const estimated = estimateBalance(config, data, now);
  assert.equal(estimated.source, 'estimated');
  assert.equal(estimated.remainingUsd, '100');
  assert.equal(estimated.consumedUsd, '0');
  assert.equal(estimated.lastUpdated, isoz);
  for (const invalid of [null, {}, { costsUsd: 'broken', fetchedAt: isoz },
    { costsUsd: '90', fetchedAt: '2026-12-06T00:00:00Z' }]) {
    const value = estimateBalance(config, invalid, now);
    assert.equal(value.remainingUsd, null);
    assert.equal(value.tier, 'unknown');
  }
});
test('calibration shows a dated manual snapshot without baseline, then applies only cost delta when available', () => {
  const at = '2026-12-09T00:00:00.000Z';
  const manual = { ...config, calibration: { at, balanceUsd: '40', costsUsd: null } };
  const m = estimateBalance(manual, costs(90.01), now);
  assert.equal(m.source, 'manual-snapshot');
  assert.equal(m.remainingUsd, '40');
  assert.equal(m.lastUpdated, at);
  const cal = { ...manual, calibration: { ...manual.calibration, costsUsd: 50.01 } };
  const c = estimateBalance(cal, costs(59.99), now);
  assert.equal(c.source, 'calibrated-estimate');
  assert.equal(c.remainingUsd, '30.02');
  assert.equal(c.consumedUsd, '69.98');
  assert.equal(c.costsUsd, '59.99');
  assert.equal(c.lastUpdated, isoz);
  assert.equal(estimateBalance(cal, { costsUsd: '90', fetchedAt: at }, now).source, 'manual-snapshot');
  assert.equal(estimateBalance(cal, costs(49.01), now).remainingUsd, '41');
  assert.equal(estimateBalance(cal, costs(950), now).remainingUsd, '0');
});
test('handles negative costs and out-of-range data without inventing a grant', () => {
  assert.equal(estimateBalance(config, costs('-5'), now).remainingUsd, '100');
  assert.equal(estimateBalance(config, costs('125.75'), now).remainingUsd, '0');
  const exp = estimateBalance(config, costs(50), Date.parse(end));
  assert.equal(exp.status, 'expired');
  assert.equal(exp.source, 'unknown');
  assert.equal(exp.remainingUsd, null);
  assert.equal(exp.cycleEnd, '2027-01-07T00:00:00.000Z');
  assert.equal(estimateBalance(config, costs(50), Date.parse(start) - 1).status, 'upcoming');
  assert.equal(estimateBalance(null, null, now).status, 'unconfigured');
});
test('alerts strictly below 20% and 5%, and only for entry/escalation', () => {
  const tiers = [estimateBalance(config, costs('80'), now), estimateBalance(config, costs('80.000000001'), now),
    estimateBalance(config, costs('95'), now), estimateBalance(config, costs('95.000000001'), now)];
  assert.deepEqual(tiers.map(x => x.tier), ['normal', 'warning', 'warning', 'critical']);
  assert.deepEqual(tiers.map(x => x.percentRemaining), [20, 19.9999, 5, 4.9999]);
  assert.equal(shouldNotify('normal', 'warning'), true);
  assert.equal(shouldNotify('warning', 'warning'), false);
  assert.equal(shouldNotify('warning', 'critical'), true);
  assert.equal(shouldNotify('critical', 'warning'), false);
  assert.equal(shouldNotify('critical', 'unknown'), false);
});
