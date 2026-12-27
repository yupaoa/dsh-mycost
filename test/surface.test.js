import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

/**
 * Guard the host half against host surfaces that no longer exist.
 *
 * Every symbol below was either removed from the running DSH (0.3.0-rc.1) or
 * was dead code in this plugin. Reintroducing one would not fail a behavior
 * test — it would fail silently at boot or degrade the numbers — so the only
 * place to catch it is here.
 */
const HOST_HALF = ['index.js', 'wire.js', 'store.js']

const FORBIDDEN = [
  // 0.3.0-rc.1 deleted `sessionProjectionCache.cachedSnapshot`; the zero-I/O
  // read moved to `sessionProjections.getProjectionsFromCache`.
  'cachedSnapshot',
  // The cache service behind it keeps only raw rows (no wire views).
  'sessionProjectionCache',
  'projectionCache',
  // `snapshot`/`snapshotData` are deprecated aliases of `getProjections`.
  '.snapshot(',
  'snapshotData',
  // `connection.requestRejection` exists in no shipped DSH; the whole guard
  // was dead code, which is why the route never had an auth check.
  'requestRejection',
  'admit(',
  "'connection'",
  // DSH 0.4 moved request/header routing metadata under data.header.config.
  // Usage attribution already reads the modelSelection projection; this
  // request-event bookkeeping was never consumed and only produced a counter
  // that always stayed at zero.
  'routeOf(',
  'sessionsSeen',
  "'request/header'",
  'droppedForMissingRoute',
]

test('the host half references no dead or removed host surface', async () => {
  for (const file of HOST_HALF) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8')
    for (const symbol of FORBIDDEN) {
      assert.ok(!source.includes(symbol), `${file} still references ${symbol}`)
    }
  }
})
