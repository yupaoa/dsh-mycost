// dsh-mycost — host half.
//
// Inputs are documented harness seams only: the `session/event` feed (with the
// `request/context` and `assistant/message` payloads it carries) and the
// Connection RPC channel below. Nothing here reads a harness-internal file.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { appendFileSync, mkdirSync } from 'node:fs'

import z from '@deepseek-ai/schemastery'

import { createStore } from './store.js'
import { BUCKETS, cutoffDay, dailySeries, formatTokens, makeRow, rollup, dayKey } from './wire.js'

export const name = 'my-cost'

/** Only `tools` is required; Connection RPC is optional and probed at mount. */
export const inject = ['tools']

export const Config = z.object({
  retentionDays: z.number().min(1).max(365).default(30),
  timeZone: z.string().default('Asia/Shanghai'),
  usageReportToolEnabled: z.boolean().default(true).volatile(),
})

export const CHANNEL = '/my-cost'

/**
 * Projection keys this plugin reads. `getProjections(session, keys)` computes
 * only the named units, so the list is also the cost bound of every read.
 */
const PROJECTION_KEYS = ['tokenUsage', 'modelSelection', 'sessionListMetadata']

const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000

/** Fallback cadence of the real-time top-up when no projection hook fires. */
const SYNC_INTERVAL_MS = 20 * 1000

/** Bursts of projection changes collapse into one write pass after this quiet gap. */
const SYNC_DEBOUNCE_MS = 700

/** `session/event` is `(session, event)`; tolerate the reversed shape defensively. */
function splitArgs(first, second) {
  const looksLikeEvent = (value) => value !== null && typeof value === 'object' && typeof value.type === 'string'
  return looksLikeEvent(first) ? { event: first, session: second } : { event: second, session: first }
}

/**
 * Per-bucket growth of a session's cumulative projection over its ledger.
 * Always clamped at zero, and null when nothing moved, so a stale or shrunk
 * projection can never book a negative or empty row.
 */
function growthOf(usage, before) {
  const delta = {
    uncachedInput: Math.max(0, (usage.uncachedInputTokens ?? 0) - (before?.uncachedInput ?? 0)),
    cacheRead: Math.max(0, (usage.cacheReadTokens ?? 0) - (before?.cacheRead ?? 0)),
    cacheWrite: Math.max(0, (usage.cacheWriteTokens ?? 0) - (before?.cacheWrite ?? 0)),
    output: Math.max(0, (usage.outputTokens ?? 0) - (before?.output ?? 0)),
  }
  return BUCKETS.some((key) => delta[key] > 0) ? delta : null
}

/** Ledger buckets under the provider-facing names `makeRow` expects. */
function toUsageFields(delta) {
  return {
    inputTokens: delta.uncachedInput,
    outputTokens: delta.output,
    cacheReadTokens: delta.cacheRead,
    cacheWriteTokens: delta.cacheWrite,
  }
}

/** Monotonic suffix for ledger rows that must never replace an earlier row. */
let rowSeq = 0

/** Route for one session, from the newest logged request envelope. */
function routeOf(event, previous) {
  if (event.type === 'request/context') {
    const provider = event.data?.provider
    const model = event.data?.model
    if (typeof provider === 'string' && typeof model === 'string') return { provider, model }
    return previous
  }
  if (event.type === 'request/header') {
    const config = event.data?.config
    if (typeof config?.provider === 'string' && typeof config?.model === 'string') {
      return { provider: config.provider, model: config.model }
    }
  }
  return previous
}

/**
 * A plugin that throws inside `apply` aborts the whole web boot
 * (`web boot: N entry did not activate`) and the harness reports nothing
 * beyond the entry name. This plugin must never be able to do that: every
 * mount step is contained, and a failure is written to `boot.log` next to the
 * data file so the cause survives the crash dialog.
 */
function recordBootFailure(step, error) {
  const dir = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'my-cost')
  const detail = `${new Date().toISOString()} step=${step}\n${error?.stack ?? error}\n\n`
  try {
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'boot.log'), detail)
  } catch {
    // Ignore: the console fallback below still reports the failure.
  }
  try {
    console.error(`dsh-mycost: ${step} failed`, error)
  } catch {
    // Ignore.
  }
}

export function apply(ctx, config = {}) {
  let step = 'init'
  try {
    mount(ctx, config, (next) => {
      step = next
    })
  } catch (error) {
    recordBootFailure(step, error)
  }
}

/**
 * RPC transport for the client half: POST `<CHANNEL>/<endpoint>` carrying
 * `{type:'client-request', method, payload}`, answered with
 * `{type:'server-response', rpcId, result}`.
 *
 * No admission check: this is a webServer route on the loopback deployment, and
 * the host exposes no request-rejection face for out-of-tree routes. rc.1's
 * equivalent (a peer admission call on the connection service) is not wired
 * here — adding it would change what the panel requires to answer.
 */
