import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { createDestinationClaimRegistry, DestinationConflictError } from './destination-claims.ts'

/** Give each test a private claim store and an output path that does not yet exist. */
async function fixture (t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'domstack-claims-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, 'claims')
  const registry = createDestinationClaimRegistry({ directory })
  return { root, directory, registry, dest: join(root, 'public') }
}

test('serializes competing claims, detects nested paths in either order, and allows siblings', async t => {
  const { registry, root, dest } = await fixture(t)
  const alias = join(root, 'alias')
  await symlink(root, alias, 'junction')
  const results = await Promise.allSettled([registry.claim(dest), registry.claim(join(alias, 'public'))])
  const owner = results.find(result => result.status === 'fulfilled')?.value
  assert.ok(owner)
  const conflict = results.find(result => result.status === 'rejected')?.reason
  assert.ok(conflict instanceof DestinationConflictError)
  assert.equal(conflict.owner.id, owner.id)
  assert.match(conflict.message, new RegExp(`domstack-sync claims clear ${owner.id}`))
  const child = join(dest, 'docs')
  await assert.rejects(registry.claim(child), DestinationConflictError)
  await owner.release()
  const nested = await registry.claim(child)
  await assert.rejects(registry.claim(dest), DestinationConflictError)
  const sibling = await registry.claim(join(dest, 'blog'))
  await sibling.release()
  await nested.release()
  await assert.rejects(access(dest), { code: 'ENOENT' })
})

test('protects live and paused owners, and auto-reclaims crashed claims on the next claim', { timeout: 10000 }, async t => {
  const { directory, registry, dest } = await fixture(t)
  const moduleUrl = new URL('./destination-claims.ts', import.meta.url).href
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createDestinationClaimRegistry } from ${JSON.stringify(moduleUrl)}
    const registry = createDestinationClaimRegistry({ directory: process.argv[1] })
    process.send((await registry.claim(process.argv[2], 'watch')).id)
    setInterval(() => {}, 1000)
  `, directory, dest], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
  const exited = once(child, 'exit')
  let id: unknown
  try {
    ;[id] = await Promise.race([
      once(child, 'message'),
      exited.then(() => { throw new Error('Owner exited before acquiring claim') }),
    ])
    assert.equal(typeof id, 'string')
    if (typeof id !== 'string') throw new Error('Invalid owner claim ID')
    if (process.platform !== 'win32') assert.equal(child.kill('SIGSTOP'), true)
    await assert.rejects(registry.clear(id), /may still be running/)
    await assert.rejects(registry.claim(dest), DestinationConflictError)
    const liveEntries = await registry.list()
    assert.equal(liveEntries.length, 1)
    assert.equal(liveEntries[0]?.id, id)
    assert.equal(liveEntries[0]?.stale, false)
  } finally {
    child.kill('SIGKILL')
    await exited
  }
  if (typeof id !== 'string') throw new Error('Invalid owner claim ID')
  assert.equal((await registry.inspect(id)).pid, child.pid)
  const staleEntries = await registry.list()
  assert.equal(staleEntries.length, 1)
  assert.equal(staleEntries[0]?.id, id)
  assert.equal(staleEntries[0]?.stale, true)
  const next = await registry.claim(dest)
  assert.notEqual(next.id, id)
  await assert.rejects(registry.inspect(id), { code: 'ENOENT' })
  await assert.rejects(registry.clear(id), { code: 'ENOENT' })
  assert.equal((await registry.inspect(next.id)).id, next.id)
  await next.release()
  assert.deepEqual(await registry.list(), [])
})

test('clears dead claims manually and fails closed for mismatched host or PID namespace', { timeout: 10000 }, async t => {
  const { directory, registry, dest } = await fixture(t)
  await mkdir(directory, { mode: 0o700 })

  // Spawn and kill a process to guarantee a dead PID that is unlikely to be immediately reused.
  const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  await once(dead, 'exit')
  assert.ok(dead.pid)
  const deadPid = dead.pid

  // Legacy v1 record (no host/namespace metadata) with a dead PID can be cleared manually.
  const legacyId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  await writeFile(join(directory, `${legacyId}.json`), JSON.stringify({
    version: 1,
    id: legacyId,
    destination: dest,
    pid: deadPid,
    startedAt: Date.now(),
    kind: 'build',
  }), { mode: 0o600 })
  await registry.clear(legacyId)
  await assert.rejects(registry.inspect(legacyId), { code: 'ENOENT' })

  // A record from a different host must fail closed even when the PID is absent locally.
  const remoteId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
  await writeFile(join(directory, `${remoteId}.json`), JSON.stringify({
    version: 1,
    id: remoteId,
    destination: dest,
    pid: deadPid,
    startedAt: Date.now(),
    kind: 'watch',
    host: 'definitely-another-host.invalid',
  }), { mode: 0o600 })
  await assert.rejects(registry.claim(dest), DestinationConflictError)
  await assert.rejects(registry.clear(remoteId), /may still be running/)
  assert.equal((await registry.list())[0]?.stale, false)
  await registry.repairOffline(remoteId, { confirm: true })

  // A record from a different PID namespace must also fail closed.
  const otherNsId = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
  await writeFile(join(directory, `${otherNsId}.json`), JSON.stringify({
    version: 1,
    id: otherNsId,
    destination: dest,
    pid: deadPid,
    startedAt: Date.now(),
    kind: 'watch',
    pidNamespace: 'pid:[9999999999]',
  }), { mode: 0o600 })
  await assert.rejects(registry.claim(dest), DestinationConflictError)
  await assert.rejects(registry.clear(otherNsId), /may still be running/)
  await registry.repairOffline(otherNsId, { confirm: true })
})

test('fails closed for malformed records and abandoned gates; repair previews before quarantining', async t => {
  const { directory, registry, dest } = await fixture(t)
  await mkdir(directory, { mode: 0o700 })
  const id = '12345678-1234-1234-1234-123456789abc'
  await writeFile(join(directory, `${id}.json`), '{')
  await assert.rejects(registry.claim(dest), /Invalid destination claim/)
  assert.equal((await registry.repairOffline(id)).repaired, false)
  await access(join(directory, `${id}.json`))
  await access((await registry.repairOffline(id, { confirm: true })).backup)
  await mkdir(join(directory, 'gate'))
  await assert.rejects(registry.claim(dest), /claims repair --offline gate/)
  await access((await registry.repairOffline('gate', { confirm: true })).backup)
  const owner = await registry.claim(dest)
  await owner.release()
})
