import { rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { decodePackage, fetchAsset, reviewFingerprint, stagePackage } from './install-update.mjs';

const errorCodes = new Set(['asset_invalid', 'asset_hash', 'asset_size', 'asset_origin',
  'asset_network', 'manual_review', 'unsupported_install', 'timeout']);
export function makeInstaller({ latest, manifest, connect, run, now = Date.now, stage = stagePackage,
  cleanup = dir => rm(dir, { recursive: true, force: true }), review = reviewFingerprint }) {
  let pending = null;
  let busy = false, stopped = false;
  let aborter;
  async function discard() {
    const old = pending;
    pending = null;
    if (old) {
      clearTimeout(old.timer);
      await cleanup(old.dir).catch(() => {});
    }
  }
  async function install(tag, requestToken = null) {
    if (stopped || busy) return { result: 'busy' };
    busy = true;
    const existing = pending;
    let dir = null;
    let timeout;
    try {
      if (requestToken !== null) {
        if (!existing || existing.token !== requestToken || existing.tag !== tag || now() >= existing.expires) {
          return { result: 'expired' };
        }
        const latestNow = latest();
        if (latestNow?.tag !== tag || latestNow.asset?.sha256 !== existing.digest) {
          await discard();
          return { result: 'expired' };
        }
        clearTimeout(existing.timer);
        pending = null;
        dir = existing.dir;
        const r = await run(dir, existing.fingerprint);
        return { result: r.ok ? 'installed' : 'install_failed' };
      }
      const release = latest();
      if (release?.tag !== tag || !release?.asset) return { result: 'unavailable' };
      await discard();
      const controller = new AbortController();
      aborter = controller;
      const deadline = new Promise((_, reject) => {
        timeout = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, 20_000);
      });
      const task = async () => {
        const connection = await connect(controller.signal);
        try { return await fetchAsset(release.asset, connection.fetchImpl, controller.signal); }
        finally { connection.close(); }
      };
      const bytes = await Promise.race([task(), deadline]);
      clearTimeout(timeout);
      if (stopped) return { result: 'unavailable' };
      const files = decodePackage(bytes, tag, await manifest());
      dir = await stage(files);
      if (stopped) return { result: 'unavailable' };
      const r = await run(dir, null);
      if (r.ok) return { result: 'installed' };
      const fingerprint = r.code === 3 ? review(r.stdout, r.stderr) : null;
      if (!fingerprint || stopped) return { result: 'install_failed' };
      const token = randomUUID();
      const expiryTimer = setTimeout(() => { if (pending?.token === token) void discard(); }, 600_000);
      expiryTimer.unref?.();
      pending = { dir, token, fingerprint, tag, digest: release.asset.sha256, expires: now() + 600_000, timer: expiryTimer };
      dir = null;
      return { result: 'review', token };
    } catch (e) {
      return { result: errorCodes.has(e?.message) ? e.message : 'install_failed' };
    } finally {
      clearTimeout(timeout);
      aborter?.abort(); aborter = undefined;
      if (dir) await cleanup(dir).catch(() => {});
      busy = false;
    }
  }
  return {
    install,
    cancel: async token => {
      if (pending?.token === token && !busy) await discard();
    },
    stop() { stopped = true; aborter?.abort(); void discard(); }
  };
}