async function serveRpc(req, res, handle) {
  const url = new URL(req.url ?? '/', 'http://x')
  const endpoint = url.pathname.startsWith(`${CHANNEL}/`) ? url.pathname.slice(CHANNEL.length + 1) : ''
  if (req.method !== 'POST' || endpoint === '') {
    res.writeHead(req.method === 'POST' ? 404 : 405)
    res.end()
    return
  }
  if ((req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'application/json') {
    res.writeHead(415)
    res.end('content type must be application/json')
    return
  }
  let raw = ''
  for await (const chunk of req) raw += chunk
  let message
  try {
    message = JSON.parse(raw)
  } catch {
    res.writeHead(400)
    res.end('body is not JSON')
    return
  }
  const rpcId = typeof message?.rpcId === 'string' ? message.rpcId : 'invalid-request'
  const reply = (result) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ type: 'server-response', rpcId, result }))
  }
  if (message?.type !== 'client-request' || message.method !== endpoint) {
    reply({ ok: false, error: { code: 'gateway/bad-request', message: 'method does not match endpoint', details: {} } })
    return
  }
  try {
    reply(await handle(endpoint, message.payload))
  } catch (error) {
    reply({
      ok: false,
      error: { code: 'gateway/internal', message: error instanceof Error ? error.message : String(error), details: {} },
    })
  }
}

