// dsh-session-actions — Host half.
//
// DSH deliberately has no Session-delete primitive: a Session can be archived
// but never removed, and the shipped workspace README says so explicitly.
// This plugin adds one guarded destructive operation on top of that:
// permanently delete an idle Session once its owner releases it.
//
// The operation starts from the row's confirmation dialog and accepts both
// archived and unarchived sessions.
//
// The Host owns the filesystem operation and exposes one authenticated HTTP
// route for the browser half. The route lives outside /api so it cannot be
// confused with a generated Typert Remote endpoint.

import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'

export const name = 'dsh-session-actions'

const DEFAULT_ROUTE = '/plugin/session-actions/delete'
const MAX_BODY_BYTES = 64 * 1024

/** One in-flight deletion per storage root and Session, before any side effects. */
const inFlight = new Set()

// ── path encoding (mirrors @deepseek-ai/dsh-session-persistence-jsonl) ──────
// The backend's session directory name is a stable, documented projection of
// the header cwd + Session id. We reproduce it instead of importing the
// package: a plugin installed into a profile cannot resolve @deepseek-ai/*
// bare imports, and the encoding is part of the on-disk format.

function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

function dshHome(options) {
  return resolve(options.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh'))
}

function sessionsRoot(options) {
  return resolve(options.sessionsRoot || join(dshHome(options), 'sessions'))
}

function sessionDirectory(root, header, sessionId) {
  const key = header.cwd === undefined ? '_no-cwd' : projectKey(header.cwd)
  const dir = join(root, key, encodeSegment(String(sessionId)))
  const fence = root.endsWith(sep) ? root : root + sep
  if (!isAbsolute(dir) || !dir.startsWith(fence)) {
    throw new Error('refusing a session path outside the configured sessions root')
  }
  return dir
}

// ── errors ──────────────────────────────────────────────────────────────────

class DeleteError extends Error {
  constructor(code, status, message) {
    super(message)
    this.name = 'ArchiveDeleteError'
    this.code = code
    this.status = status
  }
}

// ── core operation ──────────────────────────────────────────────────────────

function pendingDeleteDirectory(options, root, id) {
  const key = createHash('sha256').update(JSON.stringify([root, id])).digest('hex')
  return join(dshHome(options), 'storages', 'session_actions', 'pending-deletes', key)
}

async function hasPendingDelete(marker) {
  let info
  try {
    info = await lstat(marker)
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
  if (!info.isDirectory()) throw new Error('invalid pending session deletion marker')
  return true
}

async function markPendingDelete(marker) {
  await mkdir(dirname(marker), { recursive: true, mode: 0o700 })
  try {
    await mkdir(marker, { mode: 0o700 })
  } catch (error) {
    if (error.code !== 'EEXIST' || !(await hasPendingDelete(marker))) throw error
  }
}

async function clearPendingDelete(marker) {
  try {
    await rmdir(marker)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function openDeleteWriter(persistence, id) {
  try {
    return await persistence.open(id, 'write')
  } catch (error) {
    if (error?.name === 'SessionPersistenceNotFoundError') {
      throw new DeleteError('busy', 409, 'session storage changed during deletion; retry')
    }
    if (error?.name === 'SessionAlreadyOwnedError') {
      throw new DeleteError('locked', 423, 'the session still has a writer')
    }
    throw error
  }
}

// Only a new explicit confirmation can create a queue entry. Earlier retry
// markers do not authorize background deletion. Keep queue entries isolated
// by persistence root and immutable session generation.
function queueDirectory(options) {
  const rootKey = createHash('sha256').update(sessionsRoot(options)).digest('hex')
  return join(dshHome(options), 'storages', 'session_actions', 'queued-deletes', rootKey)
}

function queueName(id, createdAt) {
  return createHash('sha256').update(JSON.stringify([id, createdAt])).digest('hex') + '.json'
}

async function queueLocalDelete(scoped, id, snapshot, options) {
  const registry = scoped.workspaceRegistry
  const owner = scoped.get('agents')?.get(id)
  const createdAt = snapshot?.header?.createdAt
  if (!Number.isFinite(createdAt) || owner?.session?.id !== id || owner.session.header?.createdAt !== createdAt ||
      typeof registry.archiveSession !== 'function') {
    throw new DeleteError('locked', 423, 'the session writer belongs to another owner')
  }
  if (owner.status !== 'idle') throw new DeleteError('active', 409, 'the session is running')
  const dir = queueDirectory(options)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const staged = join(dir, randomUUID() + '.tmp')
  let archivedHere = false
  try {
    await writeFile(staged, JSON.stringify({ id, createdAt }), { flag: 'wx', mode: 0o600 })
    // The registry checks activity again and gates new work on archived sessions.
    const wasArchived = registry.archivedSessionIds.includes(id)
    await registry.archiveSession(id)
    archivedHere = !wasArchived
    await rename(staged, join(dir, queueName(id, createdAt)))
  } catch (error) {
    if (archivedHere) await registry.unarchiveSession(id)
    if (error?.name === 'WorkspaceActiveSessionError') throw new DeleteError('active', 409, 'the session has active work')
    throw error
  } finally {
    await rm(staged, { force: true })
  }
  return { sessionId: id, removed: false, queued: true }
}

async function sweepQueuedDeletes(scoped, options, isClosed) {
  const dir = queueDirectory(options)
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  for (const entry of entries) {
    if (isClosed()) return
    if (!entry.isFile() || !/^[0-9a-f]{64}\.json$/.test(entry.name)) continue
    const file = join(dir, entry.name)
    try {
      const { id, createdAt } = JSON.parse(await readFile(file, 'utf8'))
      if (typeof id !== 'string' || !Number.isFinite(createdAt) || queueName(id, createdAt) !== entry.name) continue
      if (scoped.workspaceRegistry.archivedSessionIds.includes(id)) {
        if (scoped.get('agents')?.get(id)) continue
        await deleteSession(scoped, id, options, { queuedGeneration: createdAt })
      }
      await rm(file, { force: true })
    } catch (error) {
      if (error.code === 'ENOENT' || ['active', 'locked', 'busy'].includes(error.code)) continue
      if (error.code === 'not-found' || error.code === 'superseded') await rm(file, { force: true })
      else scoped.logger?.warn?.(`[dsh-session-actions] queued cleanup: ${error.message}`)
    }
  }
}

function startQueueWorker(scoped, options) {
  let closed = false
  let timer
  let running
  const poll = () => {
    running = sweepQueuedDeletes(scoped, options, () => closed)
      .catch(error => scoped.logger?.warn?.(`[dsh-session-actions] queued cleanup: ${error.message}`))
      .finally(() => {
        if (!closed) { timer = setTimeout(poll, 5000); timer.unref?.() }
      })
  }
  poll()
  return async () => { closed = true; clearTimeout(timer); await running }
}

/**
 * Delete a non-running Session. An on-disk marker written before deletion
 * allows a retry even if the log and live entry are already gone.
 * Only an explicit retry for the same id resumes pending cleanup.
 */
export async function deleteSession(scoped, sessionId, options, { deferIfOwned = false, queuedGeneration } = {}) {
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.includes('\0')) {
    throw new DeleteError('bad-request', 400, 'sessionId must be a non-empty string')
  }
  const id = sessionId
  const root = sessionsRoot(options)
  const key = JSON.stringify([root, id])
  if (inFlight.has(key)) throw new DeleteError('busy', 409, 'another delete is already in progress')
  inFlight.add(key)
  let writer
  try {
    const registry = scoped.workspaceRegistry
    if (registry === undefined) throw new DeleteError('unavailable', 503, 'Workspace registry is unavailable')

    const liveAgent = scoped.get('agents')?.get(id)
    if (liveAgent !== undefined && liveAgent.status !== 'idle') {
      throw new DeleteError('active', 409, 'the session is currently running')
    }

    const store = scoped.get('sessions')?.store
    const liveEntry = store?.get?.(id)
    const persistence = scoped.get('sessionPersistence')
    const marker = pendingDeleteDirectory(options, root, id)
    const pending = await hasPendingDelete(marker)
    if (persistence === undefined) {
      throw new DeleteError('unavailable', 503, 'Session persistence is unavailable')
    }
    const snapshot = await persistence.stat(id)
    const wasArchived = registry.archivedSessionIds.includes(id)
    if (!pending && snapshot === undefined && liveEntry === undefined && liveAgent === undefined && !wasArchived) {
      throw new DeleteError('not-found', 404, 'no such session')
    }

    const checkGeneration = header => {
      if (queuedGeneration !== undefined && (!registry.archivedSessionIds.includes(id) ||
          (header !== undefined && header.createdAt !== queuedGeneration))) {
        throw new DeleteError('superseded', 409, 'the original archived session is no longer queued')
      }
    }
    checkGeneration(snapshot?.header)
    if (snapshot !== undefined) {
      try {
        writer = await openDeleteWriter(persistence, id)
      } catch (error) {
        if (error.code === 'locked' && deferIfOwned) return await queueLocalDelete(scoped, id, snapshot, options)
        throw error
      }
    }
    // DSH 0.2 gives only the owner of an Agent its lifecycle handle. Taking
    // down its scope would leave a registered agent with a damaged context.
    const assertAvailable = () => {
      checkGeneration(writer?.header ?? snapshot?.header)
      const agent = scoped.get('agents')?.get(id)
      if (agent !== undefined) {
        const running = agent.status !== 'idle'
        throw new DeleteError(running ? 'active' : 'locked', running ? 409 : 423,
          running ? 'the session is currently running' : 'the session is retained by a live agent')
      }
      if (store?.get?.(id) !== liveEntry) {
        throw new DeleteError('active', 409, 'the session is changing state')
      }
    }
    assertAvailable()
    await markPendingDelete(marker)
    // The JSONL lock lives inside the session directory. Atomically move the
    // whole directory (including its lock) before recursively unlinking it.
    // The extra level keeps it outside the provider's project/session layout.
    const hash = createHash('sha256').update(id).digest('hex')
    const trash = join(root, '.dsh-session-actions-trash', 'logs', hash)
    let removed = false
    if (writer !== undefined) {
      const dir = sessionDirectory(root, writer.header ?? snapshot.header, id)
      await mkdir(dirname(trash), { recursive: true, mode: 0o700 })
      assertAvailable()
      // Treat a stale stat as an error: never detach a row on a guessed path.
      await rename(dir, trash)
      removed = true
    }
    if (store?.get?.(id) === liveEntry) await liveEntry?.detach?.()
    const heldWriter = writer
    writer = undefined
    await heldWriter?.close()
    await rm(trash, { recursive: true, force: true })

    // Projection cleanup is best-effort. Only use a literal, single filename.
    if (!/[\\/:]/.test(id)) {
      await rm(join(dshHome(options), 'storages', 'session_projcache', 'sessions', `${id}.json`), {
        force: true
      }).catch(() => {})
    }

    // The filtered workspace view can hide stale raw membership, so visit
    // every workspace. Keep the marker until both registry steps succeed.
    for (const workspace of registry.list()) {
      if (typeof workspace.detachSession === 'function') await workspace.detachSession(id)
    }
    await registry.unarchiveSession(id)
    await clearPendingDelete(marker)

    return { sessionId: id, removed }
  } finally {
    try {
      await writer?.close()
    } finally {
      inFlight.delete(key)
    }
  }
}

// ── HTTP surface ────────────────────────────────────────────────────────────

async function readJsonBody(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new DeleteError('payload-too-large', 413, 'request body is too large')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new DeleteError('bad-request', 400, 'request body must be JSON')
  }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body)
  })
  res.end(body)
}

