# dsh-mycost 用量趋势（同页模式）实施计划

> **状态：仅计划，尚未写代码。** v2：按你的口述改成**不新开分区**，趋势是「Token 用量」页顶部按钮行里的第四个按钮。
> **For agentic workers:** 每个任务按 checkbox 顺序执行；任务末尾测试全绿再进下一个。
>
> **进度（2026-12-14 00:05）：Task 1~5 完成 + v4 修版** —— `dailySeries` + `report().series` + 同页趋势视图 + 官方令牌改造 + 23 条新用例 + 文档版本，`node --test test/*.test.js` = **101 passed / 0 failed**。
> v3 按第一轮真机截图修了三处：① 顶部三个窗口按钮恒在，趋势的 7/30 切换移到图下方；② 图表加左侧 token 纵轴（峰值 = 顶线）+ 5 条虚线网格；③ 趋势卡片内字号整体上调（标题 24px、轴 12px、图例 14/15px、脚注 13px）。
> v4 按第二轮真机截图修了三处：① 日期标签从「第二张同模板网格」移进柱子自身（`left:50%` + `translateX(-50%)`），从结构上不可能再错位；② 30 天改成两行——每根都标「几号」，「几月」只在首根与跨月那根出现（原来 `M/D` 在 28px 列里被裁成 "11"）；③ 修「切换窗口时先闪另一套数据」：`view === 'trend' && data.days !== requested` 时走 loading。**闸门只对趋势生效**（v4.1 按你的要求收窄）：趋势的列数就是窗口，画错一帧就是 bug；总览继续「保留旧数字、等新数字替换」，不闪。
> 仍需**重启后在真实 GUI 里目检**（纵轴对齐、30 天两行标签、浅色主题）。

**Goal:** 在现有「Token 用量」设置页的窗口按钮行里，于「今天」左边新增一个**蓝色描边**的「趋势」按钮；点它把同一页切成**趋势视图** —— 用竖向堆叠柱状图展示最近 7 / 30 天每日用量，柱高 = 当天总量，三段颜色 = 缓存命中 / 未命中 / 输出 占比。

**Architecture:** 一个 `settings.section` 注册都不新增，趋势只是这个 entry 内部的 `view` 状态。数据仍然走同一个 `report` RPC，只是宿主给报文补一个零填充的密集日序列 `series`。趋势模式下 `days` 直接取 `trendWindow`（7|30），因此 `load(days)` / 轮询 / 错误处理**一行都不用改**。

**Tech Stack:** Node ESM、Cordis 插件模型、`node:test`、React（`h()` 直出、无 JSX）、内联样式 + 官方主题令牌。

---

## 1. 你的三条约束（原文）

1. 「坐在 token 用量这个页里的，就是和『今天』『7天』『30天』并列的一栏」
2. 「加在『今天』前面」
3. 「按钮可以与这三个略有不同（比如多染个蓝色）表示是不同用途」
4. 另：**要符合官方规范**

## 2. 现状与已核实的平台事实

运行版本 **DSH 0.3.0-rc.1**（`Runtime.getVersion` 实测）。以下结论来自 `cordis_inspect` 与仓库源码，不是推测：

| 事实 | 证据 |
|---|---|
| `settings.section` 是 `list`/`root` 槽；注册项只有 `{ id(必填), order?, label? }`；owner props 只有 `{ close }` | `Slots.listSubTree('settings.section')` 实时返回 |
| 本插件的 section 占位：`id: my-cost`、`order: 40`，与 `archive-manager(45)` 相邻 | 同一次 inspect 的 `occupants` |
| `settings.section.icon` 是独立 `list`/`root` 槽，**注册 id 必须等于 section id**，owner props 是 `{ size, active }`；没有匹配 id 的图标不渲染 | `Slots.listSubTree('settings.section.icon')` |
| 官方主题令牌共 14 个，全部是 `--dsw-alias-*`（bg / border / brand / label / state / sidebar） | `Theme.listTokens` |
| **现有代码里的 `--dsh-border`、`--dsh-accent` 不在这张表里** —— 它们一直在吃 fallback，等价于硬编码 | `client.js:131/151/173` 对比令牌表 |
| 报文已有按天聚合 `byDay`，但只含有数据的日子；客户端从未渲染，只留了一个没人用的 `byDay` 文案键 | `wire.js:166-177`；`client.js:743/782` |
| 窗口：`[1, 7, 30]`，记忆键 `dsh-mycost:window`，默认 30 天 | `client.js:333-358` |
| 三色：命中 `#4c8bf5` / 未命中 `#e0a33e` / 输出 `#63b06a` | `client.js:139-141` |
| 日桶、窗口起点都按宿主时区算（默认 `Asia/Shanghai`） | `wire.js:18-27, 190-197` |
| `report()` 已过滤 `src === 'seeded'`（fork 会话基线行） | `index.js:730-734` |
| 测试基线：`node --test test/*.test.js` = **79 passed / 0 failed** | 本轮实测 |