function mount(ctx, config, mark = () => {}) {
  mark('config')
  // Unconditional mount marker: without it, "no data on disk" is ambiguous
  // between "never mounted" and "mounted but nothing recorded yet".
  try {
    const dir = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'my-cost')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'boot.log'), `${new Date().toISOString()} mounted\n`)
  } catch (error) {
    recordBootFailure('mount-marker', error)
  }
  const retentionDays = config.retentionDays ?? 30
  const timeZone = config.timeZone ?? 'Asia/Shanghai'
  /** Volatile config fields arrive as references; tests may pass a plain boolean. */
  const usageReportToolEnabled = () => {
    const value = config.usageReportToolEnabled
    return value !== null && typeof value === 'object' && typeof value.get === 'function'
      ? value.get() !== false
      : value !== false
  }
  const baseDir = process.env.DSH_HOME || join(homedir(), '.dsh')
  const file = join(baseDir, 'my-cost', 'usage.v1.jsonl')
  const warn = (message) => {
    try {
      ctx.logger?.('my-cost')?.warn?.(message) ?? console.warn(message)
    } catch {
      // A logging failure must never break accounting.
    }
  }
  const store = createStore({ file, onWarn: warn })

  /**
   * Latest snapshot captured from a projection change, keyed by session id.
   *
   * Subagents can finish and be disposed inside the 700 ms debounce window, so
   * by the time a sync pass runs `sessions.list()` no longer contains them.
   * The snapshot keeps the usage (and route) of such a session available to
   * that pass; a session that is still live is always read fresh instead.
   */
  const pendingSessions = new Map()

  /** Capture a changed session's current projection views for the next pass. */
  function rememberSession(session, tokenUsage) {
    const sessionId = session?.id ?? session?.sessionId
    if (!sessionId) return
    const values = snapshotValues(session) ?? {}
    if (tokenUsage !== undefined) values.tokenUsage = tokenUsage
    else if (values.tokenUsage === undefined) return
    pendingSessions.set(sessionId, { session, values })
  }

  /** sessionId → {provider, model}; overwritten whenever the route changes. */
  const routes = new Map()
  /** Sessions observed before any route was logged. */
  const sessionsSeen = new Set()
  /** Session store, captured once the scoped service becomes available. */
  let sessions
  /** Session projection reader (`tokenUsage`, `modelSelection`). */
  let projections
  /** Cold-session enumerator (`sessionQuery.listSessions()`). */
  let coldQuery
  let droppedForMissingRoute = 0

  const cutoff = () => cutoffDay(Date.now(), retentionDays, timeZone)

  /** Serialised against sync and backfill passes; see `exclusive`. */
  function prune() {
    return exclusive(pruneNow)
  }

  async function pruneNow() {
    try {
      await store.load()
      const removed = await store.prune(cutoff())
      if (removed > 0) warn(`my-cost: pruned ${removed} row(s) older than ${cutoff()}`)
    } catch (error) {
      warn(`my-cost: prune failed: ${error?.message ?? error}`)
    }
  }

  /**
   * Client views at a Session's cursor — the supported read face.
   *
   * `sessionProjections.getProjections(session, keys)` reads one consistent cut
   * over the selected units and returns their wire views, which is what the read
   * sites below want: `tokenUsage`'s view *is* its totals slice and
   * `modelSelection`'s keeps `lastUsed`, so both keep their `?.totals ?? x` /
   * `?.lastUsed ?? x` tolerance.
   *
   * A unit whose transition threw is the one place the host is not helpful: it
   * keeps the key in `values` — holding the view of the prefix that unit
   * accepted — and flags it in `meta[key].error` (`session-projection`
   * `index.ts:573-576`). That prefix belongs to an earlier cut, so this helper
   * drops the key and lets the caller skip the session. The read can also throw
   * out of `viewSchema.parse`, so it stays wrapped.
   */
  function snapshotValues(session) {
    if (typeof projections?.getProjections !== 'function') return undefined
    try {
      const block = projections.getProjections(session, PROJECTION_KEYS)
      const values = {}
      for (const [key, value] of Object.entries(block?.values ?? {})) {
        if (block?.meta?.[key]?.error === true) continue
        values[key] = value
      }
      return values
    } catch (error) {
      warn(`my-cost: projection read failed: ${error?.message ?? error}`)
      return undefined
    }
  }

  /**
   * Cached projection values for a session this process has not opened.
   *
   * The zero-I/O read lives on the projection registry:
   * `getProjectionsFromCache(header, keys)` serves the last durable checkpoint's
   * rows as wire views, or `undefined` when the header's lifecycle claims no
   * usable record. The cache service behind that read keeps only the raw rows,
   * which carry no view, so it is not a substitute. An absent block means "skip
   * this session", never "it spent zero".
   */
  function cachedValues(header) {
    if (typeof projections?.getProjectionsFromCache !== 'function') return undefined
    try {
      return projections.getProjectionsFromCache(header, PROJECTION_KEYS)?.values
    } catch (error) {
      warn(`my-cost: cached projections unavailable for ${header.id}: ${error?.message ?? error}`)
      return undefined
    }
  }

  /**
   * Rebuild history from the sessions the harness already has on disk.
   *
   * Session summaries carry their cached `tokenUsage` and `modelSelection`
   * projections, so this reads the documented Host service instead of opening
   * cold session bodies or parsing session files. The attribution is per
   * session, not per call: a session that switched models lands entirely on its
   * last used route, which is why those rows are marked `src: 'backfill'`.
   */
  function backfill() {
    return exclusive(scanHistory)
  }

  async function scanHistory() {
    // Two sources, because one is not enough:
    //  * `sessions.list()` knows only the sessions this process has opened, and
    //    `sessionController` (the cold-safe list) is a namespaced service a root
    //    plugin cannot reach — that is why the first imports brought in one row.
    //  * `sessionQuery.listSessions()` enumerates every persisted session, and
    //    `sessionProjections.getProjectionsFromCache(header)` returns the cached
    //    projection values for the ones that are not live.
    const store_ = sessions ?? ctx.get?.('sessions')
    const query = coldQuery
    if (typeof store_?.list !== 'function' && typeof query?.listSessions !== 'function') {
      warn('my-cost: no session source is available; history will start at this boot')
      return { imported: 0, skipped: 0, unavailable: true }
    }
    const candidates = []
    if (typeof store_?.list === 'function') {
      try {
        for (const entry of (await store_.list()) ?? []) {
          candidates.push({
            kind: 'live',
            session: entry?.session ?? entry,
            values: entry?.projections?.values,
            stamped: entry?.updatedAt,
          })
        }
      } catch (error) {
        warn(`my-cost: backfill list failed: ${error?.message ?? error}`)
      }
    }
    if (typeof query?.listSessions === 'function') {
      try {
        for (const record of (await query.listSessions()) ?? []) {
          const header = record?.header ?? record
          if (!header?.id) continue
          // `values` is empty when the checkpoint row is missing or its identity
          // no longer matches, so an absent projection is a skip, not an error.
          const values = cachedValues(header)
          candidates.push({ kind: 'cold', session: header, values, stamped: undefined })
        }
      } catch (error) {
        warn(`my-cost: backfill cold list failed: ${error?.message ?? error}`)
      }
    }
    const known = await store.load()
    // A session the ledger has never seen is imported in full. A session that
    // is already in the ledger is only topped up when its projection is ahead
    // of the ledger sum — that recovers a tail that landed after the last
    // realtime pass. Re-reading the same projection is a no-op: the ledger
    // grows by exactly the delta that was written.
    const stored = storedBySession(known)
    const seen = new Set()
    const liveIds = new Set()
    for (const candidate of candidates) {
      if (candidate.kind !== 'live') continue
      const sessionId = candidate.session?.id ?? candidate.session?.sessionId
      if (sessionId) liveIds.add(sessionId)
    }
    let written = 0
    let skipped = 0
    let seededCount = 0
    let reconciled = 0
    for (const candidate of candidates) {
      const session = candidate.session
      const sessionId = session?.id ?? session?.sessionId
      const values = candidate.values ?? {}
      // Live sessions read the registry's client views; cold ones read the cached
      // block, whose `values[key]` is already unwrapped (an older layout nested
      // `{ver,seq,val}`).
      const liveValues = candidate.kind === 'live' ? snapshotValues(session) : undefined
      const read = (key) => {
        const live = liveValues?.[key]
        if (live !== undefined) return live
        const cached = values[key]
        return cached && typeof cached === 'object' && 'val' in cached ? cached.val : cached
      }
      // The projection value is `{totals:{...}, last:{...}}`; tolerate a bare
      // totals object as well.
      const tokenUsage = read('tokenUsage')
      const usage = tokenUsage?.totals ?? tokenUsage
      const selection = read('modelSelection')
      const route = selection?.lastUsed ?? selection
      // A session object carries no `updatedAt`: the host derives it as
      // `max(header.createdAt, sessionListMetadata.lastPromptAt)`. Reproduce it
      // so a backfilled row lands on the day it was used, not on "today".
      const metadata = read('sessionListMetadata')
      const created = session?.header?.createdAt ?? session?.createdAt
      const derived = Math.max(typeof created === 'number' ? created : 0, metadata?.lastPromptAt ?? 0)
      const stamped = candidate.stamped ?? session?.updatedAt ?? derived
      const ts = stamped > 0 ? stamped : Date.now()
      // Sessions whose last use predates the window are still imported: that row
      // is the delta baseline, invisible to every window because of its own
      // day. Skipping it would leave the baseline empty and the next sync would
      // count a whole old session as if it happened today.
      const isFork = sessionId ? seedParentOf(session, sessionId) !== null : false
      // A route needs both halves: `modelSelection`'s view is `{lastUsed, next}`,
      // so a session that never ran is `{lastUsed: null}` — truthy, but no route.
      const hasRoute = Boolean(route?.provider) && Boolean(route?.model)
      // `tokenUsage` initialises to zeros and is checkpointed that way, so a
      // truthy block can carry no spend at all. Importing it would book a call
      // that never happened and start the next delta from the wrong baseline.
      const spent = usage
        ? ['uncachedInputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens']
            .reduce((sum, key) => sum + (Number(usage[key]) || 0), 0)
        : 0
      if (!sessionId || seen.has(sessionId) || !usage || !hasRoute || spent <= 0) {
        skipped += 1
        continue
      }
      seen.add(sessionId)
      const existing = stored.get(sessionId)
      if (!isFork) {
        if (existing !== undefined && liveIds.has(sessionId)) {
          // A live session's growth belongs to the realtime delta path, which
          // runs after this scan (or on its own timer). Writing it here could
          // race that pass; the live read is fresher anyway.
          skipped += 1
          continue
        }
        if (existing !== undefined) {
          // Cold session whose ledger is behind its cumulative projection: the
          // last call(s) happened after the previous realtime write and the
          // session was disposed before another one could run. Append the
          // difference under a fresh id so a repeated scan never replaces it.
          const delta = growthOf(usage, existing)
          if (delta === null) {
            skipped += 1
            continue
          }
          const row = makeRow({
            ts,
            sessionId,
            provider: route.provider,
            model: route.model,
            usage: toUsageFields(delta),
            src: 'backfill',
            timeZone,
            id: `${sessionId}:backfill:${ts}:${++rowSeq}`,
          })
          if (row === null) {
            skipped += 1
            continue
          }
          await store.upsert(row)
          for (const key of BUCKETS) existing[key] = (existing[key] ?? 0) + delta[key]
          existing.rows = (existing.rows ?? 0) + 1
          written += 1
          reconciled += 1
          continue
        }
        const row = makeRow({
          ts,
          sessionId,
          provider: route.provider,
          model: route.model,
          usage: {
            inputTokens: usage.uncachedInputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens ?? 0,
            cacheWriteTokens: usage.cacheWriteTokens ?? 0,
          },
          src: 'backfill',
          timeZone,
        })
        if (row === null) {
          skipped += 1
          continue
        }
        await store.upsert(row)
        stored.set(sessionId, {
          uncachedInput: row.uncachedInput,
          cacheRead: row.cacheRead,
          cacheWrite: row.cacheWrite,
          output: row.output,
          rows: 1,
        })
        written += 1
        continue
      }
      // A seeded fork inherits its parent's history: top up the ledger-only
      // baseline, then what the fork spent on its own is the growth above it.
      // Fresh ids matter here too: an earlier backfilled delta is still this
      // fork's usage and must survive a later scan.
      seededCount += await topUpSeeded(session, sessionId, usage, route, stored, ts)
      const baseline = stored.get(sessionId) ?? {}
      const own = growthOf(usage, baseline)
      if (own !== null) {
        const row = makeRow({
          ts,
          sessionId,
          provider: route.provider,
          model: route.model,
          usage: toUsageFields(own),
          src: 'backfill',
          timeZone,
          id: `${sessionId}:backfill:${ts}:${++rowSeq}`,
        })
        if (row !== null) {
          await store.upsert(row)
          const entry = stored.get(sessionId) ?? { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, rows: 0 }
          for (const key of BUCKETS) entry[key] = (entry[key] ?? 0) + own[key]
          entry.rows = (entry.rows ?? 0) + 1
          stored.set(sessionId, entry)
          written += 1
          if (existing !== undefined) reconciled += 1
        }
      }
    }
    if (written > 0) warn(`my-cost: backfilled ${written} session(s) from cached projections`)
    if (seededCount > 0) warn(`my-cost: seeded ${seededCount} forked session(s) from their parent`)
    return { imported: written, skipped, seeded: seededCount, reconciled }
  }

  // ------------------------------------------------------- real-time top-up

  /** Buckets already on disk per session — the baseline the next delta is measured from. */
  function storedBySession(rows) {
    const map = new Map()
    for (const row of rows) {
      const sessionId = row.sessionId
      if (!sessionId) continue
      let entry = map.get(sessionId)
      if (entry === undefined) {
        entry = { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, rows: 0 }
        map.set(sessionId, entry)
      }
      for (const key of BUCKETS) entry[key] += Number(row[key]) || 0
      entry.rows += 1
    }
    return map
  }

  /** True when a session was seeded from another one, so its totals start non-zero. */
  function seedParentOf(session, sessionId) {
    const seeded = session?.isSeeded ?? session?.header?.isSeeded
    if (seeded !== true) return null
    const parentSession = session?.parentSession ?? session?.header?.parentSession
    if (!parentSession || parentSession === sessionId) return null
    return parentSession
  }

  /**
   * A seeded (forked) session inherits the parent's cumulative projection, so
   * importing it as new would count the parent's whole history a second time.
   * The inherited portion becomes a `seeded` row: a baseline that is measured
   * against but never aggregated. Capped by what the child actually holds, so a
   * child can never come out with a negative delta.
   */
  function seededBaseline(session, sessionId, usage, stored) {
    const parentSession = seedParentOf(session, sessionId)
    if (parentSession === null) return null
    const parent = stored.get(parentSession)
    if (parent === undefined) return null
    const cap = (child, inherited) => Math.max(0, Math.min(Number(child) || 0, Number(inherited) || 0))
    return {
      uncachedInput: cap(usage?.uncachedInputTokens, parent.uncachedInput),
      cacheRead: cap(usage?.cacheReadTokens, parent.cacheRead),
      cacheWrite: cap(usage?.cacheWriteTokens, parent.cacheWrite),
      output: cap(usage?.outputTokens, parent.output),
    }
  }

  /** Persist a seeded baseline row; returns it, or null when the numbers are unusable. */
  async function writeSeeded(sessionId, route, seeded, ts) {
    const row = makeRow({
      ts,
      sessionId,
      provider: route.provider,
      model: route.model,
      usage: {
        inputTokens: seeded.uncachedInput,
        outputTokens: seeded.output,
        cacheReadTokens: seeded.cacheRead,
        cacheWriteTokens: seeded.cacheWrite,
      },
      src: 'seeded',
      timeZone,
      // Each top-up is an additive ledger row; a later shortfall must not
      // overwrite the amount an earlier one already covered.
      id: `${sessionId}:seeded:${ts}:${++rowSeq}`,
    })
    if (row === null) return null
    await store.upsert(row)
    return row
  }

  /**
   * Make sure a forked session's ledger covers the usage it inherited.
   *
   * The invariant is "the rows always hold at least the inherited amount", not
   * "the first import was right": a fork can be re-imported, its rows can be
   * repaired, or it can be seen for the first time after it already did some
   * work. Comparing the stored total against the parent's baseline and writing
   * only the shortfall makes every one of those cases converge, and running it
   * twice is a no-op.
   */
  async function topUpSeeded(session, sessionId, usage, route, stored, ts) {
    if (seedParentOf(session, sessionId) === null) return 0
    const inherited = seededBaseline(session, sessionId, usage, stored)
    if (inherited === null) return 0
    const before = stored.get(sessionId)
    const gap = {}
    let short = false
    for (const key of BUCKETS) {
      gap[key] = Math.max(0, (inherited[key] ?? 0) - (before?.[key] ?? 0))
      if (gap[key] > 0) short = true
    }
    if (!short) return 0
    if ((await writeSeeded(sessionId, route, gap, ts)) === null) return 0
    const entry = before ?? { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, rows: 0 }
    for (const key of BUCKETS) entry[key] += gap[key]
    entry.rows = (entry.rows ?? 0) + 1
    stored.set(sessionId, entry)
    return 1
  }

  let syncCounter = 0

  /**
   * Real-time top-up. Whatever a session's totals were the last time we wrote,
   * the store already holds those buckets, so `current - stored` is exactly what
   * happened since. No separate baseline to keep in sync, and a lost or
   * rewritten row simply reappears on the next pass.
   */
  async function runSync(reason) {
    if (typeof sessions?.list !== 'function' || typeof projections?.getProjections !== 'function') {
      return { unavailable: true, reason, written: 0 }
    }
    try {
      const now = Date.now()
      const today = dayKey(now, timeZone)
      if (today < cutoff()) return { reason, written: 0, skipped: 'out-of-retention' }
      const stored = storedBySession(await store.load())
      let written = 0
      let seededRows = 0
      // list() may be sync or async depending on the host build; awaiting a
      // plain array is harmless, while iterating an un-awaited promise silently
      // yields zero sessions (which is how the first version wrote nothing).
      const live = await sessions.list()
      const pendingAtStart = new Map(pendingSessions)
      const candidates = new Map()
      for (const session of Array.isArray(live) ? live : []) {
        const sessionId = session?.id ?? session?.sessionId
        if (!sessionId) continue
        // A live session is read fresh — the cumulative projection is the
        // authority and may already include events after a captured snapshot.
        const values = snapshotValues(session)
        // No usable read right now: leave any captured snapshot for the pass
        // below instead of shadowing it with an empty view.
        if (values === undefined || values.tokenUsage === undefined) continue
        candidates.set(sessionId, { session, values })
      }
      // Sessions that changed and then left sessions.list() before this pass
      // ran (a short-lived subagent is the typical case): their last captured
      // projection view is the only remaining witness and must still be booked.
      for (const [sessionId, snapshot] of pendingAtStart) {
        if (!candidates.has(sessionId)) candidates.set(sessionId, snapshot)
      }
      const accounted = new Set()
      for (const [sessionId, candidate] of candidates) {
        const { session, values: rawValues } = candidate
        const values = rawValues ?? {}
        const tokenUsage = values.tokenUsage
        const usage = tokenUsage?.totals ?? tokenUsage
        if (!usage) {
          if (rawValues !== undefined) accounted.add(sessionId)
          continue
        }
        const selection = values.modelSelection
        const route = selection?.lastUsed ?? selection
        if (!route?.provider || !route?.model) {
          accounted.add(sessionId)
          continue
        }
        seededRows += await topUpSeeded(session, sessionId, usage, route, stored, now)
        const before = stored.get(sessionId)
        // Row fields are the store's own vocabulary (wire.js BUCKETS); the
        // projection uses provider names. Translate once, here.
        const delta = growthOf(usage, before)
        if (delta === null) {
          accounted.add(sessionId)
          continue
        }
        const row = makeRow({
          ts: now,
          sessionId,
          provider: route.provider,
          model: route.model,
          // Unique per write; the delta itself is the idempotency, not the id.
          turn: 'live',
          step: `${now}-${++syncCounter}`,
          usage: toUsageFields(delta),
          src: 'live',
          timeZone,
        })
        if (row === null) {
          accounted.add(sessionId)
          continue
        }
        await store.upsert(row)
        const entry = before ?? { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, rows: 0 }
        for (const key of BUCKETS) entry[key] = (entry[key] ?? 0) + delta[key]
        entry.rows = (entry.rows ?? 0) + 1
        stored.set(sessionId, entry)
        accounted.add(sessionId)
        written += 1
      }
      // Drop only the snapshots this pass actually accounted for. A newer
      // snapshot may have arrived while the pass awaited the store; that one
      // stays for the next pass.
      for (const sessionId of accounted) {
        if (pendingSessions.get(sessionId) === pendingAtStart.get(sessionId)) pendingSessions.delete(sessionId)
      }
      if (written > 0) warn(`my-cost: ${reason} sync wrote ${written} live row(s)`)
      if (seededRows > 0) warn(`my-cost: ${reason} sync seeded ${seededRows} forked session(s)`)
      return { reason, written, seeded: seededRows }
    } catch (error) {
      warn(`my-cost: ${reason} sync failed: ${error?.message ?? error}`)
      return { reason, written: 0, error: String(error?.message ?? error) }
    }
  }

  // One queue for every read-modify-write pass over the ledger. Two passes
  // that overlap (a boot-time top-up, a timer, a manual rescan, pruning) would
  // otherwise measure the same baseline and book the same growth twice.
  let ledgerChain = Promise.resolve()
  function exclusive(work) {
    const run = ledgerChain.then(work, work)
    ledgerChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  function syncNow(reason = 'timer') {
    return exclusive(() => runSync(reason))
  }

  let syncQueued = false
  /** Coalesce bursts of projection changes into one write pass. */
  function scheduleSync(reason) {
    if (syncQueued) return
    syncQueued = true
    const timer = setTimeout(() => {
      syncQueued = false
      void syncNow(reason)
    }, SYNC_DEBOUNCE_MS)
    timer.unref?.()
  }

  const ready = Promise.resolve(store.load()).catch((error) => {
    warn(`my-cost: cannot open ${file}: ${error?.message ?? error}`)
    return []
  })
  void ready.then(prune).then(backfill).then(() => syncNow('ready'))

  // Services are resolved lazily: at mount time they are usually not yet
  // available, so the first import would find nothing. Wait for the two global
  // services explicitly and re-run the import the moment they appear.
  mark('session services')
  ctx.inject(['sessions', 'sessionProjections'], (scoped) => {
    const store_ = scoped.get('sessions')
    const lookup = scoped.get('sessionProjections')
    if (typeof store_?.list !== 'function') return
    sessions = store_
    projections = lookup
    scoped.effect(() => () => {
      if (sessions === store_) sessions = undefined
      if (projections === lookup) projections = undefined
    })
    void ready.then(backfill).then(() => syncNow('live-sessions'))

    // Path A of the real-time feed: the registry announces every projection
    // change, so `tokenUsage` moving means new tokens landed. Feature-detected —
    // the polling timer below is the guaranteed path when this hook is absent.
    try {
      if (typeof lookup?.onChanged === 'function') {
        scoped.effect(
          () =>
            lookup.onChanged((session, key, value) => {
              if (key !== 'tokenUsage') return
              rememberSession(session, value)
              scheduleSync('projection')
            }),
          'my-cost: projection hook',
        )
      } else {
        warn('my-cost: sessionProjections.onChanged unavailable; relying on the 20s poll')
      }
    } catch (error) {
      warn(`my-cost: projection hook failed: ${error?.message ?? error}`)
    }
  })

  // The cold sources are separate on purpose: `ctx.inject` waits for *every*
  // listed service, so bundling an optional one would block the live path when
  // it never appears.
  ctx.inject(['sessionQuery'], (scoped) => {
    const query = scoped.get('sessionQuery')
    if (typeof query?.listSessions !== 'function') return
    coldQuery = query
    scoped.effect(() => () => {
      if (coldQuery === query) coldQuery = undefined
    })
    void ready.then(backfill)
  })

  mark('effect')
  ctx.effect(() => {
    const timer = setInterval(() => void prune(), PRUNE_INTERVAL_MS)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'my-cost: retention timer')

  // Path B: the guaranteed top-up. Cheap — it only walks the in-memory session
  // list and writes a row when a session's totals actually moved.
  ctx.effect(() => {
    const timer = setInterval(() => void syncNow('poll'), SYNC_INTERVAL_MS)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'my-cost: realtime sync timer')

  mark('session/event')
  // The event feed is a *trigger* and a snapshot point: rows are written from
  // the delta between the store and the session's cumulative projection.
  // Writing `event.usage` here as well would count the same tokens twice.
  ctx.on('session/event', (first, second) => {
    const { event, session } = splitArgs(first, second)
    if (!event) return
    const sessionId = session?.id ?? event.sessionId ?? 'unknown'
    sessionsSeen.add(sessionId)
    const nextRoute = routeOf(event, routes.get(sessionId))
    if (nextRoute) routes.set(sessionId, nextRoute)
    if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
      // Capture the session while it is still available; the debounced pass may
      // run after a short-lived child has been detached from sessions.list().
      rememberSession(session)
      scheduleSync('session-event')
    }
  })

  async function report(days = retentionDays) {
    const window = Math.max(1, Math.min(365, Number(days) || retentionDays))
    const rows = await store.load()
    // `seeded` rows carry a forked session's inherited baseline and `pruned`
    // rows carry expired history as ledger only. Both exist so the next delta
    // is measured from the right place, and neither is reportable usage.
    const counted = rows.filter((row) => row.src !== 'seeded' && row.src !== 'pruned')
    const kept = counted.filter((row) => row.day >= cutoffDay(Date.now(), window, timeZone))
    const snapshot = rollup(kept)
    return {
      days: window,
      timeZone,
      retentionDays,
      file,
      rows: kept.length,
      stored: rows.length,
      today: dayKey(Date.now(), timeZone),
      droppedForMissingRoute,
      backfilled: kept.filter((row) => row.src === 'backfill').length,
      live: kept.filter((row) => row.src === 'live').length,
      totals: snapshot.totals,
      metrics: snapshot.metrics,
      count: snapshot.count,
      byModel: snapshot.byModel,
      byProvider: snapshot.byProvider,
      byDay: snapshot.byDay,
      // The trend view needs one column per day of the window, quiet days
      // included; `byDay` above only has the days that actually spent tokens.
      series: dailySeries(kept, window, Date.now(), timeZone),
    }
  }

  mark('webServer')
  // The channel is a webServer route of our own, not `connection.register`
  // (there is no such API in this host: the call silently did nothing and every
  // client request came back as HTTP 405). The wire format is the platform's
  // client-request / server-response pair, same as image-lite's transport.
  ctx.inject(['webServer'], (scoped) => {
    const webServer = scoped.get('webServer')
    if (webServer === undefined) {
      warn('my-cost: webServer unavailable; the sidebar tab will show no data')
      return
    }

    const handle = async (endpoint, payload) => {
      // The wire envelope is `{ok, value}` / `{ok:false, error}`; the transport
      // only wraps thrown failures, so successes are enveloped here.
      if (endpoint === 'report') return { ok: true, value: await report(payload?.days) }
      if (endpoint === 'backfill') {
        // Re-scan history *and* top up the live deltas: after a long pause the
        // numbers a user expects on this button live in both places.
        const scan = await backfill()
        const sync = await syncNow('rescan')
        return { ok: true, value: { ...scan, live: sync.written ?? 0, sync } }
      }
      if (endpoint === 'prune') {
        await prune()
        return { ok: true, value: { pruned: true } }
      }
      throw new Error(`my-cost: unknown endpoint ${JSON.stringify(endpoint)}`)
    }

    scoped.effect(
      () =>
        webServer.register({
          kind: 'prefix',
          path: CHANNEL,
          handler: (req, res) => serveRpc(req, res, handle),
        }),
      'my-cost: rpc route',
    )
  })

  // A plain definition object rather than `defineTool()`: the registry's
  // contract is the same JSON-Schema shape, and skipping the import keeps this
  // plugin free of every harness package that is not published for out-of-tree
  // use (`dsh-tools` in the running host is a newer rc than any npm release).
  // Registration is contained: a rejected definition must not abort the boot,
  // because the sidebar tab and the RPC channel do not depend on the tool.
  mark('tool')
  let disposeUsageTool
  const syncUsageTool = () => {
    if (usageReportToolEnabled()) {
      if (disposeUsageTool) return
      try {
        disposeUsageTool = ctx.tools.register({
          name: 'usage_report',
          description:
            'Report this machine token usage for the last N days, split by model and provider, with cache hit rate. Use when the user asks how many tokens were used or how much a model cost in tokens.',
          parameters: {
            type: 'object',
            properties: {
              days: { type: 'integer', minimum: 1, maximum: 365, description: 'Window in days, 1-365. Defaults to the configured retention.' },
              model: { type: 'string', description: 'Optional: only this model id.' },
            },
            additionalProperties: false,
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
          },
          async execute(args) {
            const data = await report(args.days)
            const lines = [`Token 用量（最近 ${data.days} 天，时区 ${data.timeZone}）`, '']
            const m = data.metrics
            lines.push(
              `总计 ${formatTokens(m.total)}：未命中输入 ${formatTokens(data.totals.uncachedInput)} / 缓存读 ${formatTokens(data.totals.cacheRead)} / 缓存写 ${formatTokens(data.totals.cacheWrite)} / 输出 ${formatTokens(data.totals.output)}`,
              `缓存命中率 ${m.hitRate === null ? '—' : `${(m.hitRate * 100).toFixed(1)}%`}，输出占比 ${(m.outputShare * 100).toFixed(1)}%，输入:输出 ${m.inputOutputRatio === 0 ? '—' : m.inputOutputRatio.toFixed(1)}:1`,
              `调用 ${data.count} 次，覆盖 ${data.byModel.length} 个模型 / ${data.byProvider.length} 个提供商`,
            )
            const models = args.model ? data.byModel.filter((row) => row.model === args.model) : data.byModel
            if (models.length > 0) {
              lines.push('', '按模型：')
              for (const row of models.slice(0, 15)) {
                lines.push(
                  `- ${row.provider}/${row.model}  ${formatTokens(row.metrics.total)}  (未命中 ${formatTokens(row.totals.uncachedInput)}，缓存读 ${formatTokens(row.totals.cacheRead)}，输出 ${formatTokens(row.totals.output)}，命中率 ${row.metrics.hitRate === null ? '—' : `${(row.metrics.hitRate * 100).toFixed(1)}%`})`,
                )
              }
            }
            if (data.droppedForMissingRoute > 0) {
              lines.push('', `注：${data.droppedForMissingRoute} 次调用因未记录到 provider/model 未计入。`)
            }
            return lines.join('\n')
          },
        })
      } catch (error) {
        recordBootFailure('tools.register', error)
      }
    } else if (disposeUsageTool) {
      try {
        disposeUsageTool()
      } catch (error) {
        recordBootFailure('tools.unregister', error)
      } finally {
        disposeUsageTool = undefined
      }
    }
  }
  syncUsageTool()
  try {
    ctx.on('loader/volatile-update', () => syncUsageTool())
  } catch (error) {
    recordBootFailure('tools.subscribe', error)
  }
  try {
    ctx.effect(() => () => {
      try {
        disposeUsageTool?.()
      } catch {}
      disposeUsageTool = undefined
    }, 'my-cost: usage_report tool')
  } catch {}
}
