import { Agent, request } from 'node:https';
import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { COSTS_URL } from './core.mjs';
import { RELEASES_API } from './updates.mjs';
import { allowedAssetUrl } from './install-update.mjs';

const SYSTEM_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const OFFICIAL = new URL(COSTS_URL);

// Never accept credentials, remote hosts, PAC URLs, or a SOCKS-only port.
export function localProxy(value) {
  const match = /^(?:http:\/\/)?(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})\/?$/i.exec(String(value ?? '').trim());
  if (!match || +match[2] < 1 || +match[2] > 65535) return null;
  const host = match[1].toLowerCase() === 'localhost' ? '127.0.0.1' : match[1];
  return 'http://' + host + ':' + Number(match[2]);
}

export function windowsProxy(enable, server, override = '') {
  if (!/^0x0*1$/i.test(String(enable).trim())) return null;
  if (String(override).split(';').map(s => s.trim().toLowerCase()).some(s =>
    s === '*' || s === 'api.openai.com' || s === '*.openai.com' ||
    s === 'api.openai.com:443' || s === '*.openai.com:443')) return null;
  const raw = String(server).trim();
  if (!raw.includes('=')) return localProxy(raw);
  const split = Object.fromEntries(raw.split(';').map(p => p.trim().split('=')).filter(p => p.length === 2)
    .map(([k, v]) => [k.trim().toLowerCase(), v.trim()]));
  return localProxy(split.https ?? '');
}

export function windowsRegistryTool(env) {
  // Orca's worker environment is filtered. PATH may retain the absolute system
  // directory, but never launch a same-named executable via search order.
  const inherited = [env.SystemRoot, env.WINDIR, env.windir].find(p =>
    typeof p === 'string' && /^[A-Za-z]:\\[^\r\n]+$/.test(p));
  const fromPath = String(env.PATH ?? env.Path ?? '').split(';').map(p => p.trim().replace(/^"|"$/g, ''))
    .find(p => /^[A-Za-z]:\\Windows\\System32\\?$/i.test(p));
  const root = inherited ?? (fromPath ? fromPath.slice(0, 10) : 'C:\\Windows');
  return { root, command: win32.join(root, 'System32', 'reg.exe') };
}
async function readWinProxy() {
  // Only these public OS network preference fields, no browser profile or proxy logs.
  const { root, command } = windowsRegistryTool(process.env);
  const field = async id => {
    try {
      const { stdout } = await promisify(execFile)(command, ['query', SYSTEM_KEY, '/v', id], {
        timeout: 1200, maxBuffer: 8192, windowsHide: true, shell: false,
        env: { SystemRoot: root, WINDIR: root }
      });
      return stdout.split(/\r?\n/).map(line => line.trim().split(/\s{2,}/)).find(r => r[0] === id)?.[2] ?? '';
    } catch { return ''; }
  };
  return windowsProxy(...await Promise.all(['ProxyEnable','ProxyServer','ProxyOverride'].map(field)));
}

function bypass(value) {
  return String(value ?? '').toLowerCase().split(/[;,\s]+/).some(item => {
    if (item === '*') return true;
    if (item.endsWith(':443')) item = item.slice(0, -4);
    if (item.startsWith('*.')) item = item.slice(1);
    return item === OFFICIAL.hostname || (item.startsWith('.') && OFFICIAL.hostname.endsWith(item));
  });
}

export function validateProxy(input) {
  const mode = input?.mode;
  if (!['auto','local','direct'].includes(mode)) return null;
  if (mode !== 'local') return { mode };
  const url = localProxy(input.url);
  return url ? { mode, url } : null;
}
export async function resolveProxy(settings, { platform = process.platform, env = process.env,
  readSystem = readWinProxy } = {}) {
  const p = validateProxy(settings) ?? { mode: 'auto' };
  if (p.mode === 'direct') return { label: 'direct' };
  if (p.mode === 'local') return { label: 'manual', url: p.url };
  if (bypass(env.no_proxy ?? env.NO_PROXY)) return { label: 'direct' };
  const fromEnv = localProxy(env.https_proxy ?? env.HTTPS_PROXY);
  if (fromEnv) return { label: 'environment', url: fromEnv };
  const system = platform === 'win32' ? localProxy(await readSystem()) : null;
  return system ? { label: 'windows', url: system } : { label: 'direct' };
}

export function supportedProxyRuntime(version = process.versions.node) {
  const [major, minor] = version.split('.').map(Number);
  return major === 22 ? minor >= 21 : major === 24 ? minor >= 5 : major >= 25;
}

// A private standard Node agent; never change Orca's global dispatcher or TLS settings.
// CONNECT terminates at the official origin with ordinary SNI and verified HTTPS.
export const costsTransport = (route, deps) => scopedTransport(OFFICIAL, route, deps);
export const releasesTransport = (route, deps) => scopedTransport(new URL(RELEASES_API), route, deps, true);
export const releaseAssetTransport = (route, deps) => scopedTransport(null, route, deps, true);
function scopedTransport(origin, route, { createAgent = opts => new Agent(opts), httpsRequest = request } = {}, publicOnly = false) {
  const proxyEnv = route?.url ? { https_proxy: route.url } : {};
  const agent = createAgent({ keepAlive: false, rejectUnauthorized: true, proxyEnv });
  const fetchImpl = (url, options) => new Promise((resolve, reject) => {
    const dest = new URL(url);
    if ((origin ? dest.origin !== origin.origin || dest.pathname !== origin.pathname :
        !allowedAssetUrl(dest.href, dest.hostname === 'github.com')) || dest.username ||
        dest.password || options?.method !== 'GET' || options.redirect !== 'manual') {
      reject(new Error('Unsupported scoped request'));
      return;
    }
    const req = httpsRequest(dest, { agent, method: 'GET', headers: publicOnly ? { Accept: 'application/vnd.github+json', 'User-Agent': 'orca-api-credit-monitor' } : options.headers,
      signal: options.signal, servername: dest.hostname, rejectUnauthorized: true });
    req.once('error', reject);
    req.once('response', response => {
      const header = name => response.headers[name.toLowerCase()] ?? null;
      if (response.statusCode !== 200) {
        response.destroy();
        resolve({ status: response.statusCode, headers: { get: header } });
      } else {
        resolve({ status: 200, headers: { get: header }, body: Readable.toWeb(response) });
      }
    });
    req.end();
  });
  return { fetchImpl, close: () => agent.destroy() };
}
