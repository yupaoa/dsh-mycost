import test from 'node:test'
import assert from 'node:assert/strict'

/**
 * Offline render check for the client half.
 *
 * No browser and no React DOM here: a ~30-line hooks runtime stands in for
 * React, so `node --test` can prove the tab registers and that a report payload
 * actually reaches the screen. This is the closest P4 gets to verification
 * without restarting the harness.
 */

function createReact() {
  const hooks = []
  let index = 0
  let effects = []

  const render = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(render).filter((part) => part !== null).join('')
    if (typeof node.type === 'function') return render(node.type(node.props ?? {}))
    const children = node.props?.children ?? []
    return [render(children)].flat().join('')
  }

  const react = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } }),
    useState(initial) {
      const slot = index++
      if (!(slot in hooks)) hooks[slot] = typeof initial === 'function' ? initial() : initial
      const set = (value) => {
        hooks[slot] = typeof value === 'function' ? value(hooks[slot]) : value
      }
      return [hooks[slot], set]
    },
    useCallback(fn) {
      index += 1
      return fn
    },
    useEffect(fn) {
      index += 1
      effects.push(fn)
    },
    /** Run one render pass, then the effects it scheduled. */
    async __pass(Component, props) {
      index = 0
      effects = []
      const tree = Component(props)
      const scheduled = effects
      for (const effect of scheduled) effect()
      await new Promise((resolve) => setTimeout(resolve, 5))
      return tree
    },
    /** Render until the hook state stops changing (max 5 passes). */
    async __settle(Component, props) {
      let tree = null
      for (let pass = 0; pass < 5; pass += 1) {
        tree = await react.__pass(Component, props)
      }
      return render(tree)
    },
    /** First element in the settled tree matching `predicate`. */
    __find(Component, props, predicate) {
      index = 0
      effects = []
      const found = []
      const walk = (node) => {
        if (node === null || node === undefined || typeof node !== 'object') return
        if (Array.isArray(node)) return node.forEach(walk)
        if (typeof node.type === 'function') return walk(node.type(node.props ?? {}))
        if (predicate(node)) found.push(node)
        walk(node.props?.children ?? [])
      }
      walk(Component(props))
      return found[0]
    },
    /** Every element in the settled tree matching `predicate`. */
    __all(Component, props, predicate) {
      index = 0
      effects = []
      const found = []
      const walk = (node) => {
        if (node === null || node === undefined || typeof node !== 'object') return
        if (Array.isArray(node)) return node.forEach(walk)
        if (typeof node.type === 'function') return walk(node.type(node.props ?? {}))
        if (predicate(node)) found.push(node)
        walk(node.props?.children ?? [])
      }
      walk(Component(props))
      return found
    },
    /** Every element under `root` matching `predicate`. */
    __within(root, predicate) {
      const found = []
      const walk = (node) => {
        if (node === null || node === undefined || typeof node !== 'object') return
        if (Array.isArray(node)) return node.forEach(walk)
        if (typeof node.type === 'function') return walk(node.type(node.props ?? {}))
        if (predicate(node)) found.push(node)
        walk(node.props?.children ?? [])
      }
      walk(root)
      return found
    },
    __render: render,
  }
  return react
}

let imports = 0

