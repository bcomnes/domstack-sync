import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

export interface DestinationClaimInfo {
  version: 1
  id: string
  destination: string
  pid: number
  startedAt: number
  kind: 'build' | 'watch'
  host?: string
  pidNamespace?: string
  bootId?: string
  processStartTime?: number
}

export interface DestinationClaimEntry extends DestinationClaimInfo {
  stale: boolean
}

interface ProcessIdentity {
  host: string
  pidNamespace: string | undefined
  bootId: string | undefined
  processStartTime: number | undefined
}

/** Reports which writer owns an overlapping destination and how to recover its claim. */
export class DestinationConflictError extends Error {
  readonly code = 'DOMSTACK_DESTINATION_IN_USE'

  readonly destination: string
  readonly owner: DestinationClaimInfo

  /** Format recovery commands for the blocking claim, even when the owner holds a different path. */
  constructor (destination: string, owner: DestinationClaimInfo, directory: string) {
    super([
      `Destination is in use by another domstack build or watcher: ${JSON.stringify(destination)}`,
      `Owner: ${owner.kind}, PID ${owner.pid}, destination ${JSON.stringify(owner.destination)}, claim ${owner.id}.`,
      'Stop the owning process and retry. If it exited without releasing the claim:',
      `  domstack-sync claims inspect ${owner.id}`,
      `  domstack-sync claims clear ${owner.id}`,
      `Claim store: ${JSON.stringify(directory)}. Pass --directory with this path if it is not the default store.`,
    ].join('\n'))
    this.name = 'DestinationConflictError'
    this.destination = destination
    this.owner = owner
  }
}

/** Choose a per-user store that stays the same across shells with different temporary directories. */
function defaultDirectory (): string {
  const uid = process.getuid?.()
  return uid === undefined
    ? join(homedir(), 'AppData', 'Local', 'domstack', 'claims')
    : join('/tmp', `domstack-destination-claims-${uid}`)
}

/** Identify the expected errno without treating unrelated filesystem or process errors as recoverable. */
function hasCode (error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === code
}

/** Resolve symlink aliases through the closest existing ancestor, even before output is created. */
async function canonicalPath (path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error
    // An existing dangling symlink cannot be treated as a missing component.
    try {
      await lstat(path)
    } catch (statError) {
      if (!hasCode(statError, 'ENOENT')) throw statError
      const parent = dirname(path)
      if (parent !== path) return join(await canonicalPath(parent), basename(path))
    }
    throw error
  }
}

/** Compare path components, folding case and Unicode conservatively on macOS and Windows. */
function inside (parent: string, child: string): boolean {
  if (process.platform === 'darwin' || process.platform === 'win32') {
    parent = parent.normalize('NFC').toLowerCase()
    child = child.normalize('NFC').toLowerCase()
  }
  const remainder = relative(parent, child)
  return remainder === '' || (!isAbsolute(remainder) && remainder !== '..' && !remainder.startsWith(`..${sep}`))
}

/** Treat identical destinations and either nesting order as conflicts, but not sibling paths. */
function overlaps (a: string, b: string): boolean {
  return inside(a, b) || inside(b, a)
}

/** Validate optional string identity metadata on a stored claim. */
function isOptionalNonEmptyString (value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && value.length > 0)
}

/** Validate optional non-negative integer metadata on a stored claim. */
function isOptionalNonNegativeSafeInt (value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
}

