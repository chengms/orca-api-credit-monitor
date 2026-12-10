// Monetary values are rounded at the nanodollar only, then summed as BigInt.
// All public monetary values are decimal strings safe for Orca's JSON bridge.
export const COSTS_URL = 'https://api.openai.com/v1/organization/costs';
const SCALE = 1_000_000_000n;
const MAX_USD = 1_000_000_000n * SCALE;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_PAGES = 20;
const CYCLE_LIMIT_MS = 367 * 86_400_000;
const REFRESH_MS = 300_000;
const MAX_BACKOFF_MS = 3_600_000;
const messages = Object.freeze({
  config: '赠额、订阅周期或校准值无效。',
  period: '当前不在已确认的订阅周期中。',
  key: '需要配置接收赠额组织的 Admin API Key。',
  unauthorized: '组织成本接口拒绝访问。请检查 Admin Key 及所属组织。',
  rate_limited: '组织成本接口限流，稍后重试。',
  unavailable: '组织成本服务暂不可用。',
  network: '无法连接组织成本接口。',
  timeout: '读取组织成本超时。',
  redirect: '组织成本接口返回重定向，已停止请求。',
  response: '组织成本接口返回了不完整或不支持的数据。',
  http: '组织成本接口暂无法处理请求。'
});
export class CostsError extends Error {
  constructor(code, retryAfterMs) {
    super(messages[code] || messages.response);
    this.name = 'CostsError';
    this.code = Object.hasOwn(messages, code) ? code : 'response';
    if (Number.isFinite(retryAfterMs) && retryAfterMs >= 0) this.retryAfterMs = retryAfterMs;
  }
}
const fail = (code) => { throw new CostsError(code); };
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clamp = (low, value, high) => value < low ? low : value > high ? high : value;
const utc = ms => new Date(ms).toISOString();

function money(value, code = 'config', { signed = false } = {}) {
  if (!['number', 'string'].includes(typeof value)) fail(code);
  const decimal = String(value).trim();
  if (decimal.length > 50) fail(code);
  const m = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(decimal);
  if (!m || (!signed && m[1] === '-')) fail(code);
  const fraction = m[3] || '';
  const exponent = Number(m[4] || '0');
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 100) fail(code);
  let n = BigInt(m[2] + fraction);
  const power = 9 + exponent - fraction.length;
  if (power >= 0) n *= 10n ** BigInt(power);
  else {
    const denominator = 10n ** BigInt(-power);
    n = (n + denominator / 2n) / denominator;
  }
  if (n > MAX_USD) fail(code);
  return m[1] === '-' ? -n : n;
}
function usd(units) {
  const sign = units < 0 ? '-' : '';
  if (units < 0) units = -units;
  const fraction = (units % SCALE).toString().padStart(9, '0').replace(/0+$/, '');
  return sign + (units / SCALE).toString() + (fraction ? '.' + fraction : '');
}
function timestamp(value) {
  // An explicit offset avoids accidental shifts when Windows/macOS time zones differ.
  const m = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!m) fail('config');
  const local = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)));
  if (local.getUTCFullYear() !== +m[1] || local.getUTCMonth() + 1 !== +m[2] ||
      local.getUTCDate() !== +m[3] || local.getUTCHours() !== +m[4] ||
      local.getUTCMinutes() !== +m[5] || local.getUTCSeconds() !== +(m[6] || 0)) fail('config');
  const ms = Date.parse(value);
  if (!Number.isSafeInteger(ms) || ms < 0) fail('config');
  return ms;
}
export function validateConfig(raw) {
  if (!isObject(raw)) fail('config');
  const grant = money(raw.grantUsd);
  if (grant <= 0n) fail('config');
  const start = timestamp(raw.cycleStart);
  const end = timestamp(raw.cycleEnd);
  if (end <= start || end - start > CYCLE_LIMIT_MS) fail('config');
  const config = { grantUsd: usd(grant), cycleStart: utc(start), cycleEnd: utc(end) };
  if (raw.organization !== undefined && raw.organization !== '') {
    if (typeof raw.organization !== 'string' || !/^org-[a-zA-Z0-9]+$/.test(raw.organization) ||
        raw.organization.length > 128) fail('config');
    config.organization = raw.organization;
  }
  if (raw.calibration != null) {
    if (!isObject(raw.calibration)) fail('config');
    const b = money(raw.calibration.balanceUsd);
    const c = (raw.calibration.costsUsd == null || raw.calibration.costsUsd === '')
      ? null : money(raw.calibration.costsUsd, 'config', { signed: true });
    const at = timestamp(raw.calibration.at);
    if (b > grant || at < start || at >= end) fail('config');
    config.calibration = { balanceUsd: usd(b), costsUsd: c === null ? null : usd(c), at: utc(at) };
  }
  return config;
}

