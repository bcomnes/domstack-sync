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

test('refuses live owners and keeps crashed claims until explicitly cleared', { timeout: 10000 }, async t => {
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
  } finally {
    child.kill('SIGKILL')
    await exited
  }
  if (typeof id !== 'string') throw new Error('Invalid owner claim ID')
  assert.equal((await registry.inspect(id)).pid, child.pid)
  await assert.rejects(registry.claim(dest), DestinationConflictError)
  await registry.clear(id)
  const next = await registry.claim(dest)
  await assert.rejects(registry.clear(id), { code: 'ENOENT' })
  assert.equal((await registry.inspect(next.id)).id, next.id)
  await next.release()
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
