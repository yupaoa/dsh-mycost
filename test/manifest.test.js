import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

/**
 * The manifest is the only thing standing between this code and a host it
 * cannot run on. The plugin reads `sessionProjections.getProjections` and
 * `getProjectionsFromCache`, which 0.2.x does not expose, so the declared floor
 * must exclude every 0.2.x release — a stale floor would let DSH install the
 * plugin on a host where it silently reports nothing.
 */
async function manifest() {
  return JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
}

test('the manifest declares the dsh floor this code needs', async () => {
  const value = await manifest()
  assert.equal(value.engines.dsh, '>=0.3.0-rc.1')
})

test('the manifest version tracks the shipped feature set', async () => {
  const value = await manifest()
  assert.equal(value.version, '0.3.4', '0.3.4 makes the usage panel switch promptly and hard-switch views without flashing')
})