/** Stable across calibration or grant adjustments, different for a different time range or org. */
export function cycleIdentity(config) {
  const valid = validateConfig(config);
  return JSON.stringify([valid.cycleStart, valid.cycleEnd, valid.organization || '']);
}

function retryAfter(header, now) {
  if (typeof header !== 'string') return undefined;
  if (/^\d{1,12}$/.test(header.trim())) return Number(header.trim()) * 1000;
  const ms = Date.parse(header);
  return Number.isFinite(ms) ? Math.max(0, ms - now) : undefined;
}

/** Delay from failure time. Retry-After is a floor, not clipped to the exponential ceiling. */
export function retryDelayMs(failures, retryAfterMs) {
  const attempt = Number.isSafeInteger(failures) ? Math.max(1, Math.min(12, failures)) : 1;
  const exponential = Math.min(MAX_BACKOFF_MS, REFRESH_MS * (2 ** (attempt - 1)));
  const requested = Number.isFinite(retryAfterMs) ? Math.max(0, retryAfterMs) : 0;
  return Math.max(exponential, requested);
}
async function readJson(response) {
  const declaredSize = Number(response.headers?.get?.('content-length') || 0);
  if (declaredSize > MAX_BODY_BYTES) fail('response');
  // Native fetch yields a Web ReadableStream. Test fixtures may provide json() only.
  if (!response.body?.getReader) {
    try { return await response.json(); } catch { fail('response'); }
  }
  const reader = response.body.getReader();
  let total = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let body = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        fail('response');
      }
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } catch (e) {
    if (e instanceof CostsError) throw e;
    fail('response');
  } finally {
    reader.releaseLock();
  }
}
function parseCostPage(payload, bounds, seenBuckets) {
  if (!isObject(payload) || payload.object !== 'page' || !Array.isArray(payload.data) ||
      typeof payload.has_more !== 'boolean') fail('response');
  let subtotal = 0n;
  for (const bucket of payload.data) {
    if (!isObject(bucket) || bucket.object !== 'bucket' || !Array.isArray(bucket.results) ||
        !Number.isSafeInteger(bucket.start_time) || !Number.isSafeInteger(bucket.end_time) ||
        bucket.end_time <= bucket.start_time || bucket.end_time <= bounds.start ||
        bucket.start_time >= bounds.end) fail('response');
    // Allow the service to return UTC daily boundaries around a partial first/last day,
    // but fail closed if it sends overlapping windows or data entirely outside this cycle.
    if (seenBuckets.some(([start, end]) => start < bucket.end_time && end > bucket.start_time)) fail('response');
    seenBuckets.push([bucket.start_time, bucket.end_time]);
    for (const result of bucket.results) {
      const amount = result?.amount;
      if (result?.object !== 'organization.costs.result' || !isObject(amount) ||
          typeof amount.currency !== 'string' || amount.currency.toLowerCase() !== 'usd' ||
          typeof amount.value !== 'number' || !Number.isFinite(amount.value)) fail('response');
      subtotal += money(amount.value, 'response', { signed: true });
    }
  }
  return subtotal;
}

