import { collectFromSource, shouldSpread } from './sources.js'
import { summarizePaper, normalizeSummaryDepth, summaryDepthSpec } from './summarize.js'
import { fetchFullText, condenseText, FULLTEXT_TIMEOUT_MS } from './fulltext.js'
import { paperQuality, normalizeIssn, resolveIssnsByDoi, resolvePercentilesByDoi, quartileOf, finiteNumber } from './quality.js'
import { sendMail, digestToHtml } from './mail.js'
import { dedupeKeys } from './dedupe.js'

// 论文库上限。这是「书架」的容量，不再是滚动窗口 —— 回溯检索捞回来的老论文
// 必须留得住，否则库永远只有最近几天的货。按实测每篇约 4KB（含结构化摘要），
// 1000 篇约 4MB，state.json 单文件读写仍然很快。
const MAX_ITEMS_KEPT = 1000
const MAX_TOPICS = 20
/** 摘要并发的默认路数。LLM 服务通常有速率限制，别开太大。 */
const SUMMARY_CONCURRENCY = 3
const DAY_MS = 24 * 60 * 60 * 1000
/**
 * 增量窗口的下限（天）。
 *
 * 为什么是 30 而不是 2：这里的窗口是按**出版日期**过滤的，而论文从发表到被
 * OpenAlex / Crossref 收录常有几天到几周的延迟。窗口只有 2–3 天时，一篇
 * 出版日期在 10-20、到 10-25 才进索引的论文，每次扫描的窗口都从「今天往回 3 天」
 * 开始算，永远够不到它 —— **延迟收录的论文会被永久漏掉**。
 *
 * 放宽到 30 天不增加请求数（每页条数由 max*4 决定，与窗口无关），重复抓到的
 * 论文靠 `seen` 去重直接丢掉，代价只是本地多过滤几条。
 */
const MIN_LOOKBACK_DAYS = 30

function nowIso() {
  return new Date().toISOString()
}

/**
 * 本次扫描实际要用多大的时间窗口（缺陷 #1 之外的配额优化）。
 *
 * 配置里的 `scan.lookbackDays`（默认 30 天）是**上限**：距离上次扫描只过了几小时
 * 就没必要再扫 30 天 —— 那样每次都会把同一批论文重新拉一遍，白烧 OpenAlex 的
 * 共享配额（无 key 时全网只有 $0.10/天），然后靠 `seen` 去重全部丢掉。
 *
 * 规则：
 *   - 从没扫过 / 时间戳坏了 / 上次扫描在未来（改过系统时间）→ 用配置值，宁多勿漏；
 *   - 距上次已超过配置值（比如插件停了两周）→ 也用配置值，不无限往前追；
 *   - 否则 → `间隔天数 + MIN_LOOKBACK_DAYS` 的滑动窗口，且不小于 `MIN_LOOKBACK_DAYS`。
 *
 * 下限是 30 天而不是 2 天，原因见 `MIN_LOOKBACK_DAYS` 的注释（收录延迟）。
 *
 * @param {string|null|undefined} lastScanAt ISO 时间串
 * @param {number} configuredDays 配置的 lookbackDays
 * @param {number} [now] 毫秒时间戳，测试用
 * @returns {number} 实际窗口天数（整数，1–3650）
 */
export function effectiveLookbackDays(lastScanAt, configuredDays, now = Date.now()) {
  const raw =
    configuredDays === null || configuredDays === undefined || configuredDays === ''
      ? NaN
      : Number(configuredDays)
  // 上限放到 3650 天（10 年）：用户可以把窗口设成「最近三年」做回溯检索。
  const configured = Number.isFinite(raw) ? Math.min(3650, Math.max(1, Math.round(raw))) : 30
  if (configured <= MIN_LOOKBACK_DAYS) return configured
  const last = Date.parse(String(lastScanAt ?? ''))
  if (!Number.isFinite(last)) return configured
  const gapDays = Math.ceil((now - last) / DAY_MS)
  if (!Number.isFinite(gapDays) || gapDays < 0) return configured
  return Math.min(configured, Math.max(MIN_LOOKBACK_DAYS, gapDays + MIN_LOOKBACK_DAYS))
}

/**
 * 生成「在面板中查看」的带令牌 URL。
 *
 * `connection` 服务不一定在（测试 stub、headless 环境），拿不到就返回空串，
 * 邮件里就不渲染那个按钮 —— 宁可少一个按钮，也不要抛错把整次扫描搞挂。
 * @param {object} ctx
 * @returns {string}
 */
export function resolvePanelUrl(ctx) {
  try {
    if (ctx === null || typeof ctx !== 'object') return ''
    // 用 ctx.get('connection') 而不是 ctx.connection：对象级 inject 会把整个
    // apply 推迟到服务就绪之后（桌面端的注入表是启动时一次性收集的），而
    // ctx.get 拿到的是「当前有没有」这个事实，不需要声明依赖。
    const connection = typeof ctx.get === 'function' ? ctx.get('connection') : ctx.connection
    if (connection === null || typeof connection !== 'object') return ''
    if (typeof connection.authenticatedUrl !== 'function') return ''
    const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer
    const port = webServer === null || typeof webServer !== 'object' ? null : webServer.port
    if (port === null || port === undefined || Number(port) <= 0) return ''
    // webServer.protocol 形如 "http:" / "https:"（自带冒号），拼法照抄 host 的
    // `${protocol}//127.0.0.1:${port}`。
    const protocol = typeof webServer.protocol === 'string' && webServer.protocol !== '' ? webServer.protocol : 'http:'
    const url = connection.authenticatedUrl(`${protocol}//127.0.0.1:${String(port)}`)
    return typeof url === 'string' ? url : ''
  } catch {
    return ''
  }
}

function topicLabel(topic) {
  return topic.name || topic.id
}