## 3. 官方规范对照（这次改动逐条踩在哪）

| 规范要求 | 本方案怎么做 | 为什么合规 |
|---|---|---|
| 一个设置页 = `settings.section` 的一条注册；`id` 自用、不复用内置 id | **不新增注册**，`id: my-cost` / `order: 40` 原样不动，趋势只是页面内状态 | 没有第二条 nav 行、没有抢占别人的 cell |
| 图标走 `settings.section.icon`，id 必须与 section 相同 | 不动（现有注册已正确） | 卸载/重载都归现有 `ctx.effect` 管 |
| 可见文案一律过 Client locale service | 新增 6 个键，中英各一份；提交方式仍是 `locale.register(ns, dict)` + `bind(ns)` | 与现有 40 个键同一机制 |
| 容器和控件继承宿主主题 | 新按钮/边框/次要文字全部改用官方令牌：`--dsw-alias-brand-primary`（趋势蓝）、`--dsw-alias-border-l1`、`--dsw-alias-label-secondary` | **顺手把同一行三个窗口 chip 的 `--dsh-*` 换成官方令牌**，否则新旧两套色在同一行里并排 |
| 数据可视化色可以有自己的一套 | 命中/未命中/输出三色保持固定 hex | 规范只要求"容器与控件"继承主题；数据编码色属于图表自带的语义色，不是控件皮 |
| Client 模块：`__ModuleLoader__.load({ id: 包名, factory })`，factory 无副作用，资源用 `ctx.effect` 清理 | 不变；柱状图是纯函数组件，不注册计时器、不碰 DOM | 唯一副作用仍是那一个 60s 轮询，已在 `useEffect` 的 cleanup 里 |
| 不替换 app root、不读别人 DOM / 样式、不为了放东西去猜位置 | 只在自身上下文里渲染 | 全程没有 DOM 查询 |
| 不新增 RPC endpoint | 复用 `report`，只加一个报文字段 `series` | 一份口径、一个通道 |

## 4. 交互规格

按钮行（同一个 `css.switcher` 里，从左到右）：

```
[ ▎▎▎ 趋势 ]  │  [ 今天 ] [ 7 天 ] [ 30 天 ]   [ ↻ ]
   ↑ 官方 brand 蓝描边 + 10px 三小柱字形      ↑ 竖分隔线 --dsw-alias-border-l1
```

**状态机**

| view | 可见 rank chips | 请求 `report({days})` | body |
|---|---|---|---|
| `summary`（默认） | 今天 / 7 天 / 30 天 | `window`（1/7/30，记忆 `dsh-mycost:window`） | 现有 hero 环 + 两个比例 + 按模型 + 按提供商 + 数据源卡片 |
| `trend` | **只有 7 天 / 30 天** | `trendWindow`（7/30，记忆 `dsh-mycost:trend-window`） | 一行摘要 + 柱状图 + 图例 + 峰值/日均/有记录 |

- 进入趋势**不修改 `window`**，因为 `days` 直接取 `trendWindow`；退出后原样回到「今天」或「30 天」。
- **（v3 修订，2026-12-13 23:45）顶部三个窗口按钮在两种视图下都恒在**，不再隐藏「今天」：
  点任何一个都回到总览并在该窗口。趋势自己的 7 天 / 30 天切换移到**图表下方**，
  所以标题行永远不变形，趋势换窗口也不用去点标题行。
- `view` 不持久化：每次打开设置页都是 summary（与现在一致）。
- 两个持久化键分开，互不污染。

**代码形状**（改动集中在这三行推导）：

```js
const [view, setView] = React.useState('summary')
const [window, setWindow] = React.useState(() => readStored(WINDOW_KEY, WINDOWS) ?? 30)
const [trendWindow, setTrendWindow] = React.useState(() => readStored(TREND_KEY, TREND_WINDOWS) ?? 7)
const days = view === 'trend' ? trendWindow : window        // 现有 load/effect 全部照旧
```

## 5. 视觉规格

### 5.1 按钮行

