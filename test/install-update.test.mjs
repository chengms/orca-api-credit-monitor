import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ASSET_NAME, assetFor, fetchAsset, decodePackage, stagePackage, reviewFingerprint } from '../lib/install-update.mjs';
import { makeInstaller } from '../lib/update-orchestrator.mjs';

const manifest = { id: 'api-credit-monitor', version: '0.1.4', manifestVersion: 2, execution: 'trusted-worker',
  pluginApi: 1, main: 'worker.mjs', engines: { orca: '>=1.4.300' }, contributes: {},
  capabilities: [{ kind: 'storage:own' }, { kind: 'secrets:own' }, { kind: 'notifications:show' }] };
const tag = 'v0.1.5-preview';
const url = 'https://github.com/chengms/orca-api-credit-monitor/releases/download/' + tag + '/' + ASSET_NAME;
const sha = b => createHash('sha256').update(b).digest('hex');
const record = (path, s) => ({ path, data: Buffer.from(s).toString('base64'), sha256: sha(s) });
function fixture(manifestChange = {}, inject = []) {
  const data = { format: 1, version: '0.1.5', files: [
    record('orca-plugin.json', JSON.stringify({ ...manifest, version: '0.1.5', ...manifestChange })),
    ...['worker.mjs', 'lib/core.mjs', 'panel/app.js', 'panel/index.html', 'panel/style.css'].map(p => record(p, 'test')),
    ...inject
  ] };
  const bytes = Buffer.from(JSON.stringify(data));
  const asset = assetFor({ tag_name: tag, assets: [{ name: ASSET_NAME, browser_download_url: url, state: 'uploaded',
    digest: 'sha256:' + sha(bytes), size: bytes.length }] });
  return { bytes, asset };
}
const fp = 'ap1-0123456789abcdef0123456789abcdef';

test('asset selects only the exact known repository, name, version, declared size and SHA', () => {
  const a = fixture().asset;
  assert.equal(a.url, url);
  for (const bad of [null, 'sha256:bad']) assert.equal(assetFor({ tag_name: tag,
    assets: [{ name: ASSET_NAME, browser_download_url: url, state: 'uploaded', size: 20, digest: bad }] }), null);
  assert.equal(assetFor({ tag_name: tag, assets: [{ name: ASSET_NAME, browser_download_url: url.replace('github.com','github.com.evil.test'), state: 'uploaded', size: 20, digest: 'sha256:' + a.sha256 }] }), null);
});
test('asset download follows only approved GitHub CDN and rejects extra bytes or changed SHA', async () => {
  const { bytes, asset } = fixture();
  const cdn = 'https://release-assets.githubusercontent.com/github-production-release-asset/example';
  const fetched = await fetchAsset(asset, async (x, opts) => {
    assert.equal(opts.redirect, 'manual');
    assert.equal(opts.headers, undefined);
    return x === url ? new Response(null, { status: 302, headers: { location: cdn } }) : new Response(bytes);
  });
  assert.deepEqual(fetched, bytes);
  await assert.rejects(fetchAsset(asset, async () => new Response(null, {
    status: 302, headers: { location: 'https://example.invalid/x' } })), /asset_origin/);
  await assert.rejects(fetchAsset(asset, async () => new Response(Buffer.concat([bytes, Buffer.from('x')]))), /asset_size/);
  await assert.rejects(fetchAsset(asset, async () => new Response(Buffer.alloc(bytes.length))), /asset_hash/);
});
test('candidate cannot change manifest capabilities, identity or path boundaries', async t => {
  const { bytes } = fixture();
  const files = decodePackage(bytes, tag, manifest);
  const base = await mkdtemp(join(tmpdir(), 'orca-verify-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = await stagePackage(files, base);
  assert.equal(await readFile(join(root, 'worker.mjs'), 'utf8'), 'test');
  for (const asset of [
    fixture({ publisher: 'different' }), fixture({ capabilities: [...manifest.capabilities, {kind: 'workspace:write'}] }),
    fixture({ extra: 'unreviewed' }), fixture({}, [record('lib/../evil.mjs', 'x')]),
    fixture({}, [record('lib/con.mjs', 'x')]), fixture({}, [record('panel/app.js', 'x')])
  ]) assert.throws(() => decodePackage(asset.bytes, tag, manifest));
});
test('Orca fingerprint approval is explicit, one-time, release and digest bound', async () => {
  const { bytes, asset } = fixture();
  const calls = [], removed = [];
  let selected = { tag, asset };
  const inst = makeInstaller({ latest: () => selected, manifest: () => manifest,
    connect: async () => ({ fetchImpl: async () => new Response(bytes), close() {} }),
    stage: async () => '/isolated/version', cleanup: async dir => { removed.push(dir); },
    run: async (dir, fingerprint) => { calls.push([dir, fingerprint]); return !fingerprint ?
      { ok: false, code: 3, stdout: 'local.api-credit-monitor 0.1.5 needs approval before it can run.\r\nFingerprint: '+fp+'\r\n' } : { ok: true }; }
  });
  assert.equal((await inst.install('untrusted')).result, 'unavailable');
  assert.equal(calls.length, 0);
  let r = await inst.install(tag);
  assert.equal(r.result, 'review');
  assert.deepEqual(calls, [['/isolated/version', null]]);
  assert.equal((await inst.install(tag, 'fake-token')).result, 'expired');
  selected = { tag, asset: { ...asset, sha256: 'a'.repeat(64) } };
  assert.equal((await inst.install(tag, r.token)).result, 'expired');
  assert.equal(calls.length, 1);
  selected = { tag, asset };
  r = await inst.install(tag);
  assert.equal((await inst.install(tag, r.token)).result, 'installed');
  assert.deepEqual(calls.at(-1), ['/isolated/version', fp]);
  assert.equal((await inst.install(tag, r.token)).result, 'expired');
  assert.equal(removed.length, 2);
  assert.equal(reviewFingerprint('Fingerprint: ' + fp, ''), null);
});
