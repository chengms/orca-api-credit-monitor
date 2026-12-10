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