| 元素 | 取值 |
|---|---|
| 趋势按钮（未激活） | `color/border: var(--dsw-alias-brand-primary)`，背景透明，`borderRadius:999px`，`padding:2px 10px`，`fontSize:11px` |
| 趋势按钮（激活） | `background: color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, transparent)`，边框同色 |
| 趋势按钮字形 | 10×10 三根小竖条 SVG（与页签图标呼应），`gap:4px` |
| 竖分隔线 | `1px × 14px`，`var(--dsw-alias-border-l1)`，左右各 4px |
| 窗口 chip 激活态 | `background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)`，边框 `--dsw-alias-border-l1` |
| 全部 chip | `whiteSpace:nowrap; flexShrink:0`（沿用现有，防止标题变长挤成两行） |
| 趋势内的 7/30 切换 | 图表下方的胶囊组（`data-role="trend-range"`），`padding:4px 16px; fontSize:13px`，选中项吃 brand 16% 底色 |

### 5.2 柱状图（趋势视图）

```
┌ 336.4M 总计 token ──────────────── 缓存命中率 95.4% ┐ 24px / 16px
│173.6M ┊                                              │ 纵轴：峰值=顶线
│130.2M ┊        █                                     │ 虚线网格 5 条
│ 86.8M ┊   ▁    █    ▂                                │ 184px
│ 43.4M ┊   █ ▁  █  ▃ █                                │
│     0 ┊  ▁▂ █ ▁▂ █  ▃ █ █                           │
│        12/7 12/8 12/9 12/10 12/11 12/12 12/13        │ 12px
│              [ 7 天 ] [ 30 天 ]                       │ 图下方
│ ■ 缓存命中 319.7M  ■ 未命中 15.3M  ■ 输出 1.4M        │ 14/15px
│ 峰值 12/13 · 173.6M   日均 48.1M   有记录 7 / 7      │ 13px
└──────────────────────────────────────────────────────────────┘
```

| 项 | 取值 |
|---|---|
| 绘图区 | 外层 `display:flex; gap:10px; height:184px`；左侧 62px 轴列，右侧 `position:relative` 画布 |
| 纵轴 | 5 个标签（100% / 75% / 50% / 25% / 0，值 = 峰值 × 该比例，走 `tokens()`），`top: calc(pct - 8px)` 定位，12px tabular |
| 网格线 | 5 条 `borderTop: 1px dashed rgba(128,128,128,.26)`，`top` 与标签同源 |
| 柱区容器 | `position:absolute; inset:0; display:grid; gridTemplateColumns: repeat(N, minmax(0,1fr)); gap:2px; alignItems:end` |
| 每列 | `height:100%; display:flex; alignItems:flex-end; justifyContent:center; position:relative; minWidth:0` |
| 底槽 | `position:absolute; inset:0; borderRadius:3px; background:rgba(128,128,128,.14)` —— 空白天只显示它 |
| 柱体 | `width:min(100%,26px); height: total/峰值*100%; minHeight:2px; borderRadius:'3px 3px 0 0'; overflow:hidden; display:flex; flexDirection:column-reverse` |
| 三段 | 自下而上 命中 → 未命中 → 输出；`height: share*100%`，非零段 `minHeight:1px` |
| 日期行 | 左侧 62px 占位 + 同列数 grid，`fontSize:12px`，与轴列同宽所以标签压在柱下 | 
| 7 天标签 | 全显示，`M/D`（如 `12/7`） |
| 30 天标签 | 索引 0/5/10/15/20/25 + 末位，共 7 个；首标签左对齐、末标签右对齐、其余居中 |
| 悬浮 | 列上 `title`：`12/13 · 89.2M · 命中 94.8% / 未命中 4.9% / 输出 0.3%` |
| 全零 | 整个 body 走空状态文案 + 「重新扫描历史」按钮，不画 N 根空槽 |
| 语义 | 柱区 `role="img"` + `aria-label`「最近 N 天每日 token 用量」 |

## 6. 数据契约（宿主 → 客户端）

`report()` 返回值新增一个字段，其余字段一律不动：

```jsonc
{
  "days": 7,
  "today": "2026-12-13",
  // ... 现有字段不变 ...
  "series": [                       // 长度恒等于 days，升序，最后一项 = 今天
    {
      "day": "2026-12-07",
      "count": 3,
      "totals": { "uncachedInput": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0 },
      "metrics": { "total": 0, "hitRate": null, "shares": { "hit": 0, "miss": 0, "output": 0 }, "structure": {} }
    }
  ]
}
```