/** Extract Linux procfs field 22 (starttime in clock ticks since boot) for PID-reuse detection. */
function parseLinuxProcessStartTime (stat: string): number | undefined {
  const endOfComm = stat.lastIndexOf(')')
  if (endOfComm < 0) return undefined
  const fields = stat.slice(endOfComm + 1).trim().split(/\s+/)
  const raw = fields[19]
  if (!raw || !/^\d+$/.test(raw)) return undefined
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/** Read a Linux process's kernel start time; returns null on ENOENT and undefined if unavailable. */
async function readLinuxProcessStartTime (pid: number): Promise<number | null | undefined> {
  if (process.platform !== 'linux') return undefined
  try {
    return parseLinuxProcessStartTime(await readFile(`/proc/${pid}/stat`, 'utf8'))
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return null
    return undefined
  }
}

let cachedIdentity: Promise<ProcessIdentity> | undefined

/** Capture local host, PID namespace, boot ID, and process start time once per process. */
function getProcessIdentity (): Promise<ProcessIdentity> {
  return (cachedIdentity ??= (async () => {
    const host = hostname()
    if (process.platform !== 'linux') {
      return { host, pidNamespace: undefined, bootId: undefined, processStartTime: undefined }
    }
    const [pidNamespace, bootId, processStartTime] = await Promise.all([
      readlink('/proc/self/ns/pid').catch(() => undefined),
      readFile('/proc/sys/kernel/random/boot_id', 'utf8').then(text => text.trim() || undefined, () => undefined),
      readLinuxProcessStartTime(process.pid).then(value => value ?? undefined),
    ])
    return { host, pidNamespace, bootId, processStartTime }
  })())
}

/** Return true only when the recorded claim owner is provably no longer running. */
async function isOwnerDead (owner: DestinationClaimInfo): Promise<boolean> {
  const identity = await getProcessIdentity()
  if (owner.host !== undefined && owner.host !== identity.host) return false
  if (owner.pidNamespace !== undefined && owner.pidNamespace !== identity.pidNamespace) return false
  if (owner.bootId !== undefined && identity.bootId !== undefined && owner.bootId !== identity.bootId) return true
  if (owner.pid === process.pid) {
    if (owner.processStartTime !== undefined && identity.processStartTime !== undefined) {
      return owner.processStartTime !== identity.processStartTime
    }
    return false
  }
  try {
    process.kill(owner.pid, 0)
  } catch (error) {
    if (hasCode(error, 'ESRCH')) return true
    if (hasCode(error, 'EPERM')) return false
    throw error
  }
  if (owner.processStartTime !== undefined && identity.processStartTime !== undefined) {
    const liveStartTime = await readLinuxProcessStartTime(owner.pid)
    if (liveStartTime === null) return true
    if (liveStartTime !== undefined && liveStartTime !== owner.processStartTime) return true
  }
  return false
}

/** Validate a stored claim against its filename and the values safe for a local PID probe. */
function isRecord (value: unknown, id: string): value is DestinationClaimInfo {
  if (!value || typeof value !== 'object') return false
  const record = value as Partial<DestinationClaimInfo>
  return record.version === 1 && record.id === id &&
    typeof record.destination === 'string' && isAbsolute(record.destination) &&
    typeof record.pid === 'number' && Number.isInteger(record.pid) && record.pid > 0 && record.pid <= 0x7fffffff &&
    typeof record.startedAt === 'number' && Number.isSafeInteger(record.startedAt) && record.startedAt >= 0 &&
    (record.kind === 'build' || record.kind === 'watch') &&
    isOptionalNonEmptyString(record.host) &&
    isOptionalNonEmptyString(record.pidNamespace) &&
    isOptionalNonEmptyString(record.bootId) &&
    isOptionalNonNegativeSafeInt(record.processStartTime)
}

/** Coordinate cooperating output writers in one private, local store and PID namespace. */
export function createDestinationClaimRegistry ({ directory = defaultDirectory() }: { directory?: string } = {}) {
  directory = resolve(directory)
  const gate = join(directory, 'gate')

  /** Require a real directory and verify owner-only access on platforms with POSIX permissions. */
  async function checkDirectory (create: boolean): Promise<void> {
    if (create) await mkdir(directory, { recursive: true, mode: 0o700 })
    const stat = await lstat(directory)
    const uid = process.getuid?.()
    if (!stat.isDirectory() || (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077) !== 0))) {
      throw new Error(`Destination claim store must be a private directory: ${JSON.stringify(directory)}`)
    }
  }

  /** Map a validated claim ID to one record within the store, never to an arbitrary path. */
  function recordPath (id: string): string {
    if (id.length !== 36 || !idPattern.test(id)) throw new Error('Invalid destination claim ID')
    return join(directory, `${id}.json`)
  }

  /** Read a regular claim file and fail closed if its contents cannot establish ownership. */
  async function read (id: string): Promise<DestinationClaimInfo> {
    const path = recordPath(id)
    if (!(await lstat(path)).isFile()) throw new Error(`Not a regular claim record: ${JSON.stringify(path)}`)
    let data: unknown
    try {
      data = JSON.parse(await readFile(path, 'utf8'))
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
    if (!isRecord(data, id)) {
      throw new Error(`Invalid destination claim ${id} in ${JSON.stringify(directory)}. Stop all writers using this store before offline repair.`)
    }
    return data
  }

  /** Serialize claim mutations under the registry gate without stealing an apparently abandoned gate. */
  async function transact<T> (operation: () => Promise<T>, create = false): Promise<T> {
    await checkDirectory(create)
    for (let attempt = 0; ; attempt++) {
      try {
        await mkdir(gate, { mode: 0o700 })
        break
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error
        if (attempt === 100) {
          throw new Error(`Destination claim gate is busy: ${JSON.stringify(gate)}. Retry first. If stuck, stop all writers using this store before running domstack-sync claims repair --offline gate.`)
        }
        await delay(25)
      }
    }
    try {
      return await operation()
    } finally {
      await rmdir(gate)
    }
  }

  return {
    directory,
    /** Acquire a non-overlapping destination before cleaning or writing any output. */
    async claim (path: string, kind: DestinationClaimInfo['kind'] = 'build') {
      const destination = await canonicalPath(resolve(path))
      const namespace = await canonicalPath(directory)
      if (overlaps(namespace, destination)) throw new Error(`Destination overlaps the claim store: ${JSON.stringify(destination)}`)
      const identity = await getProcessIdentity()
      const info: DestinationClaimInfo = {
        version: 1,
        id: randomUUID(),
        destination,
        pid: process.pid,
        startedAt: Date.now(),
        kind,
        ...(identity.host ? { host: identity.host } : {}),
        ...(identity.pidNamespace ? { pidNamespace: identity.pidNamespace } : {}),
        ...(identity.bootId ? { bootId: identity.bootId } : {}),
        ...(identity.processStartTime !== undefined ? { processStartTime: identity.processStartTime } : {}),
      }
      await transact(async () => {
        for (const file of await readdir(directory)) {
          if (!file.endsWith('.json')) continue
          const id = file.slice(0, -5)
          const owner = await read(id)
          if (!overlaps(owner.destination, destination)) continue
          if (await isOwnerDead(owner)) {
            await rm(recordPath(id), { force: true })
            continue
          }
          throw new DestinationConflictError(destination, owner, directory)
        }
        const temp = join(directory, `.${info.id}.tmp`)
        try {
          await writeFile(temp, JSON.stringify(info), { flag: 'wx', mode: 0o600 })
          await rename(temp, recordPath(info.id))
        } finally {
          await rm(temp, { force: true })
        }
      }, true)
      let release: Promise<void> | undefined
      return {
        ...info,
        /** Release only this claim after writes drain; failed releases can be retried. */
        release: () => (release ??= transact(async () => {
          await rm(recordPath(info.id), { force: true })
        }).catch(error => {
          release = undefined
          throw error
        })),
      }
    },
    /** List all stored claims with whether each owner appears stale, without modifying them. */
    async list (): Promise<DestinationClaimEntry[]> {
      try {
        await checkDirectory(false)
      } catch (error) {
        if (hasCode(error, 'ENOENT')) return []
        throw error
      }
      const entries: DestinationClaimEntry[] = []
      for (const file of await readdir(directory)) {
        if (!file.endsWith('.json')) continue
        const id = file.slice(0, -5)
        let owner: DestinationClaimInfo
        try {
          owner = await read(id)
        } catch (error) {
          if (hasCode(error, 'ENOENT')) continue
          throw error
        }
        entries.push({ ...owner, stale: await isOwnerDead(owner) })
      }
      return entries.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))
    },
    /** Read the owner metadata for a claim without changing or reclaiming it. */
    async inspect (id: string) {
      await checkDirectory(false)
      return read(id)
    },
    /** Remove a claim only after confirming under the gate that its recorded owner is no longer running. */
    async clear (id: string) {
      await transact(async () => {
        const owner = await read(id)
        if (await isOwnerDead(owner)) {
          await rm(recordPath(id))
          return
        }
        throw new Error(`Cannot clear claim ${id}: PID ${owner.pid} may still be running. Stop the owner first. If the PID was reused, stop all writers using this store before running domstack-sync claims repair --offline ${id}.`)
      })
    },
    /**
     * Preview or quarantine one registry entry without touching generated output.
     * The caller must stop all writers and prevent restarts before confirming.
     */
    async repairOffline (target: string, { confirm = false } = {}) {
      await checkDirectory(false)
      const path = target === 'gate' ? gate : recordPath(target)
      const stat = await lstat(path)
      // Quarantine only the requested entry; do not follow links or touch output.
      if (target === 'gate' ? !stat.isDirectory() : !stat.isFile()) {
        throw new Error(`Unexpected repair target: ${JSON.stringify(path)}`)
      }
      const backup = join(directory, `.recovered-${randomUUID()}`)
      if (confirm) await rename(path, backup)
      return { path, backup, repaired: confirm }
    },
  }
}