function rejectionMessage(status) {
  return status === 403 ? 'forbidden' : 'unauthorized'
}

function makeHandler(scoped, options) {
  return async function handleArchiveDelete(req, res) {
    try {
      // Host/Origin fence + browser-session authentication, shared with every
      // other Host API. Without the browser cookie this route is closed.
      const connection = scoped.connection
      const rejection = connection === undefined ? undefined : connection.requestRejection(req)
      if (rejection !== undefined) {
        res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(rejectionMessage(rejection))
        return
      }

      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'text/plain; charset=utf-8' })
        res.end('method not allowed')
        return
      }

      const body = await readJsonBody(req)
      const result = await deleteSession(scoped, body?.sessionId, options, { deferIfOwned: body?.deferIfOwned === true })
      sendJson(res, result.queued ? 202 : 200, { ok: true, ...result })
    } catch (error) {
      if (error instanceof DeleteError) {
        sendJson(res, error.status, { ok: false, code: error.code, message: error.message })
        return
      }
      const logger = scoped.logger
      if (logger !== undefined && typeof logger.warn === 'function') logger.warn(`[dsh-session-actions] ${String(error)}`)
      else console.error('[dsh-session-actions]', error)
      sendJson(res, 500, {
        ok: false,
        code: 'internal',
        message: 'failed to delete the session'
      })
    }
  }
}

