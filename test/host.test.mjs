import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import load, { bundledCli, createWorker, deactivate, POLL_MS, SECRET_KEY, STATE_KEY } from '../worker.mjs';
import { CostsError } from '../lib/core.mjs';

const NOW = Date.parse('2026-12-10T08:01:00+08:00');
const settings = { grantUsd: '100', cycleStart: '2026-12-07T08:00:00+08:00',
  cycleEnd: '2027-01-07T08:00:00+08:00', organization: 'org-FIXTURE' };
const testKey = 'sk-admin-SYNTHETIC_fixture';
const names = new Set(['storage.get', 'storage.set', 'secrets.get', 'secrets.protection',
  'secrets.set', 'secrets.delete', 'notifications.show', 'statusBar.update']);
const sleep = () => new Promise(resolve => setImmediate(resolve));
function fixture(opts = {}) {
  const calls = [], posts = []; const handlers = new Map(), commands = new Map();
  const storage = opts.storage ?? new Map(); const secrets = opts.secrets ?? new Map();
  let time = NOW, count = 0, pendingTimer = null, nextCost = opts.initialCost ?? '10';
  const optsCall = opts.call;
  const orca = {
    host: { async call(name, params) {
      assert.ok(names.has(name), 'only expected host calls');
      calls.push([name, name === 'secrets.set' ? { key: params.key } : params]);
      if (optsCall) await optsCall(name, params);
      switch (name) {
        case 'storage.get': return { value: storage.get(params.key) ?? null };
        case 'storage.set': storage.set(params.key, structuredClone(params.value)); return { ok: true };
        case 'secrets.get': return { value: secrets.get(params.key) ?? null };
        case 'secrets.protection': return { status: opts.protection || 'os-keyring' };
        case 'secrets.set': secrets.set(params.key, params.value); return { ok: true };
        case 'secrets.delete': secrets.delete(params.key); return { ok: true };
        case 'statusBar.update': return { ok: true };
        case 'notifications.show': return { delivered: true };
      }
    } },
    panels: { handle: (name, fn) => handlers.set(name, fn), post: (name, view) => posts.push([name, view]) },
    commands: { register: (name, fn) => commands.set(name, fn) }
  };
  const worker = createWorker(orca, { now: () => time, setTimeout(fn, ms) { pendingTimer = [fn, ms]; return 1; },
    clearTimeout() { pendingTimer = null; }, updateFetch: opts.updateFetch, openPanel: opts.openPanel || (async () => true),
    resolveProxy: opts.resolveProxy ?? (async p => p.mode === 'local' ?
      { label: 'manual', url: p.url } : { label: 'direct' }),
    readCosts: async args => {
      count++;
      if (opts.fetch) return opts.fetch(args, count);
      if (nextCost instanceof Error) throw nextCost;
      return { costsUsd: nextCost, fetchedAt: new Date(args.now).toISOString() };
    } });
  const flush = async () => {
    for (let i = 0; i < 5; i++) { await sleep(); if (worker.pending) await worker.pending; }
  };
  return { worker, orca, calls, posts, handlers, commands, secrets, storage, count: () => count,
    setCost: value => { nextCost = value; }, addTime: ms => { time += ms; }, flush,
    fire: () => { assert.ok(pendingTimer); pendingTimer[0](); }, timer: () => pendingTimer?.[1],
    notices: () => calls.filter(([name]) => name === 'notifications.show'),
    status: () => calls.findLast(([name]) => name === 'statusBar.update')?.[1],
    async request(name, input) { const r = await handlers.get('credits.' + name)(input); await flush(); return r; } };
}

