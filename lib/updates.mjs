import { assetFor } from './install-update.mjs';

export const RELEASES_PAGE = 'https://github.com/chengms/orca-api-credit-monitor/releases';
export const RELEASES_API = 'https://api.github.com/repos/chengms/orca-api-credit-monitor/releases';
export const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MANUAL_MIN_MS = 60_000;
const FAILURE_MS = 15 * 60 * 1000;
const CAP_MS = 24 * 60 * 60 * 1000;
const MAX_BODY = 512 * 1024;

function version(raw) {
  if (typeof raw !== 'string') return null;
  const m = /^v?(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})(?:-preview(?:\.(0|[1-9]\d{0,5}))?)?$/.exec(raw);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), raw.includes('-preview') ? 0 : 1, Number(m[4] ?? 0)];
}
function compare(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
export function newestRelease(rows, current) {
  const floor = version(current);
  if (!floor || !Array.isArray(rows) || rows.length > 20) throw new Error('response');
  let best = null;
  for (const row of rows) {
    if (row?.draft !== false || typeof row.prerelease !== 'boolean' ||
        typeof row.published_at !== 'string' || !Number.isFinite(Date.parse(row.published_at))) continue;
    const v = version(row.tag_name);
    if (!v || row.prerelease !== (v[3] === 0)) continue;
    // Manifest versions are numeric; a preview label never offers a same-base reinstall.
    if (compare(v.slice(0, 3), floor.slice(0, 3)) <= 0) continue;
    if (!best || compare(v, best.v) > 0) best = { v, tag: row.tag_name, preview: row.prerelease, asset: assetFor(row) };
  }
  return best ? { tag: best.tag, preview: best.preview, ...(best.asset ? { asset: best.asset } : {}) } : null;
}

async function readBody(body) {
  if (!body?.getReader) throw new Error('response');
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  let done = false;
  try {
    while (!done) {
      const chunk = await reader.read();
      done = chunk.done;
      if (done) break;
      size += chunk.value.byteLength;
      if (size > MAX_BODY) throw new Error('response');
      text += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    if (!done) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function readReleases({ fetchImpl = globalThis.fetch, current, signal, now }) {
  const res = await fetchImpl(RELEASES_API + '?per_page=20', {
    method: 'GET', redirect: 'manual', signal, credentials: 'omit',
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'orca-api-credit-monitor' }
  });
  if (res.status === 403 || res.status === 429) {
    const header = key => res.headers?.get?.(key);
    const after = header('retry-after');
    const reset = header('x-ratelimit-reset');
    const parsedAfter = /^\d+$/.test(after ?? '') ? Number(after) * 1000 : Date.parse(after ?? '') - now;
    const parsedReset = /^\d+$/.test(reset ?? '') ? Number(reset) * 1000 - now : 0;
    throw Object.assign(new Error('rate_limited'), {
      wait: Math.min(CAP_MS, Math.max(FAILURE_MS, parsedAfter || 0, parsedReset || 0))
    });
  }
  if (res.status !== 200) throw new Error('http');
  return newestRelease(await readBody(res.body), current);
}

export function createUpdateCheck({ current, fetchLatest, now, onChange }) {
  let stopped = false, flight, aborter, due = 0, manualAt = 0;
  let snapshot = { current, latest: null, checkedAt: null, checking: false, error: null };
  function set(data) {
    if (stopped) return;
    snapshot = { ...snapshot, ...data };
    onChange(snapshot);
  }
  function check(manual = false) {
    if (stopped) return Promise.resolve(snapshot);
    if (flight) return flight;
    const started = now();
    if ((!manual && started < due) || (manual && started < manualAt)) return Promise.resolve(snapshot);
    manualAt = started + MANUAL_MIN_MS;
    const controller = new AbortController();
    aborter = controller;
    set({ checking: true });
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, 10_000);
      timer.unref?.();
    });
    flight = Promise.race([Promise.resolve().then(() => fetchLatest(controller.signal, started)), deadline])
      .then(latest => {
        due = now() + UPDATE_INTERVAL_MS;
        set({ latest, checkedAt: new Date(now()).toISOString(), error: null });
      }, error => {
        const limited = error?.message === 'rate_limited' && Number.isFinite(error.wait);
        due = now() + (limited ? error.wait : FAILURE_MS);
        if (limited) manualAt = due;
        set({ error: limited ? 'rate_limited' : 'unavailable' });
      }).finally(() => {
        clearTimeout(timer);
        controller.abort();
        flight = undefined;
        aborter = undefined;
        set({ checking: false });
      }).then(() => snapshot);
    return flight;
  }
  return { check, current: () => snapshot, stop() { stopped = true; aborter?.abort(); } };
}
