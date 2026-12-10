import { execFile } from 'node:child_process';
import { posix, win32 } from 'node:path';
import { access, readFile } from 'node:fs/promises';
import { X_OK } from 'node:constants';
import { promisify } from 'node:util';
import { cycleIdentity, estimateBalance, readCosts, retryDelayMs, shouldNotify, validateConfig } from './lib/core.mjs';
import { costsTransport, releaseAssetTransport, releasesTransport, resolveProxy, supportedProxyRuntime, validateProxy } from './lib/proxy.mjs';

import { createUpdateCheck, readReleases } from './lib/updates.mjs';

import { makeInstaller } from './lib/update-orchestrator.mjs';

const VERSION = '0.1.5';
export const STATE_KEY = 'api-credit-monitor-v1';
export const SECRET_KEY = 'openai-admin-key';
export const POLL_MS = 300_000;
const PLUGIN_KEY = 'local.api-credit-monitor';
const STATUS_ID = 'api-credit';
const NETWORK_REVISION = 2;
const tiers = new Set(['unknown', 'normal', 'warning', 'critical']);
const reasons = new Set(['config', 'period', 'key', 'unauthorized', 'rate_limited', 'unavailable',
  'network', 'timeout', 'redirect', 'response', 'http', 'storage', 'keyring', 'proxy_runtime', 'proxy_network', 'proxy_config']);

const freshState = () => ({
  version: 1, mode: 'live', config: null, cache: null, alertTier: 'unknown',
  retryAt: null, failures: 0, error: null, demoTier: 'normal', proxy: { mode: 'auto' },
  networkRevision: NETWORK_REVISION
});
const configId = config => config ? cycleIdentity(config) : null;
const dateString = ms => new Date(ms).toISOString();
const money = n => n === null || n === undefined ? '—' :
  'US$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const percent = n => n === null ? '—' : n.toFixed(1) + '%';
const safeError = err => reasons.has(err?.code) ? err.code : 'response';

function restore(value) {
  const seed = freshState();
  if (value?.version !== 1) return seed;
  try {
    seed.config = value.config ? validateConfig(value.config) : null;
    const c = value.cache;
    if (c?.cycle === configId(seed.config) && /^-?\d+(?:\.\d{1,9})?$/.test(c.costsUsd) &&
        typeof c.fetchedAt === 'string' && Number.isFinite(Date.parse(c.fetchedAt))) {
      seed.cache = { cycle: c.cycle, costsUsd: c.costsUsd, fetchedAt: c.fetchedAt };
    }
  } catch { /* An invalid cache is never advertised as zero. */ }
  seed.mode = value.mode === 'demo' ? 'demo' : 'live';
  seed.demoTier = ['critical', 'warning', 'normal'].includes(value.demoTier) ? value.demoTier : 'normal';
  seed.alertTier = tiers.has(value.alertTier) ? value.alertTier : 'unknown';
  seed.error = reasons.has(value.error) ? value.error : null;
  seed.retryAt = Number.isSafeInteger(value.retryAt) && value.retryAt > 0 ? value.retryAt : null;
  seed.failures = Number.isInteger(value.failures) && value.failures >= 0 ? Math.min(12, value.failures) : 0;
  seed.proxy = validateProxy(value.proxy) ?? seed.proxy;
  if (value.networkRevision !== NETWORK_REVISION && seed.proxy.mode === 'auto' &&
      ['network', 'timeout', 'proxy_network', 'proxy_runtime'].includes(seed.error)) {
    seed.error = null;
    seed.failures = 0;
    seed.retryAt = null;
  }
  return seed;
}

function demoSnapshot(now, tier) {
  const start = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1);
  const end = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() + 1, 1);
  const config = { grantUsd: '100', cycleStart: dateString(start), cycleEnd: dateString(end) };
  const costsUsd = tier === 'critical' ? '98.11' : tier === 'warning' ? '84.25' : '24.36';
  return estimateBalance(config, { costsUsd, fetchedAt: dateString(now) }, now);
}

