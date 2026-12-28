import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, name, Config } from '../index.js'
import { dayKey } from '../wire.js'

/**
 * Fixture stamps are relative to "now", never absolute dates.
 *
 * These tests used to pin their fixtures to 2026-11-01 / 11-03. As soon as the
 * clock moved past the plugin's 30-day retention window the report filtered
 * every fixture out and 13 tests failed with `actual: 0` — the code was fine,
 * the fixtures had expired. `daysAgo(n)` keeps them inside the window forever.
 *
 * 04:00 UTC is 12:00 in Asia/Shanghai, so a run near midnight cannot shift a
 * fixture onto the wrong local day.
 */
const DAY = 86_400_000
const daysAgo = (days) => {
  const date = new Date(Date.now() - days * DAY)
  date.setUTCHours(4, 0, 0, 0)
  return date.getTime()
}

/** When the fixtures last used tokens; comfortably inside the 30-day window. */
const USED_AT = daysAgo(2)
/** A cold session's creation, plus the prompt that gives it its day. */
const COLD_CREATED_AT = daysAgo(9)
const COLD_PROMPT_AT = daysAgo(3)

/** Minimal Cordis-shaped context: records listeners, effects, tools and RPC. */
function fakeContext({
  sessions = [],
  cold = [],
  projections: projectionsOf,
  cached: cachedOf,
  deferProjections = false,
} = {}) {
  const listeners = new Map()
  const tools = []
  const effects = []
  const registered = []
  const changeListeners = []
  /** Inject callbacks held back to model a service that is not up yet. */
  const deferred = []
  const ctx = {
    logger: () => ({ warn: () => {} }),
    get: (key) => (key === 'sessions' ? { list: async () => sessions } : undefined),
    on(event, handler) {
      listeners.set(event, [...(listeners.get(event) ?? []), handler])
      return () => {}
    },
    effect(fn) {
      const dispose = fn()
      effects.push(dispose)
      return () => {}
    },
    inject(deps, callback) {
      if (deferProjections && deps.includes('sessionProjections')) {
        deferred.push(callback)
        return
      }
      callback(scoped)
    },
    tools: {
      register(definition) {
        tools.push(definition)
        return () => {
          const index = tools.indexOf(definition)
          if (index >= 0) tools.splice(index, 1)
        }
      },
    },
  }
  const routes = []
  const scoped = {
    get: (key) => {
      if (key === 'sessions') return { list: async () => sessions }
      if (key === 'sessionProjections') {
        // The host's client-view read face: `getProjections(session, keys)`. Its
        // `wire.view` is the totals slice for `tokenUsage` (dsh-token-meter) and
        // the `{lastUsed, next}` pair for `modelSelection` (dsh-agent); the
        // fixtures below keep the host-state shape, so the stub applies that
        // projection. An override lets one case pin its own block.
        return {
          getProjections: projectionsOf ?? ((session, keys) => {
            const state = session?.projections ?? {}
            const views = {
              tokenUsage: state.tokenUsage?.totals,
              modelSelection: state.modelSelection,
              sessionListMetadata: state.sessionListMetadata,
            }
            const values = {}
            for (const name of keys ?? Object.keys(views)) {
              if (views[name] !== undefined) values[name] = views[name]
            }
            return { asOfSeq: 0, values }
          }),
          // The zero-I/O read: `undefined` when no checkpoint row is usable for
          // the header's lifecycle, otherwise a block of wire views.
          getProjectionsFromCache: cachedOf ?? ((header, keys) => {
            if (header?.values === undefined) return undefined
            const values = {}
            for (const name of keys ?? Object.keys(header.values)) {
              if (header.values[name] !== undefined) values[name] = header.values[name]
            }
            return { asOfSeq: 0, values }
          }),
          // The registry's change feed. Real hosts call each listener once per
          // event with the validated wire view; the harness lets a test emit
          // the same call explicitly.
          onChanged(listener) {
            changeListeners.push(listener)
            return () => {}
          },
        }
      }
      if (key === 'sessionQuery') return { listSessions: async () => cold.map((header) => ({ header })) }
      if (key === 'webServer') {
        return {
          register(route) {
            routes.push(route)
            return () => {}
          },
        }
      }
      return undefined
    },
    effect: ctx.effect,
  }
  return {
    ctx,
    tools,
    registered,
    routes,
    sessions,
    /** Bring `sessionProjections` up late, the way the real service does. */
    releaseProjections() {
      for (const callback of deferred.splice(0)) callback(scoped)
    },
    emit(event, session = { id: 's1' }) {
      for (const handler of listeners.get('session/event') ?? []) handler(session, event)
    },
    /** Dispatch any other event name directly. */
    fire(event, ...args) {
      for (const handler of listeners.get(event) ?? []) handler(...args)
    },
    /** Same feed, opposite argument order: the plugin must not depend on it. */
    emitReversed(event, session = { id: 's1' }) {
      for (const handler of listeners.get('session/event') ?? []) handler(event, session)
    },
    /** Announce one projection change, as `sessionProjections.onChanged` would. */
    projectionChanged(session, key, value, seq = 0) {
      for (const listener of changeListeners) listener(session, key, value, seq)
    },
  }
}

