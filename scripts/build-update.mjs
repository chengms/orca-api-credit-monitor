// Usage: node scripts/build-update.mjs /absolute/output/orca-api-credit-monitor-update.json
// Build only from the exact checked-out release source, never from Orca's installation or data folders.
import { readFile, writeFile } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { ASSET_NAME, decodePackage } from '../lib/install-update.mjs';
const target = process.argv[2];
if (!target || !isAbsolute(target) || basename(target) !== ASSET_NAME) {
  throw new Error('Use a new absolute output path ending in ' + ASSET_NAME);
}
const paths = ['orca-plugin.json', 'worker.mjs', 'lib/core.mjs', 'lib/proxy.mjs', 'lib/updates.mjs',
  'lib/install-update.mjs', 'lib/update-orchestrator.mjs', 'panel/index.html', 'panel/app.js', 'panel/style.css'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const root = new URL('../', import.meta.url);
const m = JSON.parse(await readFile(new URL('orca-plugin.json', root), 'utf8'));
const files = await Promise.all(paths.map(async path => {
  const bytes = await readFile(new URL(path, root));
  return { path, sha256: hash(bytes), data: bytes.toString('base64') };
}));
const bytes = Buffer.from(JSON.stringify({ format: 1, version: m.version, files }) + '\n');
decodePackage(bytes, 'v' + m.version, m);
await writeFile(target, bytes, { flag: 'wx' });
console.log(hash(bytes) + '  ' + ASSET_NAME);