function display(view) {
  const { balance: b } = view;
  const demo = view.mode === 'demo';
  const tag = demo ? 'API 演示' : 'API 赠额';
  const state = b.status === 'expired' ? '周期已结束' : b.status === 'upcoming' ? '周期未开始' :
    b.status === 'unconfigured' ? '未配置' : view.error ? '数据陈旧或不可用' : '等待成本数据';
  const stale = view.stale || b.source === 'manual-snapshot';
  const details = b.remainingUsd === null ? state : [
    b.source === 'manual-snapshot' ? '手动快照' : '估算',
    '总额 ' + money(b.grantUsd), '已用 ' + money(b.consumedUsd),
    '剩余 ' + money(b.remainingUsd) + ' / ' + percent(b.percentRemaining),
    '重置 ' + b.cycleEnd, '更新 ' + (b.lastUpdated || '未知')
  ].join(' · ');
  const note = stale ? '（非实时）' : '';
  const upgrade = !demo && view.updateAvailable ? ' · 有新版' : '';
  return {
    id: STATUS_ID, text: ((tag + '：' + (b.remainingUsd === null ? state : '~' + money(b.remainingUsd) +
      ' ' + percent(b.percentRemaining) + (stale ? ' · 旧' : ''))).slice(0, 64 - upgrade.length) + upgrade),
    tooltip: (tag + note + upgrade + ' · ' + details + ' · 点击打开详情').slice(0, 256),
    tone: b.tier === 'critical' ? 'danger' : b.tier === 'warning' ? 'warning' :
      view.error ? 'warning' : b.remainingUsd === null || stale ? 'neutral' : 'accent',
    icon: b.tier === 'critical' || b.tier === 'warning' ? 'warning' : 'gauge'
  };
}

// Use Orca's own bundled launcher (verified on upstream v1.4.300), never a repo-local PATH or shell.
// This enables the documented plugin-open command on packaged desktops, not an internal IPC call.
export function bundledCli(platform, executable) {
  const p = platform === 'win32' ? win32 : posix;
  if (!p.isAbsolute(executable)) return null;
  const d = p.dirname(executable);
  if (platform === 'win32') return p.join(d, 'resources', 'bin', 'orca.exe');
  if (platform === 'darwin') return p.join(d, '..', 'Resources', 'bin', 'orca');
  if (platform === 'linux') return p.join(d, 'resources', 'bin', 'orca-ide');
  return null;
}
async function invokeInstall(dir, fingerprint) {
  if (!process.env.ORCA_USER_DATA_PATH) throw new Error('unsupported_install');
  const cli = bundledCli(process.platform, process.execPath);
  if (!cli) throw new Error('unsupported_install');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.BUN_BE_BUN;
  const run = promisify(execFile);
  const opts = { env, cwd: (process.platform === 'win32' ? win32 : posix).dirname(cli),
    timeout: 7000, maxBuffer: 32_768, windowsHide: true, shell: false };
  await access(cli, X_OK);
  const inventory = (await run(cli, ['plugin', 'list', '--environment', 'local'], opts)).stdout;
  const matches = inventory.split(/\r?\n/).filter(line => /^\S+\.api-credit-monitor\s/.test(line));
  if (matches.length !== 1 || matches[0].split(/\s+/)[0] !== PLUGIN_KEY ||
      matches[0].split(/\s+/)[1] !== VERSION) throw new Error('unsupported_install');
  const args = ['plugin', 'install', dir, '--environment', 'local'];
  if (fingerprint) args.push('--approve', fingerprint);
  try { await run(cli, args, opts); return { ok: true }; }
  catch (error) { return { ok: false, code: error.code, stdout: error.stdout, stderr: error.stderr }; }
}
async function revealPackagedPanel() {
  if (!process.env.ORCA_USER_DATA_PATH) return false;
  const cli = bundledCli(process.platform, process.execPath);
  if (!cli) return false;
  try {
    await access(cli, X_OK);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.BUN_BE_BUN;
    await promisify(execFile)(cli, ['plugin', 'open', PLUGIN_KEY, '--panel', 'overview', '--environment', 'local'], {
      env, cwd: (process.platform === 'win32' ? win32 : posix).dirname(cli),
      timeout: 3500, maxBuffer: 32_768, windowsHide: true, shell: false
    });
    return true;
  } catch { return false; }
}

