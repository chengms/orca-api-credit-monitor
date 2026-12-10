import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, cpSync, symlinkSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const skipBash = { skip: process.platform === 'win32' ? 'Bash fixture requires macOS/Linux' : false }
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'credit install '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fixtures = {
    'orca-plugin.json': '{"id":"api-credit-monitor"}\n',
    'worker.mjs': 'export default ()=>{}\n',
    'lib/core.mjs': 'export const amount=1\n',
    'lib/.env': 'synthetic-not-runtime',
    'panel/index.html': '<p>test</p>',
  }
  const bundle = join(root, 'package')
  for (const [file, value] of Object.entries(fixtures)) {
    const p = join(bundle, file)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, value)
  }
  cpSync(fileURLToPath(new URL('../scripts', import.meta.url)), join(bundle, 'scripts'), { recursive: true })
  const cli = join(root, 'synthetic orca')
  const log = join(root, 'record')
  const home = join(root, 'new home')
  mkdirSync(home)
  writeFileSync(cli, [
    '#!/bin/bash',
    'printf "%s\\n" "$*" >> "$ORCA_TEST_LOG"',
    '[[ "$*" != *--approve* ]] || exit 99',
    'if [[ "$2" = install ]]; then exit "$ORCA_TEST_INSTALL"; fi',
    'if [[ "$2" = uninstall ]]; then exit "$ORCA_TEST_UNINSTALL"; fi',
    'exit 0',
    '',
  ].join('\n'))
  chmodSync(cli, 0o755)
  const dest = join(home, 'Library/Application Support/Orca Credit Monitor/plugin')
  return {
    root, bundle, home, log, dest,
    run(action, args = [], overrides = {}) {
      return spawnSync('bash', [join(bundle, 'scripts', `${action}-macos.sh`), '--orca-cli', cli, ...args], {
        encoding: 'utf8',
        env: { ...process.env, HOME: home, ORCA_TEST_LOG: log, ORCA_TEST_INSTALL: '0', ORCA_TEST_UNINSTALL: '0', ...overrides },
      })
    },
  }
}

test('mac shell dry run creates no directory and invokes no CLI', skipBash, t => {
  const f = fixture(t)
  const r = f.run('install', ['--dry-run'])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(existsSync(join(f.home, 'Library')), false)
  assert.equal(existsSync(f.log), false)
})

test('mac shell scopes native install locally and leaves approval to Orca', skipBash, t => {
  const f = fixture(t)
  const r = f.run('install', [], { ORCA_TEST_INSTALL: '3' })
  assert.equal(r.status, 3, r.stderr)
  assert.match(r.stdout, /Read the review/)
  assert.deepEqual(readFileSync(f.log, 'utf8').trim().split('\n'), [
    `plugin validate ${f.dest}`, `plugin install ${f.dest} --environment local`,
  ])
  assert.equal(existsSync(join(f.dest, 'panel/index.html')), true)
  assert.equal(existsSync(join(f.dest, 'lib/.env')), false)
})

test('mac shell refuses overwrite and refuses unlinking modified payload', skipBash, t => {
  const f = fixture(t)
  assert.equal(f.run('install', ['--stage-only']).status, 0)
  writeFileSync(join(f.bundle, 'worker.mjs'), 'export default 2\n')
  assert.equal(f.run('install').status, 1)
  assert.equal(existsSync(f.log), false)
  writeFileSync(join(f.dest, 'worker.mjs'), 'changed by user')
  assert.equal(f.run('uninstall').status, 1)
  assert.equal(readFileSync(join(f.dest, 'worker.mjs'), 'utf8'), 'changed by user')
  assert.equal(existsSync(f.log), false)
})

