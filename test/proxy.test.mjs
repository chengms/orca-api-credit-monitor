import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { COSTS_URL } from '../lib/core.mjs';
import { costsTransport, localProxy, resolveProxy, supportedProxyRuntime, validateProxy, windowsProxy, windowsRegistryTool } from '../lib/proxy.mjs';

test('local proxy is canonical and rejects credentials, remote servers, PAC and SOCKS', () => {
  assert.equal(localProxy('LOCALHOST:17891'), 'http://127.0.0.1:17891');
  assert.equal(localProxy('[::1]:8080'), 'http://[::1]:8080');
  for (const value of ['socks5://127.0.0.1:1080', 'http://x:y@127.0.0.1:80', '127.0.0.1:80/pac', '192.168.1.2:80', '127.0.0.1:0', 'http://127.0.0.1:65536']) {
    assert.equal(localProxy(value), null);
  }
  assert.equal(validateProxy({ mode: 'local', url: 'remote:1234' }), null);
});
test('auto prefers local explicit environment, supports Windows static proxy and respects bypass', async () => {
  const system = async () => '127.0.0.1:17891';
  assert.equal(windowsProxy('0x1', 'http=127.0.0.1:8001;https=127.0.0.1:17891;socks=127.0.0.1:1080'), 'http://127.0.0.1:17891');
  assert.equal(windowsProxy('0x0', '127.0.0.1:17891'), null);
  assert.equal(windowsProxy('0x1', '127.0.0.1:17891', '<local>;*.openai.com'), null);
  assert.deepEqual(await resolveProxy({ mode: 'auto' }, { platform: 'win32', env: {}, readSystem: system }),
    { label: 'windows', url: 'http://127.0.0.1:17891' });
  assert.deepEqual(await resolveProxy({ mode: 'auto' }, { platform: 'win32', env: { HTTPS_PROXY: 'localhost:3333' }, readSystem: system }),
    { label: 'environment', url: 'http://127.0.0.1:3333' });
  assert.deepEqual(await resolveProxy({ mode: 'auto' }, { platform: 'win32', env: { NO_PROXY: '.openai.com' }, readSystem: system }),
    { label: 'direct' });
  assert.deepEqual(await resolveProxy({ mode: 'local', url: 'localhost:3333' }, { platform: 'win32', env: {}, readSystem: system }),
    { label: 'manual', url: 'http://127.0.0.1:3333' });
});
test('Windows auto locates the registry executable even with a filtered Orca worker environment', () => {
  const standard = String.raw`C:\Windows\System32\reg.exe`;
  assert.equal(windowsRegistryTool({}).command, standard);
  assert.equal(windowsRegistryTool({ PATH: String.raw`D:\repo;E:\Windows\System32;D:\node` }).command,
    String.raw`E:\Windows\System32\reg.exe`);
  assert.equal(windowsRegistryTool({ SystemRoot: String.raw`D:\WinNT` }).command,
    String.raw`D:\WinNT\System32\reg.exe`);
  assert.equal(windowsRegistryTool({ PATH: String.raw`D:\workspace\Windows\System32` }).command, standard);
});
test('actual Node agent uses loopback CONNECT with no Authorization, refuses other origins', async t => {
  if (!supportedProxyRuntime()) return t.skip('Node HTTPS proxy option unavailable');
  const proxy = createServer();
  const listen = await new Promise(resolve => {
    proxy.once('error', resolve);
    proxy.listen(0, '127.0.0.1', () => resolve(null));
  });
  if (listen?.code === 'EPERM' || listen?.code === 'EACCES') return t.skip('loopback bind restricted');
  if (listen) throw listen;
  t.after(() => proxy.close());
  const requests = [];
  proxy.on('connect', (req, socket) => {
    requests.push({ target: req.url, headers: req.headers });
    socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  });
  const route = { url: 'http://127.0.0.1:' + proxy.address().port };
  const transport = costsTransport(route);
  t.after(transport.close);
  const options = { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(3000),
    headers: { Authorization: 'Bearer sk-admin-SYNTHETIC' } };
  await assert.rejects(() => transport.fetchImpl('https://example.com/v1/organization/costs', options));
  assert.equal(requests.length, 0);
  await assert.rejects(() => transport.fetchImpl(COSTS_URL, options));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].target, 'api.openai.com:443');
  assert.equal(requests[0].headers.authorization, undefined);
  assert.equal(requests[0].headers['proxy-authorization'], undefined);
});