**为什么补密度放宿主**：日桶按 `Asia/Shanghai` 算，浏览器时区可能不同；让前端自己推日历会跟水线错开。`today` 与 `cutoffDay()` 都只在宿主算。

**为什么复用 `report`**：窗口、时区、`seeded` 过滤、`droppedForMissingRoute` 都在 `report()` 同源计算，另开一条 `series` 通道就是两份口径。

## 7. File Structure

| 文件 | 责任 | 本计划改动 |
|---|---|---|
| `wire.js` | 纯函数聚合（零 DSH 依赖） | 新增 `dailySeries()`，约 25 行 |
| `index.js` | 宿主：采集 / 回填 / RPC / 工具 | `report()` 加 `series` 一个字段（1 行） |
| `client.js` | 设置分区 UI | 加 `view`/`trendWindow` 状态、`TrendChart`、趋势 body、按钮行改造、6 个 locale 键；chips 换官方令牌 |
| `test/wire.test.js` | 纯函数测试 | 新增 7 条 `dailySeries` |
| `test/host.test.js` | 宿主报文测试 | 新增 1 条 `series` 契约 |
| `test/client.test.js` | 客户端渲染测试 | 新增 11 条；既有 25 条**一条不改**（section 仍是一条） |
| `README.md` / `README.en.md` | 用户文档 | 加「趋势视图」小节 |
| `package.json` | manifest | `version` → `0.3.0`；`description` 补趋势 |
| `store.js`, `cordis.patch.yml`, 图标 | 落盘 / 装载 / nav | **不动** |

---

### Task 1: `wire.js` 增加零填充的日序列

**Files:** `wire.js`（`cutoffDay` 之后）、`test/wire.test.js`
**Interfaces:**
- Produces: `dailySeries(rows, days, nowTs, timeZone = LOCAL_TZ) → Array<{day, count, totals, metrics}>`，长度严格等于 `days`，升序，末项 = `nowTs` 当地日。

- [x] **Step 1: 先写失败测试（7 条）**

```js
// 复用 test/wire.test.js 现成的 row(over) 夹具，别新造
test('dailySeries pads missing days with zeros and ends today', () => {
  const now = new Date('2026-12-13T12:00:00+08:00').getTime()
  const rows = [row({ day: '2026-12-07', uncachedInput: 1000, cacheRead: 9000, output: 500 })]
  const series = dailySeries(rows, 7, now)
  assert.equal(series.length, 7)
  assert.deepEqual(series.map((d) => d.day), [
    '2026-12-07','2026-12-08','2026-12-09','2026-12-10','2026-12-11','2026-12-12','2026-12-13',
  ])
  assert.equal(series[2].count, 0)
  assert.equal(series[2].metrics.total, 0)
  assert.equal(series[0].metrics.total, 10_500)
})

test('dailySeries totals reconcile with sumBuckets', ...)   // 防两份口径
test('dailySeries crosses a month boundary', ...)            // 2026-03-01 往前 7 天
test('dailySeries buckets by the report time zone, not UTC', ...)  // 16:30Z → 次日
test('dailySeries with days=1 returns only today', ...)
test('dailySeries returns all-zero days when there are no rows', ...)
test('dailySeries ignores rows outside the window', ...)
```

- [x] **Step 2: 实现（`dailySeries` 放在 `cutoffDay` 之后，复用 `sumBuckets` / `metricsOf` / `dayKey`）**

```js
/**
 * Dense day series for the trend chart: exactly `days` entries, oldest first,
 * zero-filled so a quiet day renders an empty column instead of disappearing.
 */
export function dailySeries(rows, days, nowTs, timeZone = LOCAL_TZ) {
  const span = Math.max(1, Math.floor(Number(days) || 1))
  const buckets = new Map()
  for (const row of rows) {
    const list = buckets.get(row.day) ?? []
    list.push(row)
    buckets.set(row.day, list)
  }
  const [year, month, date] = dayKey(nowTs, timeZone).split('-').map(Number)
  const pad = (value) => String(value).padStart(2, '0')
  const series = []
  for (let offset = span - 1; offset >= 0; offset -= 1) {
    const point = new Date(Date.UTC(year, month - 1, date) - offset * 86_400_000)
    const day = `${point.getUTCFullYear()}-${pad(point.getUTCMonth() + 1)}-${pad(point.getUTCDate())}`
    const list = buckets.get(day) ?? []
    const totals = sumBuckets(list)
    series.push({ day, count: list.length, totals, metrics: metricsOf(totals) })
  }
  return series
}
```