/**
 * 限流并发：最多 `limit` 个任务同时跑，结果顺序与输入一致。
 * 单个任务抛错不会中断整批 —— 交给 `fn` 自己捕获（摘要是「单篇失败只记
 * summaryError」，不能让一篇挂掉整次扫描）。
 * @template T, R
 * @param {T[]} list
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
export async function mapLimit(list, limit, fn) {
  const items = Array.isArray(list) ? list : []
  const size = Math.max(1, Math.min(Number(limit) || 1, items.length || 1))
  const results = new Array(items.length)
  let cursor = 0
  async function worker() {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await fn(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: size }, () => worker()))
  return results
}

/**
 * 单篇摘要：能重试的失败重试，不能重试的直接记下来。
 *
 * 为什么要看 `error.retryable`：旧实现无条件重试一次，问题有两面 ——
 *   - 限流、超时这类瞬时故障，重试才有价值；
 *   - 「模型没返回可解析的 JSON」是它没听懂格式要求，重试大概率再犯一次，
 *     而一次 standard 档的重试要再喂 12000 字全文，白烧输入 token。
 * 所以只对 `retryable === true` 的错误重试，退避时间也拉长一点（限流建议
 * 12 秒，我们取 4 秒起步）。
 */
async function summarizeOne(ctx, config, item, topic, depth, options = {}) {
  const level = normalizeSummaryDepth(depth)
  const spec = summaryDepthSpec(level)
  // 先试着抓全文。拿不到不是错误 —— 摘要也能写，只是字段会更空。
  let fullText = null
  if (options.fullText !== false) {
    try {
      const fetched = await fetchFullText(item, { timeoutMs: FULLTEXT_TIMEOUT_MS })
      if (fetched !== null) {
        const text = condenseText(fetched.text, spec.fullTextChars)
        fullText = { ...fetched, text }
      }
    } catch {
      /* 全文抓取失败一律回退摘要 */
    }
  }

  const MAX_ATTEMPTS = 2
  let lastError = null
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    try {
      item.summary = await summarizePaper(ctx, config, item, topic, undefined, depth, fullText)
      item.summaryError = ''
      return null
    } catch (error) {
      lastError = error
      const retryable = error !== null && typeof error === 'object' && error.retryable === true
      const isLast = attempt === MAX_ATTEMPTS - 1
      // 不可重试，或已经是最后一轮：立刻收手
      if (!retryable || isLast) break
      await new Promise((resolve) => setTimeout(resolve, 4000))
    }
  }

  // 错误文案入库时要能看出「这是哪一类失败」，否则用户只能看到一句中文
  // 猜不出该改配置还是等一会儿再扫
  const code = lastError !== null && typeof lastError === 'object' && typeof lastError.code === 'string' ? lastError.code : ''
  const detail = lastError !== null && typeof lastError === 'object' && typeof lastError.detail === 'string' ? lastError.detail : ''
  const message = String(lastError?.message ?? lastError)
  item.summaryError = detail !== '' ? `${message}（${detail}）` : message
  if (code !== '') item.summaryErrorCode = code
  else delete item.summaryErrorCode
  return item.summaryError
}

/**
 * 从本次抓到的候选里挑出真正要入库的新论文（缺陷 #1 的修复核心）。
 *
 * 同一篇论文会在三个层面重复出现，只按 `item.id` 判重是挡不住的：
 *   1. 跨源：OpenAlex 的 `openalex:10.1016/...` 与 Crossref 的 `crossref:10.1016/...`；
 *   2. 跨方向：两个方向的关键词都命中了同一篇；
 *   3. 跨版本：arXiv 预印本与它后来的期刊版。
 * 所以按规范化键（DOI / arXiv 编号 / 标题+年份）判重，并先按相关度排序再挑，
 * 保证留下的是信息最全的那条（OpenAlex 带引用数与开放获取标记）。
 *
 * @param {{ keys: string[], item: object }[]} candidates
 * @param {Record<string, string>} [seen] 历史已推送过的键
 * @returns {object[]} 按相关度降序的新论文
 */
export function selectFresh(candidates, seen = {}) {
  const list = (Array.isArray(candidates) ? candidates : []).filter(
    (candidate) => candidate !== null && typeof candidate === 'object' && candidate.item !== null && typeof candidate.item === 'object',
  )
  list.sort((a, b) => {
    if (b.item.score !== a.item.score) return b.item.score - a.item.score
    return String(b.item.publishedAt ?? '').localeCompare(String(a.item.publishedAt ?? ''))
  })
  const known = seen !== null && typeof seen === 'object' ? seen : {}
  const claimed = new Set()
  const fresh = []
  for (const candidate of list) {
    const keys = Array.isArray(candidate.keys) ? candidate.keys : dedupeKeys(candidate.item)
    if (keys.length === 0) continue
    if (keys.some((key) => Object.prototype.hasOwnProperty.call(known, key))) continue
    if (keys.some((key) => claimed.has(key))) continue
    for (const key of keys) claimed.add(key)
    fresh.push(candidate.item)
  }
  return fresh
}

/**
 * 给缺 ISSN 的论文补上期刊编号。
 *
 * 为什么要单独做：`issn` 是后加的字段，来源也不一定给 —— Crossref / OpenAlex
 * 有，RSS / PubMed / arXiv 就没有；升级前入库的老论文更是全都没有。缺 ISSN
 * 就意味着查不到影响因子，质量分只能半瞎算（面板上整片「待评估」）。
 * 这些论文普遍带着 DOI，用 DOI 反查 OpenAlex 就能补回来。
 *
 * 补到的 ISSN 会写回 `item.issn`，调用方负责落盘。
 *
 * @param {object[]} items
 * @param {{issnResolver?: (dois: string[], api: object) => Promise<Record<string, string>>, api?: object}} [options]
 * @returns {Promise<number>} 补了多少篇
 */
