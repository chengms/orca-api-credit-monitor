import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';

export const ASSET_NAME = 'orca-api-credit-monitor-update.json';
export const ASSET_LIMIT = 256 * 1024;
const REPO = 'chengms/orca-api-credit-monitor';
const CDN = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const runtimePath = /^(?:orca-plugin\.json|worker\.mjs|lib\/[a-z0-9_-]+\.mjs|panel\/[a-z0-9_-]+\.(?:html|js|css))$/;
const required = ['orca-plugin.json', 'worker.mjs', 'lib/core.mjs', 'panel/index.html', 'panel/app.js', 'panel/style.css'];
const windowsReserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./;
const tagFormat = /^v?(\d{1,6}\.\d{1,6}\.\d{1,6})(?:-preview(?:\.\d{1,6})?)?$/;

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = code => { throw new Error(code); };
export function assetFor(row) {
  if (typeof row?.tag_name !== 'string' || !tagFormat.test(row.tag_name) || !Array.isArray(row.assets)) return null;
  const matching = row.assets.filter(a => a?.name === ASSET_NAME);
  if (matching.length !== 1) return null;
  const [a] = matching;
  const url = 'https://github.com/' + REPO + '/releases/download/' + row.tag_name + '/' + ASSET_NAME;
  if (a.state !== 'uploaded' || a.browser_download_url !== url ||
      !Number.isInteger(a.size) || a.size < 1 || a.size > ASSET_LIMIT ||
      typeof a.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(a.digest)) return null;
  return { url, size: a.size, sha256: a.digest.slice(7) };
}

export function allowedAssetUrl(url, first) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.port || u.username || u.password || u.hash || url.length > 8192) return false;
    if (first) {
      const tag = u.pathname.slice(('/' + REPO + '/releases/download/').length).split('/')[0];
      return tagFormat.test(tag) && url === 'https://github.com/' + REPO + '/releases/download/' + tag + '/' + ASSET_NAME;
    }
    return CDN.has(u.hostname);
  } catch { return false; }
}
export async function fetchAsset(asset, fetchImpl, signal) {
  if (!asset || !allowedAssetUrl(asset.url, true) || !Number.isInteger(asset.size) ||
      asset.size < 1 || asset.size > ASSET_LIMIT || !/^[a-f0-9]{64}$/.test(asset.sha256)) fail('asset_invalid');
  let url = asset.url;
  for (let i = 0; i <= 2; i++) {
    if (!allowedAssetUrl(url, i === 0)) fail('asset_origin');
    signal?.throwIfAborted();
    const response = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      url = response.headers.get('location');
      if (typeof url !== 'string') fail('asset_origin');
      continue;
    }
    if (response.status !== 200 || !response.body?.getReader) fail('asset_network');
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    let done = false;
    try {
      while (!done) {
        const item = await reader.read();
        done = item.done;
        if (done) break;
        size += item.value.byteLength;
        if (size > asset.size) fail('asset_size');
        chunks.push(Buffer.from(item.value));
      }
    } finally {
      if (!done) void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    const bytes = Buffer.concat(chunks);
    if (size !== asset.size || hash(bytes) !== asset.sha256) fail('asset_hash');
    return bytes;
  }
  fail('asset_origin');
}

function json(bytes) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('asset_invalid'); }
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}
function identical(a, b) { return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b)); }

export function decodePackage(bytes, tag, runningManifest) {
  if (!Buffer.isBuffer(bytes) || bytes.length > ASSET_LIMIT || typeof tag !== 'string') fail('asset_invalid');
  const v = tagFormat.exec(tag)?.[1];
  const doc = json(bytes);
  if (!v || doc?.format !== 1 || doc.version !== v || !Array.isArray(doc.files) || doc.files.length > 24) fail('asset_invalid');
  const files = new Map();
  for (const f of doc.files) {
    if (typeof f?.path !== 'string' || f.path.length > 88 || !runtimePath.test(f.path) ||
        windowsReserved.test(f.path.split('/').at(-1)) || files.has(f.path) ||
        typeof f.data !== 'string' || f.data.length > 100_000 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(f.data)) fail('asset_invalid');
    const b = Buffer.from(f.data, 'base64');
    if (!b.length || b.length > 64 * 1024 || b.toString('base64') !== f.data ||
        !/^[a-f0-9]{64}$/.test(f.sha256) || hash(b) !== f.sha256) fail('asset_hash');
    files.set(f.path, b);
  }
  if (!required.every(p => files.has(p))) fail('asset_invalid');
  const m = json(files.get('orca-plugin.json'));
  const { version: _before, ...reviewed } = runningManifest ?? {};
  const { version: _after, ...candidate } = m ?? {};
  if (!identical(reviewed, candidate) || m.id !== 'api-credit-monitor' || m.version !== v || m.publisher !== undefined ||
      m.manifestVersion !== runningManifest?.manifestVersion || m.execution !== 'trusted-worker' ||
      m.main !== 'worker.mjs' || m.pluginApi !== runningManifest.pluginApi ||
      !identical(m.capabilities, runningManifest.capabilities) || !identical(m.contributes, runningManifest.contributes) ||
      !identical(m.engines, runningManifest.engines)) fail('manual_review');
  return files;
}
export async function stagePackage(files, base = tmpdir()) {
  const dir = await mkdtemp(join(base, 'orca-credit-update-'));
  try {
    for (const [name, bytes] of files) {
      const path = join(dir, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
    }
    return dir;
  } catch (error) {
    await rm(dir, { force: true, recursive: true }).catch(() => {});
    throw error;
  }
}

export function reviewFingerprint(stdout, stderr) {
  const lines = [stdout, stderr].filter(value => typeof value === 'string').join('\n');
  const fingerprints = [...lines.matchAll(/^Fingerprint: (ap1-[a-f0-9]{32})\r?$/gm)];
  return fingerprints.length === 1 && /needs approval before it can run\./.test(lines) ? fingerprints[0][1] : null;
}