test('manifest is a separate least-capability worker, with status bar tied to details', () => {
  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url)));
  assert.equal(manifest.id, 'api-credit-monitor');
  assert.equal(manifest.main, 'worker.mjs');
  assert.equal(manifest.execution, 'trusted-worker');
  assert.equal(manifest.engines.orca, '>=1.4.300');
  assert.equal(manifest.contributes.statusBarItems[0].command, 'apiCredit.details');
  assert.deepEqual(manifest.capabilities.map(x => x.kind).sort(), ['notifications:show', 'secrets:own', 'storage:own']);
  assert.equal(typeof load, 'function');
  assert.equal(typeof deactivate, 'function');
});
test('worker activation leaves balance unknown without config and does not request costs', async t => {
  const f = fixture(); t.after(f.worker.stop);
  await f.worker.start(); await f.flush();
  assert.equal(f.worker.current().balance.status, 'unconfigured');
  assert.equal(f.worker.current().keyPresent, false);
  assert.equal(f.count(), 0);
  assert.equal(f.timer(), POLL_MS);
  assert.match(f.status().text, /未配置/);
  assert.equal((await f.request('refresh')).outcome, 'unconfigured');
  assert.equal((await f.request('setKey', { key: testKey })).ok, true);
  assert.equal((await f.request('refresh')).outcome, 'unconfigured');
  assert.equal(f.count(), 0);
  const r = await f.commands.get('apiCredit.details')();
  assert.equal(r.opened, true);
});
test('system keyring is required and synthetic key never enters renderer state or store', async t => {
  const blocked = fixture({ protection: 'unavailable' });
  t.after(blocked.worker.stop);
  await blocked.worker.start(); await blocked.flush();
  assert.equal((await blocked.request('setKey', { key: testKey })).error, 'keyring');
  assert.equal(blocked.secrets.size, 0);
  const f = fixture(); t.after(f.worker.stop);
  await f.worker.start();
  assert.equal((await f.request('setKey', { key: 'sk-proj-synthetic' })).error, 'key');
  assert.equal((await f.request('setKey', { key: testKey })).ok, true);
  assert.equal(f.secrets.get(SECRET_KEY), testKey);
  await f.request('configure', settings);
  const snapshot = f.worker.current();
  assert.equal(snapshot.balance.remainingUsd, '90');
  assert.equal(snapshot.balance.source, 'estimated');
  assert.equal(snapshot.keyPresent, true);
  assert.equal(f.count(), 1);
  for (const body of [snapshot, f.posts, [...f.storage.values()], f.calls])
    assert.doesNotMatch(JSON.stringify(body), /sk-admin-SYNTHETIC/);
  assert.match(f.status().text, /90/);
  await f.request('deleteKey');
  assert.equal(f.secrets.size, 0);
  assert.equal(f.storage.get(STATE_KEY).cache, null);
  assert.equal(f.worker.current().balance.remainingUsd, null);
});
test('timer updates status and emits each worsening tier only once across restart', async t => {
  const f = fixture({ initialCost: '82' }); t.after(f.worker.stop);
  await f.worker.start(); await f.request('setKey', { key: testKey }); await f.request('configure', settings);
  assert.equal(f.notices().length, 1);
  assert.equal(f.status().tone, 'warning');
  f.addTime(POLL_MS); f.setCost('96'); f.fire(); await f.flush();
  assert.equal(f.notices().length, 2);
  assert.equal(f.status().tone, 'danger');
  f.addTime(POLL_MS); f.fire(); await f.flush();
  assert.equal(f.notices().length, 2);
  f.worker.stop();
  const restarted = fixture({ initialCost: '97', storage: f.storage, secrets: f.secrets }); t.after(restarted.worker.stop);
  restarted.addTime(3 * POLL_MS);
  await restarted.worker.start(); await restarted.flush();
  assert.equal(restarted.worker.current().balance.remainingUsd, '3');
  assert.equal(restarted.notices().length, 0);
});
test('limited refresh keeps stale cache after 429 and honors Retry-After across restart', async t => {
  const f = fixture(); t.after(f.worker.stop);
  await f.worker.start(); await f.request('setKey', { key: testKey }); await f.request('configure', settings);
  f.addTime(POLL_MS); f.setCost(new CostsError('rate_limited', 700_000));
  const failure = await f.request('refresh');
  assert.equal(failure.outcome, 'failed');
  assert.equal(failure.view.error, 'rate_limited');
  assert.equal(f.count(), 2);
  assert.equal(f.worker.current().stale, true);
  assert.equal(f.worker.current().balance.remainingUsd, '90');
  assert.equal(f.worker.current().nextRetryAt, new Date(NOW + POLL_MS + 700_000).toISOString());
  assert.equal((await f.request('refresh')).outcome, 'backoff'); assert.equal(f.count(), 2);
  const restarted = fixture({ storage: f.storage, secrets: f.secrets }); t.after(restarted.worker.stop);
  restarted.addTime(POLL_MS * 2);
  await restarted.worker.start(); await restarted.flush(); assert.equal(restarted.count(), 0);
  restarted.addTime(700_000); restarted.fire(); await restarted.flush();
  assert.equal(restarted.count(), 1);
  assert.equal(restarted.worker.current().stale, false);
});
test('changing known cycle removes stale estimate; expired cycles do not call costs', async t => {
  const f = fixture(); t.after(f.worker.stop);
  await f.worker.start(); await f.request('setKey', { key: testKey }); await f.request('configure', settings);
  f.addTime(40 * 86_400_000); f.fire(); await f.flush();
  assert.equal(f.worker.current().balance.status, 'expired');
  assert.equal((await f.request('refresh')).outcome, 'expired');
  assert.equal(f.worker.current().balance.remainingUsd, null);
  assert.equal(f.count(), 1);
  const future = { grantUsd: '100', cycleStart: '2027-02-07T08:00:00+08:00', cycleEnd: '2027-03-07T08:00:00+08:00' };
  await f.request('configure', future);
  assert.equal(f.worker.current().balance.status, 'upcoming');
  assert.equal(f.storage.get(STATE_KEY).cache, null);
});
test('demo is visibly synthetic, preserves live config and never calls API or low-balance notification', async t => {
  const f = fixture(); t.after(f.worker.stop); await f.worker.start();
  await f.request('configure', settings);
  await f.request('setMode', { mode: 'demo', demoTier: 'critical' });
  assert.equal(f.status().tone, 'danger');
  assert.match(f.status().text, /演示/);
  assert.equal(f.worker.current().balance.remainingUsd, '1.89');
  assert.equal((await f.request('refresh')).outcome, 'demo');
  f.addTime(POLL_MS); f.fire(); await f.flush();
  assert.equal(f.count(), 0);
  assert.equal(f.notices().length, 0);
  await f.request('setMode', { mode: 'live' });
  assert.equal(f.worker.current().balance.grantUsd, '100');
  assert.equal(f.worker.current().balance.remainingUsd, null);
});
test('manual refresh reports missing key and then success without leaking credentials', async t => {
  const f = fixture(); t.after(f.worker.stop); await f.worker.start();
  await f.request('configure', settings);
  assert.equal((await f.request('refresh')).outcome, 'key');
  assert.equal(f.count(), 0);
  await f.request('setKey', { key: testKey });
  f.setCost('11');
  f.addTime(1_000);
  const response = await f.request('refresh');
  assert.equal(response.outcome, 'updated');
  assert.equal(response.view.balance.costsUsd, '11');
  assert.doesNotMatch(JSON.stringify(response), /SYNTHETIC_fixture/);
});
test('new auto route retries previous transport error after upgrade without resetting 429 backoff', async t => {
  const seed = category => new Map([[STATE_KEY, {
    version: 1, config: settings, error: category, failures: 2, retryAt: NOW + 800_000
  }]]);
  const secrets = new Map([[SECRET_KEY, testKey]]);
  const f = fixture({ storage: seed('network'), secrets,
    resolveProxy: async () => ({ label: 'windows', url: 'http://127.0.0.1:17891' }) });
  t.after(f.worker.stop); await f.worker.start(); await f.flush();
  assert.equal(f.count(), 1);
  assert.equal(f.worker.current().route, 'windows');
  assert.equal(f.worker.current().error, null);
  const limited = fixture({ storage: seed('rate_limited'), secrets });
  t.after(limited.worker.stop); await limited.worker.start(); await limited.flush();
  assert.equal(limited.count(), 0);
  assert.equal((await limited.request('configureProxy', { mode: 'local', url: '127.0.0.1:17891' })).ok, true);
  assert.equal(limited.count(), 0);
  assert.equal((await limited.request('refresh')).outcome, 'backoff');
});
test('details falls back to a fixed local hint if packaged panel launcher is not usable', async t => {
  const f = fixture({ openPanel: async () => false }); t.after(f.worker.stop); await f.worker.start();
  assert.equal((await f.commands.get('apiCredit.details')()).opened, false);
  assert.match(f.notices()[0][1].body, /右侧栏/);
  assert.equal(bundledCli('win32', 'C:\\Program Files\\Orca\\Orca.exe'), 'C:\\Program Files\\Orca\\resources\\bin\\orca.exe');
  assert.equal(bundledCli('darwin', '/Applications/Orca.app/Contents/MacOS/Orca'), '/Applications/Orca.app/Contents/Resources/bin/orca');
  assert.equal(bundledCli('linux', '/opt/orca/orca'), '/opt/orca/resources/bin/orca-ide');
  assert.equal(bundledCli('linux', './orca'), null);
});

test('worker checks releases at startup without a billing key, then on its own cadence', async t => {
  let checks = 0;
  const f = fixture({ updateFetch: async () => { checks++; return { tag: 'v0.1.6', preview: false }; } });
  t.after(f.worker.stop);
  await f.worker.start(); await f.flush();
  assert.equal(checks, 1);
  assert.equal(f.count(), 0);
  assert.equal(f.handlers.get('updates.state')().latest.tag, 'v0.1.6');
  assert.equal(f.calls.filter(([method]) => method === 'storage.set').length, 0);
  assert.ok(f.posts.some(([name, view]) => name === 'updates.changed' && view.latest?.tag === 'v0.1.6'));
  assert.match(f.status().text, /有新版/);
  f.addTime(POLL_MS); f.fire(); await f.flush();
  assert.equal(checks, 1);
  f.addTime(6 * 60 * 60 * 1000); f.fire(); await f.flush();
  assert.equal(checks, 2);
});