/** Drive the plugin's own HTTP route the way the web server does. */
function routeCall(handler) {
  return async (endpoint, payload) => {
    const body = JSON.stringify({ type: 'client-request', rpcId: 'test', method: endpoint, payload })
    const req = {
      method: 'POST',
      url: `/my-cost/${endpoint}`,
      headers: { 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() {
        yield body
      },
    }
    const res = {
      status: 0,
      body: '',
      writeHead(status) {
        this.status = status
      },
      end(chunk) {
        this.body = chunk ?? ''
      },
    }
    await handler(req, res)
    const parsed = JSON.parse(res.body)
    if (!parsed.result?.ok) throw new Error(parsed.result?.error?.message ?? 'rpc failed')
    return parsed.result.value
  }
}

async function boot(options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'mycost-home-'))
  process.env.DSH_HOME = home
  if (options.rows) {
    await mkdir(join(home, 'my-cost'), { recursive: true })
    await writeFile(
      join(home, 'my-cost', 'usage.v1.jsonl'),
      `${options.rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
      'utf8',
    )
  }
  const harness = fakeContext(options)
  apply(harness.ctx, { retentionDays: 30, timeZone: 'Asia/Shanghai', ...(options.config ?? {}) })
  const route = harness.routes.at(-1)
  assert.equal(route?.path, '/my-cost')
  assert.equal(route?.kind, 'prefix')
  return { ...harness, home, route, rpc: routeCall(route.handler) }
}

const usage = (input, read, out) => ({
  inputTokens: input,
  cacheReadTokens: read,
  outputTokens: out,
})

const request = (provider, model) => ({ type: 'request/context', data: { provider, model } })
const message = (turn, step, counts) => ({
  type: 'assistant/message',
  ts: USED_AT,
  data: { turn, step, usage: counts && usage(...counts) },
})

test('the plugin exports a name and a config schema with defaults', () => {
  assert.equal(name, 'my-cost')
  const value = Config({})
  assert.equal(value.retentionDays, 30)
  assert.equal(value.timeZone, 'Asia/Shanghai')
  const toolFlag = value.usageReportToolEnabled
  assert.equal(toolFlag && typeof toolFlag.get === 'function' ? toolFlag.get() : toolFlag, true)
})

test('an unknown RPC endpoint fails loudly', async () => {
  const harness = await boot()
  await assert.rejects(() => harness.rpc('nope', {}), /unknown endpoint/)
})

// ------------------------------------------------------------------ backfill
/**
 * One `sessions.list()` entry as the harness builds it.
 *
 * The host hands back session objects; cached projections are read through
 * `sessionProjections.getProjections(session, keys)` (client views). `tokenUsage`
 * nests its four counters under `totals` in host state — the stub's view is
 * that slice, exactly as the host projects it; `modelSelection` carries
 * `lastUsed`.
 */
const listed = (sessionId, over = {}) => ({
  id: sessionId,
  updatedAt: USED_AT,
  projections: {
    tokenUsage: {
      totals: { uncachedInputTokens: 1000, cacheReadTokens: 9000, cacheWriteTokens: 0, outputTokens: 500 },
      last: { turn: 6, step: 3, buckets: { uncachedInputTokens: 80, cacheReadTokens: 110592, cacheWriteTokens: 0, outputTokens: 283 } },
    },
    modelSelection: { lastUsed: { provider: 'chatecnu', model: 'ecnu-max', reasoningEffort: 'high' }, pending: null },
  },
  ...over,
})

test('backfill imports a cold session from its cached projections', async () => {
  const harness = await boot({ sessions: [listed('s-cold')] })
  await harness.rpc('backfill', {})
  const report = await harness.rpc('report', {})
  assert.equal(report.count, 1)
  assert.equal(report.backfilled, 1)
  assert.equal(report.byModel[0].model, 'ecnu-max')
  assert.equal(report.totals.cacheRead, 9000)
})

test('the report carries a dense day series for the trend view', async () => {
  const harness = await boot({ sessions: [listed('s-cold')] })
  await harness.rpc('backfill', {})
  const report = await harness.rpc('report', { days: 7 })
  assert.equal(report.series.length, 7, 'one column per day of the window, quiet days included')
  assert.equal(report.series.at(-1).day, report.today, 'the last column is today')
  const summed = report.series.reduce(
    (acc, point) => {
      for (const key of Object.keys(acc)) acc[key] += point.totals[key]
      return acc
    },
    { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
  )
  assert.deepEqual(summed, report.totals, 'the trend must reconcile with the pooled total')
})

test('the report and tool omit the retired missing-route counter', async () => {
  const harness = await boot({ sessions: [listed('s1')] })
  await harness.rpc('backfill', {})
  const report = await harness.rpc('report', {})

  assert.equal(Object.hasOwn(report, 'droppedForMissingRoute'), false, 'the counter could never be incremented')

  const tool = harness.tools.find((item) => item.name === 'usage_report')
  assert.ok(tool, 'usage_report should be registered')
  assert.doesNotMatch(await tool.execute({}), /未记录到 provider\/model|droppedForMissingRoute/)
})

test('a stalled tokenUsage unit is not imported from its accepted prefix', async () => {
  // rc.1 keeps the key in `values` when a unit's transition threw — it carries
  // the view of the prefix the unit accepted — and flags it in `meta[key].error`
  // (session-projection/src/index.ts:573-576). That prefix is a snapshot of an
  // earlier point, so writing it would put tokens on the wrong day and start the
  // next delta from a baseline that belongs to another moment.
  const harness = await boot({
    sessions: [listed('s-ok'), listed('s-stalled')],
    projections: (session) =>
      session.id === 's-stalled'
        ? {
            asOfSeq: 0,
            values: {
              tokenUsage: { uncachedInputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
              modelSelection: { lastUsed: { provider: 'deepseek', model: 'stalled' } },
            },
            meta: { tokenUsage: { seq: 3, error: true } },
            error: new Error('tokenUsage transition threw'),
          }
        : {
            asOfSeq: 0,
            values: {
              tokenUsage: session.projections.tokenUsage.totals,
              modelSelection: session.projections.modelSelection,
            },
          },
  })
  await harness.rpc('backfill', {})
  const report = await harness.rpc('report', {})
  assert.equal(report.count, 1, 'only the session with a trustworthy read is imported')
  assert.deepEqual(report.byModel.map((row) => row.model), ['ecnu-max'])
})

test('a session that never spent a token is not imported as a zero row', async () => {
  // rc.1's tokenUsage unit initialises to zeros and checkpoints that row
  // (token-meter/src/usage-projection.ts:115), so a created-but-unused session
  // arrives as a truthy all-zero block. It must not become a "call".
  const harness = await boot({
    sessions: [],
    cold: [
      coldHeader('s-blank', {
        values: {
          tokenUsage: { totals: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } },
          modelSelection: { lastUsed: { provider: 'xiaomi', model: 'mimo-v2.6-flash' } },
          sessionListMetadata: { blank: true, lastPromptAt: null },
        },
      }),
      coldHeader('s-ok'),
    ],
  })
  await harness.rpc('backfill', {})
  const report = await harness.rpc('report', {})
  assert.equal(report.count, 1, 'the untouched session is skipped')
  assert.equal(report.count, report.backfilled + report.live)
})

test('a session without a last-used route is not filed under unknown', async () => {
  const harness = await boot({
    sessions: [],
    cold: [
      coldHeader('s-no-route', {
        values: {
          tokenUsage: { totals: { uncachedInputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 30 } },
          modelSelection: { lastUsed: null, next: null },
        },
      }),
      coldHeader('s-ok'),
    ],
  })
  await harness.rpc('backfill', {})
  const report = await harness.rpc('report', {})
  assert.equal(report.count, 1)
  assert.ok(
    report.byModel.every((row) => row.provider !== 'unknown' && row.model !== 'unknown'),
    'no unknown provider/model group',
  )
})

test('cold history comes back when sessionProjections arrives after the first pass', async () => {
  const harness = await boot({ sessions: [], cold: [coldHeader('s-late')], deferProjections: true })
  await harness.rpc('backfill', {})
  assert.equal((await harness.rpc('report', {})).count, 0, 'nothing is readable before the registry exists')
  harness.releaseProjections()
  let count = 0
  for (let attempt = 0; attempt < 50 && count === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    count = (await harness.rpc('report', {})).count
  }
  assert.equal(count, 1, 'the later inject re-runs the scan and recovers the session')
})

test('backfill skips sessions without usage or without a last-used model', async () => {
  const harness = await boot({
    sessions: [
      listed('s-a', { projections: {} }),
      listed('s-b', {
        projections: {
          values: { tokenUsage: { totals: { uncachedInputTokens: 1, outputTokens: 1 } } },
        },
      }),
      listed('s-c', { projections: undefined }),
    ],
  })
  await harness.rpc('backfill', {})
  const report = await harness.rpc('report', {})
  assert.equal(report.count, 0)
})

// ------------------------------------------------------- cold sessions

/**
 * One persisted-but-not-opened session: `sessionQuery.listSessions()` returns
 * the header, `sessionProjections.getProjectionsFromCache(header)` the cached
 * projection values (already unwrapped).
 */
const coldHeader = (id, over = {}) => ({
  id,
  cwd: '/workspace',
  createdAt: COLD_CREATED_AT,
  values: {
    tokenUsage: { totals: { uncachedInputTokens: 2000, cacheReadTokens: 18_000, cacheWriteTokens: 0, outputTokens: 900 } },
    modelSelection: { lastUsed: { provider: 'xiaomi', model: 'mimo-v2.6-flash' } },
    sessionListMetadata: { blank: false, lastPromptAt: COLD_PROMPT_AT },
  },
  ...over,
})

test('backfill imports sessions this process never opened, from the projection cache', async () => {
  const harness = await boot({ sessions: [], cold: [coldHeader('s-cold-1'), coldHeader('s-cold-2')] })
  const result = await harness.rpc('backfill', {})
  assert.equal(result.imported, 2, 'both cold sessions must be imported')

  const report = await harness.rpc('report', {})
  assert.equal(report.count, 2)
  assert.equal(report.backfilled, 2)
  assert.equal(report.totals.cacheRead, 36_000)
  assert.equal(report.byModel[0].model, 'mimo-v2.6-flash')
  // The row must land on the day it was last prompted, not on today. The day
  // key is derived from the same stamp the fixture carries, so the assertion
  // survives any calendar date.
  assert.equal(report.byDay[0].day, dayKey(COLD_PROMPT_AT, 'Asia/Shanghai'))
})

test('a cold session without cached projections is skipped, not counted as zero', async () => {
  const harness = await boot({
    sessions: [],
    cold: [coldHeader('s-empty', { values: {} }), coldHeader('s-ok')],
  })
  await harness.rpc('backfill', {})
  const report = await harness.rpc('report', {})
  assert.equal(report.count, 1)
  assert.equal(report.byModel[0].model, 'mimo-v2.6-flash')
})

test('a cold session whose checkpoint row no longer matches is skipped', async () => {
  // `getProjectionsFromCache` answers `undefined` when the record is missing or
  // its lifecycle identity differs, which is a skip — the healthy neighbour must
  // still land, so this cannot pass by having nothing work at all.
  const harness = await boot({
    sessions: [],
    cold: [coldHeader('s-no-row', { values: undefined }), coldHeader('s-ok')],
  })
  const result = await harness.rpc('backfill', {})
  assert.equal(result.imported, 1)
  const report = await harness.rpc('report', {})
  assert.equal(report.count, 1)
  assert.equal(report.byModel[0].model, 'mimo-v2.6-flash')
})

test('a cold cache block without tokenUsage is not counted as zero', async () => {
  const harness = await boot({
    sessions: [],
    cold: [
      coldHeader('s-partial', {
        values: {
          modelSelection: { lastUsed: { provider: 'xiaomi', model: 'mimo-v2.6-flash' } },
          sessionListMetadata: { blank: false, lastPromptAt: COLD_PROMPT_AT },
        },
      }),
      coldHeader('s-ok'),
    ],
  })
  await harness.rpc('backfill', {})
  const report = await harness.rpc('report', {})
  assert.equal(report.count, 1, 'only the session with usage is imported')
  assert.equal(report.totals.cacheRead, 18_000)
})

test('a throwing cached read skips that session instead of failing the scan', async () => {
  const harness = await boot({
    sessions: [],
    cold: [coldHeader('s-boom'), coldHeader('s-ok')],
    cached: (header, keys) => {
      if (header.id === 's-boom') throw new Error('cache table is not initialized')
      const values = {}
      for (const name of keys ?? Object.keys(header.values)) {
        if (header.values[name] !== undefined) values[name] = header.values[name]
      }
      return { asOfSeq: 0, values }
    },
  })
  const result = await harness.rpc('backfill', {})
  assert.equal(result.imported, 1)
  assert.equal((await harness.rpc('report', {})).count, 1)
})

test('a session that is both live and cached is imported once', async () => {
  const harness = await boot({
    sessions: [listed('s-both')],
    cold: [coldHeader('s-both')],
  })
  const result = await harness.rpc('backfill', {})
  assert.equal(result.imported, 1, 'the second sighting of the same session must not add a row')
  const report = await harness.rpc('report', {})
  assert.equal(report.count, 1)
  assert.equal(report.byModel[0].model, 'ecnu-max', 'the live session values win')
})

// one throwing entry aborts the entire web boot.
test('apply contains a throwing tool registry and records why', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mycost-guard-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    const broken = {
      logger: () => ({ warn: () => {} }),
      get: () => undefined,
      on: () => () => {},
      effect: () => () => {},
      inject: () => {},
      tools: {
        register() {
          throw new Error('bad definition')
        },
      },
    }
    assert.doesNotThrow(() => apply(broken, { retentionDays: 30 }))
    const log = await readFile(join(dir, 'my-cost', 'boot.log'), 'utf8')
    assert.match(log, /tools\.register/, 'boot.log should name the failing step')
    assert.match(log, /bad definition/, 'boot.log should carry the original message')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

// Regression: the channel is a webServer prefix route. When it was registered
// through a non-existent `connection.register` the client saw HTTP 405 for
// every call, including the very first `report`.
test('the RPC route speaks the client-request wire format', async () => {
  const harness = await boot()
  const body = JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'report', payload: {} })
  const req = { method: 'POST', url: '/my-cost/report', headers: { 'content-type': 'application/json' }, async *[Symbol.asyncIterator]() { yield body } }
  const res = { status: 0, body: '', writeHead(status) { this.status = status }, end(chunk) { this.body = chunk ?? '' } }
  await harness.route.handler(req, res)
  assert.equal(res.status, 200)
  const parsed = JSON.parse(res.body)
  assert.equal(parsed.type, 'server-response')
  assert.equal(parsed.rpcId, 'r1')
  assert.equal(parsed.result.ok, true)
})

test('a GET on the route is rejected instead of silently succeeding', async () => {
  const harness = await boot()
  const req = { method: 'GET', url: '/my-cost/report', headers: {}, async *[Symbol.asyncIterator]() {} }
  const res = { status: 0, body: '', writeHead(status) { this.status = status }, end(chunk) { this.body = chunk ?? '' } }
  await harness.route.handler(req, res)
  assert.equal(res.status, 405)
})


test('a live session is imported once, then topped up by the delta', async () => {
  const sessions = [listed('s1')]
  const harness = await boot({ sessions })
  await harness.rpc('backfill', {})
  const first = await harness.rpc('report', {})
  assert.equal(first.count, 1)
  assert.equal(first.totals.cacheRead, 9000)
  assert.equal(first.byModel[0].model, 'ecnu-max')

  sessions[0] = listed('s1', {
    projections: {
      tokenUsage: {
        totals: { uncachedInputTokens: 1600, cacheReadTokens: 14_000, cacheWriteTokens: 0, outputTokens: 570 },
      },
      modelSelection: { lastUsed: { provider: 'chatecnu', model: 'ecnu-max' } },
    },
  })
  await harness.rpc('backfill', {})

  // Assert the end state, not the RPC counter: the boot-time top-up may be the
  // pass that consumes the delta.
  const after = await harness.rpc('report', {})
  assert.equal(after.count, 2, 'one import row plus one delta row')
  assert.equal(after.totals.uncachedInput, 1600, 'import + delta must equal the session total')
  assert.equal(after.totals.cacheRead, 14_000)
  assert.equal(after.totals.output, 570)
  assert.equal(after.backfilled, 1)
  assert.equal(after.live, 1)
})

test('rc.1 tokenUsage v3 books a recovered attempt as one cumulative growth', async () => {
  // rc.1 keeps a finished attempt's usage and adds the next settlement in the
  // same turn/step. The tokenUsage view is already their cumulative total:
  // finished input/cacheRead/output 10/3/2, recovered request 4/1/5,
  // so the wire view moves from 10/3/2 to 14/4/7. The plugin must book only
  // that cumulative delta, never add the recovered attempt a second time.
  const session = (input, read, output) =>
    listed('s-recovered', {
      projections: {
        tokenUsage: { totals: { uncachedInputTokens: input, cacheReadTokens: read, cacheWriteTokens: 0, outputTokens: output } },
        modelSelection: { lastUsed: { provider: 'chatecnu', model: 'ecnu-max' } },
      },
    })
  const sessions = [session(10, 3, 2)]
  const harness = await boot({ sessions })
  await harness.rpc('backfill', {})

  sessions[0] = session(14, 4, 7)
  await harness.rpc('backfill', {})

  const report = await harness.rpc('report', {})
  assert.equal(report.count, 2, 'one baseline row and one growth row')
  assert.deepEqual(report.totals, { uncachedInput: 14, cacheRead: 4, cacheWrite: 0, output: 7 })
  assert.equal(report.live, 1)
  assert.equal((await harness.rpc('backfill', {})).live, 0, 'the recovered attempt must not be booked again')
  assert.equal((await harness.rpc('report', {})).count, 2)
})

test('an unchanged session writes no delta', async () => {
  const harness = await boot({ sessions: [listed('s1')] })
  await harness.rpc('backfill', {})
  const second = await harness.rpc('backfill', {})
  assert.equal(second.live, 0)
  const report = await harness.rpc('report', {})
  assert.equal(report.count, 1)
  assert.equal(report.totals.uncachedInput, 1000)
})

test('a session with no last-used model is skipped instead of guessed', async () => {
  const harness = await boot({
    sessions: [
      listed('s1', {
        projections: {
          tokenUsage: { totals: { uncachedInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } },
        },
      }),
    ],
  })
  await harness.rpc('backfill', {})
  assert.equal((await harness.rpc('report', {})).count, 0)
})

test('a mid-session model switch puts the new delta on the new model', async () => {
  const sessions = [listed('s1')]
  const harness = await boot({ sessions })
  await harness.rpc('backfill', {})
  sessions[0] = listed('s1', {
    projections: {
      tokenUsage: {
        totals: { uncachedInputTokens: 1600, cacheReadTokens: 14_000, cacheWriteTokens: 0, outputTokens: 570 },
      },
      modelSelection: { lastUsed: { provider: 'agnes', model: 'agnes-3.0-flash' } },
    },
  })
  await harness.rpc('backfill', {})

  const byModel = (await harness.rpc('report', {})).byModel
  assert.deepEqual(byModel.map((row) => row.model).sort(), ['agnes-3.0-flash', 'ecnu-max'])
  const switched = byModel.find((row) => row.model === 'agnes-3.0-flash')
  assert.equal(switched.totals.uncachedInput, 600, 'the delta belongs to the model that produced it')
})

test('an event only schedules a top-up, it never writes usage itself', async () => {
  const harness = await boot({ sessions: [listed('s1')] })
  await harness.rpc('backfill', {})
  harness.emit(request('chatecnu', 'ecnu-max'))
  harness.emit(message(1, 1, [10, 90, 5]))
  const report = await harness.rpc('report', {})
  assert.equal(report.count, 1, 'only the imported row exists')
  assert.equal(report.live, 0, 'the event payload must not become a row')
  assert.equal(report.totals.uncachedInput, 1000)
})

test('the session/event argument order does not have to be trusted', async () => {
  const harness = await boot({ sessions: [listed('s1')] })
  await harness.rpc('backfill', {})
  harness.emitReversed(request('p', 'm'))
  harness.emitReversed(message(1, 1, [5, 5, 5]))
  assert.equal((await harness.rpc('report', {})).count, 1)
})

test('growth after import lands on today as its own live row', async () => {
  const sessions = [listed('s1', { updatedAt: Date.now() - 86_400_000 })]
  const harness = await boot({ sessions })
  await harness.rpc('backfill', {})
  assert.equal((await harness.rpc('report', { days: 1 })).count, 0, 'yesterday’s import is not today')

  sessions[0] = listed('s1', {
    updatedAt: Date.now(),
    projections: {
      tokenUsage: {
        totals: { uncachedInputTokens: 1200, cacheReadTokens: 9500, cacheWriteTokens: 0, outputTokens: 640 },
      },
      modelSelection: { lastUsed: { provider: 'chatecnu', model: 'ecnu-max' } },
    },
  })
  await harness.rpc('backfill', {})

  const today = await harness.rpc('report', { days: 1 })
  assert.equal(today.count, 1, 'only the delta belongs to today')
  assert.equal(today.totals.uncachedInput, 200)
  assert.equal(today.totals.cacheRead, 500)
  assert.equal(today.totals.output, 140)
})

test('backfill never re-imports a session the store already has', async () => {
  const harness = await boot({ sessions: [listed('s1')] })
  const first = await harness.rpc('backfill', {})
  const second = await harness.rpc('backfill', {})
  assert.equal(first.imported, 1)
  assert.equal(second.imported, 0, 're-importing would double count the baseline')
  assert.equal((await harness.rpc('report', {})).count, 1)
})

test('the usage_report tool renders totals and the per-model breakdown', async () => {
  const harness = await boot({ sessions: [listed('s1')] })
  await harness.rpc('backfill', {})
  const tool = harness.tools.find((item) => item.name === 'usage_report')
  assert.ok(tool, 'usage_report should be registered')
  const text = await tool.execute({})
  assert.match(text, /ecnu-max/)
  assert.match(text, /缓存命中率 90\.0%/)
  assert.match(text, /调用 1 次/)
})

test('usage_report is not registered when the plugin switch is off, while the RPC still works', async () => {
  const harness = await boot({ sessions: [listed('s1')], config: { usageReportToolEnabled: false } })
  assert.equal(harness.tools.some((item) => item.name === 'usage_report'), false)
  const report = await harness.rpc('report', {})
  assert.equal(report.count, 0, 'the stats channel does not depend on the tool')
})

test('the tool switch reacts to a volatile config update without a restart', async () => {
  const ref = { value: true, get() { return this.value } }
  const harness = await boot({ config: { usageReportToolEnabled: ref } })
  assert.ok(harness.tools.some((item) => item.name === 'usage_report'))

  ref.value = false
  harness.fire('loader/volatile-update', ['usageReportToolEnabled'])
  assert.equal(harness.tools.some((item) => item.name === 'usage_report'), false)

  ref.value = true
  harness.fire('loader/volatile-update', ['usageReportToolEnabled'])
  assert.ok(harness.tools.some((item) => item.name === 'usage_report'))
})

test('a session resumed after its history expired counts only the new tokens', async () => {
  const expired = Date.now() - 40 * 86_400_000
  const sessions = [listed('s1', { updatedAt: expired })]
  const harness = await boot({ sessions })
  await harness.rpc('backfill', {})
  assert.equal((await harness.rpc('report', { days: 30 })).count, 0, 'the import lands before the window')

  sessions[0] = listed('s1', {
    updatedAt: Date.now(),
    projections: {
      tokenUsage: {
        totals: { uncachedInputTokens: 1200, cacheReadTokens: 9500, cacheWriteTokens: 0, outputTokens: 640 },
      },
      modelSelection: { lastUsed: { provider: 'chatecnu', model: 'ecnu-max' } },
    },
  })
  await harness.rpc('backfill', {})

  const report = await harness.rpc('report', { days: 30 })
  assert.equal(report.count, 1)
  assert.equal(report.totals.uncachedInput, 200, 'only the delta since the expired baseline')
  assert.equal(report.totals.cacheRead, 500)
  assert.equal(report.totals.output, 140)
})

test('a forked session inherits its baseline instead of re-counting the parent', async () => {
  const sessions = [listed('parent')]
  const harness = await boot({ sessions })
  await harness.rpc('backfill', {})
  const first = await harness.rpc('report', { days: 30 })
  assert.equal(first.totals.cacheRead, 9000, 'the parent is imported once')

  // Same totals as the parent, but this is a seeded copy of it: nothing new was
  // spent, so the report must not move.
  sessions.push(
    listed('child', {
      isSeeded: true,
      parentSession: 'parent',
      updatedAt: Date.now(),
    }),
  )
  await harness.rpc('backfill', {})
  const afterFork = await harness.rpc('report', { days: 30 })
  assert.equal(afterFork.totals.cacheRead, 9000, 'the inherited history must not be counted twice')
  assert.equal(afterFork.totals.output, 500)
  assert.equal(afterFork.count, 1, 'a seeded baseline is not a call')

  // Real work in the fork is still counted, and only that work.
  sessions[1] = listed('child', {
    isSeeded: true,
    parentSession: 'parent',
    updatedAt: Date.now(),
    projections: {
      tokenUsage: {
        totals: { uncachedInputTokens: 1200, cacheReadTokens: 11500, cacheWriteTokens: 0, outputTokens: 640 },
        last: { turn: 6, step: 3, buckets: {} },
      },
      modelSelection: { lastUsed: { provider: 'chatecnu', model: 'ecnu-max' }, pending: null },
    },
  })
  await harness.rpc('backfill', {})
  const grown = await harness.rpc('report', { days: 30 })
  assert.equal(grown.totals.cacheRead, 9000 + 2500, 'only the post-fork delta counts')
  assert.equal(grown.totals.output, 500 + 140)
  assert.equal(grown.count, 2, 'one parent call plus one delta from the fork')
})

test('re-importing a fork is idempotent: the baseline is topped up once', async () => {
  const sessions = [listed('parent')]
  const harness = await boot({ sessions })
  await harness.rpc('backfill', {})
  sessions.push(listed('child', { isSeeded: true, parentSession: 'parent', updatedAt: Date.now() }))

  await harness.rpc('backfill', {})
  const once = await harness.rpc('report', { days: 30 })
  await harness.rpc('backfill', {})
  const twice = await harness.rpc('report', { days: 30 })

  assert.equal(twice.totals.cacheRead, once.totals.cacheRead)
  assert.equal(twice.count, once.count)
  assert.equal(twice.stored, once.stored, 'a second pass must not write another baseline row')
})

test('a fork smaller than its parent contributes nothing', async () => {
  const sessions = [listed('parent')]
  const harness = await boot({ sessions })
  await harness.rpc('backfill', {})
  sessions.push(
    listed('child', {
      isSeeded: true,
      parentSession: 'parent',
      updatedAt: Date.now(),
      projections: {
        tokenUsage: {
          totals: { uncachedInputTokens: 900, cacheReadTokens: 8000, cacheWriteTokens: 0, outputTokens: 400 },
          last: { turn: 5, step: 2, buckets: {} },
        },
        modelSelection: { lastUsed: { provider: 'chatecnu', model: 'ecnu-max' }, pending: null },
      },
    }),
  )

  await harness.rpc('backfill', {})
  const report = await harness.rpc('report', { days: 30 })
  assert.equal(report.totals.cacheRead, 9000, 'only the parent is real usage')
  assert.equal(report.totals.output, 500)
  assert.equal(report.count, 1, 'the fork never spent anything of its own')
})

// ------------------------------------------- missed tails and the ledger

test('a tokenUsage change is still booked when the session is disposed before the debounce fires', async () => {
  // Subagents can settle and be torn down between the projection event and
  // the 700 ms debounced sync. The live list alone is then already empty; the
  // snapshot captured from the change feed is what closes that race.
  const sessions = []
  const harness = await boot({ sessions })
  await harness.rpc('backfill', {}) // settle the boot passes on the empty list

  const child = listed('s-child', {
    projections: {
      tokenUsage: {
        totals: { uncachedInputTokens: 120, cacheReadTokens: 340, cacheWriteTokens: 0, outputTokens: 45 },
      },
      modelSelection: { lastUsed: { provider: 'chatecnu', model: 'ecnu-max' } },
    },
  })
  harness.projectionChanged(child, 'tokenUsage', child.projections.tokenUsage.totals)
  // The session never enters `sessions` here: it is gone from sessions.list()
  // by the time the debounce timer runs.

  let report
  for (let attempt = 0; attempt < 60; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    report = await harness.rpc('report', {})
    if (report.totals.cacheRead === 340) break
  }
  assert.equal(report.totals.cacheRead, 340, 'the captured tail must still be booked')
  assert.equal(report.totals.uncachedInput, 120)
  assert.equal(report.totals.output, 45)
  assert.equal(report.live, 1)
})

test('a cold session is topped up when a missed tail left its ledger behind its projection', async () => {
  const sessions = [listed('s-child')]
  const cold = []
  const harness = await boot({ sessions, cold })
  await harness.rpc('backfill', {}) // baseline 1000 / 9000 / 0 / 500

  // One live call lands in the ledger: 1200 / 10000 / 0 / 640.
  sessions[0] = listed('s-child', {
    projections: {
      tokenUsage: { totals: { uncachedInputTokens: 1200, cacheReadTokens: 10000, cacheWriteTokens: 0, outputTokens: 640 } },
      modelSelection: { lastUsed: { provider: 'chatecnu', model: 'ecnu-max' } },
    },
  })
  await harness.rpc('backfill', {})
  assert.equal((await harness.rpc('report', {})).totals.cacheRead, 10000)

  // The final call was never booked and the child has been disposed. Only the
  // cold corpus still knows it: projection 1350 / 11200 / 30 / 720.
  sessions.length = 0
  cold.push(coldHeader('s-child', {
    values: {
      tokenUsage: { totals: { uncachedInputTokens: 1350, cacheReadTokens: 11200, cacheWriteTokens: 30, outputTokens: 720 } },
      modelSelection: { lastUsed: { provider: 'chatecnu', model: 'ecnu-max' } },
      sessionListMetadata: { blank: false, lastPromptAt: COLD_PROMPT_AT },
    },
  }))
  await harness.rpc('backfill', {})
  const repaired = await harness.rpc('report', {})
  assert.deepEqual(repaired.totals, { uncachedInput: 1350, cacheRead: 11200, cacheWrite: 30, output: 720 })
  assert.equal(repaired.count, 3, 'import row + live delta + the recovered tail')

  // A second scan is a no-op: the delta row has its own id and the ledger holds.
  await harness.rpc('backfill', {})
  const again = await harness.rpc('report', {})
  assert.deepEqual(again.totals, repaired.totals)
  assert.equal(again.count, 3)

  // A projection reading lower than the ledger never produces a negative row.
  cold[0].values.tokenUsage.totals.outputTokens = 700
  await harness.rpc('backfill', {})
  const lower = await harness.rpc('report', {})
  assert.deepEqual(lower.totals, repaired.totals)
  assert.equal(lower.count, 3)
})

test('a cold fork keeps every backfilled delta when it grows more than once', async () => {
  const sessions = [listed('parent')]
  const cold = []
  const harness = await boot({ sessions, cold })
  await harness.rpc('backfill', {})

  const forkHeader = (extra) => coldHeader('s-fork', {
    isSeeded: true,
    parentSession: 'parent',
    values: {
      tokenUsage: {
        totals: {
          uncachedInputTokens: 1000 + extra,
          cacheReadTokens: 9000 + extra * 2,
          cacheWriteTokens: 0,
          outputTokens: 500 + extra,
        },
      },
      modelSelection: { lastUsed: { provider: 'chatecnu', model: 'ecnu-max' } },
      sessionListMetadata: { blank: false, lastPromptAt: COLD_PROMPT_AT },
    },
  })
  cold.push(forkHeader(300))
  await harness.rpc('backfill', {})
  let report = await harness.rpc('report', {})
  assert.equal(report.totals.uncachedInput, 1300, 'parent 1000 + fork own 300')

  cold[0] = forkHeader(500)
  await harness.rpc('backfill', {})
  report = await harness.rpc('report', {})
  assert.equal(report.totals.uncachedInput, 1500, 'the fork grew again; the first delta must not be replaced')
  assert.equal(report.totals.cacheRead, 10000)
  assert.equal(report.totals.output, 1000)
})

const ledgerRow = (id, over = {}) => ({
  id,
  ts: Date.now(),
  day: dayKey(Date.now(), 'Asia/Shanghai'),
  sessionId: 's-old',
  provider: 'chatecnu',
  model: 'ecnu-max',
  turn: null,
  step: null,
  src: 'live',
  uncachedInput: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  ...over,
})

test('pruning carries expired usage as an uncounted ledger and backfill does not charge it again', async () => {
  const expiredDay = dayKey(Date.now() - 40 * DAY, 'Asia/Shanghai')
  const today = dayKey(Date.now(), 'Asia/Shanghai')
  const harness = await boot({
    sessions: [],
    cold: [coldHeader('s-old', {
      values: {
        tokenUsage: { totals: { uncachedInputTokens: 70, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } },
        modelSelection: { lastUsed: { provider: 'xiaomi', model: 'mimo-v2.6-flash' } },
        sessionListMetadata: { blank: false, lastPromptAt: COLD_PROMPT_AT },
      },
    })],
    rows: [
      // 50 tokens aged out of retention; 20 were recorded today.
      ledgerRow('s-old:old-live', { day: expiredDay, uncachedInput: 50 }),
      ledgerRow('s-old:today-live', { day: today, uncachedInput: 20 }),
    ],
  })
  await harness.rpc('prune', {})
  // The cold projection (70) is fully accounted for: 50 in the pruned ledger + 20 live.
  await harness.rpc('backfill', {})
  const report = await harness.rpc('report', { days: 30 })
  assert.equal(report.totals.uncachedInput, 20, 'aged-out usage must not be re-booked as a missed tail')
  assert.equal(report.count, 1)

  const raw = (await readFile(join(harness.home, 'my-cost', 'usage.v1.jsonl'), 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const ledger = raw.find((row) => row.src === 'pruned')
  assert.ok(ledger, 'the expired amount must survive as a pruned ledger row')
  assert.equal(ledger.uncachedInput, 50)
  assert.equal(raw.some((row) => row.id === 's-old:old-live'), false, 'the expired report row itself is gone')
})

test('a report computes the window cutoff once, not once per ledger row', async () => {
  const today = dayKey(Date.now(), 'Asia/Shanghai')
  const rows = Array.from({ length: 400 }, (_, index) =>
    ledgerRow(`s-old:row-${index}`, { day: today, uncachedInput: index + 1 }))
  const harness = await boot({ sessions: [], rows })
  // Let the boot-time backfill/sync settle against the empty session list.
  await new Promise((resolve) => setTimeout(resolve, 20))
  await harness.rpc('report', { days: 1 })

  const RealDateTimeFormat = Intl.DateTimeFormat
  let constructed = 0
  class CountingDateTimeFormat extends RealDateTimeFormat {
    constructor(...args) {
      super(...args)
      constructed += 1
    }
  }
  Intl.DateTimeFormat = CountingDateTimeFormat
  let report
  try {
    report = await harness.rpc('report', { days: 1 })
  } finally {
    Intl.DateTimeFormat = RealDateTimeFormat
  }
  assert.equal(report.count, 400, 'the fixture rows should all be in the report')
  assert.ok(constructed <= 6, `the cutoff must be hoisted out of the per-row filter (constructed ${constructed} formatters)`)
})