export function createWorker(orca, deps = {}) {
  const now = deps.now ?? Date.now;
  const schedule = deps.setTimeout ?? setTimeout;
  const unschedule = deps.clearTimeout ?? clearTimeout;
  const openPanel = deps.openPanel ?? revealPackagedPanel;
  const fetchCosts = deps.readCosts ?? readCosts;
  const resolveRoute = deps.resolveProxy ?? resolveProxy;
  const transport = deps.costsTransport ?? costsTransport;
  const runtime = deps.supportedProxyRuntime ?? supportedProxyRuntime;
  const call = (method, params = {}) => orca.host.call(method, params);
  let state = freshState();
  let timer;
  let disposed = false;
  let protection = 'unavailable';
  let keyPresent = false;
  let inFlight;
  let generation = 0;
  let publishing = Promise.resolve();
  let editTail = Promise.resolve();
  let routeLabel = null;
  let updateAvailable = false;
  const updates = deps.updateFetch || deps.enableUpdates ? createUpdateCheck({
    current: VERSION, now,
    onChange(snapshot) {
      try { orca.panels.post('updates.changed', snapshot); } catch {}
      const hasRelease = !!snapshot.latest && !snapshot.error;
      if (updateAvailable !== hasRelease) {
        updateAvailable = hasRelease;
        publish();
      }
    },
    fetchLatest: deps.updateFetch ?? (async (signal, checkedAt) => {
      // Do not read, forward, or even pass billing configuration/key into this request.
      const route = await resolveRoute(state.proxy);
      if (signal.aborted || (route.url && !runtime())) throw new Error('unavailable');
      const connection = releasesTransport(route);
      try { return await readReleases({ current: VERSION, fetchImpl: connection.fetchImpl, signal, now: checkedAt }); }
      finally { connection.close(); }
    })
  }) : null;

  const installer = deps.enableUpdates ? makeInstaller({
    now,
    latest: () => {
      const info = updates?.current();
      return info && !info.error && now() - Date.parse(info.checkedAt) < 24 * 60 * 60 * 1000 ? info.latest : null;
    },
    manifest: async () => JSON.parse(await readFile(new URL('./orca-plugin.json', import.meta.url), 'utf8')),
    connect: async signal => {
      const route = await resolveRoute(state.proxy);
      if (signal.aborted || (route.url && !runtime())) throw new Error('asset_network');
      return releaseAssetTransport(route);
    },
    run: invokeInstall
  }) : null;
  function current() {
    const balance = state.mode === 'demo' ? demoSnapshot(now(), state.demoTier) :
      estimateBalance(state.config, state.cache, now());
    const stale = state.mode === 'live' && !!state.cache &&
      (!!state.error || now() - Date.parse(state.cache.fetchedAt) > 2 * POLL_MS);
    return { mode: state.mode, config: state.config, balance, keyPresent, protection, stale,
      error: state.mode === 'demo' ? null : state.error,
      nextRetryAt: state.retryAt ? dateString(state.retryAt) : null,
      refreshing: !!inFlight, updateAvailable, demoTier: state.demoTier, proxy: state.proxy, route: routeLabel };
  }
  function publish() {
    const snapshot = current();
    publishing = publishing.then(async () => {
      if (disposed) return;
      await call('statusBar.update', display(snapshot)).catch(() => {});
      if (!disposed) orca.panels.post('credits.changed', snapshot);
    }).catch(() => {});
    return snapshot;
  }
  function persist(next) {
    return call('storage.set', { key: STATE_KEY, value: next });
  }
  async function readSecret() {
    if (protection !== 'os-keyring') return null;
    try {
      const v = (await call('secrets.get', { key: SECRET_KEY })).value;
      keyPresent = typeof v === 'string' && v.length > 0;
      return keyPresent ? v : null;
    } catch {
      keyPresent = false;
      state.error = 'keyring';
      return null;
    }
  }
  function queueTimer() {
    if (disposed) return;
    unschedule(timer);
    // Poll every 5 min; if a cycle begins or ends between polls, redraw at the boundary.
    let delay = POLL_MS;
    if (state.mode === 'live' && state.config) {
      for (const edge of [state.config.cycleStart, state.config.cycleEnd]) {
        const left = Date.parse(edge) - now();
        if (left > 0) delay = Math.min(delay, left + 5);
      }
    }
    timer = schedule(() => {
      if (state.mode === 'live') void updates?.check().catch(() => {});
      void refresh().catch(() => {});
    }, delay);
    timer?.unref?.();
  }
  function refresh() {
    if (disposed) return Promise.resolve(current());
    if (inFlight) return inFlight;
    const thisGeneration = generation;
    const task = (async () => {
      if (state.mode === 'demo' || !state.config ||
          estimateBalance(state.config, state.cache, now()).status !== 'current' ||
          (state.retryAt && state.retryAt > now())) return;
      const adminKey = await readSecret();
      if (!adminKey || disposed || generation !== thisGeneration) return;
      let next;
      let notice;
      let connection;
      try {
        const route = await resolveRoute(state.proxy);
        if (disposed || generation !== thisGeneration) return;
        routeLabel = route.label;
        publish();
        if (route.url && !runtime()) throw Object.assign(new Error(), { code: 'proxy_runtime' });
        if (route.url || runtime()) connection = transport(route);
        const fetched = await fetchCosts({ adminKey, config: state.config, now: now(), fetchImpl: connection?.fetchImpl });
        if (disposed || generation !== thisGeneration) return;
        if (estimateBalance(state.config, fetched, now()).status !== 'current') return;
        const evaluated = estimateBalance(state.config, fetched, now());
        const uptick = shouldNotify(state.alertTier, evaluated.tier);
        notice = uptick ? evaluated : null;
        next = { ...state, cache: { ...fetched, cycle: configId(state.config) },
          error: null, retryAt: null, failures: 0,
          alertTier: uptick ? evaluated.tier : state.alertTier };
      } catch (err) {
        if (disposed || generation !== thisGeneration) return;
        const category = safeError(err);
        const error = ['manual', 'windows', 'environment'].includes(routeLabel) &&
          category === 'network' ? 'proxy_network' : category;
        const failures = Math.min(12, state.failures + 1);
        const authFloor = error === 'unauthorized' ? 1_800_000 : 0;
        next = { ...state, error, failures,
          retryAt: now() + retryDelayMs(failures, Math.max(authFloor, Number(err?.retryAfterMs) || 0)) };
      } finally { connection?.close(); }
      if (disposed || generation !== thisGeneration) return;
      // A save/mode/key change serializes with this commit, including slow IPC.
      const commit = editTail.then(async () => {
        if (disposed || generation !== thisGeneration) return;
        try {
          await persist(next);
          state = next;
        } catch {
          // Insufficient plugin storage is not a green/zero balance.
          state = { ...state, error: 'storage', retryAt: now() + POLL_MS };
          return;
        }
        if (!notice || disposed) return;
        const threshold = notice.tier === 'critical' ? '5%' : '20%';
        await call('notifications.show', {
          title: 'OpenAI API 赠额估算低于 ' + threshold,
          body: '剩余约 ' + money(notice.remainingUsd) + '（' + percent(notice.percentRemaining) +
            '）。以 OpenAI 官方 Credit Grants 为准。'
        }).catch(() => {});
      });
      editTail = commit.catch(() => {});
      await commit;
    })();
    inFlight = task.catch(() => {}).finally(() => {
      inFlight = null;
      if (!disposed) {
        publish();
        queueTimer();
        if (generation !== thisGeneration) void refresh().catch(() => {});
      }
    }).then(() => current());
    publish();
    return inFlight;
  }
  async function manualRefresh() {
    const before = current();
    const blocked = before.mode === 'demo' ? 'demo' :
      before.balance.status !== 'current' ? before.balance.status :
      before.protection !== 'os-keyring' ? 'keyring' :
      !before.keyPresent ? 'key' :
      state.retryAt && state.retryAt > now() ? 'backoff' : null;
    if (blocked) return { outcome: blocked, view: before };
    const initialGeneration = generation;
    const initialCache = state.cache;
    await refresh();
    const view = current();
    const outcome = disposed || initialGeneration !== generation ? 'changed' :
      view.error ? 'failed' : !view.keyPresent ? 'key' :
      state.cache && state.cache !== initialCache ? 'updated' : 'changed';
    return { outcome, view };
  }
  function edit(mutator, { refreshAfter = true, persistedInside = false } = {}) {
    const result = editTail.then(async () => {
      if (disposed) return { ok: false, error: 'unavailable' };
      try {
        const next = await mutator();
        if (!next) return { ok: false, error: 'config' };
        generation++;
        if (!persistedInside) await persist(next);
        state = next;
        publish();
        queueTimer();
        return { ok: true };
      } catch (err) { return { ok: false, error: safeError(err) }; }
    });
    editTail = result.catch(() => {});
    return result.then(outcome => {
      if (outcome.ok && refreshAfter) void refresh().catch(() => {});
      return { ...outcome, view: current() };
    });
  }

  async function start() {
    try { state = restore((await call('storage.get', { key: STATE_KEY })).value); } catch { state.error = 'storage'; }
    try { protection = (await call('secrets.protection')).status; } catch {}
    await readSecret(); // Probe presence only; never forward the secret to state or a panel.
    orca.panels.handle('updates.state', () => updates?.current() ?? { current: VERSION });
    orca.panels.handle('updates.check', () => updates?.check(true) ?? { current: VERSION });
    orca.panels.handle('updates.install', input => {
      if (typeof input?.tag !== 'string' || input.tag.length > 64) return { result: 'unavailable' };
      if (input.token != null && (typeof input.token !== 'string' || input.token.length !== 36)) return { result: 'expired' };
      return installer?.install(input.tag, input.token ?? null) ?? { result: 'unavailable' };
    });
    orca.panels.handle('updates.cancelInstall', input => installer?.cancel(input?.token) ?? null);
    if (state.mode === 'live') void updates?.check().catch(() => {});
    orca.panels.handle('credits.state', () => current());
    // Scoped fetch is time-bounded; explicitly acknowledge a skip or result to the panel.
    orca.panels.handle('credits.refresh', manualRefresh);
    orca.panels.handle('credits.configureProxy', input => edit(async () => {
      const proxy = validateProxy(input);
      if (!proxy) throw Object.assign(new Error(), { code: 'proxy_config' });
      routeLabel = null;
      const reroute = ['network', 'timeout', 'proxy_runtime', 'proxy_network'].includes(state.error);
      // Route changes can recover connection errors, but must not bypass an API limit or auth backoff.
      return { ...state, proxy, ...(reroute ? { retryAt: null, failures: 0, error: null } : {}) };
    }));
    orca.panels.handle('credits.configure', input => edit(async () => {
      const config = validateConfig(input);
      const same = configId(config) === configId(state.config);
      return { ...state, config, mode: 'live', cache: same ? state.cache : null,
        alertTier: same ? state.alertTier : 'unknown', retryAt: same ? state.retryAt : null,
        failures: same ? state.failures : 0, error: same ? state.error : null };
    }));
    orca.panels.handle('credits.setMode', input => edit(async () => {
      if (!['live', 'demo'].includes(input?.mode)) return null;
      const demoTier = input.mode === 'demo' && ['normal', 'warning', 'critical'].includes(input?.demoTier) ?
        input.demoTier : state.demoTier;
      return { ...state, mode: input.mode, demoTier };
    }));
    function replaceKey(value) {
      return edit(async () => {
        if (protection !== 'os-keyring') throw Object.assign(new Error(), { code: 'keyring' });
        if (value !== null && (typeof value !== 'string' || !/^sk-admin-[A-Za-z0-9_-]{4,490}$/.test(value))) {
          throw Object.assign(new Error(), { code: 'key' });
        }
        // Persist the cleared cache before credential mutation; a crash never relabels an old org balance.
        const cleared = { ...state, cache: null, error: null, retryAt: null, failures: 0, alertTier: 'unknown',
          config: state.config ? { grantUsd: state.config.grantUsd, cycleStart: state.config.cycleStart,
            cycleEnd: state.config.cycleEnd, ...(state.config.organization ? { organization: state.config.organization } : {}) } : null };
        generation++;
        await persist(cleared);
        state = cleared;
        try {
          if (value === null) await call('secrets.delete', { key: SECRET_KEY });
          else await call('secrets.set', { key: SECRET_KEY, value });
          keyPresent = value !== null;
        } catch { throw Object.assign(new Error(), { code: 'keyring' }); }
        return cleared;
      }, { persistedInside: true });
    }
    orca.panels.handle('credits.setKey', input => replaceKey(input?.key));
    orca.panels.handle('credits.deleteKey', () => replaceKey(null));
    orca.commands.register('apiCredit.details', async () => {
      if (await openPanel()) return { opened: true };
      const item = display(current());
      await call('notifications.show', {
        title: 'OpenAI API 赠额详情',
        body: item.tooltip.replace(' · 点击打开详情', '') + '。完整详情：右侧栏「OpenAI API 赠额」。'
      }).catch(() => {});
      return { opened: false };
    });
    orca.commands.register('apiCredit.refresh', () => { void refresh().catch(() => {}); return { accepted: true }; });
    publish();
    queueTimer();
    const last = state.cache ? Date.parse(state.cache.fetchedAt) : 0;
    if (now() - last >= POLL_MS) void refresh().catch(() => {});
  }
  function stop() {
    disposed = true;
    updates?.stop();
    installer?.stop();
    generation++;
    unschedule(timer);
  }
  return { start, stop, current, refresh, get pending() { return inFlight; } };
}

let active;
export default async function activate(orca) {
  active = createWorker(orca, { enableUpdates: true });
  await active.start();
}
export function deactivate() { active?.stop(); active = null; }