- [x] **Step 3:** `node --test test/wire.test.js` 全绿。

### Task 2: 宿主报文带出 `series`

**Files:** `index.js:727-753`、`test/host.test.js`
**Interfaces:**
- Consumes: `dailySeries`
- Produces: `report().series`（长度 = `days`）；`sum(series[].totals) === report().totals`。

- [x] **Step 1:** 先加断言——在已有 `report` 用例里补（实际写成了一条独立用例 `the report carries a dense day series for the trend view`）：

```js
assert.equal(data.series.length, data.days)
assert.equal(data.series.at(-1).day, data.today)
assert.deepEqual(sumSeries(data.series), data.totals)
```

- [x] **Step 2:** `report()` 里 `byDay` 旁边加一行：

```js
series: dailySeries(kept, window, Date.now(), timeZone),   // kept 已过滤 seeded
```

- [x] **Step 3:** `node --test test/host.test.js` 全绿。

### Task 3: 客户端趋势视图

**Files:** `client.js`（样式 116-180、组件区 461 之前、`SettingsSection` 461-717、locale 721-800）
**Interfaces:**
- Consumes: `data.series`、`props.rpc`、`props.t`
- Produces: `TrendChart({ series, t })`（纯展示）；`SettingsSection` 增加 `view` 派生，**不新增任何 slot 注册**。

- [x] **Step 1:** 常量与两个记忆键（把现有 `readStoredWindow` / `storeWindow` 泛化成 `readStored(key, allowed, fallback)` / `store(key, value)`，summary 行为不变）：

```js
const WINDOWS = [1, 7, 30]            // 现有
const TREND_WINDOWS = [7, 30]         // 趋势只认这两天
const WINDOW_KEY = 'dsh-mycost:window'
const TREND_KEY = 'dsh-mycost:trend-window'
```

- [x] **Step 2:** `TrendChart` —— 稳定标记供测试选取：

```js
function TrendChart({ series, t }) {
  const max = series.reduce((peak, p) => Math.max(peak, p.metrics?.total ?? 0), 0)
  const step = series.length > 10 ? 5 : 1            // 30 天抽稀成 7 个标签
  return h('div', { 'data-role': 'trend-chart', role: 'img', 'aria-label': t('trendAria'), style: css.chart },
    ...series.map((point, index) => {
      const total = point.metrics?.total ?? 0
      const shares = point.metrics?.shares ?? { hit: 0, miss: 0, output: 0 }
      const ratio = max > 0 ? total / max : 0
      return h('div', { key: point.day, 'data-role': 'trend-col', style: css.column, title: tooltipOf(point, t) },
        h('div', { style: css.track }),
        ratio > 0
          ? h('div', { 'data-role': 'trend-bar', 'data-day': point.day,
              style: { ...css.bar, height: `${ratio * 100}%`, minHeight: '2px' } },
              ...['hit', 'miss', 'output'].map((leg) => h('div', {
                key: leg, 'data-leg': leg,
                style: { ...legStyle(leg), height: `${shares[leg] * 100}%`, minHeight: shares[leg] > 0 ? '1px' : 0 },
              }))))
          : null)
    }))
}
```

配套三个 5 行小工具：`legStyle(leg)`（复用 `css.segHit/segMiss/segOut`）、`dayLabel('2026-12-07') → '12/7'`、`tooltipOf(point, t)`。
`minHeight` 用 **px**，不是 %：0.15% 的一天也要看得见，但高度必须仍是比例。

- [x] **Step 3:** 按钮行：趋势按钮放在 `WINDOWS.map` **之前**，加竖分隔线；`view` 切换与 `days` 推导按 §4 那几行写；趋势模式下 `[...(view === 'trend' ? TREND_WINDOWS : WINDOWS)]` 决定渲染哪几个 chip。
- [x] **Step 4:** 趋势 body：一行摘要（合计 / 命中率）+ `TrendChart` + 图例（复用现有 `Legend`）+ 一行「峰值 / 日均 / 有记录 N / M 天」；**不渲染**按模型 / 按提供商 / 数据源卡片。
- [x] **Step 5:** chips 换官方令牌：`var(--dsh-border, …)` → `var(--dsw-alias-border-l1, …)`，`var(--dsh-accent, …)` → `var(--dsw-alias-brand-primary, …)` 的 `color-mix` 底色。三色数据色不动。
- [x] **Step 6:** locale 增 6 个键（中英各一）：`trend`「趋势」、`trendHint`、`trendAria`、`trendPeak`「峰值」、`trendAverage`「日均」、`trendActive`「有记录」。
- [x] **Step 7:** `node --test test/client.test.js` 全绿（既有 25 条原样通过，只在夹具里补了 `series` 字段）。

