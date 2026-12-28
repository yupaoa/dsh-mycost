/**
 * dsh-mycost — Client half.
 *
 * One Settings section 「Token 用量」 (`settings.section`, the same contract
 * dsh-persona-switcher uses): the last 7 or 30 days of provider-reported usage
 * — pooled totals, the cache hit rate, the usage structure (cache-hit input /
 * cache-miss input / output) and the input:output ratio, then one table each
 * for the model and the provider dimension, and a data-source block with the
 * "rescan history" action.
 *
 * There is no sidebar surface and no plugins-page card any more; those were
 * removed on request. Everything is read-only against the host RPC channel.
 */
window.__ModuleLoader__.load({
  id: 'dsh-mycost',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement

    const CHANNEL = '/my-cost'
    const TAB_ID = 'my-cost'
    const LOCALE_NS = 'mycost'
    const MAX_ROWS = 40

    // ------------------------------------------------------------- formatting

    function tokens(value) {
      const number = Math.max(0, Number(value) || 0)
      if (number < 1000) return String(Math.round(number))
      if (number < 1e6) return `${(number / 1000).toFixed(2)}K`
      return `${(number / 1e6).toFixed(1)}M`
    }

    function percent(value) {
      return value === null || value === undefined ? '—' : `${(value * 100).toFixed(1)}%`
    }

    /** A share that is real but under a tenth of a percent reads as "<0.1%". */
    function share(value) {
      const number = Math.max(0, Number(value) || 0)
      if (number > 0 && number < 0.001) return '<0.1%'
      return percent(number)
    }

    async function rpcCall(rpc, endpoint, payload) {
      const result = await rpc.call(CHANNEL, endpoint, payload)
      if (!result.ok) throw new Error(result.error?.message ?? String(result.error))
      return result.value
    }

    /**
     * A render failure inside this tab must not unmount the host surface it is
     * mounted in (the right sidebar keeps `keepMounted` tabs alive), so every
     * tree we hand back is wrapped in a real error boundary. Harnesses without
     * `React.Component` (the offline test stub) fall back to a passthrough.
     */
    function boundary(label, Inner) {
      if (typeof React.Component !== 'function') return Inner
      class Guard extends React.Component {
        constructor(props) {
          super(props)
          this.state = { error: null }
        }
        static getDerivedStateFromError(error) {
          return { error }
        }
        componentDidCatch(error) {
          try {
            console.error(`dsh-mycost: ${label} render failed`, error)
          } catch {}
        }
        render() {
          if (this.state.error) {
            return h('div', { style: css.muted }, `${label}: ${this.state.error?.message ?? this.state.error}`)
          }
          return h(Inner, this.props)
        }
      }
      return Guard
    }

    // ------------------------------------------------------------- nav icon

    /**
     * The shell renders each settings row's glyph through the `settings.section.icon`
     * list slot — `renderSlot("settings.section.icon", { size: 16, active }, { only: row.id })`
     * — so registering an entry with our section id is the supported route and no
     * DOM patching is needed. Size and active state arrive as props.
     */
    const SettingsIcon = ({ size = 16, active = false } = {}) =>
      h(
        'svg',
        {
          viewBox: '0 0 16 16',
          width: size,
          height: size,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: active ? 1.7 : 1.4,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        // Three ascending bars over a baseline: usage that grows.
        h('path', { key: 'base', d: 'M2.8 12.9h10.4' }),
        h('path', { key: 'a', d: 'M5 12.9V8.4' }),
        h('path', { key: 'b', d: 'M8 12.9V4.5' }),
        h('path', { key: 'c', d: 'M11 12.9V6.7' }),
      )

    // ---------------------------------------------------------------- styling

    const css = {
      body: {
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        padding: '12px',
        fontSize: '12px',
        lineHeight: 1.5,
        overflowY: 'auto',
        height: '100%',
        boxSizing: 'border-box',
      },
      card: {
        border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28))',
        borderRadius: '8px',
        padding: '10px',
      },
      rowFlex: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '8px' },
      muted: { opacity: 0.62 },
      // The summary hero: one big number over a centred ring.
      hero: { fontSize: '26px', fontWeight: 600, fontVariantNumeric: 'tabular-nums', lineHeight: 1.2 },
      segHit: { background: '#4c8bf5' },
      segMiss: { background: '#e0a33e' },
      segOut: { background: '#63b06a' },
      // The magnitude track: the full width stands for the largest row of the
      // card. The fill carries both meanings at once — its length is this row's
      // total, its colours are the token makeup — so a row needs one bar, not two.
      track: { height: '6px', borderRadius: '3px', overflow: 'hidden', background: 'rgba(128,128,128,.18)', marginTop: '1px' },
      fill: { height: '100%', borderRadius: '3px', overflow: 'hidden' },
      ring: { flexShrink: 0, display: 'block' },
      switcher: { display: 'flex', gap: '6px', alignItems: 'center', flexShrink: 0 },
      chip: (active) => ({
        cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28))',
        background: active
          ? 'color-mix(in srgb, var(--dsw-alias-brand-primary, #4c8bf5) 12%, transparent)'
          : 'transparent',
        color: 'inherit',
        borderRadius: '999px',
        padding: '2px 10px',
        fontSize: '11px',
        // Without this the chips wrap into two stacked lines as soon as the
        // header text next to them grows.
        whiteSpace: 'nowrap',
        flexShrink: 0,
      }),
      // The trend button opens a different *view*, not another window, so it is
      // drawn in the brand accent while the three window chips stay neutral.
      trendChip: (active) => ({
        cursor: 'pointer',
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        border: '1px solid var(--dsw-alias-brand-primary, #4c8bf5)',
        background: active
          ? 'color-mix(in srgb, var(--dsw-alias-brand-primary, #4c8bf5) 16%, transparent)'
          : 'transparent',
        color: 'var(--dsw-alias-brand-primary, #4c8bf5)',
        borderRadius: '999px',
        padding: '2px 10px',
        fontSize: '11px',
        whiteSpace: 'nowrap',
        flexShrink: 0,
      }),
      rule: {
        width: '1px',
        height: '14px',
        background: 'var(--dsw-alias-border-l1, rgba(128,128,128,.28))',
        flexShrink: 0,
      },
      // The trend chart is a grid of equal columns, one per day. Every column
      // keeps a full-height track so a quiet day reads as "nothing happened
      // here" rather than vanishing and shifting its neighbours left.
      trendChart: { display: 'grid', alignItems: 'end', gap: '2px', height: '168px', marginTop: '10px' },
      trendColumn: {
        position: 'relative',
        height: '100%',
        display: 'flex',
        alignItems: 'flex-end',
        justifyContent: 'center',
        minWidth: 0,
      },
      // Named apart from `track` / `fill` above on purpose: those two style the
      // magnitude bars in the model and provider tables.
      trendTrack: { position: 'absolute', inset: 0, borderRadius: '3px', background: 'rgba(128,128,128,.14)' },
      trendBar: {
        width: 'min(100%, 26px)',
        borderRadius: '3px 3px 0 0',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column-reverse',
      },
      // The date hangs off its own column, not off a second grid: two grids with
      // the same template still drifted, one grid with the label inside cannot.
      trendTick: {
        position: 'absolute',
        top: 'calc(100% + 6px)',
        left: '50%',
        transform: 'translateX(-50%)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        lineHeight: 1.15,
        whiteSpace: 'nowrap',
        opacity: 0.66,
        fontVariantNumeric: 'tabular-nums',
      },
      trendMonth: { fontSize: '10px', opacity: 0.8 },
      // The plot is a fixed-height box with its own left axis: the axis labels
      // and the gridlines are both positioned by percentage, so a label always
      // sits on its line even when the card is resized.
      trendPlot: { display: 'flex', gap: '10px', height: '184px', marginTop: '10px' },
      trendAxis: { position: 'relative', width: '62px', flexShrink: 0 },
      trendAxisLabel: {
        position: 'absolute',
        right: 0,
        fontSize: '12px',
        opacity: 0.62,
        fontVariantNumeric: 'tabular-nums',
        whiteSpace: 'nowrap',
      },
      trendPlotArea: { position: 'relative', flex: '1 1 auto', minWidth: 0 },
      trendGridline: {
        position: 'absolute',
        left: 0,
        right: 0,
        borderTop: '1px dashed rgba(128,128,128,.26)',
      },
      trendRange: { display: 'flex', gap: '6px', justifyContent: 'center', marginTop: '12px' },
      segment: (active) => ({
        cursor: 'pointer',
        border: `1px solid ${active ? 'transparent' : 'var(--dsw-alias-border-l1, rgba(128,128,128,.28))'}`,
        background: active
          ? 'color-mix(in srgb, var(--dsw-alias-brand-primary, #4c8bf5) 16%, transparent)'
          : 'transparent',
        color: 'inherit',
        borderRadius: '999px',
        padding: '4px 16px',
        fontSize: '13px',
        whiteSpace: 'nowrap',
      }),
      list: { display: 'flex', flexDirection: 'column', gap: '6px' },
      item: { display: 'flex', flexDirection: 'column', gap: '2px' },
      name: { display: 'flex', justifyContent: 'space-between', gap: '8px' },
      truncate: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      // Label and value stay together on the left: no space-between here.
      ratioRow: { display: 'flex', alignItems: 'baseline', gap: '6px', justifyContent: 'flex-start' },
      // Ratios are read at a glance, so they get tabular figures and weight.
      figure: { fontVariantNumeric: 'tabular-nums', fontWeight: 600 },
      button: {
        cursor: 'pointer',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28))',
        background: 'transparent',
        color: 'inherit',
        padding: '4px 10px',
        fontSize: '11px',
        alignSelf: 'flex-start',
      },
    }

    /**
     * One bar per row, two readings at once: the track is the largest row of
     * the card, the fill's length is this row's total, and the fill's colours
     * are its hit / miss / output makeup. The separate 96px structure strip is
     * gone — it answered "what is this made of" in a bar that could not answer
     * "how big is this".
     */
    function MagnitudeBar({ metrics, max }) {
      const total = Number(metrics?.total) || 0
      const ratio = max > 0 ? Math.min(1, Math.max(0, total / max)) : 0
      const shares = metrics?.shares ?? { hit: 0, miss: 0, output: 0 }
      const legs = [
        ['hit', css.segHit],
        ['miss', css.segMiss],
        ['output', css.segOut],
      ]
      return h(
        'div',
        { style: css.track },
        h(
          'div',
          {
            style: {
              ...css.fill,
              width: `${ratio * 100}%`,
              // 19.55K next to 13.1M is 0.15% of the track; still show a sliver
              // so the row is not mistaken for "no usage".
              minWidth: ratio > 0 ? '3px' : 0,
              display: 'flex',
            },
          },
          ...legs.map(([key, style]) => {
            const part = Math.max(0, Number(shares[key]) || 0)
            return h('div', {
              key,
              style: {
                ...style,
                width: `${part * 100}%`,
                flexShrink: 0,
                minWidth: part > 0 && part * 100 < 2 ? '2px' : 0,
              },
            })
          }),
        ),
      )
    }

    /**
     * The pooled makeup as a segmented donut. The centre holds the cache hit
     * rate with its own label, so the ring is the card's hero rather than a
     * decoration in the corner.
     */
    function StructureRing({ metrics, label, size = 168 }) {
      const shares = metrics?.shares ?? { hit: 0, miss: 0, output: 0 }
      const legs = [
        ['hit', css.segHit],
        ['miss', css.segMiss],
        ['output', css.segOut],
      ]
      // `null` means "the host could not compute it"; that must stay "—", not
      // turn into a confident 0%.
      const hitRate = metrics?.hitRate
      const known = hitRate !== null && hitRate !== undefined && Number.isFinite(Number(hitRate))
      const rate = known ? Math.min(1, Math.max(0, Number(hitRate))) : 0
      const stroke = Math.round(size * 0.095)
      const center = size / 2
      const radius = (size - stroke) / 2
      const circumference = 2 * Math.PI * radius

      let started = 0
      const arcs = []
      for (const [key, style] of legs) {
        const share = Math.max(0, Number(shares[key]) || 0)
        if (share <= 0) continue
        const length = share * circumference
        arcs.push(
          h('circle', {
            key,
            cx: center,
            cy: center,
            r: radius,
            fill: 'none',
            stroke: style.background,
            strokeWidth: stroke,
            // One dash long, then a gap long enough that the pattern never
            // repeats inside the circle; the offset rotates the dash into this
            // leg's place. Butt caps keep the joints clean.
            strokeDasharray: `${length.toFixed(2)} ${circumference.toFixed(2)}`,
            strokeDashoffset: (-started).toFixed(2),
            transform: `rotate(-90 ${center} ${center})`,
          }),
        )
        started += length
      }

      return h(
        'svg',
        {
          viewBox: `0 0 ${size} ${size}`,
          width: size,
          height: size,
          style: css.ring,
          'aria-hidden': 'true',
          focusable: 'false',
        },
        h('circle', {
          key: 'track',
          cx: center,
          cy: center,
          r: radius,
          fill: 'none',
          stroke: 'rgba(128,128,128,.22)',
          strokeWidth: stroke,
        }),
        ...arcs,
        h(
          'text',
          {
            key: 'rate',
            x: '50%',
            y: center - Math.round(size * 0.06),
            textAnchor: 'middle',
            dominantBaseline: 'central',
            fontSize: `${Math.round(size * 0.13)}px`,
            fontWeight: 600,
            fill: 'currentColor',
          },
          known ? percent(rate) : '—',
        ),
        label
          ? h(
              'text',
              {
                key: 'label',
                x: '50%',
                y: center + Math.round(size * 0.078),
                textAnchor: 'middle',
                dominantBaseline: 'central',
                fontSize: `${Math.round(size * 0.06)}px`,
                fill: 'currentColor',
                opacity: 0.62,
              },
              label,
            )
          : null,
      )
    }

    // ------------------------------------------------------------ settings page

    /** Windows offered by the page; 1 means today. */
    const WINDOWS = [1, 7, 30]

    /** The trend view needs at least two columns, so it offers 7 and 30 only. */
    const TREND_WINDOWS = [7, 30]

    /** How often an open page re-checks the window while it sits idle. */
    const AUTO_REFRESH_MS = 60 * 1000

    /** Where the last chosen window is remembered, so the page reopens on it. */
    const WINDOW_KEY = 'dsh-mycost:window'

    /** The trend view remembers its own window; the summary window is untouched. */
    const TREND_KEY = 'dsh-mycost:trend-window'

    /** Storage can throw (private mode, sandboxed iframe); never let that break the page. */
    const readStored = (key, allowed, fallback) => {
      try {
        const raw = globalThis.localStorage?.getItem(key)
        const value = Number.parseInt(raw ?? '', 10)
        return allowed.includes(value) ? value : fallback
      } catch {
        return fallback
      }
    }

    const store = (key, value) => {
      try {
        globalThis.localStorage?.setItem(key, String(value))
      } catch {
        /* remembering is a nicety, not a requirement */
      }
    }

    /** `1` reads as the "today" chip, every other window as "N 天". */
    const windowLabel = (value, t) => (value === 1 ? t('today') : `${value} ${t('daysUnit')}`)

    function ratio(input, output) {
      if (!output) return '—'
      return `${(input / output).toFixed(1)} : 1`
    }

    /** `hit : miss : output`, normalised so the output leg is exactly 1. */
    function tripleRatio(hit, miss, output) {
      if (!output) return '—'
      const leg = (value) => (value / output).toFixed(1)
      return `${leg(hit)} : ${leg(miss)} : 1`
    }

    /**
     * One legend entry. The swatch and the number are the parts people scan —
     * the label stays muted and the value keeps its own weight, so the three
     * figures under the ring can be read without leaning in.
     */
    function Legend({ color, label, value, labelSize = 12.5, valueSize = 13.5, swatchSize = 10 }) {
      return h(
        'span',
        { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', whiteSpace: 'nowrap' } },
        h('span', {
          style: { width: `${swatchSize}px`, height: `${swatchSize}px`, borderRadius: '3px', background: color, flexShrink: 0 },
        }),
        h('span', { style: { fontSize: `${labelSize}px`, opacity: 0.85 } }, label),
        h('span', { style: { fontSize: `${valueSize}px`, fontWeight: 600, fontVariantNumeric: 'tabular-nums' } }, value),
      )
    }

    /** One table per dimension: name, tokens, magnitude, structure, hit rate. */
    function Breakdown({ label, rows, grand, t }) {
      const top = rows.slice(0, MAX_ROWS)
      // Biggest first. The host does not promise an order, and a length-only
      // comparison needs the list sorted to read as "this one is larger".
      const ordered = [...top].sort((a, b) => (b.metrics?.total ?? 0) - (a.metrics?.total ?? 0))
      const max = ordered.reduce((peak, item) => Math.max(peak, item.metrics?.total ?? 0), 0)
      return h(
        'div',
        { style: css.card },
        h(
          'div',
          { style: { ...css.rowFlex, fontWeight: 600, marginBottom: '8px', fontSize: '13.5px' } },
          h('span', null, label),
          h('span', { style: { ...css.muted, fontWeight: 400, fontSize: '12.5px' } }, `${rows.length} ${t('rows')}`),
        ),
        ordered.length === 0
          ? h('div', { style: css.muted }, t('empty'))
          : h(
              'div',
              { style: css.list },
              ...ordered.map((item) => {
                const total = item.metrics?.total ?? 0
                return h(
                  'div',
                  { key: item.key, style: css.item },
                  h(
                    'div',
                    { style: css.name },
                    // Same recipe as the legend: label 12.5px at 85%, figure
                    // 13.5px semibold tabular in full contrast.
                    h('span', { style: { ...css.truncate, fontSize: '12.5px', opacity: 0.85 }, title: item.key }, item.key),
                    h(
                      'span',
                      { style: { display: 'inline-flex', alignItems: 'baseline', gap: '6px', whiteSpace: 'nowrap' } },
                      h(
                        'span',
                        { style: { fontSize: '13.5px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' } },
                        tokens(total),
                      ),
                      h(
                        'span',
                        { style: { fontSize: '12.5px', opacity: 0.85, fontVariantNumeric: 'tabular-nums' } },
                        share(grand ? total / grand : 0),
                      ),
                    ),
                  ),
                  h(MagnitudeBar, { metrics: item.metrics, max }),
                  h(
                    'div',
                    { style: { ...css.rowFlex, fontSize: '12.5px', alignItems: 'baseline', gap: '8px' } },
                    h('span', { style: { whiteSpace: 'nowrap', opacity: 0.85 } }, `${item.count} ${t('calls')}`),
                    h(
                      'span',
                      { style: { whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'baseline', gap: '5px' } },
                      h('span', { style: { opacity: 0.85 } }, t('hitRate')),
                      h(
                        'span',
                        { style: { fontSize: '13px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' } },
                        percent(item.metrics?.hitRate),
                      ),
                    ),
                  ),
                )
              }),
            ),
      )
    }

    /** `2026-12-07` → `12/7`: the axis only ever needs month and day. */
    function dayLabel(day) {
      const [, month, date] = String(day).split('-')
      return `${Number(month)}/${Number(date)}`
    }

    /** The three makeup legs, in the order they stack (bottom to top). */
    const LEGS = ['hit', 'miss', 'output']

    function legStyle(leg) {
      if (leg === 'miss') return css.segMiss
      if (leg === 'output') return css.segOut
      return css.segHit
    }

    /** Hover text: the date, the day's total, and its three-way makeup. */
    function tooltipOf(point, t) {
      const shares = point.metrics?.shares ?? {}
      const parts = LEGS.map((leg) => `${t(leg)} ${share(shares[leg])}`)
      return `${dayLabel(point.day)} · ${tokens(point.metrics?.total)} · ${parts.join(' / ')}`
    }

    /** The axis ticks, top to bottom: 100% of the peak down to zero. */
    const MARKS = [1, 0.75, 0.5, 0.25, 0]

    /**
     * One stacked column per day: the column's height is that day's total scaled
     * to the window peak, and the fills inside it are the hit / miss / output
     * makeup. The track behind every column is what makes a quiet day visible —
     * without it the grid would look like a shorter window, not a gap.
     *
     * The left axis is what turns a pretty shape into a readable one: the peak
     * day is the top line, so a column's height can be read as a token count
     * instead of only as "bigger than the next one".
     */
    function TrendChart({ series, t }) {
      const points = Array.isArray(series) ? series : []
      const peak = points.reduce((max, point) => Math.max(max, point.metrics?.total ?? 0), 0)
      const columns = `repeat(${Math.max(1, points.length)}, minmax(0, 1fr))`
      // A month of columns is ~28px each, so the date goes on two lines: the day
      // number always, the month only where the calendar turns (plus the first
      // one). A single `M/D` per column got clipped to "11" at 30 columns.
      const dense = points.length > 10
      return h(
        'div',
        { style: { paddingBottom: '30px' } },
        h(
          'div',
          { style: css.trendPlot },
          h(
            'div',
            { 'data-role': 'trend-axis', style: css.trendAxis },
            ...MARKS.map((mark) =>
              h(
                'span',
                {
                  key: mark,
                  'data-role': 'trend-axis-label',
                  'data-mark': String(mark),
                  // Centred on its gridline: a plain `top` would drop the top
                  // label above the card and the zero label onto the dates.
                  style: { ...css.trendAxisLabel, top: `${(1 - mark) * 100}%`, transform: 'translateY(-50%)' },
                },
                tokens(peak * mark),
              ),
            ),
          ),
          h(
            'div',
            { style: css.trendPlotArea },
            ...MARKS.map((mark) =>
              h('div', {
                key: mark,
                'data-role': 'trend-gridline',
                'data-mark': String(mark),
                style: { ...css.trendGridline, top: `${(1 - mark) * 100}%` },
              }),
            ),
            h(
              'div',
              {
                'data-role': 'trend-chart',
                role: 'img',
                'aria-label': t('trendAria'),
                style: { ...css.trendChart, gridTemplateColumns: columns, position: 'absolute', inset: 0, marginTop: 0 },
              },
              ...points.map((point, index) => {
                const total = point.metrics?.total ?? 0
                const shares = point.metrics?.shares ?? {}
                const ratio = peak > 0 ? total / peak : 0
                const [, month, date] = String(point.day).split('-')
                const previous = index > 0 ? String(points[index - 1].day).split('-')[1] : null
                // A 30-day window is dated day-by-day with the month only where
                // the calendar turns; a week reads better as one `M/D` line.
                const turnsMonth = index === 0 || month !== previous
                return h(
                  'div',
                  {
                    key: point.day,
                    'data-role': 'trend-col',
                    'data-day': point.day,
                    // Labels hang off the column itself, so a date can never
                    // drift away from its bar the way two parallel grids did.
                    style: { ...css.trendColumn, overflow: 'visible' },
                    title: tooltipOf(point, t),
                  },
                  h('div', { key: 'track', style: css.trendTrack }),
                  ratio > 0
                    ? h(
                        'div',
                        {
                          key: 'bar',
                          'data-role': 'trend-bar',
                          'data-day': point.day,
                          // minHeight is in px on purpose: a 0.15% day still has to
                          // be seen, but its height must stay proportional.
                          style: { ...css.trendBar, height: `${ratio * 100}%`, minHeight: '2px' },
                        },
                        ...LEGS.map((leg) => {
                          const part = Math.max(0, Number(shares[leg]) || 0)
                          return h('div', {
                            key: leg,
                            'data-leg': leg,
                            style: {
                              ...legStyle(leg),
                              height: `${part * 100}%`,
                              minHeight: part > 0 ? '1px' : 0,
                              flexShrink: 0,
                            },
                          })
                        }),
                      )
                    : null,
                  h(
                    'span',
                    { key: 'date', 'data-role': 'trend-tick', 'data-day': point.day, style: css.trendTick },
                    dense
                      ? h(
                          'span',
                          { key: 'day', style: { fontSize: '11px' } },
                          String(Number(date)),
                        )
                      : h('span', { key: 'day', style: { fontSize: '12px' } }, `${Number(month)}/${Number(date)}`),
                    dense && turnsMonth
                      ? h(
                          'span',
                          { key: 'month', 'data-role': 'trend-month', style: css.trendMonth },
                          `${Number(month)}${t('monthUnit')}`,
                        )
                      : null,
                  ),
                )
              }),
            ),
          ),
        ),
      )
    }

    /** Peak day, daily average, and how many days actually spent tokens. */
    function trendStats(series) {
      const points = Array.isArray(series) ? series : []
      let total = 0
      let active = 0
      let peak = null
      for (const point of points) {
        const value = point.metrics?.total ?? 0
        total += value
        if ((point.count ?? 0) > 0) active += 1
        if (peak === null || value > (peak.metrics?.total ?? 0)) peak = point
      }
      return {
        days: points.length,
        total,
        active,
        peak,
        average: points.length > 0 ? total / points.length : 0,
      }
    }

    function SettingsSection(props) {
      const rpc = props.rpc
      const t = props.t
      const [state, setState] = React.useState({ loading: true, data: null, error: null, shownView: 'summary' })
      // Two windows, two memories: the summary page keeps whatever window you
      // read it on, the trend view keeps its own 7/30. Entering and leaving the
      // trend view therefore never disturbs the window you were looking at.
      const [view, setView] = React.useState('summary')
      const [days, setDays] = React.useState(() => readStored(WINDOW_KEY, WINDOWS, 30))
      const [trendDays, setTrendDays] = React.useState(() => readStored(TREND_KEY, TREND_WINDOWS, 7))
      const [busy, setBusy] = React.useState(false)
      // One ticket per request. Two reads can be in flight at once (a window
      // switch plus an auto-refresh tick, or a fast 7 → 30 → 7); without this the
      // slower, older answer would land last and put the wrong window on screen.
      const [ticket] = React.useState(() => ({ seq: 0 }))
      /** The window whose numbers this view asks the host for. */
      const requested = view === 'trend' ? trendDays : days

      const load = React.useCallback(
        async (window, { silent = false, forView = 'summary' } = {}) => {
          if (!rpc) {
            setState({ loading: false, data: null, error: t('noRpc') })
            return
          }
          ticket.seq += 1
          const seq = ticket.seq
          if (!silent) setState((prev) => ({ ...prev, loading: true, error: null }))
          try {
            const data = await rpcCall(rpc, 'report', { days: window })
            if (seq !== ticket.seq) return
            // A malformed payload degrades to an error line, never to a throw.
            if (
              !data ||
              typeof data.count !== 'number' ||
              !data.metrics ||
              !Array.isArray(data.byModel) ||
              !Array.isArray(data.series)
            ) {
              throw new Error(t('badPayload'))
            }
            setState({ loading: false, data, error: null, shownView: forView })
          } catch (error) {
            if (seq !== ticket.seq) return
            // A background tick must not replace good numbers with an error
            // banner; only an explicit load may do that.
            if (silent) return
            setState({ loading: false, data: null, error: error?.message ?? String(error) })
          }
        },
        [rpc, t, ticket],
      )

      React.useEffect(() => {
        void load(requested, { forView: view })
      }, [load, requested, view])

      // The report payload serves both views for the same window. When the
      // view changes without a window change, no request is needed: remember
      // which page the payload is being shown as so a later mismatch freezes
      // that page, not the previously requested one.
      React.useEffect(() => {
        setState((prev) =>
          prev.data !== null && prev.data.days === requested && prev.shownView !== view
            ? { ...prev, shownView: view }
            : prev,
        )
      }, [view, requested])

      // The windows are computed from the current date on the host, so a page
      // left open across midnight would keep showing yesterday's "today". Poll
      // quietly: no spinner, and a failed tick leaves the last good numbers up.
      React.useEffect(() => {
        const id = setInterval(() => void load(requested, { silent: true, forView: view }), AUTO_REFRESH_MS)
        id?.unref?.()
        return () => clearInterval(id)
      }, [load, requested, view])

      const rescan = async () => {
        if (!rpc || busy) return
        setBusy(true)
        try {
          await rpcCall(rpc, 'backfill', undefined)
          await load(requested, { forView: view })
        } catch (error) {
          setState({ loading: false, data: null, error: error?.message ?? String(error) })
        } finally {
          setBusy(false)
        }
      }

      // Hard switch: the page on screen stays exactly as it was (content,
      // highlight and controls) until the payload for the asked window lands.
      // A payload whose `days` differs from `requested` is still the previous
      // page, so render it as the view it was shown in before, never relabel
      // it as the pending window.
      const data = state.data
      const settled = data !== null && data.days === requested
      const renderView = data === null || settled ? view : (state.shownView ?? view)
      const renderDays = data !== null && !settled ? data.days : days
      const renderTrendDays = data !== null && !settled ? data.days : trendDays

      const header = h(
        'div',
        { style: { ...css.rowFlex, alignItems: 'center', flexWrap: 'nowrap' } },
        h(
          'div',
          // `minWidth: 0` lets the subtitle ellipsize instead of pushing the
          // window chips into a second row.
          { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: '1 1 auto' } },
          h('div', { style: { fontSize: '15px', fontWeight: 600, whiteSpace: 'nowrap' } }, t('title')),
          h(
            'div',
            { style: { ...css.muted, ...css.truncate, fontSize: '11px' }, title: t('subtitle') },
            t('subtitle'),
          ),
        ),
        h(
          'div',
          { style: css.switcher },
          // The trend view is a different question ("how did this week go?"),
          // not another window, so it sits before the windows, carries the brand
          // accent, and a rule separates the two purposes.
          h(
            'button',
            {
              key: 'trend',
              'data-role': 'trend-toggle',
              style: css.trendChip(renderView === 'trend'),
              title: t('trendHint'),
              onClick: () => setView(view === 'trend' ? 'summary' : 'trend'),
            },
            h(
              'svg',
              {
                viewBox: '0 0 12 12',
                width: 10,
                height: 10,
                fill: 'none',
                stroke: 'currentColor',
                strokeWidth: 1.6,
                strokeLinecap: 'round',
                'aria-hidden': 'true',
                focusable: 'false',
              },
              h('path', { key: 'a', d: 'M2.6 9.4V6.2' }),
              h('path', { key: 'b', d: 'M6 9.4V3.4' }),
              h('path', { key: 'c', d: 'M9.4 9.4V4.9' }),
            ),
            t('trend'),
          ),
          h('span', { key: 'rule', style: css.rule }),
          // The three windows are always here, in both views. Picking one is a
          // summary action — the trend view carries its own 7 / 30 switch under
          // the chart, so the header never changes shape on you.
          ...WINDOWS.map((value) =>
            h(
              'button',
              {
                key: String(value),
                style: css.chip(renderView === 'summary' && renderDays === value),
                onClick: () => {
                  store(WINDOW_KEY, value)
                  setDays(value)
                  setView('summary')
                },
              },
              windowLabel(value, t),
            ),
          ),
          // The refresh control does what the data-source button does: re-scan
          // history and then reload, so it can pick up sessions opened since.
          h(
            'button',
            {
              key: 'refresh',
              style: css.chip(false),
              title: busy ? t('rescanning') : t('rescan'),
              disabled: busy,
              onClick: () => void rescan(),
            },
            busy ? '…' : '↻',
          ),
        ),
      )

      const rescanButton = h(
        'button',
        { style: css.button, onClick: () => void rescan() },
        busy ? t('rescanning') : t('rescan'),
      )

      if (state.error) {
        return h(
          'div',
          { style: css.body },
          header,
          h(
            'div',
            { style: css.card },
            h('div', { style: css.muted }, state.error),
            h(
              'div',
              { style: { ...css.switcher, marginTop: '8px' } },
              h('button', { style: css.button, onClick: () => void load(requested, { forView: view }) }, t('retry')),
              rescanButton,
            ),
          ),
        )
      }
      if (state.loading && state.data === null) {
        return h('div', { style: css.body }, header, h('div', { style: css.muted }, t('loading')))
      }
      if (!data) return h('div', { style: css.body }, header)
      if (data.count === 0) {
        return h(
          'div',
          { style: css.body },
          header,
          h(
            'div',
            { style: css.card },
            h('div', { style: css.muted }, t('empty')),
            h('div', { style: { ...css.switcher, marginTop: '8px' } }, rescanButton),
          ),
        )
      }

      const metrics = data.metrics
      const miss = data.totals.uncachedInput + data.totals.cacheWrite
      const byModel = data.byModel.map((item) => ({
        key: `${item.provider}/${item.model}`,
        count: item.count,
        metrics: item.metrics,
      }))
      const byProvider = data.byProvider.map((item) => ({
        key: item.provider,
        count: item.count,
        metrics: item.metrics,
      }))

      const heroCard = h(
        'div',
        { style: css.card },
        // Hero block: the total over a centred ring. The ring's arcs are the
        // token makeup, its centre is the cache hit rate with its own label.
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '2px', marginTop: '4px' } },
          h('div', { style: css.hero }, tokens(metrics.total)),
          h('div', { style: { ...css.muted, fontSize: '11px' } }, t('tokensTotal')),
          h('div', { style: { marginTop: '8px' } }, h(StructureRing, { metrics, label: t('hitRate') })),
        ),
        // Below the hero everything reads as a centred stack, so the card is
        // symmetric instead of a centred ring over left-hugging text.
        h(
          'div',
          {
            style: {
              display: 'flex',
              flexWrap: 'wrap',
              justifyContent: 'center',
              gap: '8px 26px',
              marginTop: '12px',
            },
          },
          h(Legend, { color: css.segHit.background, label: t('hit'), value: tokens(data.totals.cacheRead) }),
          h(Legend, { color: css.segMiss.background, label: t('miss'), value: tokens(miss) }),
          h(Legend, { color: css.segOut.background, label: t('output'), value: tokens(data.totals.output) }),
        ),
        // The two ratios sit in their own block at reading size: they are the
        // numbers checked most often, so they are not footnote-sized. Label
        // and value stay glued together instead of being pushed to opposite
        // edges.
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '3px', marginTop: '6px' } },
          h(
            'div',
            { style: { ...css.ratioRow, fontSize: '13px' } },
            h('span', { style: css.muted }, t('inOut')),
            h('span', { style: css.figure }, ratio(data.totals.cacheRead + miss, data.totals.output)),
          ),
          h(
            'div',
            { style: { ...css.ratioRow, fontSize: '13px' } },
            h('span', { style: css.muted }, t('structureRatio')),
            h(
              'span',
              { style: css.figure },
              tripleRatio(data.totals.cacheRead, miss, data.totals.output),
            ),
          ),
        ),
        h(
          'div',
          { style: { ...css.muted, fontSize: '10.5px', marginTop: '6px', textAlign: 'center' } },
          h('span', null, `${data.count} ${t('calls')} · ${windowLabel(data.days, t)}`),
        ),
      )

      const dataSourceCard = h(
        'div',
        { style: css.card },
        h(
          'div',
          { style: { ...css.rowFlex, fontWeight: 600, marginBottom: '6px' } },
          h('span', null, t('source')),
          rescanButton,
        ),
        h(
          'div',
          { style: { ...css.muted, fontSize: '11px', display: 'flex', flexDirection: 'column', gap: '2px' } },
          h('span', { style: css.truncate, title: data.file }, data.file),
          h(
            'span',
            null,
            `${t('coverage')} ${data.count} ${t('calls')} · ${t('retention')} ${data.retentionDays} ${t('daysUnit')} · ${data.timeZone}`,
          ),
          h(
            'span',
            null,
            `${t('backfillShort')} ${data.backfilled} · ${t('liveShort')} ${data.live ?? 0}`,
          ),
          data.backfilled > 0 ? h('span', null, t('backfillNote').replace('{n}', String(data.backfilled))) : null,
        ),
      )

      // Trend view: the same window, read as a shape instead of a table. The
      // hero ring and the two dimension tables answer "what is it made of"; the
      // columns answer "when did it happen", so this view keeps only the chart,
      // its legend and three one-line facts.
      if (renderView === 'trend') {
        const stats = trendStats(data.series)
        const peakTotal = stats.peak?.metrics?.total ?? 0
        return h(
          'div',
          { style: css.body },
          header,
          h(
            'div',
            { style: css.card },
            h(
              'div',
              { style: { ...css.rowFlex, alignItems: 'baseline' } },
              h(
                'span',
                { style: { display: 'inline-flex', alignItems: 'baseline', gap: '10px' } },
                h('span', { style: { fontSize: '24px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' } }, tokens(metrics.total)),
                h('span', { style: { fontSize: '14px', opacity: 0.72 } }, t('tokensTotal')),
              ),
              h(
                'span',
                { style: { display: 'inline-flex', alignItems: 'baseline', gap: '6px', whiteSpace: 'nowrap' } },
                h('span', { style: { ...css.muted, fontSize: '14px' } }, t('hitRate')),
                h('span', { style: { fontSize: '16px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' } }, percent(metrics.hitRate)),
              ),
            ),
            h(TrendChart, { series: data.series, t }),
            // The window switch for this chart sits under it, not in the header:
            // the header's three windows belong to the summary and stay put.
            h(
              'div',
              { 'data-role': 'trend-range', style: css.trendRange },
              ...TREND_WINDOWS.map((value) =>
                h(
                  'button',
                  {
                    key: String(value),
                    'data-role': 'trend-range-option',
                    style: css.segment(renderTrendDays === value),
                    onClick: () => {
                      store(TREND_KEY, value)
                      setTrendDays(value)
                    },
                  },
                  windowLabel(value, t),
                ),
              ),
            ),
            h(
              'div',
              {
                style: { display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: '10px 28px', marginTop: '14px' },
              },
              h(Legend, {
                color: css.segHit.background,
                label: t('hit'),
                value: tokens(data.totals.cacheRead),
                labelSize: 14,
                valueSize: 15,
                swatchSize: 11,
              }),
              h(Legend, {
                color: css.segMiss.background,
                label: t('miss'),
                value: tokens(miss),
                labelSize: 14,
                valueSize: 15,
                swatchSize: 11,
              }),
              h(Legend, {
                color: css.segOut.background,
                label: t('output'),
                value: tokens(data.totals.output),
                labelSize: 14,
                valueSize: 15,
                swatchSize: 11,
              }),
            ),
            h(
              'div',
              {
                style: {
                  ...css.muted,
                  fontSize: '13px',
                  marginTop: '12px',
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: '2px 22px',
                  justifyContent: 'center',
                },
              },
              h('span', null, `${t('trendPeak')} ${peakTotal > 0 ? `${dayLabel(stats.peak.day)} · ${tokens(peakTotal)}` : '—'}`),
              h('span', null, `${t('trendAverage')} ${tokens(stats.average)}`),
              h('span', null, `${t('trendActive')} ${stats.active} / ${stats.days}`),
            ),
          ),
        )
      }

      return h(
        'div',
        { style: css.body },
        header,
        heroCard,
        h(Breakdown, { label: t('byModel'), rows: byModel, grand: metrics.total, t }),
        h(Breakdown, { label: t('byProvider'), rows: byProvider, grand: metrics.total, t }),
        dataSourceCard,
      )
    }

    // ---------------------------------------------------------- plugins card

    /** Guard against runtimes without the configuration forms service. */
    function formScope(form) {
      if (!form || typeof form.getSnapshot !== 'function' || typeof form.mutate !== 'function') {
        return {
          getSnapshot: () => ({ status: 'unavailable', value: undefined, writable: false, revision: undefined }),
          subscribe: () => () => {},
          mutate: () => Promise.resolve(false),
        }
      }
      return form
    }

    function useSnapshot(scope) {
      const [snap, setSnap] = React.useState(() => scope.getSnapshot())
      React.useEffect(() => {
        setSnap(scope.getSnapshot())
        return scope.subscribe(() => setSnap(scope.getSnapshot()))
      }, [scope])
      return snap
    }

    // Settings-row styling for the plugins page. The host's Plugin Manager
    // section already owns the page layout; this file only draws the row, so it
    // borrows the row rhythm of the host's own settings cards (same values as
    // dsh-rewind-plugin uses for its switch rows) and keeps the switch itself a
    // local copy of the host primitive. Prefix every class with `dsh-mycost-`
    // and render the style as a component-local element so it leaves with the
    // slot entry; no document.head styling and no runtime import of a Harness
    // Client package.
    const TOOL_ROW_CSS = `
.dsh-mycost-settings-section {
  display: grid;
  gap: 6px;
  padding: 12px 0;
}
.dsh-mycost-settings-toggle-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
}
.dsh-mycost-settings-toggle-label {
  flex: 1;
  min-width: 0;
}
.dsh-mycost-settings-hint {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-mycost-settings-error {
  margin: 0;
  font-size: 12px;
  line-height: 16px;
  color: var(--dsw-alias-state-error-primary);
}
.dsh-mycost-switch {
  box-sizing: border-box;
  position: relative;
  flex: 0 0 auto;
  width: 36px;
  height: 20px;
  padding: 2px;
  border: 0;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-border-l3);
  cursor: pointer;
}
.dsh-mycost-switch[aria-checked='true'] {
  background: var(--dsw-alias-brand-primary);
}
.dsh-mycost-switch:disabled {
  cursor: default;
  opacity: 0.5;
}
.dsh-mycost-switch:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.dsh-mycost-switch-thumb {
  display: block;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--dsw-alias-label-primary-foreground);
  transition: transform 120ms ease;
}
.dsh-mycost-switch[aria-checked='false'] .dsh-mycost-switch-thumb {
  background: var(--dsw-alias-switch-thumb);
}
.dsh-mycost-switch[aria-checked='true'] .dsh-mycost-switch-thumb {
  transform: translateX(16px);
}
`

    /**
     * Local copy of the host Switch primitive's markup and behavior: a
     * controlled button with `role="switch"`, `aria-checked`, a required
     * accessible name, and an optional description. `onChange` receives the
     * state the click asks for. Kept local because plugins must not require
     * Harness Client packages at runtime.
     */
    function ToolSwitch({ checked, onChange, label, disabled = false, describedBy }) {
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': checked,
          'aria-label': label,
          'aria-describedby': describedBy,
          disabled,
          className: 'dsh-mycost-switch',
          onClick: () => onChange(!checked),
        },
        h('span', { className: 'dsh-mycost-switch-thumb', 'aria-hidden': 'true' }),
      )
    }

    /**
     * The plugin page card: one switch for the `usage_report` tool. The switch
     * writes the entry's volatile `usageReportToolEnabled` field directly; the
     * host sees `loader/volatile-update` and registers or drops the tool live.
     */
    function PluginsCard(props) {
      const t = props.t ?? ((key) => LOCALE.zh[key] ?? key)
      const scope = props.configForm
      const snap = useSnapshot(scope)
      const [saving, setSaving] = React.useState(false)
      const [error, setError] = React.useState('')
      // The host persists the switch through the generic settings write
      // (patch file + loader reconcile), so the round trip can take a while.
      // Show the requested state at once and let the snapshot confirm or
      // roll it back when the write settles.
      const [optimistic, setOptimistic] = React.useState(null)
      if (props.view === 'summary') return null
      const enabled = snap.value?.usageReportToolEnabled !== false
      const checked = optimistic ?? enabled
      const disabled = snap.status !== 'ready' || snap.writable === false || saving
      const toggle = () => {
        if (disabled) return
        const next = !checked
        setError('')
        setOptimistic(next)
        setSaving(true)
        Promise.resolve(scope.mutate([{ op: 'set', path: ['usageReportToolEnabled'], value: next }]))
          .then((ok) => {
            if (ok === false) setError(t('toolSwitchFailed'))
          })
          .catch(() => setError(t('toolSwitchFailed')))
          .finally(() => {
            setOptimistic(null)
            setSaving(false)
          })
      }
      const hintId = 'dsh-mycost-tool-switch-hint'
      const errorId = 'dsh-mycost-tool-switch-error'
      return h(
        'div',
        { className: 'dsh-mycost-settings-section' },
        h('style', {
          key: 'dsh-mycost-settings-style',
          dangerouslySetInnerHTML: { __html: TOOL_ROW_CSS },
        }),
        h(
          'div',
          { className: 'dsh-mycost-settings-toggle-row' },
          h('span', { className: 'dsh-mycost-settings-toggle-label' }, t('toolSwitch')),
          h(ToolSwitch, {
            checked,
            label: t('toolSwitch'),
            disabled,
            describedBy: error ? `${hintId} ${errorId}` : hintId,
            onChange: toggle,
          }),
        ),
        h('p', { id: hintId, className: 'dsh-mycost-settings-hint' }, t('toolSwitchHint')),
        error
          ? h('p', { id: errorId, className: 'dsh-mycost-settings-error', role: 'alert' }, error)
          : null,
      )
    }

    // ---------------------------------------------------------------- locale

    const LOCALE = {
      zh: {
        title: 'Token 用量',
        subtitle: '缓存命中 / 未命中 / 输出 token，按模型与提供商拆分。',
        today: '今天',
        daysUnit: '天',
        structureRatio: '命中 : 未命中 : 输出',
        inOut: '输入 : 输出',
        source: '数据源',
        rows: '行',
        guideTitle: 'Token 用量',
        guideDescription: '最近 30 天的缓存命中、未命中与输出用量，可按模型 / 提供商 / 天查看。',
        tokensTotal: '总计 token',
        hitRate: '缓存命中率',
        hit: '缓存命中',
        miss: '未命中',
        output: '输出',
        byModel: '按模型',
        byProvider: '按提供商',
        calls: '次调用',
        coverage: '覆盖',
        backfillNote: '历史回填按会话最后一次使用的模型归因；之后的新用量实时计入当天。',
        loading: '正在读取用量…',
        empty: '最近还没有记录到用量。发起一次对话后再回来看看。',
        retry: '重试',
        badPayload: '数据格式异常（宿主返回的报文不完整）。',
        noRpc: '数据通道尚未就绪（宿主侧 Connection 未挂载）。',
        backfillShort: '历史回填',
        liveShort: '实时增量',
        rescan: '重新扫描历史',
        rescanning: '扫描中…',
        trend: '趋势',
        trendHint: '切换到按天趋势视图',
        trendAria: '窗口内每日 token 用量',
        trendPeak: '峰值',
        trendAverage: '日均',
        trendActive: '有记录',
        monthUnit: '月',
        toolSwitch: '向大模型提供 usage_report 工具',
        toolSwitchHint: '关闭后模型看不到 usage_report 工具；用量统计面板照常工作。',
        toolSwitchFailed: '保存失败，请重试。',
      },
      en: {
        title: 'Token usage',
        subtitle: 'Cache hit / miss / output tokens, split by model and provider.',
        today: 'Today',
        daysUnit: 'd',
        structureRatio: 'hit : miss : output',
        inOut: 'input : output',
        source: 'Data source',
        rows: 'rows',
        guideTitle: 'Token usage',
        guideDescription: 'Cache hit, cache miss and output tokens for the last 30 days, by model, provider or day.',
        tokensTotal: 'total tokens',
        hitRate: 'cache hit',
        hit: 'cache hit',
        miss: 'miss',
        output: 'output',
        byModel: 'Model',
        byProvider: 'Provider',
        calls: 'calls',
        coverage: 'covering',
        backfillNote: '{n} row(s) come from history backfill, attributed to each session\u2019s last used model.',
        loading: 'Reading usage…',
        empty: 'No usage recorded yet. Send a message and come back.',
        retry: 'Retry',
        badPayload: 'Unexpected report payload from the host.',
        noRpc: 'The data channel is not ready (no host Connection).',
        backfillShort: 'backfilled',
        liveShort: 'live',
        rescan: 'Rescan history',
        rescanning: 'Scanning…',
        trend: 'Trend',
        trendHint: 'Switch to the daily trend view',
        trendAria: 'Daily token usage across the window',
        trendPeak: 'peak',
        trendAverage: 'daily avg',
        trendActive: 'days with usage',
        monthUnit: '',
        toolSwitch: 'Offer the usage_report tool to the model',
        toolSwitchHint: 'When off, the model no longer sees usage_report; the usage panel keeps working.',
        toolSwitchFailed: 'Could not save the setting. Try again.',
      },
    }

    function apply(ctx) {
      // Boot-time breadcrumbs. The client half has no file system, so the only
      // way to tell "never activated" from "activated but registered nothing"
      // is to say so out loud in the console and leave a window marker.
      try {
        console.info('[dsh-mycost] client apply', Object.keys(ctx ?? {}).join(','))
        globalThis.__dshMyCost = { applied: true, tab: false, card: false, services: {} }
      } catch {}
      try {
        mount(ctx)
        if (globalThis.__dshMyCost) globalThis.__dshMyCost.done = true
      } catch (error) {
        // One throwing client plugin aborts the whole web boot
        // (`web boot: N entry did not activate`); never let it escape.
        try {
          console.error('dsh-mycost: client mount failed', error)
        } catch {}
      }
    }

    function mount(ctx) {
      const disposers = []
      const softly = (label, run) => {
        try {
          disposers.push(run())
          try {
            console.info(`[dsh-mycost] ${label} ok`)
          } catch {}
        } catch (error) {
          try {
            console.error(`dsh-mycost: ${label} failed to register`, error)
          } catch {}
        }
      }

      // The client context is a plain service bag in some builds: `ctx.get` is
      // not guaranteed, and calling it blindly threw `ctx.get is not a function`
      // and took the whole boot down.
      const service = (name) => {
        try {
          if (typeof ctx.get === 'function') return ctx.get(name) ?? ctx[name]
        } catch {}
        return ctx[name]
      }
      const locale = service('locale')
      // `t` must never throw: the platform calls it while rendering the guide
      // list, and one throw there blanks the whole right sidebar. The locale
      // runtime is bound to a namespace (`bind(ns)`); calling `lookup` with two
      // arguments made it iterate the second one as a fallback chain and fail
      // with `TypeError: chain is not iterable`.
      let t = (key) => LOCALE.zh[key] ?? key
      softly('locale', () => {
        locale?.register?.(LOCALE_NS, LOCALE)
        const bound = typeof locale?.bind === 'function' ? locale.bind(LOCALE_NS) : null
        if (typeof bound === 'function') {
          t = (key) => {
            try {
              return bound(key) ?? LOCALE.zh[key] ?? key
            } catch {
              return LOCALE.zh[key] ?? key
            }
          }
        }
        return () => {}
      })

      // The settings section is the stats surface; the plugins-page card below
      // owns the switch for the usage_report tool.

      // Same contract persona-switcher uses: `settings.section` with a stable
      // id, an ordering hint and a label callback; the section body gets its
      // props from `inject`.
      softly(
        'settings section',
        () =>
          ctx.slots.inject('settings.section', () =>
            ctx.slots.register(
              {
                name: 'settings.section',
                id: TAB_ID,
                order: 40,
                label: () => t('title'),
                inject: () => ({
                  rpc: service('connection')?.rpc,
                  t,
                }),
              },
              boundary('Token 用量', SettingsSection),
            ),
          ),
      )

      // The glyph for our row. The shell looks it up by section id, so this is the
      // whole contract — no nav DOM is touched.
      softly('settings icon', () =>
        ctx.slots.inject('settings.section.icon', () =>
          ctx.slots.register({ name: 'settings.section.icon', id: TAB_ID }, boundary('Token 用量图标', SettingsIcon)),
        ),
      )

      // The plugins-page card: one switch for whether the model sees the
      // usage_report tool. `configForms` is keyed by the loader entry id
      // (`my-cost`), the slot itself by the bundle's package name.
      const configForm = formScope(service('configForms')?.get?.('my-cost'))
      softly('plugins card', () =>
        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register(
            {
              name: 'plugins.bundle.config',
              key: 'dsh-mycost',
              locale: LOCALE_NS,
              inject: () => ({ t, configForm }),
            },
            boundary('usage_report 工具开关', PluginsCard),
          ),
        ),
      )

      try {
        ctx.effect(
          () => () => {
            for (const dispose of disposers.splice(0)) {
              try {
                dispose?.()
              } catch {}
            }
          },
          'dsh-mycost: settings section',
        )
      } catch {}
    }

    exports.apply = apply
    // Declared services keep the loader from activating us before the sidebar
    // and locale registries exist (image-lite declares the same names).
    exports.inject = ['slots', 'locale', 'connection', 'configForms']
    exports.lib = { tokens, percent }
    return module.exports
  },
})