export async function readCosts({ adminKey, config, now = Date.now(), fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS }) {
  const valid = validateConfig(config);
  if (!Number.isSafeInteger(now)) fail('config');
  if (typeof adminKey !== 'string' || !/^[A-Za-z0-9_-]{8,512}$/.test(adminKey)) fail('key');
  const startMs = Date.parse(valid.cycleStart);
  const endMs = Date.parse(valid.cycleEnd);
  const start = Math.floor(startMs / 1000);
  // Use completed seconds. Never query an expired or future cycle as if it were current.
  const end = Math.floor(now / 1000);
  if (now < startMs || now >= endMs || end <= start) fail('period');
  if (typeof fetchImpl !== 'function') fail('network');
  const abort = new AbortController();
  const timeout = Number.isFinite(timeoutMs) ? Math.min(REQUEST_TIMEOUT_MS, Math.max(1, timeoutMs)) : REQUEST_TIMEOUT_MS;
  let timer;
  const headers = { Accept: 'application/json', Authorization: 'Bearer ' + adminKey };
  if (valid.organization) headers['OpenAI-Organization'] = valid.organization;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new CostsError('timeout'));
      abort.abort();
    }, timeout);
  });
  const request = async () => {
    let sum = 0n;
    let page = null;
    const pages = new Set();
    const buckets = [];
    for (let i = 0; i < MAX_PAGES; i++) {
      if (abort.signal.aborted) fail('timeout');
      const url = new URL(COSTS_URL);
      url.search = new URLSearchParams({
        start_time: String(start), end_time: String(end), bucket_width: '1d', limit: '31'
      });
      if (page !== null) url.searchParams.set('page', page);
      let response;
      try {
        response = await fetchImpl(url.href, {
          method: 'GET', headers, redirect: 'manual', signal: abort.signal
        });
      } catch {
        fail(abort.signal.aborted ? 'timeout' : 'network');
      }
      const status = response?.status;
      if (status !== 200) {
        // Do not read or surface error bodies (they can contain key fragments).
        if (status >= 300 && status < 400) fail('redirect');
        if (status === 401 || status === 403) fail('unauthorized');
        if (status === 429 || status === 503) {
          throw new CostsError(status === 429 ? 'rate_limited' : 'unavailable',
            retryAfter(response.headers?.get?.('retry-after'), now));
        }
        if (status >= 500) fail('unavailable');
        fail('http');
      }
      const payload = await readJson(response);
      sum += parseCostPage(payload, { start, end }, buckets);
      if (sum > MAX_USD || sum < -MAX_USD) fail('response');
      if (!payload.has_more) {
        if (payload.next_page != null) fail('response');
        return { costsUsd: usd(sum), fetchedAt: utc(now) };
      }
      page = payload.next_page;
      if (typeof page !== 'string' || !page.trim() || page.length > 2048 || pages.has(page)) fail('response');
      pages.add(page);
    }
    fail('response');
  };
  try {
    return await Promise.race([request(), deadline]);
  } catch (error) {
    if (error instanceof CostsError) throw error;
    fail(abort.signal.aborted ? 'timeout' : 'response');
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

function tierFor(balance, grant) {
  if (balance === null) return 'unknown';
  if (balance * 100n < grant * 5n) return 'critical';
  if (balance * 100n < grant * 20n) return 'warning';
  return 'normal';
}
export function shouldNotify(lastTier, newTier) {
  const level = { unknown: 0, normal: 0, warning: 1, critical: 2 };
  return (level[newTier] || 0) > (level[lastTier] || 0);
}

const empty = status => ({
  source: 'unknown', status, grantUsd: null, costsUsd: null, consumedUsd: null,
  remainingUsd: null, percentRemaining: null, tier: 'unknown',
  cycleStart: null, cycleEnd: null, lastUpdated: null, calibrationAt: null
});

export function estimateBalance(config, costs = null, now = Date.now()) {
  let valid;
  try { valid = validateConfig(config); } catch { return empty('unconfigured'); }
  const grant = money(valid.grantUsd);
  const start = Date.parse(valid.cycleStart);
  const end = Date.parse(valid.cycleEnd);
  const common = { grantUsd: valid.grantUsd, cycleStart: valid.cycleStart, cycleEnd: valid.cycleEnd };
  if (now < start) return { ...empty('upcoming'), ...common };
  if (now >= end) return { ...empty('expired'), ...common };
  if (!Number.isSafeInteger(now)) return empty('unconfigured');

  let costsValue = null;
  let costsAt = null;
  if (isObject(costs) && typeof costs.fetchedAt === 'string') {
    try {
      const fetchTs = timestamp(costs.fetchedAt);
      if (fetchTs >= start && fetchTs <= now && fetchTs < end) {
        costsValue = money(costs.costsUsd, 'response', { signed: true });
        costsAt = fetchTs;
      }
    } catch { /* Invalid cache is unknown, not zero. */ }
  }
  let balance = null;
  let source = 'unknown';
  let lastUpdated = costsAt === null ? null : utc(costsAt);
  let calibrationAt = null;
  const cal = valid.calibration;
  if (cal && Date.parse(cal.at) <= now) {
    calibrationAt = cal.at;
    balance = money(cal.balanceUsd);
    lastUpdated = cal.at;
    source = 'manual-snapshot';
    if (cal.costsUsd !== null && costsAt !== null && costsAt > Date.parse(cal.at)) {
      // Calibration already accounts for previous spend; subtract only post-baseline delta.
      const baseline = money(cal.costsUsd, 'config', { signed: true });
      balance = clamp(0n, balance - (costsValue - baseline), grant);
      lastUpdated = utc(costsAt);
      source = 'calibrated-estimate';
    }
  } else if (costsValue !== null) {
    balance = clamp(0n, grant - costsValue, grant);
    source = 'estimated';
  }

  return {
    source, status: 'current', ...common,
    costsUsd: costsValue === null ? null : usd(costsValue),
    consumedUsd: balance === null ? null : usd(grant - balance),
    remainingUsd: balance === null ? null : usd(balance),
    percentRemaining: balance === null ? null : Number(balance * 1_000_000n / grant) / 10_000,
    tier: tierFor(balance, grant), lastUpdated, calibrationAt
  };
}
