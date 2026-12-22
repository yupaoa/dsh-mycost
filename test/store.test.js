import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createStore } from '../store.js'

const tmpFile = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mycost-'))
  return join(dir, 'usage.v1.jsonl')
}

const row = (id, over = {}) => ({
  id,
  ts: 1,
  day: '2026-11-03',
  sessionId: 's',
  provider: 'p',
  model: 'm',
  turn: 1,
  step: 1,
  src: 'live',
  uncachedInput: 1,
  cacheRead: 2,
  cacheWrite: 0,
  output: 3,
  ...over,
})

test('load returns an empty list when the file does not exist yet', async () => {
  const store = createStore({ file: await tmpFile() })
  assert.deepEqual(await store.load(), [])
  assert.equal(store.size, 0)
})

test('upsert is durable across a reload', async () => {
  const file = await tmpFile()
  const first = createStore({ file })
  await first.load()
  await first.upsert(row('a'))
  await first.upsert(row('b'))

  const second = createStore({ file })
  const rows = await second.load()
  assert.deepEqual(rows.map((r) => r.id), ['a', 'b'])
})

test('upserting the same id twice keeps one row and the newer values', async () => {
  const file = await tmpFile()
  const store = createStore({ file })
  await store.load()
  await store.upsert(row('a', { src: 'backfill', output: 10 }))
  await store.upsert(row('a', { src: 'live', output: 20 }))

  const reloaded = await createStore({ file }).load()
  assert.equal(reloaded.length, 1)
  assert.equal(reloaded[0].src, 'live')
  assert.equal(reloaded[0].output, 20)
})

test('a corrupt line is skipped instead of breaking the whole history', async () => {
  const file = await tmpFile()
  await writeFile(file, `${JSON.stringify(row('a'))}\n{not json\n${JSON.stringify(row('b'))}\n`, 'utf8')
  const rows = await createStore({ file }).load()
  assert.deepEqual(rows.map((r) => r.id), ['a', 'b'])
})

test('prune drops older days, keeps the cutoff day, and compacts the file', async () => {
  const file = await tmpFile()
  const store = createStore({ file })
  await store.load()
  await store.upsert(row('old', { day: '2026-10-01' }))
  await store.upsert(row('edge', { day: '2026-10-05' }))
  await store.upsert(row('new', { day: '2026-11-03' }))

  await store.prune('2026-10-05')

  const text = await readFile(file, 'utf8')
  const lines = text.split('\n').filter(Boolean)
  const kept = await createStore({ file }).load()
  assert.equal(lines.length, 3, 'the file is rewritten: the expired row becomes one compact ledger row')
  assert.deepEqual(kept.filter((r) => r.src !== 'pruned').map((r) => r.id), ['edge', 'new'])
  assert.equal(kept.find((r) => r.src === 'pruned')?.day, '2026-10-01')
  assert.equal(store.size, 3)
})

test('prune keeps an expired backfill row, because it is the delta baseline', async () => {
  const file = await tmpFile()
  const store = createStore({ file })
  await store.load()
  await store.upsert(row('base', { day: '2026-09-01', src: 'backfill' }))
  await store.upsert(row('stale-live', { day: '2026-09-01', src: 'live' }))
  await store.upsert(row('keep', { day: '2026-10-20', src: 'live' }))

  await store.prune('2026-10-05')

  const rows = await createStore({ file }).load()
  const reportable = rows.filter((r) => r.src !== 'pruned')
  assert.deepEqual(reportable.map((r) => r.id), ['base', 'keep'], 'the baseline must survive while the expired delta stops being reported')
  assert.equal(rows.length, 3, 'the expired delta survives only as the uncounted pruned ledger')
})

test('prune writes nothing when there is nothing to drop', async () => {
  const file = await tmpFile()
  const store = createStore({ file })
  await store.load()
  await store.upsert(row('edge', { day: '2026-10-05' }))
  const before = await readFile(file, 'utf8')
  await store.prune('2026-10-05')
  assert.equal(await readFile(file, 'utf8'), before)
})

test('prune keeps a seeded baseline, which is an inherited fork ledger', async () => {
  const file = await tmpFile()
  const store = createStore({ file })
  await store.load()
  await store.upsert(row('seed', { day: '2026-08-01', src: 'seeded' }))
  await store.upsert(row('old-live', { day: '2026-08-01', src: 'live' }))

  await store.prune('2026-10-05')

  const rows = await createStore({ file }).load()
  assert.deepEqual(rows.filter((r) => r.src !== 'pruned').map((r) => r.id), ['seed'], 'the inherited baseline must outlive its day')
})

test('prune folds expired live rows into a pruned ledger baseline and accumulates on later passes', async () => {
  const file = await tmpFile()
  const store = createStore({ file })
  await store.load()
  await store.upsert(row('base', { day: '2026-09-01', src: 'backfill', sessionId: 's', uncachedInput: 100, cacheRead: 0, output: 0 }))
  await store.upsert(row('stale-1', { day: '2026-09-01', src: 'live', sessionId: 's', uncachedInput: 10, cacheRead: 1, output: 2 }))
  await store.upsert(row('keep', { day: '2026-10-20', src: 'live', sessionId: 's', uncachedInput: 5, cacheRead: 0, output: 0 }))
  const sum = (rows) => rows.reduce((total, r) => total + r.uncachedInput + r.cacheRead + r.output, 0)
  const before = sum(await store.load())

  await store.prune('2026-10-05')
  let rows = await createStore({ file }).load()
  assert.equal(sum(rows), before, 'the per-session ledger total must survive pruning')
  assert.equal(rows.some((r) => r.id === 'stale-1'), false)
  let ledger = rows.find((r) => r.src === 'pruned')
  assert.ok(ledger, 'the expired amount must be kept as an uncounted baseline')
  assert.equal(ledger.uncachedInput, 10)
  assert.equal(ledger.cacheRead, 1)
  assert.equal(ledger.output, 2)

  await store.upsert(row('stale-2', { day: '2026-10-01', src: 'live', sessionId: 's', uncachedInput: 4, cacheRead: 0, output: 0 }))
  await store.prune('2026-10-05')
  rows = await createStore({ file }).load()
  ledger = rows.filter((r) => r.src === 'pruned')
  assert.equal(ledger.length, 1, 'one ledger row per session')
  assert.equal(ledger[0].uncachedInput, 14)
  assert.equal(ledger[0].cacheRead, 1)
  assert.equal(ledger[0].output, 2)
})

test('prune leaves a row without a session id genuinely dropped', async () => {
  const file = await tmpFile()
  const store = createStore({ file })
  await store.load()
  await store.upsert(row('orphan', { day: '2026-09-01', src: 'live', sessionId: undefined }))
  await store.upsert(row('keep', { day: '2026-10-20' }))
  await store.prune('2026-10-05')
  const rows = await createStore({ file }).load()
  assert.deepEqual(rows.map((r) => r.id), ['keep'])
})
