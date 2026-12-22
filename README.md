# dsh-mycost

[![license](https://img.shields.io/github/license/yupaoa/dsh-mycost.svg)](LICENSE)
[![repo](https://img.shields.io/badge/GitHub-yupaoa%2Fdsh--mycost-181717.svg)](https://github.com/yupaoa/dsh-mycost)

**看一眼就知道 token 花在哪**

DeepSeek Harness 的 token 用量统计插件：把最近 30 天的用量按**模型**和**提供商**拆开，
分别统计**缓存命中输入 / 缓存未命中输入 / 输出**三个桶，给出缓存命中率与用量结构，
今天、7 天、30 天随时切换。只数字，不折算金额。

> Token usage for DeepSeek Harness: cache-hit input, cache-miss input and output tokens,
> split by model and provider over the last 30 days, with hit rate and usage structure.
> Numbers only — no money.

[English](README.en.md) · **中文**

> **环境要求**：DSH `>= 0.3.0-rc.1`（实测于 0.3.0-rc.1；更早的 0.2.x 低于此下限，
> 会被插件的版本要求拦下），Node `^22.19.0 || >=24.0.0`。

## 它能做什么

- 📊 **三个恒定的桶**：缓存命中输入（`cacheRead`）、缓存未命中输入（含缓存写）、输出。
  三者永远分列，不合并成含糊的「总 token」。
- 🧮 **缓存命中率**：`cacheRead / (cacheRead + uncachedInput)`，对**聚合后的总量**再相除，
  不是对各分组的比率取平均——否则一次小会话能盖过百万 token 的大会话。
- 🧱 **用量结构**：命中 : 未命中 : 输出 归一化到输出为 1，另给输入 : 输出总比例。
- 🗂️ **按模型 / 按提供商**：各自一张表；每行一条「量级条」，长度是该项相对最大项的用量，颜色按缓存命中 / 未命中 / 输出分段，另附调用次数与命中率。
- 🗓️ **今天 / 7 天 / 30 天**：窗口在**每次请求时**用当前日期现算，跨天自动翻页，
  老数据随时间自然滑出；30 天不用，三页全部归零。
- ⚡ **实时增量**：发一条消息，今天的数字就动——哪怕会话是昨天开的。
  采集走「当前投影总量 − 已入库总量」，只记差值。
- 🧾 **历史回填**：装上就能看到过去的用量，无需先聊几轮。
- 🔁 **重新扫描**：数据源卡片和标题栏的 `↻` 都能立刻重扫历史并刷新。
- 🖥️ **设置页独立一栏**：设置 → **Token 用量**，左侧带自己的柱状图标。
  上次看的窗口会被记住，下次进来还停在那一页。
- 📈 **趋势视图**：标题栏第一个按钮 `▮▮▮ 趋势` 是蓝描边（其余三个窗口按钮是中性的灰边），
  因为它是**换视图**而不是换窗口。点开后同一页变成按天堆叠的柱状图：柱高 = 当天总量，
  **左侧纵轴按窗口内最高的那天标出 token 刻度**（100% / 75% / 50% / 25% / 0，配虚线网格），
  柱内三段 = 命中 / 未命中 / 输出 的占比；没有用量的一天只留一条满高的浅色底槽，
  不会因为缺数据而让后面的日子整体左移。顶部的「今天 / 7 天 / 30 天」始终在，
  但属于总览；趋势自己的 **7 天 / 30 天 切换在图下方**（一根柱不算趋势），并记住自己的窗口。
  日期标签挂在每根柱子自己下面（不是另一张网格），所以永远对得齐；30 天视图每根柱子都标「几号」，
  「几月」只在月初那根和第一根下面出现。
- 🛠️ **`usage_report` 工具**：让模型自己回答「我用了多少 token」，可指定天数与模型。
  插件详情页有一枚开关，点击即保存；关闭后模型看不到该工具，统计面板照常工作。默认开启。
- 🔒 **只读不写模型状态**：不设置模型选择、不声明技能，只读取用量投影；模型侧唯一的入口是可关闭的 `usage_report` 工具。

### 它刻意不做什么

| 不做 | 原因 |
|---|---|
| 折算金额 | 各家价格与折扣变动频繁，插件只给 token 原始口径 |
| 读平台内部缓存或会话文件 | 只通过 `sessions` / `sessionProjections` / `sessionQuery` 的公开读取接口取值 |
| 逐次调用的精确历史 | 回填是按会话的最后一次使用归因的近似值（见「已知限制」） |
| 跨设备同步 | 数据只落在本机 `DSH_HOME` 下，不外发任何请求 |

## 统计口径

| 桶 | 含义 | 来源 |
|---|---|---|
| `uncachedInput` | 缓存**未命中**的输入 token | `usage.inputTokens` |
| `cacheRead` | 缓存**命中**的输入 token | `usage.cacheReadTokens` |
| `cacheWrite` | 写入缓存的 token | `usage.cacheWriteTokens` |
| `output` | 输出 token | `usage.outputTokens` |

- **命中率** = `cacheRead / (cacheRead + uncachedInput)`，分母为 0 显示 `—`。
- **用量结构**三分：未命中（含缓存写）/ 命中 / 输出，三者占比之和为 1。
- `inputTokens` 在 DSH 的用量协议里本身就是**已剔除缓存命中**的输入量
  （`dsh-token-meter` 的投影写着 `uncachedInputTokens: usage.inputTokens`），
  所以四个桶是直接映射，不做减法。
- 页面上「未命中」显示的是 `uncachedInput + cacheWrite`，因为两者都是没吃到缓存的输入。

## 数据落在哪

`<DSH_HOME>/my-cost/usage.v1.jsonl`（默认 `~/.dsh/my-cost/`）。

这是插件**自己的文件**，格式自己维护：追加写入、读取时跳过坏行、裁剪时写临时文件再原子 rename。

### 两路采集

| 来源 | `src` | 时刻 | 说明 |
|---|---|---|---|
| 历史回填 | `backfill` | 会话最后一次使用 | 首次导入写全会话总量；已有账本的冷会话落后时，按差值追加一条唯一 id 的补记行 |
| 实时增量 | `live` | 写入当刻 | `当前投影总量 − 已入库总量`，只记差值 |

增量不需要额外保存 baseline：已入库的那几行本身就是 baseline。所以重复扫描、进程重启、
写坏一行都会自愈——下一轮算出的差值自然把缺的补回来，而不会重复计数。对已经销毁、
不再出现在 `sessions.list()` 里的会话，下一次回填（启动或手动「重新扫描历史」）会拿冷会话
的累计投影与账本求差，把漏掉的尾部补成一条新的回填行。

触发来自两张网：

- `sessionProjections.onChanged`（该构建提供时）——投影一变就置脏并捕获该会话的用量/路由快照，
  700ms 防抖后写一次；子会话在防抖期间被销毁也不会丢，快照会被那一轮同步入账；
- 每 20 秒轮询 `sessions.list()` + `sessionProjections.snapshot(session, ['tokenUsage'])`——不依赖事件，始终有效。

`session/event` 只作为触发器，不直接写行：事件里的 `usage` 是单次调用量，与增量口径混用会重复计数。
写入、回填、裁剪都由同一个队列串行执行，避免两条路径同时读到旧账本而把同一段增量记两次。

### 基线账本

回填行是**基线**，因此：

1. `backfill`（首次导入与尾部补记）、`seeded`、`pruned` 行不会被 prune 删除——删了 baseline，
   下一轮增量就会把旧账重算成新用量；每个会话的首次导入只有一条 `${sessionId}:backfill`，
   补记行则带时间戳与序号，重复扫描不会覆盖；
2. 超出窗口的老会话同样会导入一条基线行，它的 `day` 在过去，所以不出现在任何窗口里。
3. `live` 行按保留期过期时，prune 会把它们各桶的合计折算成每个会话一条 `src: 'pruned'` 的账本行。
   它**不参与统计**、永远保留，只用来让「已入库总量」不因裁剪而变小——否则会话隔很久被恢复后，
   早就领过的历史会被当成新用量再记一遍。

### 分叉会话的基线

从已有会话分叉出来的会话（DSH 标记为 `isSeeded: true` 并带 `parentSession`）**继承父会话的累计用量**。
所以它不会从 0 起算，而是先写一条 `src: 'seeded'` 的基线行（值 = 父会话已有量，且不超过子会话当前量），
之后的增量才属于它自己。`seeded` 行**不参与统计**，只当基线，并且和回填行一样不会被 prune 删除。
分叉自己的增量（实时、或回填补记）都写唯一 id 的行，重复回填不会覆盖先前已入账的增量。

早期版本没处理这种情况，分叉会把父会话的历史整份再记一遍。修复这类历史数据用：

```bash
node scripts/purge-seeded.mjs --dry-run   # 先看会删什么
node scripts/purge-seeded.mjs             # 实际执行（自动备份）
```

`live` 行按 `retentionDays` 正常过期。

## 安装

**本插件未发布到 npm**，请从 GitHub 安装。

### 方式一：手动链接（推荐，任何 DSH 版本都可用）

1. 克隆到任意位置（追 `main` 或锁定某个 tag）：

```powershell
git clone https://github.com/yupaoa/dsh-mycost.git $env:USERPROFILE\dsh-plugins\dsh-mycost
# 国内网络可走镜像：git clone https://gh-proxy.com/https://github.com/yupaoa/dsh-mycost.git ...
```

2. 在 profile 的 `package.json` 里加依赖，并把插件挂进 bundle 列表：

```json
{
  "dependencies": {
    "dsh-mycost": "link:C:/Users/<you>/dsh-plugins/dsh-mycost"
  },
  "dsh": {
    "profile": { "bundles": ["dsh-mycost"] }
  }
}
```

3. 在 profile 目录下执行 `pnpm install`，然后**重启 DSH**。

### 方式二：宿主支持 git 规格时

```bash
dsh plugin --profile desktop add github:yupaoa/dsh-mycost
```

若提示找不到包，说明你用的版本不支持 git 规格，请改用方式一。

### 安装后

宿主侧代码只在启动时加载，**改完必须重启 DSH**。插件由宿主半 + 客户端半组成，
两半都不需要构建：宿主读 `index.js`，客户端读 `client.js`（由 `package.json` 的
`dsh.client` 声明）。版本历史见 [Releases](https://github.com/yupaoa/dsh-mycost/releases)。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `retentionDays` | `30` | 保留天数，1–365。超过的行会被裁剪 |
| `timeZone` | `Asia/Shanghai` | 计算「今天」与日界用的时区 |
| `usageReportToolEnabled` | `true` | 是否向模型提供 `usage_report` 工具；在插件详情页的开关里即时切换 |

## 已知限制

- **回填是近似口径**：整会话的量算在它最后一次使用的那天。若会话跨了好几天，
  早期用量也会落在最后那天；**之后新增的部分**由增量精确归到当天。
- **`onChanged` 不一定存在**：某些构建不提供该钩子，此时实时性退化为 20 秒轮询
  （启动日志会写明）。
- **导航图标走插槽**：外壳渲染每行图标时调用 `renderSlot('settings.section.icon', { size, active }, { only: row.id })`，
  本插件注册同名条目（`id: 'my-cost'`）即可，不碰 DOM。若某个版本没提供该插槽，
  最坏结果是**显示默认齿轮**，功能不受影响。
- **冷会话需要有投影检查点**：进程没打开过、且 `sessionProjections.getProjectionsFromCache`
  也读不到可用记录的会话会被跳过，而不是按 0 计。
- **尾部补记依赖投影仍可读**：若 `onChanged` 不可用、会话在 20 秒轮询前被销毁，且冷会话也读不到
  投影检查点，漏掉的尾部就无从得知；等该会话再次被打开并产生新用量时，会按与账本的差值补上。
- **页面刷新间隔 60 秒**：跨零点最迟一分钟后翻页；后台刷新失败不会顶掉已有数字。

## 开发

```bash
node --test test/*.test.js
```

113 个测试，覆盖纯聚合（`wire.js`）、存储（`store.js`）、宿主（回填 / 增量 / RPC / 工具）
与客户端（设置页渲染、窗口切换、重新扫描、导航图标替换）。无外部服务、无网络。

## 许可

MIT