test('mac shell local uninstall preserves files on CLI failure and removes only staged payload on success', skipBash, t => {
  const f = fixture(t)
  assert.equal(f.run('install', ['--stage-only']).status, 0)
  assert.equal(f.run('install', ['--stage-only']).status, 0)
  assert.equal(f.run('uninstall', [], { ORCA_TEST_UNINSTALL: '1' }).status, 1)
  assert.equal(existsSync(join(f.dest, 'worker.mjs')), true)
  writeFileSync(join(f.dest, 'notes.txt'), 'Keep this file')
  assert.equal(f.run('uninstall').status, 0)
  assert.equal(existsSync(join(f.dest, 'worker.mjs')), false)
  assert.equal(readFileSync(join(f.dest, 'notes.txt'), 'utf8'), 'Keep this file')
  assert.equal(readFileSync(f.log, 'utf8'), 'plugin uninstall local.api-credit-monitor --environment local\n'.repeat(2))
})

test('mac shell dev mode uses exact folder and never unsafe uninstall', skipBash, t => {
  const f = fixture(t)
  assert.equal(f.run('install', ['--development']).status, 0)
  assert.equal(f.run('uninstall', ['--development']).status, 0)
  assert.equal(existsSync(f.dest), false)
  assert.equal(readFileSync(f.log, 'utf8'), [
    `plugin validate ${f.dest}`,
    `plugin dev load ${f.dest} --environment local`,
    `plugin dev unload ${f.dest} --environment local`,
    '',
  ].join('\n'))
})

test('mac shell refuses a linked destination and preserves external files', skipBash, t => {
  const f = fixture(t)
  mkdirSync(dirname(f.dest), { recursive: true })
  symlinkSync(f.bundle, f.dest)
  for (const action of ['install', 'uninstall']) assert.equal(f.run(action).status, 1)
  assert.equal(existsSync(join(f.bundle, 'worker.mjs')), true)
  assert.equal(existsSync(f.log), false)
})

test('Windows PowerShell stages, handles approval, and uninstalls only its files', {
  skip: process.platform !== 'win32' ? 'requires Windows PowerShell and cmd' : false,
}, t => {
  const f = fixture(t)
  const appdata = join(f.root, 'Local AppData')
  const cli = join(f.root, 'synthetic orca.cmd')
  const dest = join(appdata, 'Orca Credit Monitor', 'plugin')
  mkdirSync(appdata)
  writeFileSync(cli, [
    '@echo off',
    'echo %*>>"%ORCA_TEST_LOG%"',
    'if "%2"=="install" exit /b %ORCA_TEST_INSTALL%',
    'if "%2"=="uninstall" exit /b %ORCA_TEST_UNINSTALL%',
    'exit /b 0',
    '',
  ].join('\r\n'))
  const run = (action, args = [], env = {}) => spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-File', join(f.bundle, 'scripts', `${action}-windows.ps1`), '-OrcaCli', cli, ...args,
  ], { encoding: 'utf8', env: { ...process.env, LOCALAPPDATA: appdata, ORCA_TEST_LOG: f.log, ORCA_TEST_INSTALL: '0', ORCA_TEST_UNINSTALL: '0', ...env } })
  let r = run('install', ['-DryRun'])
  assert.equal(r.status, 0, r.stderr || String(r.error))
  assert.equal(existsSync(dest), false)
  assert.equal(existsSync(f.log), false)
  r = run('install', [], { ORCA_TEST_INSTALL: '3' })
  assert.equal(r.status, 3, r.stderr)
  assert.match(r.stdout, /exact approval command/)
  assert.equal(existsSync(join(dest, 'lib/.env')), false)
  assert.equal(existsSync(join(dest, 'worker.mjs')), true)
  writeFileSync(join(dest, 'notes.txt'), 'keep')
  assert.equal(run('uninstall', [], { ORCA_TEST_UNINSTALL: '1' }).status, 1)
  assert.equal(existsSync(join(dest, 'worker.mjs')), true)
  r = run('uninstall')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(existsSync(join(dest, 'worker.mjs')), false)
  assert.equal(readFileSync(join(dest, 'notes.txt'), 'utf8'), 'keep')
  const trace = readFileSync(f.log, 'utf8')
  assert.match(trace, /plugin install .* --environment local/)
  assert.match(trace, /plugin uninstall local\.api-credit-monitor --environment local/)
  assert.doesNotMatch(trace, /--approve/)
})
