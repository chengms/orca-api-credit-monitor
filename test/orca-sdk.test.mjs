import test from 'node:test';
import assert from 'node:assert/strict';
import * as plugin from '../worker.mjs';

let sdk;
try { sdk = await import('orca/testing'); } catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND' || !String(error.message).includes("'orca'")) throw error;
}
test('Orca SDK: validate actual host-method contracts and worker activation', {
  skip: sdk ? false : 'Run with Orca plugin test . to load the packaged SDK'
}, async () => {
  const host = sdk.mockHost({ capabilities: ['storage:own', 'secrets:own', 'notifications:show'] });
  const worker = await sdk.mountWorker(plugin, { host, commands: ['apiCredit.details', 'apiCredit.refresh'] });
  try {
    await host.idle();
    const initial = await worker.request('credits.state');
    assert.notEqual(initial.mode, 'demo');
    const res = await worker.request('credits.setMode', { mode: 'demo', demoTier: 'critical' });
    assert.equal(res.ok, true);
    await host.idle();
    const live = await worker.request('credits.state');
    assert.equal(live.balance.remainingUsd, '1.89');
    const updates = host.callsOf('statusBar.update');
    assert.ok(updates.some(x => x.id === 'api-credit' && x.tone === 'danger' && /演示/.test(x.text)));
    assert.deepEqual(worker.refusals, []);
  } finally {
    await worker.deactivate();
  }
});