/**
 * Mount the Host half: one exact route, owned by this plugin's fiber.
 *
 * @param {object} ctx Cordis context.
 * @param {object} [config] Plugin options.
 * @param {string} [config.route] Route path, default `/plugin/session-actions/delete`.
 * @param {string} [config.sessionsRoot] Override the JSONL persistence root.
 * @param {string} [config.dshHome] Override the DSH home used for the cache path.
 */
export function apply(ctx, config = {}) {
  const options = {
    route: typeof config.route === 'string' && config.route.startsWith('/') ? config.route : DEFAULT_ROUTE,
    sessionsRoot: typeof config.sessionsRoot === 'string' ? config.sessionsRoot : undefined,
    dshHome: typeof config.dshHome === 'string' ? config.dshHome : undefined
  }

  ctx.inject(['webServer', 'connection', 'workspaceRegistry'], (scoped) => {
    const handler = makeHandler(scoped, options)
    scoped.effect(() => startQueueWorker(scoped, options), 'dsh-session-actions: queued cleanup')
    scoped.effect(
      () =>
        scoped.webServer.register({
          kind: 'exact',
          path: options.route,
          handler
        }),
      `dsh-session-actions: ${options.route}`
    )
  })
}

export const __test = {
  DeleteError,
  deleteSession,
  encodeSegment,
  makeHandler,
  projectKey,
  sessionDirectory,
  sessionsRoot,
  sweepQueuedDeletes
}