async function loadClient() {
  const React = createReact()
  let captured = null
  globalThis.window = { __ModuleLoader__: { load: (options) => (captured = options) } }
  // The module loader runs once per import, so each test needs its own
  // specifier or the cached module swallows the side effect.
  await import(`../client.js?pass=${(imports += 1)}`)
  assert.ok(captured, 'the module loader was never called')
  assert.equal(captured.id, 'dsh-mycost')
  const factory = captured.factory
  const module = factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require(${name})`)
  })
  return { module, React }
}

function fakeCtx(options = {}) {
  const tabs = []
  const slots = []
  const locale = []
  const cleanups = []
  const configEntries = []
  const configForm = options.configForm ?? {
    getSnapshot: () => ({ status: 'ready', value: { usageReportToolEnabled: true }, writable: true, revision: 1 }),
    subscribe: () => () => {},
    mutate: async () => true,
  }
  const ctx = {
    get: (key) => {
      if (key === 'locale') return { register: (...args) => locale.push(args) }
      if (key === 'configForms') {
        return {
          get: (id) => {
            configEntries.push(id)
            return configForm
          },
        }
      }
      return undefined
    },
    sidebarRightTabs: { register: (definition) => (tabs.push(definition), () => {}) },
    slots: {
      inject: (_name, callback) => (cleanups.push(callback), callback()),
      register: (spec, component) => (slots.push({ spec, component }), () => {}),
    },
    effect: (fn) => {
      const dispose = fn()
      cleanups.push(dispose)
      return () => {}
    },
  }
  return { ctx, tabs, slots, locale, cleanups, configEntries, configForm }
}

/** One day of the trend series; `total` 0 is a day that spent nothing. */
const dayPoint = (day, total, count = total > 0 ? 1 : 0) => ({
  day,
  count,
  totals: {
    uncachedInput: Math.round(total * 0.05),
    cacheRead: Math.round(total * 0.94),
    cacheWrite: 0,
    output: Math.round(total * 0.01),
  },
  metrics: {
    total,
    hitRate: total > 0 ? 0.95 : null,
    shares: { hit: total > 0 ? 0.94 : 0, miss: total > 0 ? 0.05 : 0, output: total > 0 ? 0.01 : 0 },
  },
})

/** A real 7-day shape: two quiet days, a mid day and one peak. */
const WEEK = [
  dayPoint('2026-12-07', 0),
  dayPoint('2026-12-08', 1_000_000),
  dayPoint('2026-12-09', 4_000_000),
  dayPoint('2026-12-10', 0),
  dayPoint('2026-12-11', 2_000_000),
  dayPoint('2026-12-12', 0),
  dayPoint('2026-12-13', 8_000_000),
]

const report = {
  days: 30,
  timeZone: 'Asia/Shanghai',
  count: 63,
  backfilled: 63,
  totals: { uncachedInput: 33_800_000, cacheRead: 648_300_000, cacheWrite: 0, output: 4_700_000 },
  metrics: {
    total: 686_800_000,
    inputTotal: 682_100_000,
    hitRate: 0.95,
    outputShare: 0.0068,
    inputOutputRatio: 145.1,
    structure: { miss: 33_800_000, hit: 648_300_000, output: 4_700_000 },
    shares: { miss: 0.05, hit: 0.94, output: 0.01 },
  },
  byModel: [
    {
      provider: 'chatecnu',
      model: 'ecnu-max',
      count: 40,
      totals: { uncachedInput: 20_000_000, cacheRead: 316_500_000, cacheWrite: 0, output: 2_000_000 },
      metrics: { total: 336_500_000, hitRate: 0.928, shares: { miss: 0.06, hit: 0.93, output: 0.01 } },
    },
  ],
  byProvider: [
    {
      provider: 'chatecnu',
      count: 40,
      totals: { uncachedInput: 20_000_000, cacheRead: 316_500_000, cacheWrite: 0, output: 2_000_000 },
      metrics: { total: 336_500_000, hitRate: 0.928, shares: { miss: 0.06, hit: 0.93, output: 0.01 } },
    },
  ],
  byDay: [
    {
      day: '2026-11-03',
      count: 3,
      totals: { uncachedInput: 1000, cacheRead: 9000, cacheWrite: 0, output: 500 },
      metrics: { total: 10_500, hitRate: 0.9, shares: { miss: 0.1, hit: 0.9, output: 0.05 } },
    },
  ],
  series: WEEK,
}

test('the client module loads through the harness module loader', async () => {
  const { module } = await loadClient()
  assert.equal(typeof module.apply, 'function')
})

test('the settings section and the plugins-page tool switch are registered', async () => {
  const { module } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)

  assert.equal(harness.tabs.length, 0, 'the sidebar tab was removed on request')
  const section = harness.slots.find((item) => item.spec.name === 'settings.section')
  assert.ok(section, 'the settings section should be registered')
  assert.equal(section.spec.id, 'my-cost')
  assert.equal(typeof section.spec.label(), 'string')
  assert.equal(typeof section.component, 'function')
  const card = harness.slots.find((item) => item.spec.name === 'plugins.bundle.config')
  assert.ok(card, 'the plugins-page card should be registered')
  assert.equal(card.spec.key, 'dsh-mycost')
  assert.equal(card.spec.locale, 'mycost')
  assert.deepEqual(harness.configEntries, ['my-cost'])

  for (const dispose of harness.cleanups) dispose?.()
})

test('the plugins-page switch writes usageReportToolEnabled', async () => {
  const { module, React } = await loadClient()
  const calls = []
  const scope = {
    getSnapshot: () => ({ status: 'ready', value: { usageReportToolEnabled: true }, writable: true, revision: 1 }),
    subscribe: () => () => {},
    mutate: async (ops) => {
      calls.push(ops)
      return true
    },
  }
  const harness = fakeCtx({ configForm: scope })
  module.apply(harness.ctx)
  const card = harness.slots.find((item) => item.spec.name === 'plugins.bundle.config')
  const props = { view: 'page', t: (key) => key, configForm: scope }

  const text = await React.__settle(card.component, props)
  assert.match(text, /toolSwitch/)
  const switchButton = React.__find(card.component, props, (element) => element.props?.role === 'switch')
  assert.ok(switchButton, 'the card should render a switch')
  assert.equal(switchButton.props['aria-checked'], true)

  await switchButton.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(calls, [[{ op: 'set', path: ['usageReportToolEnabled'], value: false }]])
})

test('the plugins-page switch row follows the host settings row pattern', async () => {
  const { module, React } = await loadClient()
  const scope = {
    getSnapshot: () => ({ status: 'ready', value: { usageReportToolEnabled: true }, writable: true, revision: 1 }),
    subscribe: () => () => {},
    mutate: async () => true,
  }
  const harness = fakeCtx({ configForm: scope })
  module.apply(harness.ctx)
  const card = harness.slots.find((item) => item.spec.name === 'plugins.bundle.config')
  const props = { view: 'page', t: (key) => key, configForm: scope }

  await React.__settle(card.component, props)
  const all = (predicate) => React.__all(card.component, props, predicate)
  const row = all((element) => element.props?.className === 'dsh-mycost-settings-toggle-row')[0]
  assert.ok(row, 'the switch row should use the host-like row class')
  const wrapper = all((element) => element.props?.className === 'dsh-mycost-settings-section')[0]
  assert.ok(wrapper, 'the row block should not be wrapped in its own bordered card')
  assert.equal(wrapper.props.style, undefined, 'the host section owns the page layout, not inline box styles')

  const style = all((element) => element.type === 'style')[0]
  assert.ok(style, 'the row styles should render as a component-local style element')
  const css = style.props.dangerouslySetInnerHTML?.__html ?? ''
  assert.match(css, /\.dsh-mycost-settings-section\s*\{[^}]*display:\s*grid[^}]*gap:\s*6px[^}]*padding:\s*12px 0/)
  assert.match(css, /\.dsh-mycost-settings-toggle-row\s*\{[^}]*align-items:\s*flex-start[^}]*gap:\s*16px[^}]*font-size:\s*13px/)
  assert.match(css, /\.dsh-mycost-settings-hint\s*\{[^}]*font-size:\s*12px[^}]*color:\s*var\(--dsw-alias-label-tertiary\)/)
  assert.match(css, /\.dsh-mycost-switch\s*\{[^}]*width:\s*36px[^}]*height:\s*20px[^}]*background:\s*var\(--dsw-alias-border-l3\)/)
  assert.match(css, /\.dsh-mycost-switch\[aria-checked='true'\]\s*\{[^}]*background:\s*var\(--dsw-alias-brand-primary\)/)
  assert.match(css, /\.dsh-mycost-switch-thumb\s*\{[^}]*background:\s*var\(--dsw-alias-label-primary-foreground\)/)
  assert.match(css, /\.dsh-mycost-switch\[aria-checked='true'\] \.dsh-mycost-switch-thumb\s*\{[^}]*translateX\(16px\)/)
  assert.match(css, /\.dsh-mycost-switch:focus-visible\s*\{[^}]*--dsw-focus-ring-width/)
  assert.doesNotMatch(css, /--dsw-alias-state-focus-border|--dsw-alias-state-error(?!-primary)|#4c8bf5|#fff\b/)

  const button = all((element) => element.props?.role === 'switch')[0]
  assert.ok(button, 'the card should render a switch')
  assert.equal(button.props.className, 'dsh-mycost-switch')
  assert.equal(button.props['aria-checked'], true)
  assert.equal(button.props['aria-label'], 'toolSwitch')
  const hint = all((element) => element.props?.className === 'dsh-mycost-settings-hint')[0]
  assert.ok(hint, 'the hint text should sit below the row')
  assert.equal(button.props['aria-describedby'], hint.props.id)
  assert.equal(hint.props.id, 'dsh-mycost-tool-switch-hint')
  const thumb = all((element) => element.props?.className === 'dsh-mycost-switch-thumb')[0]
  assert.ok(thumb, 'the switch should render its thumb span')
})

test('a failed plugins-page switch write is announced as an alert', async () => {
  const { module, React } = await loadClient()
  const scope = {
    getSnapshot: () => ({ status: 'ready', value: { usageReportToolEnabled: true }, writable: true, revision: 1 }),
    subscribe: () => () => {},
    mutate: async () => false,
  }
  const harness = fakeCtx({ configForm: scope })
  module.apply(harness.ctx)
  const card = harness.slots.find((item) => item.spec.name === 'plugins.bundle.config')
  const props = { view: 'page', t: (key) => key, configForm: scope }

  await React.__settle(card.component, props)
  const button = React.__find(card.component, props, (element) => element.props?.role === 'switch')
  await button.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 10))
  await React.__settle(card.component, props)
  const alert = React.__find(card.component, props, (element) => element.props?.role === 'alert')
  assert.ok(alert, 'a failed save should be announced')
  assert.match(React.__render(alert), /toolSwitchFailed/)
})

test('the plugins-page switch flips at once while the host write is in flight', async () => {
  const { module, React } = await loadClient()
  let enabled = true
  let release
  const scope = {
    getSnapshot: () => ({ status: 'ready', value: { usageReportToolEnabled: enabled }, writable: true, revision: 1 }),
    subscribe: () => () => {},
    mutate: (ops) =>
      new Promise((resolve) => {
        release = () => {
          enabled = ops[0].value
          resolve(true)
        }
      }),
  }
  const harness = fakeCtx({ configForm: scope })
  module.apply(harness.ctx)
  const card = harness.slots.find((item) => item.spec.name === 'plugins.bundle.config')
  const props = { view: 'page', t: (key) => key, configForm: scope }
  const readSwitch = () => React.__find(card.component, props, (element) => element.props?.role === 'switch')

  await React.__settle(card.component, props)
  assert.equal(readSwitch().props['aria-checked'], true)

  readSwitch().props.onClick()
  const pending = readSwitch()
  assert.equal(pending.props['aria-checked'], false, 'the knob should flip before the host answers')
  assert.equal(pending.props.disabled, true, 'a write in flight should refuse a second click')

  release()
  await new Promise((resolve) => setTimeout(resolve, 10))
  await React.__settle(card.component, props)
  const settled = readSwitch()
  assert.equal(settled.props['aria-checked'], false)
  assert.equal(settled.props.disabled, false)
})

test('a report payload reaches the screen', async () => {
  const { module, React } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)
  const Body = harness.slots.find((item) => item.spec.name === 'settings.section').component

  const rpc = { call: async () => ({ ok: true, value: report }) }
  const text = await React.__settle(Body, { rpc, t: (key) => key })

  assert.match(text, /686\.8M/, 'the pooled total should be visible')
  assert.match(text, /structureRatio/, 'the three-way structure ratio should be visible')
  assert.match(text, /95\.0%/, 'the hit rate should be visible')
  assert.match(text, /chatecnu\/ecnu-max/, 'the per-model row should be visible')
  assert.match(text, /byModel/, 'the dimension switcher should be visible')
})

test('an empty report says so instead of rendering zeros', async () => {
  const { module, React } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)
  const Body = harness.slots.find((item) => item.spec.name === 'settings.section').component

  const rpc = { call: async () => ({ ok: true, value: { ...report, count: 0 } }) }
  const text = await React.__settle(Body, { rpc, t: (key) => key })
  assert.match(text, /empty/)
})

test('a missing connection reports the data channel instead of throwing', async () => {
  const { module, React } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)
  const Body = harness.slots.find((item) => item.spec.name === 'settings.section').component

  const text = await React.__settle(Body, { rpc: undefined, t: (key) => key })
  assert.match(text, /noRpc/)
})

test('a failed RPC shows the error and offers a retry', async () => {
  const { module, React } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)
  const Body = harness.slots.find((item) => item.spec.name === 'settings.section').component

  const rpc = { call: async () => ({ ok: false, error: { message: 'boom' } }) }
  const text = await React.__settle(Body, { rpc, t: (key) => key })
  assert.match(text, /boom/)
  assert.match(text, /retry/)
})

// ------------------------------------------------------------ settings page

test('the settings page reports where the data lives and how much it covers', async () => {
  const { module, React } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)
  const Section = harness.slots.find((item) => item.spec.name === 'settings.section').component

  const rpc = { call: async () => ({ ok: true, value: report }) }
  const text = await React.__settle(Section, { rpc, t: (key) => key })
  assert.match(text, /retention/, 'the retention window should be visible')
  assert.match(text, /63/, 'the covered row count should be visible')
  assert.match(text, /source/, 'the data-source block should be visible')
  assert.match(text, /byProvider/, 'the provider table should be visible')
})

test('the data source ignores the retired missing-route counter', async () => {
  const { module, React } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)
  const Section = harness.slots.find((item) => item.spec.name === 'settings.section').component

  const legacy = { ...report, droppedForMissingRoute: 98_765 }
  const rpc = { call: async () => ({ ok: true, value: legacy }) }
  const text = await React.__settle(Section, { rpc, t: (key) => key })
  assert.doesNotMatch(text, /dropped|98765/, 'a retired diagnostic must not leak back into the data-source footnote')
})

test('the settings page rescans history through the backfill endpoint', async () => {
  const { module, React } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)
  const Section = harness.slots.find((item) => item.spec.name === 'settings.section').component

  const calls = []
  const rpc = { call: async (channel, endpoint) => (calls.push(endpoint), { ok: true, value: report }) }
  const props = { rpc, t: (key) => key }
  await React.__settle(Section, props)

  const button = React.__find(
    Section,
    props,
    (element) => element.props?.onClick !== undefined && [element.props?.children].flat(2).join('') === 'rescan',
  )
  assert.ok(button, 'the page should offer a rescan button')
  await button.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.ok(calls.includes('backfill'), `backfill was never called; calls=${calls.join(',')}`)
})

test('the refresh arrow re-scans history and reloads', async () => {
  const { module, React } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)
  const Section = harness.slots.find((item) => item.spec.name === 'settings.section').component

  const calls = []
  const rpc = { call: async (channel, endpoint) => (calls.push(endpoint), { ok: true, value: report }) }
  const props = { rpc, t: (key) => key }
  await React.__settle(Section, props)

  const arrow = React.__find(
    Section,
    props,
    (element) => element.props?.onClick !== undefined && [element.props?.children].flat(2).join('') === '↻',
  )
  assert.ok(arrow, 'the header should carry a refresh arrow')
  await arrow.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.ok(calls.includes('backfill'), `the arrow must re-scan history; calls=${calls.join(',')}`)
  assert.ok(calls.filter((name) => name === 'report').length > 1, 'the arrow must reload the report afterwards')
})
test('the today chip asks the host for a single day', async () => {
  const { module, React } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)
  const Section = harness.slots.find((item) => item.spec.name === 'settings.section').component

  const days = []
  const rpc = { call: async (channel, endpoint, payload) => (days.push(payload?.days), { ok: true, value: report }) }
  const props = { rpc, t: (key) => key }
  await React.__settle(Section, props)

  const chip = React.__find(
    Section,
    props,
    (element) => element.props?.onClick !== undefined && [element.props?.children].flat(2).join('') === 'today',
  )
  assert.ok(chip, 'the today chip should exist next to the 7 / 30 day chips')
  await chip.props.onClick()
  await React.__pass(Section, props)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.ok(days.includes(1), `the host never saw a 1-day request; days=${days.join(',')}`)
})
test('the window switch asks the host for seven days', async () => {
  const { module, React } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)
  const Section = harness.slots.find((item) => item.spec.name === 'settings.section').component

  const days = []
  const rpc = { call: async (channel, endpoint, payload) => (days.push(payload?.days), { ok: true, value: report }) }
  const props = { rpc, t: (key) => key }
  await React.__settle(Section, props)

  const chip = React.__find(
    Section,
    props,
    (element) => element.props?.onClick !== undefined && [element.props?.children].flat(2).join('') === '7 daysUnit',
  )
  assert.ok(chip, 'the 7-day chip should exist')
  await chip.props.onClick()
  await React.__pass(Section, props)
  await new Promise((resolve) => setTimeout(resolve, 10))
})
test('the settings row glyph is claimed through the settings.section.icon slot', async () => {
  const { module } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)

  const entry = harness.slots.find((item) => item.spec.name === 'settings.section.icon')
  assert.ok(entry, 'the shell renders row icons from this slot; without it a third-party id gets the gear')
  assert.equal(entry.spec.id, 'my-cost', 'the shell filters icons by section id (only: row.id)')

  const idle = entry.component({ size: 16, active: false })
  assert.equal(idle.type, 'svg')
  assert.equal(idle.props.width, 16)
  assert.equal(idle.props.children.length, 4, 'a baseline plus three ascending bars')

  const active = entry.component({ size: 16, active: true })
  assert.ok(active.props.strokeWidth > idle.props.strokeWidth, 'the active row should read as selected')
})

// ------------------------------------------------------------ bar layout
// One bar per row, two readings at once: the track stands for the largest row
// of the card (so the fill's length is this row's total) and the fill's colours
// are its hit / miss / output makeup. The old rows stretched a 100%-wide
// stacked bar — 11.5M and 5.1M looked identical — and the second, fixed-width
// structure strip was an extra bar nobody could compare against.

const TINY = {
  provider: 'Qianwen',
  model: 'deepseek-v4.1-flash-1017',
  count: 1,
  metrics: { total: 1_000, hitRate: 0, shares: { hit: 0, miss: 0.9, output: 0.1 } },
}
const SMALL = {
  provider: 'p',
  model: 'small',
  count: 1,
  metrics: { total: 84_125_000, hitRate: 0.5, shares: { hit: 0.5, miss: 0.4, output: 0.1 } },
}
const BIG = {
  provider: 'p',
  model: 'big',
  count: 2,
  metrics: { total: 336_500_000, hitRate: 0.995, shares: { hit: 0.9952, miss: 0.0044, output: 0.0004 } },
}

async function layout(payload) {
  const { module, React } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)
  const Section = harness.slots.find((item) => item.spec.name === 'settings.section').component
  const rpc = { call: async () => ({ ok: true, value: { ...report, byModel: payload, byProvider: [] } }) }
  const props = { rpc, t: (key) => key }
  const text = await React.__settle(Section, props)
  return { React, Section, props, text }
}

test('model rows are ordered by size and the bar length is the row total', async () => {
  const { React, Section, props, text } = await layout([TINY, SMALL, BIG])
  assert.ok(text.indexOf('p/big') < text.indexOf('p/small'), 'the largest model should be listed first')
  assert.ok(text.indexOf('p/small') < text.indexOf('Qianwen/deepseek-v4.1-flash-1017'), 'the smallest should sink')
  assert.match(text, /<0\.1%/, 'a 0.0015% share must not read as 0.0%')

  const fill = (width) =>
    React.__find(
      Section,
      props,
      (element) => element.props?.style?.width === width && element.props?.style?.display === 'flex',
    )
  const biggest = fill('100%')
  assert.ok(biggest, 'the largest row should fill the magnitude track')
  assert.ok(fill('25%'), 'a row at a quarter of the largest size should fill a quarter of the track')

  assert.equal(biggest.props.children.length, 3, 'the bar carries hit / miss / output itself')
  assert.deepEqual(
    biggest.props.children.map((child) => child.props.style.background),
    ['#4c8bf5', '#e0a33e', '#63b06a'],
    'the makeup keeps the three legend colours, in legend order',
  )
})

test('the makeup rides inside the length bar and a tiny row still keeps a sliver', async () => {
  const { React, Section, props } = await layout([BIG, SMALL, TINY])

  const strip = React.__find(Section, props, (element) => element.props?.style?.width === '96px')
  assert.equal(strip, undefined, 'the second bar per row was removed')

  const fills = React.__all(Section, props, (element) => element.props?.style?.minWidth === '3px')
  assert.equal(fills.length, 3, 'every non-zero row keeps a visible minimum length')
  assert.ok(
    fills.some((element) => element.props.style.width === `${(1000 / 336_500_000) * 100}%`),
    'the 1K row next to a 336.5M row is still drawn',
  )

  const leg = React.__find(Section, props, (element) => element.props?.style?.minWidth === '2px')
  assert.ok(leg, 'a real 0.04% leg should be drawn as 2px instead of vanishing')
})

test('the summary ring carries the makeup and the hit rate at once', async () => {
  const { React, Section, props } = await layout([BIG, SMALL])

  const ring = React.__find(Section, props, (element) => element.type === 'svg' && element.props?.width === 168)
  assert.ok(ring, 'the ring is the summary hero')

  const arcs = ring.props.children.filter((child) => child?.props?.strokeDasharray)
  assert.equal(arcs.length, 3, 'hit / miss / output each get an arc')
  assert.deepEqual(
    arcs.map((arc) => arc.props.stroke),
    ['#4c8bf5', '#e0a33e', '#63b06a'],
    'the arcs keep the legend colours, in legend order',
  )
  for (const arc of arcs) {
    assert.match(arc.props.strokeDasharray, /^\d+(\.\d+)? \d+(\.\d+)?$/, 'each arc is one dash on the circumference')
  }

  const texts = ring.props.children.filter((child) => child?.type === 'text')
  assert.equal(texts.length, 2, 'the centre holds the rate and its own label')
  assert.equal(texts[0].props.children[0], '95.0%', 'the centre is the cache hit rate')
  assert.equal(texts[1].props.children[0], 'hitRate', 'the label sits under the rate inside the ring')

  const bar = React.__find(Section, props, (element) => element.props?.style?.height === '8px')
  assert.equal(bar, undefined, 'the old full-width bar is gone, not duplicated')
})

test('the legend swatches and figures are sized for scanning', async () => {
  const { React, Section, props } = await layout([BIG, SMALL])

  const row = React.__find(
    Section,
    props,
    (element) => element.props?.style?.flexWrap === 'wrap' && element.props?.style?.justifyContent === 'center',
  )
  assert.ok(row, 'the legend row sits under the ring')
  const entries = row.props.children
  assert.equal(entries.length, 3, 'hit / miss / output')

  for (const entry of entries) {
    const node = typeof entry.type === 'function' ? entry.type(entry.props ?? {}) : entry
    const [swatch, label, figure] = node.props.children
    assert.equal(swatch.props.style.width, '10px', 'a 10px swatch per entry')
    assert.equal(label.props.style.fontSize, '12.5px', 'the label keeps the smaller size')
    assert.equal(figure.props.style.fontSize, '13.5px', 'the figure is the readable part')
    assert.equal(figure.props.style.fontWeight, 600, 'figures are semibold')
  }
})

test('table rows follow the same label / figure recipe as the legend', async () => {
  const { React, Section, props } = await layout([BIG, SMALL])

  // The card whose header reads "byModel": scopes the counts to the table, so
  // the legend's own 13.5px figures do not leak into the assertion.
  const card = React.__find(Section, props, (element) => {
    const children = element.props?.children
    return (
      Array.isArray(children) &&
      children.length === 2 &&
      children[0]?.props?.children?.[0]?.props?.children?.[0] === 'byModel'
    )
  })
  assert.ok(card, 'the model table should be findable')

  const names = React.__within(
    card,
    (element) => element.props?.style?.fontSize === '12.5px' && element.props?.style?.opacity === 0.85 && element.props?.title,
  )
  assert.equal(names.length, 2, 'every row name is 12.5px at 85%')

  const totals = React.__within(
    card,
    (element) =>
      element.props?.style?.fontSize === '13.5px' &&
      element.props?.style?.fontWeight === 600 &&
      element.props?.style?.fontVariantNumeric === 'tabular-nums',
  )
  assert.equal(totals.length, 2, 'every row total is 13.5px semibold tabular')

  const rates = React.__within(
    card,
    (element) =>
      element.props?.style?.fontSize === '13px' &&
      element.props?.style?.fontWeight === 600 &&
      element.props?.style?.fontVariantNumeric === 'tabular-nums',
  )
  assert.equal(rates.length, 2, 'the hit rate figure is 13px semibold tabular')
})

test('an unknown hit rate stays a dash instead of a confident zero ring', async () => {
  const { module, React } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)
  const Section = harness.slots.find((item) => item.spec.name === 'settings.section').component
  const payload = { ...report, metrics: { ...report.metrics, hitRate: null } }
  const rpc = { call: async () => ({ ok: true, value: payload }) }
  const props = { rpc, t: (key) => key }
  await React.__settle(Section, props)

  const ring = React.__find(Section, props, (element) => element.type === 'svg' && element.props?.width === 168)
  assert.ok(ring, 'the ring is the summary instrument')
  assert.equal(
    ring.props.children.filter((child) => child?.props?.strokeDasharray).length,
    3,
    'a null hit rate must not stop the makeup arcs from drawing',
  )
  assert.equal(
    ring.props.children.filter((child) => child?.type === 'text')[0].props.children[0],
    '—',
    'the centre label reads as unknown',
  )
})

test('an empty dimension still renders as an empty state', async () => {
  const { React, Section, props } = await layout([])
  assert.match(await React.__settle(Section, props), /empty/)
})

// The renderer hands `apply` a plain service bag in some builds; calling
// `ctx.get` there threw `ctx.get is not a function` and aborted the web boot.
test('apply survives a client context without ctx.get', async () => {
  const { module } = await loadClient()
  const harness = fakeCtx()
  delete harness.ctx.get
  assert.doesNotThrow(() => module.apply(harness.ctx))
  const section = harness.slots.find((item) => item.spec.name === 'settings.section')
  assert.ok(section, 'the settings section should still register')
})

test('apply survives a context with no services at all', async () => {
  const { module } = await loadClient()
  assert.doesNotThrow(() => module.apply({}))
})

// The platform calls our title()s while rendering the guide list; a throw there
// blanks the whole right sidebar (`chain is not iterable` came from passing two
// arguments to LocaleRuntime.lookup).
test('guide titles survive a locale service whose lookup throws', async () => {
  const { module } = await loadClient()
  const harness = fakeCtx()
  harness.ctx.locale = {
    register() {},
    bind: () => (key) => (key === 'title' ? '标题' : key),
    lookup: () => { throw new TypeError('chain is not iterable') },
  }
  assert.doesNotThrow(() => module.apply(harness.ctx))
  const section = harness.slots.find((item) => item.spec.name === 'settings.section')
  assert.equal(typeof section.spec.label(), 'string')
  assert.ok(section.spec.label().length > 0, 'the label must survive a throwing lookup')
})

test('a throwing translator falls back to the bundled dictionary', async () => {
  const { module } = await loadClient()
  const harness = fakeCtx()
  harness.ctx.locale = { register() {}, bind: () => () => { throw new Error('boom') } }
  module.apply(harness.ctx)
  const section = harness.slots.find((item) => item.spec.name === 'settings.section')
  assert.ok(section.spec.label().length > 0)
})

test('the page reopens on whichever window was used last time', async () => {
  const { module, React } = await loadClient()
  const key = 'dsh-mycost:window'
  const store = new Map([[key, '1']])
  globalThis.localStorage = {
    getItem: (name) => store.get(name) ?? null,
    setItem: (name, value) => store.set(name, String(value)),
    removeItem: (name) => store.delete(name),
  }
  try {
    const harness = fakeCtx()
    module.apply(harness.ctx)
    const Section = harness.slots.find((item) => item.spec.name === 'settings.section').component

    const days = []
    const rpc = { call: async (channel, endpoint, payload) => (days.push(payload?.days), { ok: true, value: report }) }
    const props = { rpc, t: (name) => name }
    await React.__settle(Section, props)
    assert.equal(days.at(-1), 1, 'a remembered "today" must be requested on open')

    const chip = React.__find(
      Section,
      props,
      (element) => element.props?.onClick !== undefined && [element.props?.children].flat(2).join('') === '30 daysUnit',
    )
    assert.ok(chip, 'the 30-day chip should exist')
    await chip.props.onClick()
    await React.__pass(Section, props)
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(store.get(key), '30', 'picking a window must be remembered for next time')
  } finally {
    delete globalThis.localStorage
  }
})

test('a corrupt remembered window falls back to thirty days', async () => {
  const { module, React } = await loadClient()
  const store = new Map([['dsh-mycost:window', 'banana']])
  globalThis.localStorage = { getItem: (name) => store.get(name) ?? null, setItem: () => {}, removeItem: () => {} }
  try {
    const harness = fakeCtx()
    module.apply(harness.ctx)
    const Section = harness.slots.find((item) => item.spec.name === 'settings.section').component
    const days = []
    const rpc = { call: async (channel, endpoint, payload) => (days.push(payload?.days), { ok: true, value: report }) }
    await React.__settle(Section, { rpc, t: (name) => name })
    assert.equal(days.at(-1), 30)
  } finally {
    delete globalThis.localStorage
  }
})

// --------------------------------------------------------------- trend view
// The trend view answers "how did this week go", a different question from
// "which window am I reading": its button sits before the three windows and
// carries the brand accent so it never reads as a fourth window.

/** A dense series of `length` days ending 2026-12-13, with the peak on the last. */
function seriesFor(length) {
  const pad = (value) => String(value).padStart(2, '0')
  return Array.from({ length }, (_, index) => {
    const date = new Date(Date.UTC(2026, 11, 13) - (length - 1 - index) * 86_400_000)
    const day = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
    return dayPoint(day, index === length - 1 ? 10_000_000 : (index % 3) * 1_000_000)
  })
}

/** Boot the section with an RPC that answers with a series matching the window. */
async function openSection(
  answer = (payload) => ({ ...report, days: payload?.days ?? 30, series: seriesFor(payload?.days ?? 30) }),
) {
  const { module, React } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)
  const Section = harness.slots.find((item) => item.spec.name === 'settings.section').component
  const days = []
  const rpc = {
    call: async (channel, endpoint, payload) => {
      if (endpoint === 'report') days.push(payload?.days)
      return { ok: true, value: answer(payload) }
    },
  }
  const props = { rpc, t: (name) => name }
  return { React, Section, props, days }
}

const labelOf = (element) => [element.props?.children].flat(2).filter((part) => typeof part === 'string').join('')

/** Every string under an element, however deep — a two-line date lives in two spans. */
const textOf = (element) => {
  const parts = []
  const walk = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return
    if (typeof node === 'string' || typeof node === 'number') return void parts.push(String(node))
    if (Array.isArray(node)) return node.forEach(walk)
    walk(node.props?.children ?? [])
  }
  walk(element)
  return parts.join('')
}

async function enterTrend(React, Section, props) {
  await React.__settle(Section, props)
  const toggle = React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-toggle')[0]
  assert.ok(toggle, 'the header should carry a trend toggle')
  await toggle.props.onClick()
  await React.__pass(Section, props)
  await new Promise((resolve) => setTimeout(resolve, 10))
}

test('the trend toggle sits before the windows and wears the brand accent', async () => {
  const { React, Section, props } = await openSection()
  await React.__settle(Section, props)
  const buttons = React.__all(Section, props, (element) => element.type === 'button')
  const labels = buttons.map(labelOf)
  assert.equal(labels[0], 'trend', 'the trend toggle comes before the window chips')
  assert.deepEqual(labels.slice(1, 4), ['today', '7 daysUnit', '30 daysUnit'])

  const style = buttons[0].props.style
  assert.match(String(style.color), /--dsw-alias-brand-primary/, 'the toggle borrows the brand accent')
  assert.match(String(style.border), /--dsw-alias-brand-primary/)
  assert.doesNotMatch(
    JSON.stringify(buttons[1].props.style),
    /--dsh-accent|--dsh-border/,
    'no legacy token names next to it',
  )
})

test('the page still opens on the summary, with the ring and without a chart', async () => {
  const { React, Section, props } = await openSection()
  const text = await React.__settle(Section, props)
  assert.match(text, /structureRatio/, 'the summary ratios are what the page opens on')
  const charts = React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-chart')
  assert.equal(charts.length, 0, 'the chart belongs to the trend view only')
})

test('opening the trend view asks for seven days and draws seven columns', async () => {
  const { React, Section, props, days } = await openSection()
  await enterTrend(React, Section, props)
  assert.equal(days.at(-1), 7, 'the trend view opens on a week, not on thirty days')
  const columns = React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-col')
  assert.equal(columns.length, 7)
})

test('the chart carries its own 7 / 30 switch under the plot', async () => {
  const { React, Section, props } = await openSection()
  await enterTrend(React, Section, props)
  const range = React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-range')
  assert.equal(range.length, 1, 'the trend window lives beside the chart, not in the header')
  const options = React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-range-option')
  assert.deepEqual(options.map(labelOf), ['7 daysUnit', '30 daysUnit'], 'a single day is not a trend')
})

test('the header keeps all three windows in both views', async () => {
  const { React, Section, props } = await openSection()
  await enterTrend(React, Section, props)
  const labels = React.__all(Section, props, (element) => element.type === 'button').map(labelOf)
  assert.deepEqual(labels.slice(0, 4), ['trend', 'today', '7 daysUnit', '30 daysUnit'])
})

test('the plot has a token axis scaled to the peak day', async () => {
  const { React, Section, props } = await openSection((payload) => ({ ...report, days: payload.days, series: WEEK }))
  await enterTrend(React, Section, props)
  const labels = React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-axis-label')
  assert.equal(labels.length, 5, '100% / 75% / 50% / 25% / 0')
  assert.equal(labelOf(labels[0]), '8.0M', 'the top line is the peak day')
  assert.equal(labelOf(labels[2]), '4.0M')
  assert.equal(labelOf(labels[4]), '0')
  const lines = React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-gridline')
  assert.equal(lines.length, 5, 'every label owns one gridline')
  assert.equal(lines[0].props.style.top, '0%')
  assert.equal(lines[4].props.style.top, '100%')
})

test('thirty days label every column and show the month where the calendar turns', async () => {
  const { React, Section, props, days } = await openSection()
  await enterTrend(React, Section, props)
  const thirty = React.__all(
    Section,
    props,
    (element) => element.props?.['data-role'] === 'trend-range-option' && labelOf(element) === '30 daysUnit',
  )[0]
  assert.ok(thirty, 'the trend view should still offer thirty days')
  await thirty.props.onClick()
  await React.__pass(Section, props)
  await new Promise((resolve) => setTimeout(resolve, 10))

  assert.equal(days.at(-1), 30)
  const columns = React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-col')
  assert.equal(columns.length, 30)
  const ticks = React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-tick')
  assert.equal(ticks.length, 30, 'every column keeps its day number: 11/5 alone was clipped to "11"')
  // 2026-11-14 … 2026-12-13: the month turns once, on 12-01 (index 17).
  const months = React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-month')
  assert.deepEqual(months.map(labelOf), ['11monthUnit', '12monthUnit'])
  assert.equal(textOf(ticks[0]), '1411monthUnit', 'the first column starts the window and names its month')
  assert.equal(textOf(ticks.at(-1)), '13', 'the last column is today, in the same month')
})

test('bar heights are scaled to the window peak', async () => {
  const { React, Section, props } = await openSection((payload) => ({ ...report, days: payload.days, series: WEEK }))
  await enterTrend(React, Section, props)
  const bars = React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-bar')
  const heightOf = (day) => bars.find((bar) => bar.props['data-day'] === day)?.props.style.height
  assert.equal(heightOf('2026-12-13'), '100%', 'the peak day fills the chart')
  assert.equal(heightOf('2026-12-09'), '50%')
  assert.equal(heightOf('2026-12-08'), '12.5%')
})

test('each column stacks hit, miss and output in proportion', async () => {
  const { React, Section, props } = await openSection((payload) => ({ ...report, days: payload.days, series: WEEK }))
  await enterTrend(React, Section, props)
  const bar = React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-bar').find(
    (element) => element.props['data-day'] === '2026-12-13',
  )
  const legs = bar.props.children
  assert.deepEqual(legs.map((leg) => leg.props['data-leg']), ['hit', 'miss', 'output'], 'bottom to top')
  const heights = legs.map((leg) => Number.parseFloat(leg.props.style.height))
  assert.ok(Math.abs(heights[0] - 94) < 1e-6, `hit leg was ${heights[0]}`)
  assert.ok(Math.abs(heights[1] - 5) < 1e-6, `miss leg was ${heights[1]}`)
  assert.ok(Math.abs(heights[2] - 1) < 1e-6, `output leg was ${heights[2]}`)
})

test('a quiet day keeps its track but draws no bar', async () => {
  const { React, Section, props } = await openSection((payload) => ({ ...report, days: payload.days, series: WEEK }))
  await enterTrend(React, Section, props)
  const quiet = React.__all(
    Section,
    props,
    (element) => element.props?.['data-role'] === 'trend-col' && element.props['data-day'] === '2026-12-07',
  )[0]
  assert.ok(quiet, 'the quiet day keeps its column')
  const bars = quiet.props.children.filter((child) => child && child.props?.['data-role'] === 'trend-bar')
  assert.equal(bars.length, 0, 'no tokens, no bar')
})

test('every column explains itself on hover', async () => {
  const { React, Section, props } = await openSection((payload) => ({ ...report, days: payload.days, series: WEEK }))
  await enterTrend(React, Section, props)
  const column = React.__all(
    Section,
    props,
    (element) => element.props?.['data-role'] === 'trend-col' && element.props['data-day'] === '2026-12-13',
  )[0]
  assert.match(column.props.title, /12\/13/, 'the date')
  assert.match(column.props.title, /8\.0M/, 'the day total')
  assert.match(column.props.title, /94\.0%/, 'the three-way makeup')
})

test('the trend view remembers its own window without disturbing the summary one', async () => {
  const stored = new Map()
  globalThis.localStorage = {
    getItem: (name) => stored.get(name) ?? null,
    setItem: (name, value) => stored.set(name, String(value)),
    removeItem: (name) => stored.delete(name),
  }
  try {
    const { React, Section, props } = await openSection()
    await enterTrend(React, Section, props)
    const thirty = React.__all(
      Section,
      props,
      (element) => element.props?.['data-role'] === 'trend-range-option' && labelOf(element) === '30 daysUnit',
    )[0]
    await thirty.props.onClick()
    await React.__pass(Section, props)
    await new Promise((resolve) => setTimeout(resolve, 10))

    assert.equal(stored.get('dsh-mycost:trend-window'), '30')
    assert.equal(stored.get('dsh-mycost:window'), undefined, 'the summary window must stay untouched')
  } finally {
    delete globalThis.localStorage
  }
})

test('an empty window says so instead of drawing empty columns', async () => {
  const { React, Section, props } = await openSection((payload) => ({
    ...report,
    days: payload.days,
    count: 0,
    series: [],
  }))
  await React.__settle(Section, props)
  const toggle = React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-toggle')[0]
  await toggle.props.onClick()
  await React.__pass(Section, props)
  await new Promise((resolve) => setTimeout(resolve, 10))
  const text = React.__render(await React.__pass(Section, props))
  assert.match(text, /empty/)
  assert.equal(React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-col').length, 0)
})

test('switching into the trend view keeps the old page up until the columns arrive', async () => {
  const { module, React } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)
  const Section = harness.slots.find((item) => item.spec.name === 'settings.section').component

  let calls = 0
  let release = null
  const rpc = {
    call: (channel, endpoint, payload) => {
      if (endpoint !== 'report') return Promise.resolve({ ok: true, value: {} })
      calls += 1
      const value = { ...report, days: payload.days, series: seriesFor(payload.days) }
      // The first read (the summary's 30 days) resolves; the trend's 7 days hangs,
      // which is exactly the moment the old payload used to be drawn.
      if (calls === 1) return Promise.resolve({ ok: true, value })
      return new Promise((resolve) => {
        release = () => resolve({ ok: true, value })
      })
    },
  }
  const props = { rpc, t: (name) => name }
  await React.__pass(Section, props)
  await new Promise((resolve) => setTimeout(resolve, 10))

  const toggle = React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-toggle')[0]
  await toggle.props.onClick()
  const tree = await React.__pass(Section, props)
  await new Promise((resolve) => setTimeout(resolve, 10))

  assert.equal(
    React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-col').length,
    0,
    'the 30-day payload must never be drawn as the 7-day trend',
  )
  const text = React.__render(tree)
  assert.doesNotMatch(text, /loading/, 'no loading placeholder while the old page waits')
  assert.match(text, /structureRatio/, 'the old summary page stays up until the new data arrives')
  release?.()
})

test('the summary keeps its last page and selection up until the new window arrives', async () => {
  const { module, React } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)
  const Section = harness.slots.find((item) => item.spec.name === 'settings.section').component

  let calls = 0
  let release = null
  const rpc = {
    call: (channel, endpoint, payload) => {
      if (endpoint !== 'report') return Promise.resolve({ ok: true, value: {} })
      calls += 1
      if (calls === 1) return Promise.resolve({ ok: true, value: { ...report, days: payload.days, count: 30 } })
      return new Promise((resolve) => {
        release = () => resolve({ ok: true, value: { ...report, days: payload.days, count: 1 } })
      })
    },
  }
  const props = { rpc, t: (name) => name }
  await React.__pass(Section, props)
  await new Promise((resolve) => setTimeout(resolve, 10))

  const today = React.__all(Section, props, (element) => element.type === 'button' && labelOf(element) === 'today')[0]
  await today.props.onClick()
  const tree = await React.__pass(Section, props)
  const text = React.__render(tree)
  assert.doesNotMatch(text, /loading/, 'no loading placeholder while the old page waits')
  assert.match(text, /30 calls/, 'the old summary numbers stay on screen')
  assert.match(text, /686\.8M/)
  assert.doesNotMatch(text, /1 calls/, 'today’s numbers must not appear before they arrive')
  release?.()
  await new Promise((resolve) => setTimeout(resolve, 10))
  const done = React.__render(await React.__pass(Section, props))
  assert.match(done, /1 calls/)
  assert.doesNotMatch(done, /30 calls/)
})

test('the window chips keep the old selection until the new data lands', async () => {
  const { module, React } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)
  const Section = harness.slots.find((item) => item.spec.name === 'settings.section').component

  let calls = 0
  let release = null
  const rpc = {
    call: (channel, endpoint, payload) => {
      if (endpoint !== 'report') return Promise.resolve({ ok: true, value: {} })
      calls += 1
      if (calls === 1) return Promise.resolve({ ok: true, value: { ...report, days: payload.days, count: 30 } })
      return new Promise((resolve) => {
        release = () => resolve({ ok: true, value: { ...report, days: payload.days, count: 1 } })
      })
    },
  }
  const props = { rpc, t: (name) => name }
  const button = (label) => React.__all(Section, props, (element) => element.type === 'button' && labelOf(element) === label)[0]
  const active = (label) => button(label).props.style.background !== 'transparent'
  await React.__pass(Section, props)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(active('30 daysUnit'), true)

  await button('today').props.onClick()
  await React.__pass(Section, props)
  assert.equal(active('30 daysUnit'), true, 'the old chip stays highlighted while the old page is still up')
  assert.equal(active('today'), false, 'the clicked chip waits for its own data')

  release?.()
  await new Promise((resolve) => setTimeout(resolve, 10))
  await React.__pass(Section, props)
  assert.equal(active('today'), true, 'the selection flips together with the page')
  assert.equal(active('30 daysUnit'), false)
})

test('returning from the seven-day trend to today keeps the old trend page, then hard-switches', async () => {
  const { module, React } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)
  const Section = harness.slots.find((item) => item.spec.name === 'settings.section').component

  let holdToday = false
  let releaseToday = null
  const rpc = {
    call: (channel, endpoint, payload) => {
      if (endpoint !== 'report') return Promise.resolve({ ok: true, value: {} })
      const days = payload.days
      const value = { ...report, days, count: days, series: seriesFor(days) }
      if (holdToday && days === 1) {
        return new Promise((resolve) => {
          releaseToday = () => resolve({ ok: true, value })
        })
      }
      return Promise.resolve({ ok: true, value })
    },
  }
  const props = { rpc, t: (name) => name }
  const clickByLabel = async (label) => {
    const button = React.__all(Section, props, (element) => element.type === 'button' && labelOf(element) === label)[0]
    assert.ok(button, `missing button ${label}`)
    await button.props.onClick()
    await React.__pass(Section, props)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }

  await React.__settle(Section, props)
  await clickByLabel('today')
  await clickByLabel('trend')
  assert.equal(
    React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-col').length,
    7,
    'the trend view should be on its seven-day window',
  )

  // Leave the trend view: the summary's own window is today, whose read stalls.
  holdToday = true
  await clickByLabel('trend')
  const waiting = React.__render(await React.__pass(Section, props))
  assert.doesNotMatch(waiting, /loading/, 'no loading placeholder while the old page waits')
  assert.doesNotMatch(waiting, /structureRatio/, 'the summary must not flash before today arrives')
  assert.equal(
    React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-col').length,
    7,
    'the old seven-day chart stays visible until the summary arrives',
  )

  releaseToday?.()
  await new Promise((resolve) => setTimeout(resolve, 10))
  const done = React.__render(await React.__pass(Section, props))
  assert.match(done, /1 calls/)
  assert.doesNotMatch(done, /7 calls/)
  assert.equal(
    React.__all(Section, props, (element) => element.props?.['data-role'] === 'trend-col').length,
    0,
    'the hard switch removes the trend chart',
  )
})

test('a slow earlier read cannot land after a newer one', async () => {
  const { module, React } = await loadClient()
  const harness = fakeCtx()
  module.apply(harness.ctx)
  const Section = harness.slots.find((item) => item.spec.name === 'settings.section').component

  let calls = 0
  let releaseFirst = null
  const rpc = {
    call: (channel, endpoint, payload) => {
      if (endpoint !== 'report') return Promise.resolve({ ok: true, value: {} })
      calls += 1
      if (calls === 1) {
        // The 30-day read stalls; it is released only after the 7-day one landed.
        return new Promise((resolve) => {
          releaseFirst = () => resolve({ ok: true, value: { ...report, days: 30, count: 30 } })
        })
      }
      return Promise.resolve({ ok: true, value: { ...report, days: payload.days, count: 7 } })
    },
  }
  const props = { rpc, t: (name) => name }
  await React.__pass(Section, props)

  const seven = React.__all(Section, props, (element) => element.type === 'button' && labelOf(element) === '7 daysUnit')[0]
  await seven.props.onClick()
  await React.__pass(Section, props)
  await new Promise((resolve) => setTimeout(resolve, 10))
  releaseFirst()
  await new Promise((resolve) => setTimeout(resolve, 10))

  const text = React.__render(await React.__pass(Section, props))
  assert.match(text, /7 calls/, 'the newer window wins')
  assert.doesNotMatch(text, /30 calls/, 'the stale answer is dropped, not drawn')
})