export async function ensureIssns(items, options = {}) {
  const list = Array.isArray(items) ? items : []
  const pending = list.filter(
    (item) => item !== null && typeof item === 'object' && normalizeIssn(item.issn ?? '') === '' && String(item.doi ?? '') !== '',
  )
  if (pending.length === 0) return 0

  const resolver = typeof options.issnResolver === 'function' ? options.issnResolver : resolveIssnsByDoi
  let found = {}
  try {
    found = await resolver(
      pending.map((item) => item.doi),
      options.api ?? {},
    )
  } catch {
    return 0
  }

  let filled = 0
  for (const item of pending) {
    const doi = String(item.doi ?? '')
      .trim()
      .replace(/^https?:\/\/(dx\.)?doi\.org\//i, '')
      .toLowerCase()
    const issn = normalizeIssn(found?.[doi] ?? '')
    if (issn === '') continue
    item.issn = issn
    filled += 1
  }
  return filled
}

/**
 * 给库里已有的老论文补质量分。
 *
 * 有三种「老论文」都要处理：
 *   1. 完全没有 `quality`（质量分功能上线前入库的）；
 *   2. 有 `quality`，但当时没有 ISSN，只能按被引算 —— 分数是真的，可是漏了
 *      最关键的影响因子信号（实测用户库里 33 篇全是这种：22 篇靠被引打了
 *      medium，11 篇连被引都没有，全被埋在「待评估」里）；
 *   3. 有 `quality`、也有 ISSN，但算分时「期刊分区」这个口径还不存在 ——
 *      `tier` 是按综合分切的，于是同一本 Q4 刊里的论文会因为被引多、有开放
 *      获取而混进「高质量」。这正是「好的和不好的都分在一个质量」的来源。
 *
 * 前两种的判据是「有没有 ISSN」；第三种是「有没有 `journalQuartile` 字段」。
 * 本来就完整的不动（幂等）。
 *
 * @returns {Promise<number>} 补齐（或重算）了多少篇
 */
export async function backfillQuality(store, options = {}) {
  const state = await store.load()
  const items = Array.isArray(state.items) ? state.items : []
  const unscored = items.filter((item) => item.quality === null || typeof item.quality !== 'object')
  // 已有分数但缺 ISSN 的：补到 ISSN 后要重算，否则影响因子这份权重永远拿不到
  const rescore = items.filter(
    (item) =>
      item.quality !== null &&
      typeof item.quality === 'object' &&
      normalizeIssn(item.issn ?? '') === '' &&
      String(item.doi ?? '') !== '',
  )
  const pending = unscored.concat(rescore)
  // 分区口径是后加的：有分数、有 ISSN，但 `journalQuartile` 字段还不存在的那批。
  // 这批的 ISSN 早补齐了（所以 `pending` 里没有它们），但它们同样要重算档位。
  const restaleCandidates = items.filter(
    (item) =>
      item.quality !== null &&
      typeof item.quality === 'object' &&
      normalizeIssn(item.issn ?? '') !== '' &&
      typeof item.quality.journalQuartile !== 'string',
  )
  if (pending.length === 0 && restaleCandidates.length === 0) return 0

  // 老论文几乎都没有 ISSN（字段是后加的），不补的话期刊信号永远空着。
  if (pending.length > 0) {
    try {
      await ensureIssns(pending, { api: state.settings.api, issnResolver: options.issnResolver })
    } catch {
      /* 补不到 ISSN 只是少一个信号 */
    }
  }

  // 只有真拿到 ISSN 的才值得重算一遍（没补到的保持原分，不要无谓地抖动）
  const targets = pending.filter((item) => normalizeIssn(item.issn ?? '') !== '' || unscored.includes(item))
  const issns = [...targets, ...restaleCandidates]
    .map((item) => item.issn)
    .filter((value, index, all) => normalizeIssn(value ?? '') !== '' && all.indexOf(value) === index)

  let journals = options.journals ?? null
  if (options.journalCache !== undefined && options.journalCache !== null && issns.length > 0) {
    try {
      await options.journalCache.ensure(issns, state.settings.api)
      journals = options.journalCache.asMap()
    } catch {
      /* 指标拿不到就退化成只看被引 */
    }
  }

  // 期刊分区要用「同子学科的 IF 分位阈值」，而子学科是跟着期刊指标一起回来的。
  // 所以阈值只能在拿到 journals 之后算，并且只对本次真正涉及的子学科算。
  let thresholds = null
  if (options.journalCache !== undefined && options.journalCache !== null && journals !== null) {
    const subfieldIds = []
    for (const item of [...targets, ...restaleCandidates]) {
      const key = normalizeIssn(item.issn ?? '')
      if (key === '') continue
      const metrics = typeof journals.get === 'function' ? journals.get(key) : journals[key]
      const subId = metrics !== null && typeof metrics === 'object' ? String(metrics.subfieldId ?? '') : ''
      if (subId !== '' && !subfieldIds.includes(subId)) subfieldIds.push(subId)
    }
    if (subfieldIds.length > 0) {
      try {
        await options.journalCache.ensureThresholds(subfieldIds, state.settings.api)
        thresholds = options.journalCache.thresholds()
      } catch {
        /* 阈值拿不到就没有期刊分区，退化成按被引判档 */
      }
    }
  }

  const computed = new Map()
  const filledIssn = new Map()
  for (const item of targets) {
    // 没有 ISSN 的有分数条目，保留原分（重算只会得到同一个结果，还多了抖动风险）
    if (item.quality !== null && typeof item.quality === 'object' && normalizeIssn(item.issn ?? '') === '') continue
    computed.set(item.id, paperQuality(item, { journals, thresholds }))
    filledIssn.set(item.id, item.issn)
  }
  // 阈值拿到手才有意义 —— 拿不到时重算也只会得到「无分区」的同一个结果，
  // 反而把已有档位抖一遍。
  const hasThresholds = thresholds !== null && typeof thresholds === 'object' && Object.keys(thresholds).length > 0
  if (hasThresholds) {
    for (const item of restaleCandidates) {
      if (computed.has(item.id)) continue
      computed.set(item.id, paperQuality(item, { journals, thresholds }))
    }
  }
  if (computed.size === 0) return 0

  await store.mutate((draft) => {
    for (const item of draft.items) {
      // ISSN 是这次反查补到的，也要落盘，否则下次又得重查一遍
      const issn = filledIssn.get(item.id)
      if (typeof issn === 'string' && issn !== '') item.issn = issn
      const quality = computed.get(item.id)
      if (quality !== undefined) item.quality = quality
    }
  })
  return computed.size
}

/**
 * 给库里已有的论文补「同年同领域被引百分位」，并据此更新分区。
 *
 * 为什么必须有这一步：`citationPercentile` 是后加的字段，而 `backfillQuality`
 * 的判据是「有没有 ISSN」—— ISSN 补齐后就不再重算，于是这个字段永远进不来。
 * 实测真实库 40 篇的 `citationPercentile` 全是 null、`quality.quartile` 全空，
 * 面板上一个分区徽章都显示不出来，而上游（OpenAlex）其实有数据。
 *
 * 与 `backfillQuality` 的区别：
 *   - 判据是「有 DOI，且上次查过这个字段已经超过 refreshDays（默认 30 天）」，
 *     不做全量重算；
 *   - 百分位会随被引增长而变化，所以它天然不是「补一次就完事」的字段，
 *     但也不值得每轮都查 —— `citationPercentileAt` 就是为这个窗口存的。
 *
 * 查不到的（论文太新、OpenAlex 没收录）也要打时间戳，否则最新论文每轮都被重查。
 *
 * @param {object} store
 * @param {object} options `{api, journals, percentileResolver, refreshDays, now}`
 * @returns {Promise<number>} 真正补到百分位的篇数
 */
export async function backfillPercentiles(store, options = {}) {
  const state = await store.load()
  const items = Array.isArray(state.items) ? state.items : []
  const now = finiteNumber(options.now) ?? Date.now()
  const refreshDays = finiteNumber(options.refreshDays) ?? 30
  const staleBefore = now - Math.max(1, refreshDays) * DAY_MS

  const pending = items.filter((item) => {
    if (item === null || typeof item !== 'object') return false
    if (String(item.doi ?? '') === '') return false
    const checkedAt = Date.parse(String(item.citationPercentileAt ?? ''))
    return !Number.isFinite(checkedAt) || checkedAt < staleBefore
  })

  // 第二类候选：期刊分区是后加的口径，老论文的 `quality` 里没有 `journalQuartile`，
  // 但它们的 `citationPercentileAt` 还在有效期内 —— 只按时间判新鲜会让这批论文
  // 永远拿不到期刊分区，档位停留在一开始的「期刊 70% + 被引 30%」旧口径上。
  // 它们不需要重新查上游（百分位已经有了），只需在有指标与阈值时本地重算一次。
  const restale = items.filter((item) => {
    if (item === null || typeof item !== 'object') return false
    const existing = item.quality
    if (existing === null || typeof existing !== 'object') return false
    if (typeof existing.journalQuartile === 'string') return false
    return normalizeIssn(item.issn ?? '') !== ''
  })

  const journals = options.journals ?? null
  const thresholds = options.thresholds ?? null
  // 重算档位必须同时有期刊指标和子学科阈值：只有指标会算出「无分区」，
  // 反而把已有的档位抖成 unknown；只有阈值则连影响因子都拿不到。
  const hasThresholds =
    thresholds !== null && typeof thresholds === 'object' && Object.keys(thresholds).length > 0
  const canRestale = journals !== null && journals !== undefined && hasThresholds

  if (pending.length === 0 && (!canRestale || restale.length === 0)) return 0

  const resolver =
    typeof options.percentileResolver === 'function' ? options.percentileResolver : resolvePercentilesByDoi
  let found = {}
  // 只有真的要查百分位时才发上游请求：`pending` 为空（全部新鲜）时纯属白发一次。
  if (pending.length > 0) {
    try {
      found = await resolver(
        pending.map((item) => item.doi),
        options.api ?? state.settings.api ?? {},
      )
    } catch {
      return 0
    }
  }

  // 时间戳必须用同一个 `now`：调用方一旦注入了时间（测试、补历史数据），
  // 这里再读真实时钟就会让「刚查过」的判定错位，下次一进来又当成陈旧重查。
  const checkedAt = new Date(now).toISOString()
  // id → {percentile, quality}；percentile 为 null 表示这次仍然查不到（只打时间戳）
  const updates = new Map()
  for (const item of pending) {
    const doi = String(item.doi ?? '')
      .trim()
      .replace(/^https?:\/\/(dx\.)?doi\.org\//i, '')
      .replace(/^doi:\s*/i, '')
      .toLowerCase()
    const raw = found?.[doi]
    const value = finiteNumber(raw)
    if (value === null) {
      updates.set(item.id, { percentile: null, quality: undefined })
      continue
    }
    const percentile = Math.max(0, Math.min(100, Math.round(value)))
    updates.set(item.id, {
      percentile,
      quality: qualityWithPercentile(item, percentile, journals, now, thresholds),
    })
  }
  const hasRestale = canRestale && restale.length > 0
  if (updates.size === 0 && !hasRestale) return 0

  let filled = 0
  for (const entry of updates.values()) if (entry.percentile !== null) filled += 1

  await store.mutate((draft) => {
    for (const item of draft.items) {
      if (item === null || typeof item !== 'object') continue
      const update = updates.get(item.id)
      if (update === undefined) continue
      item.citationPercentileAt = checkedAt
      if (update.percentile !== null) item.citationPercentile = update.percentile
      if (update.quality !== undefined && update.quality !== null) item.quality = update.quality
    }
    // 重算「已有质量分但缺期刊分区」的那批：百分位不用再查，纯本地算。
    // 放在同一个 mutate 里，避免两次写盘之间被面板读到半旧状态。
    if (canRestale && restale.length > 0) {
      const restaleIds = new Set(restale.map((item) => item.id))
      for (const item of draft.items) {
        if (!restaleIds.has(item.id)) continue
        const fresh = paperQuality(item, { journals, thresholds, now })
        // 算不出分区就原样留着 —— 覆盖只会让它变得更差
        if (fresh.journalQuartile === null) continue
        item.quality = fresh
      }
    }
  })
  return filled
}

/**
 * 拿到新百分位之后更新质量分。
 *
 * **只有拿到 `journals` 才整体重算**：`paperQuality()` 需要期刊指标才能算出那 70%
 * 的权重，传 null 进去会把它当成「这本刊没被收录」，把一篇顶刊论文从 high 直接
 * 打成 medium。没有指标时退化成只改分区相关的两个字段，其余分数与理由原样保留 ——
 * 宁可分数略旧，也不能因为缺一个信号把论文降档。
 *
 * @returns {object|null} 新的 quality；null 表示原本就没有分数
 */
function qualityWithPercentile(item, percentile, journals, now, thresholds = null) {
  const existing = item.quality !== null && typeof item.quality === 'object' ? item.quality : null
  if (journals !== null && journals !== undefined) {
    return paperQuality({ ...item, citationPercentile: percentile }, { journals, thresholds, now })
  }
  if (existing === null) return null
  const quartile = quartileOf(percentile)
  const reasons = Array.isArray(existing.reasons)
    ? existing.reasons.filter((reason) => !/^Q[1-4]（被引前/.test(String(reason)))
    : []
  if (quartile !== null) reasons.push(`${quartile}（被引前 ${Math.max(1, 100 - percentile)}%）`)
  return { ...existing, citationPercentile: percentile, quartile, reasons }
}

/**
 * 重试库里「摘要失败」的老论文。
 *
 * 为什么必须有这一步：`seen` 去重是按论文维度的 —— 一篇论文一旦入库，
 * 以后扫描就永远跳过它。所以「摘要失败」一旦发生，这条记录会**一直**是
 * 红字，用户只能手动清空重抓。实测用户库里有 2 条就是这样，其中一条
 * 正是「模型写了 Markdown」这种已经被解析层修好的情况。
 *
 * 只重试**值得重试**的：
 *   - `unparsable` / `truncated`：解析器已经变强了，值得再试一次；
 *   - `llm-transient`：上次是限流/超时，本来就该重来；
 *   - 空 code 的老数据：不知道原因，试一次看；
 *   - **不重试** `llm-failed` / `no-route`：配置错，重试只会一次一次地烧，
 *     而且每篇都要重新抓全文 —— 那是几十秒网络时间。
 *
 * @param {object} store
 * @param {object} options `{ctx, config, depth, fullText, limit, journalCache}`
 * @returns {Promise<number>} 成功补上摘要有几篇
 */
export async function retryFailedSummaries(store, options = {}) {
  const ctx = options.ctx
  if (ctx === undefined || ctx === null || typeof ctx.llm?.stream !== 'function') return 0
  const state = await store.load()
  const items = Array.isArray(state.items) ? state.items : []
  const RETRYABLE = new Set(['', 'unparsable', 'truncated', 'llm-transient'])
  // 面板上点「重新总结」只想救这一篇，所以支持按 id 定点重试
  const onlyId = typeof options.itemId === 'string' ? options.itemId : ''
  // 定点重试时允许「重做已经成功的摘要」。
  //
  // 为什么需要：降级提取（salvaged）与截断（truncated）的条目**算成功**，
  // summaryError 是空的。但用户看到「降级提取」徽章、或者标签里一堆噪音时，
  // 想换深度/换模型再试一次 —— 按原判据（必须 summaryError 非空）根本选不中，
  // 按钮点了会回「没有可重试的摘要」。这里对点名的那一篇放宽：
  // 只有 summaryError 非空、或者已经是降级/截断的结果，才值得重做。
  // 全量自动重试（onlyId === ''）不受影响，仍然是「只救失败的」。
  const redoable = (item) =>
    (item.summaryError !== '' && RETRYABLE.has(String(item.summaryErrorCode ?? ''))) ||
    (item.summary !== null &&
      typeof item.summary === 'object' &&
      (item.summary.salvaged === true || item.summary.truncated === true))
  const candidates = items.filter((item) => {
    if (onlyId !== '' && item.id === onlyId) return redoable(item)
    if (onlyId !== '') return false
    return (
      item.summaryError !== '' &&
      (item.summary === null || typeof item.summary !== 'object') &&
      RETRYABLE.has(String(item.summaryErrorCode ?? ''))
    )
  })
  if (candidates.length === 0) return 0

  // 每轮最多重试这么多篇：一次扫描已经很贵了，不能因为历史欠账把扫描拖到几分钟
  const limit = Number.isFinite(Number(options.limit)) && Number(options.limit) > 0 ? Math.round(Number(options.limit)) : 5
  const batch = candidates.slice(0, limit)
  const topicById = new Map((Array.isArray(state.topics) ? state.topics : []).map((t) => [t.id, t]))
  const depth = normalizeSummaryDepth(options.depth ?? state.settings.scan.summaryDepth)
  const fullText = options.fullText !== false

  // 以 summarizeOne 的返回值判断成败，而不是「item.summary 是否非空」。
  //
  // 为什么要改：重做一条**已经成功**的摘要（降级提取 / 被截断）时，item.summary
  // 本来就有旧值。如果这次重做失败，summarizePaper 抛错、item.summary 保持旧对象，
  // 旧代码靠 `item.summary !== null` 判定就把这次**失败**当成成功：
  // 旧摘要被原样写回、`summaryError` 还被清空 —— 用户点「重新总结」看到的是
  // 「已重新生成摘要」，其实一个字都没变（真机实测踩到：空壳重做后仍是空壳）。
  const outcomes = await mapLimit(batch, SUMMARY_CONCURRENCY, async (item) => ({
    item,
    error: await summarizeOne(ctx, options.config ?? {}, item, topicById.get(item.topicId) ?? {}, depth, { fullText }),
  }))

  // 只把「这次真的成功了」的写回去；又失败的保留新的错误信息（可能是不同的原因）
  const succeeded = new Map()
  for (const outcome of outcomes) {
    if (outcome.error === null) succeeded.set(outcome.item.id, outcome.item)
  }
  if (succeeded.size === 0) {
    // 一篇都没救回来时也把新的错误码写回，否则下次还会按旧原因重试
    await store.mutate((draft) => {
      for (const item of batch) {
        const target = draft.items.find((entry) => entry.id === item.id)
        if (target === undefined) continue
        target.summaryError = item.summaryError
        if (typeof item.summaryErrorCode === 'string' && item.summaryErrorCode !== '') target.summaryErrorCode = item.summaryErrorCode
      }
    })
    return 0
  }

  await store.mutate((draft) => {
    for (const item of draft.items) {
      const fresh = succeeded.get(item.id)
      if (fresh === undefined) {
        const attempted = batch.find((entry) => entry.id === item.id)
        if (attempted !== undefined) {
          item.summaryError = attempted.summaryError
          if (typeof attempted.summaryErrorCode === 'string' && attempted.summaryErrorCode !== '') {
            item.summaryErrorCode = attempted.summaryErrorCode
          }
        }
        continue
      }
      item.summary = fresh.summary
      item.summaryError = ''
      delete item.summaryErrorCode
    }
  })
  return succeeded.size
}

/**
 * 组织一封摘要邮件正文。
 */
export function buildDigest(items, topics) {
  const byTopic = new Map()
  for (const item of items) {
    const key = item.topicId || 'unknown'
    if (!byTopic.has(key)) byTopic.set(key, [])
    byTopic.get(key).push(item)
  }
  const topicNames = new Map(topics.map((t) => [t.id, topicLabel(t)]))
  const lines = []
  lines.push(`本次共发现 ${items.length} 篇新论文。`)
  lines.push('')

  for (const [topicId, group] of byTopic) {
    lines.push(`■ ${topicNames.get(topicId) ?? topicId}（${group.length} 篇）`)
    lines.push('')
    for (const item of group) {
      lines.push(`· ${item.title}`)
      const meta = [item.venue, item.source, item.publishedAt ? item.publishedAt.slice(0, 10) : '']
        .filter(Boolean)
        .join(' · ')
      if (meta !== '') lines.push(`  ${meta}`)
      if (item.authors.length > 0) lines.push(`  作者：${item.authors.slice(0, 6).join(', ')}`)
      if (item.matchedIn) lines.push(`  命中：${item.matchedIn}`)
      lines.push(`  链接：${item.url}`)
      const s = item.summary
      if (s !== null && typeof s === 'object') {
        if (s.tldr) lines.push(`  一句话：${s.tldr}`)
        if (s.problem) lines.push(`  问题：${s.problem}`)
        if (s.method) lines.push(`  方法：${s.method}`)
        if (s.findings) lines.push(`  内容与结论：${s.findings}`)
        if (s.innovation) lines.push(`  创新点：${s.innovation}`)
        if (s.limitations) lines.push(`  局限：${s.limitations}`)
        if (s.relevance) lines.push(`  相关性：${s.relevance}`)
        if (Array.isArray(s.tags) && s.tags.length > 0) lines.push(`  标签：${s.tags.join('、')}`)
      } else if (item.summaryError) {
        lines.push(`  （摘要生成失败：${item.summaryError}）`)
        if (item.abstract) lines.push(`  原始摘要：${item.abstract.slice(0, 800)}`)
      } else if (item.abstract) {
        lines.push(`  摘要：${item.abstract.slice(0, 800)}`)
      }
      lines.push('')
    }
  }
  lines.push('—— 由 DSH 研究前沿雷达自动生成')
  return lines.join('\n')
}

/**
 * 执行一次扫描。
 * @param {object} ctx Harness host context
 * @param {object} config 插件配置
 * @param {object} store createStore 返回的 store
 * @param {{ topicIds?: string[], reason?: string }} options
 */
export async function runScan(ctx, config, store, options = {}) {
  const startedAt = nowIso()
  const state = await store.load()
  const settings = state.settings
  const requested = Array.isArray(options.topicIds) ? options.topicIds : null

  const targets = state.topics
    .filter((t) => t.enabled)
    .filter((t) => requested === null || requested.includes(t.id))
    .slice(0, MAX_TOPICS)

  const result = {
    startedAt,
    finishedAt: null,
    reason: options.reason ?? 'manual',
    scannedTopics: [],
    newItems: [],
    errors: [],
    mail: null,
    /** 本次实际使用的抓取窗口（天），下面会按上次扫描时间算出来。 */
    lookbackDays: null,
    /** 本次摘要用的解析深度（brief / standard / deep）。 */
    summaryDepth: null,
    /** 本次抢救回来几篇历史「摘要失败」的论文。 */
    retriedSummaries: 0,
    /** 本次补到多少篇的「同年同领域被引百分位」（= 分区 Q1–Q4 的数据来源）。 */
    percentilesFilled: 0,
    /** 这次是不是「历史回溯」（往前扫多年老论文），而不是日常增量扫描。 */
    history: options.history === true,
  }

  if (targets.length === 0) {
    result.finishedAt = nowIso()
    result.errors.push({ source: 'topics', message: '没有启用的研究方向，请先在面板里添加' })
    return result
  }

  /**
   * 本次扫描实际使用的时间窗口。上一次扫描之后只过了几小时的话，没必要再扫
   * 30 天 —— 那些论文全在 `seen` 里，重扫只是白烧配额。规则见
   * `effectiveLookbackDays()`。`options.lookbackDays` 可强制指定（测试用）。
   *
   * **按方向各算一份**：`lastScanAt` 记在方向上，所以刚新建的方向没有历史，
   * 首次扫描必须用完整的配置窗口（否则「刚加的方向只能看到最近 2 天」）。
   * `result.lookbackDays` 取所有方向里的最大值，只用于对外报告。
   */
  const configuredLookback = settings.scan.lookbackDays
  const forcedLookback =
    Number.isFinite(Number(options.lookbackDays)) && Number(options.lookbackDays) > 0
      ? Math.round(Number(options.lookbackDays))
      : null
  const lookbackFor = (topic) =>
    forcedLookback ?? effectiveLookbackDays(topic.lastScanAt, configuredLookback)

  /** 本次每个方向抓多少条。历史回溯时临时调大，日常扫描用设置里的值。 */
  const perTopicMax =
    Number.isFinite(Number(options.maxPerTopic)) && Number(options.maxPerTopic) > 0
      ? Math.round(Number(options.maxPerTopic))
      : settings.scan.maxPerTopic

  /**
   * 历史回溯模式：`options.years` 给了年份数组时，逐个年份往回捞老论文。
   *
   * 为什么需要：日常扫描只覆盖「最近 N 天」，而一个研究方向的全量文献可能有
   * 几百上千篇、横跨几十年。实测主题 metal rubber 全库 872 篇，30 天窗口只覆盖
   * 6 篇（0.7%）—— 用户看到的就是「搜到的论文有明显遗漏」。
   *
   * 只有 OpenAlex 支持按年精确取（它有 publication_year 过滤），所以逐年循环
   * 只对它做；其它源按「覆盖到最老那一年」的宽窗口一次取，靠 `seen` 去重。
   */
  const historyYears = Array.isArray(options.years)
    ? options.years.filter((y) => Number.isInteger(y) && y > 1800)
    : null
  const isHistory = historyYears !== null && historyYears.length > 0
  const historySpanDays = isHistory
    ? Math.min(
        3650,
        Math.ceil((Date.now() - new Date(`${Math.min(...historyYears)}-01-01T00:00:00Z`).getTime()) / DAY_MS) + 1,
      )
    : 0

  /**
   * 本次扫描抓到的全部候选（尚未去重）。同一篇论文可能被多个源、多个方向各抓
   * 一次，先都收进来，再按 score 从高到低挑代表 —— 这样留下的是信息最全的那条
   * （OpenAlex 带引用数和开放获取标记，通常比 Crossref 那条更好）。
   * @type {{ item: object, keys: string[] }[]}
   */
  const candidates = []
  const scannedTopicIds = []
  const usedLookbacks = []
  for (const topic of targets) {
    const topicLookback = lookbackFor(topic)
    usedLookbacks.push(topicLookback)
    result.scannedTopics.push({ id: topic.id, name: topicLabel(topic), lookbackDays: topicLookback })
    scannedTopicIds.push(topic.id)

    /** 收一批抓回来的原始条目。多个年份 / 多个源共用这段去重逻辑。 */
    const absorb = (raw) => {
      if (raw === null || typeof raw.id !== 'string' || raw.id === '') return
      // 跨源去重（缺陷 #1）：同一篇论文在不同库里 id 不同，必须按 DOI /
      // arXiv 编号 / 规范化标题+年份 判重，否则面板和邮件里会重复出现。
      const keys = dedupeKeys(raw)
      if (keys.length === 0) return
      if (keys.some((key) => Object.prototype.hasOwnProperty.call(state.seen, key))) return
      candidates.push({
        keys,
        item: {
          ...raw,
          topicId: topic.id,
          topicName: topicLabel(topic),
          discoveredAt: nowIso(),
          read: false,
          summary: null,
          summaryError: '',
        },
      })
    }

    for (const source of topic.sources) {
      if (!isHistory) {
        const { items, errors } = await collectFromSource({
          source,
          topic,
          max: perTopicMax,
          rss: settings.rss,
          api: settings.api,
          lookbackDays: topicLookback,
          // 大窗口按年份摊开配额，否则 max 条全被最近几天占满，用户选了「3 年」
          // 看到的还是上周的论文。判断依据是实际窗口而不是「是不是回溯」——
          // 新方向首次扫描用的是完整配置窗口（可能 3 年），同样需要摊开。
          spread: shouldSpread(topicLookback),
        })
        for (const error of errors) result.errors.push({ topic: topicLabel(topic), ...error })
        for (const raw of items) absorb(raw)
        continue
      }

      // 历史模式：OpenAlex 逐年精确取，其它源一次性取到最老那一年。
      const yearsForSource = source === 'openalex' ? historyYears : [null]
      for (const year of yearsForSource) {
        const { items, errors } = await collectFromSource({
          source,
          topic,
          max: perTopicMax,
          rss: settings.rss,
          api: settings.api,
          lookbackDays: source === 'openalex' ? 0 : historySpanDays,
          spread: true,
          year,
        })
        for (const error of errors) result.errors.push({ topic: topicLabel(topic), ...error })
        for (const raw of items) absorb(raw)
      }
    }
  }

  // 相关度从高到低排序 + 按规范化键去重，挑出真正要入库的新论文
  const fresh = selectFresh(candidates, state.seen)
  // 对外报告用最宽的那个窗口（各方向可能不同：新方向 30 天，老方向 3 天）
  result.lookbackDays = usedLookbacks.length > 0 ? Math.max(...usedLookbacks) : null

  /**
   * 质量评估：期刊影响因子 / h 指数 / 被引 / 开放获取一起算成 0–100 分与档位。
   * 关键词命中分（`score`）只能说明「像不像」，说明不了「值不值得读」——
   * 一篇灌水期刊的论文标题塞满关键词就能排到顶刊前面，所以必须补外部信号。
   *
   * `options.journalCache` 是 ISSN → 指标 的磁盘缓存（index.js 里创建）。
   * 新论文的期刊不在缓存里，所以要在这里再 ensure 一次 —— 索引里只有
   * 已经入库的老论文，靠它预热不到本次新抓到的期刊。
   */
  let journals = options.journals ?? null
  let thresholds = null
  // 有些源（RSS / PubMed / arXiv）不给 ISSN，这些论文查不到影响因子就只能半瞎打分。
  // 先用 DOI 反查补上 —— 反正质量评估前本来就要请求 OpenAlex，这里顺带解决。
  try {
    await ensureIssns(fresh, { api: settings.api, issnResolver: options.issnResolver })
  } catch {
    /* 补不到 ISSN 只是少一个信号，不阻断扫描 */
  }
  if (options.journalCache !== undefined && options.journalCache !== null) {
    try {
      await options.journalCache.ensure(
        fresh.map((item) => item.issn),
        settings.api,
      )
      journals = options.journalCache.asMap()
      // 期刊分区要跟同子学科比，先拿到这些子学科的四分位阈值再打分
      const subfieldIds = new Set()
      for (const item of fresh) {
        const metrics = journals instanceof Map ? journals.get(String(item.issn ?? '')) : journals?.[String(item.issn ?? '')]
        const subfieldId = metrics !== null && typeof metrics === 'object' ? String(metrics.subfieldId ?? '') : ''
        if (subfieldId !== '') subfieldIds.add(subfieldId)
      }
      if (subfieldIds.size > 0) {
        await options.journalCache.ensureThresholds([...subfieldIds], settings.api)
        thresholds = options.journalCache.thresholds()
      }
    } catch {
      /* 指标或阈值拿不到就退化成只看被引，不阻断扫描 */
    }
  }
  for (const item of fresh) {
    item.quality = paperQuality(item, { journals, thresholds })
  }
  result.qualityTiers = { high: 0, medium: 0, low: 0, unknown: 0 }
  for (const item of fresh) {
    const tier = item.quality?.tier
    if (tier !== undefined && result.qualityTiers[tier] !== undefined) result.qualityTiers[tier] += 1
  }

  // 逐篇生成结构化摘要（限流并发；失败不阻断其它论文，单篇最多重试一次）
  // 解析深度决定字段数、摘要截断长度和输出上限，直接关系到每次扫描烧多少 token
  // options.summaryDepth 可临时覆盖设置（Agent 一次性精读某批论文时用）
  const depth = normalizeSummaryDepth(options.summaryDepth ?? settings.scan.summaryDepth)
  result.summaryDepth = depth
  // 抓全文再总结：默认开（比只看摘要准得多），可在设置里关掉换速度。
  // options.fullText 显式传入时优先（测试与「只想快点看摘要」时用）。
  const useFullText = options.fullText === undefined ? settings.scan.fullText !== false : options.fullText !== false
  if (settings.scan.summarize && fresh.length > 0) {
    const topicById = new Map(targets.map((t) => [t.id, t]))
    const failures = await mapLimit(fresh, SUMMARY_CONCURRENCY, (item) =>
      summarizeOne(ctx, config, item, topicById.get(item.topicId) ?? {}, depth, { fullText: useFullText }),
    )
    for (let index = 0; index < failures.length; index += 1) {
      if (failures[index] === null) continue
      result.errors.push({ topic: fresh[index].topicName, source: 'summary', message: failures[index] })
    }
  }
  // 本次有多少篇真的读到了全文 —— 面板与邮件要显示，用户才知道质量提升从哪来
  result.fullTextCount = fresh.filter((item) => item.summary?.basis === 'fulltext').length

  await store.mutate((draft) => {
    for (const item of fresh) {
      draft.items.unshift(item)
      // 存全部规范化键（doi / arxiv / 标题+年份 / id），这样下次从另一个源
      // 抓到同一篇论文时，任意一个键命中就能判重。
      for (const key of dedupeKeys(item)) draft.seen[key] = item.discoveredAt
    }
    if (draft.items.length > MAX_ITEMS_KEPT) {
      draft.items = draft.items.slice(0, MAX_ITEMS_KEPT)
    }
    const scannedAt = nowIso()
    // 增量窗口按方向记：刚加的方向下次才收窄，不会因为别的方向扫过就被一起收窄
    for (const topic of draft.topics) {
      if (scannedTopicIds.includes(topic.id)) topic.lastScanAt = scannedAt
    }
    draft.settings.scan.lastScanAt = scannedAt
    draft.settings.scan.lastScanNew = fresh.length
  })

  result.newItems = fresh
  result.finishedAt = nowIso()

  // 顺手把库里老论文缺的质量分补上并落盘（幂等，没有缺的就直接返回 0）。
  // 放在扫描末尾而不是插件启动时：启动阶段写 state 会和面板的首屏读抢文件锁，
  // 测试里还会和临时目录清理撞车（EBUSY / ENOTEMPTY）。
  try {
    result.backfilled = await backfillQuality(store, {
      journals,
      api: settings.api,
      issnResolver: options.issnResolver,
      journalCache: options.journalCache,
    })
  } catch {
    result.backfilled = 0
  }

  // 补被引百分位（= 分区 Q1–Q4）。必须排在 backfillQuality 之后：那一步负责补
  // ISSN 并算出期刊信号，这一步再叠百分位重算分区；顺序反了会先用旧数据算一遍。
  try {
    result.percentilesFilled = await backfillPercentiles(store, {
      journals,
      api: settings.api,
      percentileResolver: options.percentileResolver,
      refreshDays: options.percentileRefreshDays,
    })
  } catch {
    result.percentilesFilled = 0
  }

  // 重试历史「摘要失败」的论文。放在扫描末尾、backfill 之后：
  // 先把能正常处理的做完，再用剩余时间抢救旧的欠账。
  if (settings.scan.summarize && options.retryFailed !== false) {
    try {
      result.retriedSummaries = await retryFailedSummaries(store, {
        ctx,
        config,
        depth,
        fullText: useFullText,
        limit: options.retryFailedLimit,
      })
    } catch {
      result.retriedSummaries = 0
    }
  }

  // 邮件推送
  if (settings.mail.enabled && fresh.length > 0) {
    try {
      const locale =
        options.locale === 'en' || options.locale === 'zh'
          ? options.locale
          : config !== null && typeof config === 'object' && config.locale === 'en'
            ? 'en'
            : 'zh'
      const text = buildDigest(fresh, state.topics)
      const html = digestToHtml(fresh, state.topics, {
        panelUrl: resolvePanelUrl(ctx),
        locale,
      })
      const info = await sendMail(settings.mail, {
        to: String(settings.mail.to ?? '')
          .split(/[,;\s]+/)
          .filter(Boolean),
        subject:
          locale === 'en'
            ? `[Research Radar] ${fresh.length} new papers · ${new Date().toISOString().slice(0, 10)}`
            : `[研究前沿雷达] ${fresh.length} 篇新论文 · ${new Date().toLocaleDateString('zh-CN')}`,
        text,
        html,
      })
      result.mail = { ok: true, recipients: info.recipients }
      await store.mutate((draft) => {
        draft.settings.mail.lastSentAt = nowIso()
      })
    } catch (error) {
      result.mail = { ok: false, message: String(error?.message ?? error) }
      result.errors.push({ source: 'mail', message: result.mail.message })
    }
  } else if (settings.mail.enabled) {
    result.mail = { ok: true, skipped: '本次没有新论文' }
  }

  return result
}