### Task 4: 客户端测试（新增 11 条，旧的不动）

**Files:** `test/client.test.js`

```
1. 趋势按钮排在三个窗口 chip 之前（header 里按钮文本顺序 = 趋势,今天,7天,30天）
2. 趋势按钮用官方 brand 令牌着色（style 里含 --dsw-alias-brand-primary，且不含 --dsh-accent）
3. 默认 summary：没有 trend-chart，仍是环形图
4. 点趋势 → 请求 days=7（不是 30），渲染 7 列
5. 趋势模式下「今天」chip 不渲染，7 天 / 30 天渲染
6. 趋势模式下点 30 天 → 请求 days=30、30 列、7 个标签（其余标签文本为空）
7. 退出趋势 → 回到 summary，窗口仍是最初那个（今天进趋势后退出还是今天）
8. 柱高按窗口峰值归一（最高那根 height='100%'）
9. 一根柱内三段高度等于 shares
10. 无数据那天只有底槽（该列内无 trend-bar）
11. 全零数据走空状态，不画 N 根空槽；趋势窗口记进 dsh-mycost:trend-window
```

- [x] **Step 1:** 按上表写；取组件仍用 `harness.slots.find(name === 'settings.section').component`（现在依然只有一条）。
- [x] **Step 2:** `node --test test/*.test.js` → **98 passed / 0 failed**。

### Task 5: 文档与版本

**Files:** `README.md`、`README.en.md`、`package.json`

- [x] **Step 1:** README 功能列表后加「趋势」小节：按钮在哪、为什么是蓝的、7/30 怎么切、柱高与三色各代表什么、空白天为什么是空槽。
- [x] **Step 2:** `package.json`：`version` → `0.3.0`（新增功能，不破接口），`description` 补「含按天趋势柱状图」；`test/manifest.test.js` 的版本断言同步。
- [x] **Step 3:** **不动 `PLAN.md`**（v1 历史设计文档，改了会让后人误判当前实现）。

---

## 8. 验收

- [ ] `node --test test/*.test.js` 全绿，79 → ≥ 98，既有 25 条客户端用例一条不删。
- [ ] 重启 DSH → 设置 →「Token 用量」：按钮行是 `[趋势] │ [今天] [7 天] [30 天] [↻]`，趋势按钮带蓝描边和三小柱字形。
- [ ] 点趋势：body 换成柱状图，页面不跳、nav 不新增条目、左侧选中态不变。
- [ ] 趋势下只有 7/30 两个 chip；点 30 天：30 根柱、7 个标签不重叠；首尾标签不溢出。
- [ ] 退出趋势：回到环形图，窗口仍是进入前的那个。
- [ ] 空白天显示满高浅灰底槽、不显示柱；有值但极小的一天有 2px 细柱。
- [ ] 悬浮任意一根柱：`日期 · 总量 · 三色占比`。
- [ ] 浅色主题下切一次（令牌是全套 light/dark 的，硬编码会在这里露馅）。

## 9. 风险与不做的部分

| 项 | 处理 |
|---|---|
| 窄面板：设置区 ~1160px，30 根柱每根 ~35px，`min(100%,26px)` 后居中留白 | 可接受；`grid` 自动均分，不会溢出 |
| 30 天在更窄窗口（<600px） | 标签已抽稀到 7 个，柱最小 ~10px，仍可读 |
| 趋势页与 summary 页共用一次 `report`（不是两次） | 同一个 `days` 推导，只发一次请求；60s 静默轮询不分叉 |
| 旧宿主没有 `series` | 同包发布，不做双路兼容；`badPayload` 校验里加 `Array.isArray(data.series)`，明确报错而不是画错图 |
| 换 `--dsw-alias-*` 会让现有 chip 底色变一点 | 这是"符合官方规范"的代价，且 light/dark 下都更稳；Task 3 Step 5 单独一步，方便回退 |
| 引入图表库 / 手写 SVG 坐标轴 | **不做**。伪 React 测不了 canvas，SVG 手算坐标难测；div + grid 够用 |
| 点击某天下钻 | **不做**（v1）。`data-day` 已留钩子 |
| 按模型分层堆叠 | **不做**。30 天 × N 模型会细到不可读 |
