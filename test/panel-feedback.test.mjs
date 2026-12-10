import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('panel acknowledges click immediately and explains blocked, failed and successful refresh', async () => {
  const html = readFileSync(new URL('../panel/index.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../panel/app.js', import.meta.url), 'utf8');
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]));
  const elements = new Map([...ids].map(id => [id, {
    textContent: '', disabled: false,
    addEventListener(name, handler) { this[name] = handler; },
    elements: { namedItem: () => ({}) }
  }]));
  const doc = { getElementById: id => elements.get(id), documentElement: { dataset: {} },
    querySelectorAll: () => [] };
  const initial = { mode: 'live', balance: { status: 'unconfigured', tier: 'unknown' },
    keyPresent: true, protection: 'os-keyring' };
  let resolveRefresh;
  runInNewContext(js, { document: doc, window: { orca: { plugin: {
    on() {}, request: name => name === 'credits.state' ? Promise.resolve(initial) :
      new Promise(resolve => { resolveRefresh = resolve; })
  } } } });
  await Promise.resolve();
  for (const [result, expected] of [
    [{ outcome: 'unconfigured', view: initial }, /尚未保存赠额周期/],
    [{ outcome: 'failed', view: { ...initial, error: 'network' } }, /直连 api\.openai\.com 失败/],
    [{ outcome: 'updated', view: initial }, /已更新组织成本/]
  ]) {
    const response = elements.get('refresh').click();
    assert.equal(elements.get('refresh').disabled, true);
    assert.match(elements.get('refreshFeedback').textContent, /正在检查/);
    resolveRefresh(result);
    await response;
    assert.equal(elements.get('refresh').disabled, false);
    assert.match(elements.get('refreshFeedback').textContent, expected);
  }
});

test('update button only opens the known GitHub release page after a user click', async () => {
  const html = readFileSync(new URL('../panel/index.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../panel/app.js', import.meta.url), 'utf8');
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(m => [m[1], {
    textContent: '', addEventListener(name, fn) { this[name] = fn; }
  }]));
  const listeners = new Map();
  const opened = [];
  const document = { getElementById: id => elements.get(id), querySelectorAll: () => [] };
  const window = { orca: {
    shell: { openExternal: async url => { opened.push(url); return { opened: true }; } },
    plugin: { on: (name, fn) => listeners.set(name, fn), request: async name =>
      name === 'updates.state' ? { current: '0.1.3' } : null }
  } };
  runInNewContext(js, { document, window });
  await Promise.resolve();
  const notify = listeners.get('updates.changed');
  notify({ current: '0.1.3', latest: { tag: 'v0.1.4-preview', url: 'https://evil.invalid/', preview: true } });
  assert.match(elements.get('updateStatus').textContent, /发现 v0.1.4-preview/);
  assert.equal(opened.length, 0);
  elements.get('openUpdate').click();
  assert.deepEqual(opened, ['https://github.com/chengms/orca-api-credit-monitor/releases/tag/v0.1.4-preview']);
  notify({ current: '0.1.3', latest: { tag: '../../evil.invalid/' } });
  assert.equal(elements.get('openUpdate').hidden, true);
  elements.get('openUpdate').click();
  assert.equal(opened.length, 1);
});

test('click-to-install approval requires a separate confirmation click', async () => {
  const html = readFileSync(new URL('../panel/index.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../panel/app.js', import.meta.url), 'utf8');
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(m => [m[1], {
    textContent: '', addEventListener(name, fn) { this[name] = fn; }
  }]));
  const listeners = new Map(), installs = [];
  const document = { getElementById: id => elements.get(id), querySelectorAll: () => [] };
  const window = { orca: { plugin: { on: (name, fn) => listeners.set(name, fn),
    request: async (name, input) => {
      if (name !== 'updates.install') return null;
      installs.push(JSON.parse(JSON.stringify(input)));
      return input.token ? { result: 'installed' } : { result: 'review', token: 'mock-review' };
    }
  } } };
  runInNewContext(js, { document, window });
  await Promise.resolve();
  const notify = listeners.get('updates.changed');
  notify({ current: '0.1.4', latest: { tag: 'v0.1.5-preview', asset: {} } });
  assert.equal(installs.length, 0);
  elements.get('installUpdate').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(installs, [{ tag: 'v0.1.5-preview' }]);
  assert.equal(elements.get('installReview').hidden, false);
  elements.get('approveUpdate').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(installs.at(-1), { tag: 'v0.1.5-preview', token: 'mock-review' });
  assert.match(elements.get('installFeedback').textContent, /已安装新版/);
});
