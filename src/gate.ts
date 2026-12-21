/**
 * 请求闸门（request gate）—— 限制「同一账号上同时在飞的网页端请求」。
 *
 * 同一账号通常只允许一条生成请求进行中；并发调用可能收到服务端的 busy-generation 拒绝。
 * 这个闸门只协调当前插件实例中的调用，不能确认服务端何时释放生成状态，也不能协调其他进程或窗口。
 *
 * 默认串行排队，并按配置控制本机调用间隔。它用于减少插件内的意外重叠，不是服务端限制的绕过方式，
 * 也不保证请求一定成功或账号不会被限制。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Default local request pacing range: 2–4 seconds (minimum / maximum).
 * This spaces calls after completion; it does not define or guarantee provider-side limits.
 */
export const DEFAULT_MIN_REQUEST_INTERVAL_MS = 2_000
export const DEFAULT_MAX_REQUEST_INTERVAL_MS = 4_000

/**
 * Local workload pacing: pause after this many consecutive requests. 0 = disabled.
 * The inter-call interval alone does not cap sustained request volume; this setting adds a local pause.
 */
export const DEFAULT_LONG_RUN_THRESHOLD = 15
/**
 * 许可看门狗阈值（R3）：宿主丢弃 generator（不再驱动也不 return）时，许可的 release 永远不会被调，
 * tail 永久卡死 —— 串行模式下此后所有请求排队不响应，只能重启 DSH。
 * 持有超过这个时长仍未释放的许可，会在下一次 acquire 时被强制收回并告警。
 * 15 分钟 >> 合法的长 turn（批量上传 90 张图约 7 分钟 + 生成几分钟），不会误杀。
 */
export const DEFAULT_LEASE_WATCHDOG_MS = 15 * 60_000
/** 长休时长区间（1~3 分钟）。 */
export const DEFAULT_LONG_RUN_BREAK_MS: CleanupRange = { min: 60_000, max: 180_000 }
/** 长休区间的合法范围（30 秒 ~ 10 分钟）。 */
export const LONG_RUN_BREAK_BOUNDS_MS: CleanupRange = { min: 30_000, max: 600_000 }
/** 长休阈值的合法范围（0 = 关闭，上限 100 次）。 */
export const LONG_RUN_THRESHOLD_BOUNDS = { min: 0, max: 100 }

/**
 * 每次请求发送的 prompt **字符上限**。
 *
 * 为什么它是防风的头号阀门（2026-09-13 实测）：网页 API 无状态，**每一轮都要把整段转写重发**，
 * 所以转写越长、单次请求越贵。同一个会话里单次输入估算从 9.7k token 涨到 **293k**，
 * 180 次请求累计约 **2900 万 token**（这是我们自己的估算值，不是服务端账单，
 * 但"每次都在重发历史"是代码事实）。四个账号在两天内陆续被限制，体量是主要嫌疑。
 *
 * 边界取值理由：
 * - 上限就取**原来的默认值 150 万**：再大就有撑爆 1M 上下文的风险
 *   （纯中文 150 万字符 ≈ 100 万 token）。
 * - 下限取**更早的默认值 12 万**：那是长期在用的值，说明这个量级还能干活（工具目录占约 5.6 万）。
 */
export const MAX_PROMPT_CHARS_BOUNDS = { min: 120_000, max: 1_500_000 } as const

/**
 * **默认**上限 —— 0.1.76 起由 150 万降到 **40 万**。
 *
 * 它同时是一个**风控阀门**：网页端无状态，每一轮都要把整段转写重发，所以这个数字直接决定
 * 单次请求的体量。会话内实测单次输入从 9.7k token 一路涨到 293k，而 150 万字符（纯中文
 * ≈100 万 token）意味着默认就允许"一次顶满 1M 上下文" —— 四个账号两天内陆续被限制，
 * 体量是主要嫌疑。40 万 ≈27 万 token，够跑长任务，又不会让默认配置本身贴着天花板。
 *
 * ⚠️ 可调范围不变（见上面的 BOUNDS）：确实需要更长的转写可以自己往上调，
 * 但要知道那是在拿账号的稳定换更长的记忆 —— 面板上那个旋钮的说明写了同一件事。
 */
export const DEFAULT_MAX_PROMPT_CHARS = 400_000

/** 规整 prompt 字符上限：非数 → 默认；越界 → 夹到边界。 */
export function clampMaxPromptChars(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MAX_PROMPT_CHARS
  return Math.max(MAX_PROMPT_CHARS_BOUNDS.min, Math.min(MAX_PROMPT_CHARS_BOUNDS.max, Math.round(value)))
}

/**
 * 一次请求最多带多少张图片（请求体里 `ref_file_ids` 的长度）。
 *
 * 为什么默认 24（2026-09-19 群友实测报告）：网页端对这一批引用的数量有上限 ——
 * 最后一次成功是 40 张、第一次失败是 52 张，真值落在 (40, 52]。越过之后
 * `biz_code 10 / too many ref file` 会让**该会话此后每一轮都失败**（图还留在历史里，
 * 每轮重发都超标），用户唯一出路是丢掉整个会话。24 给已知安全线留了 16 张余量。
 *
 * `0` ＝ 不限制 —— 留着这个取值只是给"确实需要"的人，但**别设**：那等于把 code 10 放回来。
 */
export const MAX_REF_IMAGES_BOUNDS = { min: 0, max: 100 } as const
export const DEFAULT_MAX_REF_IMAGES = 24

/** 规整图片数量上限：非数 → 默认；越界 → 夹到边界。 */
export function clampMaxRefImages(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MAX_REF_IMAGES
  return Math.max(MAX_REF_IMAGES_BOUNDS.min, Math.min(MAX_REF_IMAGES_BOUNDS.max, Math.round(value)))
}

/**
 * 对外声明的模型上下文窗口（token），即模型信息里的 `context.contextWindow`。
 *
 * 它决定的是**DSH 什么时候开始压缩/截断历史**，而不是插件发多少 —— 声明 1M，DSH 就认为
 * "还装得下"，于是一直不压，每轮都把整段转写重发。对只跑短任务的人来说，那部分体量是白烧的。
 *
 * ⚠️ 它和 `maxPromptChars` 是**两道独立阀门**，别混：
 *   - `maxPromptChars` 管"单次请求最多发多少字符"（插件自己切，见上）；
 *   - `contextWindow` 管"DSH 认为模型能装多少"（DSH 据此决定压不压历史）。
 * 两个都调小，单次体量才会真的降下来；只调一个，另一个仍会把请求撑大。
 *
 * 上限取 DeepSeek 标称的 1Mi（服务端自己的数字也都是 1024 的整数倍），也就是本插件
 * 一直以来的硬编码值；下限 32K —— 再小的话工具目录（约 5.6 万字符）就先装不下了。
 */
export const CONTEXT_WINDOW_BOUNDS = { min: 32_768, max: 1_048_576 } as const

/** 默认＝原来的硬编码值（1Mi）—— 不动这个开关的人行为完全不变。 */
export const DEFAULT_CONTEXT_WINDOW = 1_048_576

/**
 * 面板滑块的档位。
 *
 * **用档位而不是线性连续值**：32K→1M 是 32 倍跨度，线性拖动时前四分之三的行程都挤在低档位，
 * 手感很差；档位化之后每一格都是"翻倍"这个直觉，也正好落在 1024 的整数倍上。
 * 直接调接口传任意值仍被接受（只做边界夹取，不强制吸附）—— 档位只约束面板。
 */
export const CONTEXT_WINDOW_OPTIONS = [32_768, 65_536, 131_072, 262_144, 524_288, 1_048_576] as const

/** 规整上下文窗口：非数 → 默认；越界 → 夹到边界。 */
export function clampContextWindow(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CONTEXT_WINDOW
  return Math.max(CONTEXT_WINDOW_BOUNDS.min, Math.min(CONTEXT_WINDOW_BOUNDS.max, Math.round(value)))
}

/**
 * 自动切换账号的间隔（分钟）—— **0 表示关闭**。
 *
 * 用途：按用户设置的时间间隔轮换账号，默认关闭。
 *
 * 服务端限流、禁言、封禁或设备限制不触发换号；当前账号存在明确限制时，定时轮换也暂停。
 * 账号切换不能用于绕过服务限制或在另一个账号上继续请求。
 *
 * 代价（界面上要讲清楚）：正常定时换号会让投喂链断掉 —— `decideFeed` 有 `account-changed` 一档 ⇒
 * 必然 `restart` ⇒ 全量重发 + 新会话 + 历史图重新上传。间隔越短，这个代价出现得越频繁。
 */
export const AUTO_SWITCH_BOUNDS = { min: 0, max: 120 } as const

/** 默认关闭 —— 不动这个开关的人行为完全不变。 */
export const DEFAULT_AUTO_SWITCH_MINUTES = 0

/** 规整自动切换间隔：非数 → 默认；越界 → 夹到边界。 */
export function clampAutoSwitchMinutes(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_AUTO_SWITCH_MINUTES
  return Math.max(AUTO_SWITCH_BOUNDS.min, Math.min(AUTO_SWITCH_BOUNDS.max, Math.round(value)))
}

/** 距上次请求超过这么久就算"歇过了"，连续计数归零。 */
/**
 * 距上次请求超过这个时长 ⇒ 认为"人是歇过的"，连续计数归零。
 *
 * 🔴 2026-10-15 实测把它从 2 分钟提到 10 分钟：那晚的封号轨迹是
 * "十几发一波、隔 1~4 分钟再来一波"——**每波都把 2 分钟门槛洗掉**，
 * 于是连续 15 次的长休**一次都没触发**（22:31→22:53 共 49 次请求无长休，
 * 随后会话被吊销）。真正的"人歇过"至少是十几分钟，不是两分钟。
 */
const LONG_RUN_IDLE_RESET_MS = 600_000

/**
 * 滚动窗口限速：`rateWindowMs` 内最多 `rateMaxInWindow` 次请求，超了强制长休。
 *
 * 为什么必须有：`consecutive`（连续计数）是**可被小间隙洗掉**的软计数 ——
 * 只要每十几发就停一两分钟，它永远到不了阈值。滚动窗口不认这种花样：
 * 它只看"这段时间里一共发了多少次"。
 */
const DEFAULT_RATE_WINDOW_MS = 1_800_000
const DEFAULT_RATE_MAX_IN_WINDOW = 20

/** 间隔可选的推荐档位（设置页的快捷按钮用）：[下限, 上限]。 */
export const INTERVAL_PRESETS = [
  [1_500, 2_500],
  [2_000, 4_000],
  [5_000, 9_000],
] as const
/** 设置页滑块的取值上限。 */
export const MAX_INTERVAL_MS = 30_000

// ── 会话清理的三个区间 ────────────────────────────────────────────────────
//
// 这些区间用于控制清理批次大小、等待时间与逐条删除间隔。
// 默认范围围绕原有值设置；设置成相同上下限时会使用固定值。
/** 一个可随机取值的区间（闭区间，单位由字段决定）。 */
export interface CleanupRange {
  min: number
  max: number
}

/** 攒够几个：默认 6~10（均值 8，等于旧默认）。 */
export const DEFAULT_CLEANUP_BATCH: CleanupRange = { min: 6, max: 10 }
/** 从第一个会话入队起最多等多久：默认 60~120 秒（均值 90s，等于旧默认）。 */
export const DEFAULT_CLEANUP_DELAY_MS: CleanupRange = { min: 60_000, max: 120_000 }
/** 两次删除之间的间隔：默认 0.8~2.5 秒。
 *  新增项 —— 批量删除不被服务端接受时会退化成"逐个删"，原来那串请求中间**没有间隔**。 */
export const DEFAULT_CLEANUP_GAP_MS: CleanupRange = { min: 800, max: 2_500 }

/** 各区间允许被设置到的范围（设置页滑块也按这个画）。 */
export const CLEANUP_BATCH_BOUNDS = { min: 1, max: 50 }
export const CLEANUP_DELAY_BOUNDS_MS = { min: 5_000, max: 600_000 }
export const CLEANUP_GAP_BOUNDS_MS = { min: 0, max: 60_000 }

/**
 * 把任意输入规整成一个合法区间：非数忽略、按 bounds 夹住、**上下限颠倒时自动交换**。
 * 返回 undefined 表示"这个字段不合法、当没给"（调用方回落到默认）。
 */
export function normalizeCleanupRange(
  value: unknown,
  bounds: { min: number; max: number },
): CleanupRange | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as { min?: unknown; max?: unknown }
  const lo = Number(raw.min)
  const hi = Number(raw.max)
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return undefined
  const clamp = (n: number) => Math.min(bounds.max, Math.max(bounds.min, Math.floor(n)))
  // 用户把两个滑块拖反了不该报错，也不该让"下限 > 上限"这种状态活下去
  return { min: clamp(Math.min(lo, hi)), max: clamp(Math.max(lo, hi)) }
}

export interface GateSettings {
  allowConcurrent: boolean
  /** 长任务保护：连续多少次请求后强制长休（0 = 关闭）。 */
  longRunThreshold: number
  /** 长休时长区间（毫秒）；未设置时用内置默认。 */
  longRunBreakMs?: CleanupRange
  /** 滚动窗口长度（毫秒，默认 1800000 = 30 分钟）—— 窗口内最多 rateMaxInWindow 次。 */
  rateWindowMs?: number
  /** 滚动窗口内允许的最大请求数（0 = 关闭；默认 20）。 */
  rateMaxInWindow?: number
  /** 间隔下限（毫秒）。与上限相等时退化为固定间隔。 */
  minRequestIntervalMs: number
  /** 间隔上限（毫秒）。实际等待在 [下限, 上限] 之间**随机**取值。 */
  maxRequestIntervalMs: number
  /**
   * 临时会话清理策略。它不参与节流逻辑，只是**搭同一份设置文件与同一个设置页**存储，
   * 实际执行在 webapi.ts 的 createSessionCleaner（类型放宽为字面量，避免循环依赖）。
   */
  sessionCleanup?: 'immediate' | 'deferred' | 'keep'
  /** deferred：攒够几个（个）。实际阈值**每轮清理重新随机抽**。 */
  cleanupBatch?: CleanupRange
  /** deferred：从第一个会话入队起最多等多久（毫秒）。每轮重新随机抽。 */
  cleanupDelayMs?: CleanupRange
  /** 两次删除之间的间隔（毫秒）。每次删除前重新随机抽。 */
  cleanupGapMs?: CleanupRange
  /**
   * 每次请求发送的 prompt 字符上限。**不参与节流逻辑** —— 和 sessionCleanup 一样，
   * 只是搭同一份设置文件（gate.json）与同一个设置页存储，真正的执行方是 adapter。
   */
  maxPromptChars?: number
  /** 一次请求最多带多少张图片（`ref_file_ids` 的长度；0 = 不限制）。见 MAX_REF_IMAGES_BOUNDS。 */
  maxRefImages?: number
  /**
   * 对外声明的模型上下文窗口（token）。同 maxPromptChars / maxRefImages：**不参与节流逻辑**，
   * 只是搭同一份设置文件与同一个设置页，真正的执行方是 adapter 的模型信息解析。
   */
  contextWindow?: number
  /**
   * 自动切换账号的间隔（分钟，0 = 关闭）。同 contextWindow：**不参与节流逻辑**，
   * 只是搭同一份设置文件与同一个设置页，真正的执行方是宿主的切号钩子（见 AUTO_SWITCH_BOUNDS）。
   */
  autoSwitchMinutes?: number
  /**
   * 是否允许模型在一轮里批量发多个工具调用。`true`（**缺省**）= 用「一次一个」版协议指令；
   * 只有显式 `false` 才是批量。
   *
   * 同 contextWindow：**不参与节流逻辑**，只是搭同一份设置文件与同一个设置页，
   * 真正的执行方是 `protocol.ts` 的指令选择（见 `toolProtocolInstructions`）。
   */
  serialToolCalls?: boolean
  /**
   * 到期前自动重登（0.6.14）。**默认关闭**。
   *
   * 打开后：后台每 10 分钟检查一次，凭证已失效或捕获超过 100 分钟（实测寿命 ≈2 小时）就
   * 自动跑一次"无头真实浏览器登录"把凭证换新 —— 用户不必每 2 小时手动点一次重登。
   * 代价：约每 2 小时静默启动一次浏览器（无窗口、一次性 profile、跑完即杀）+ 一次真实登录请求。
   * 不想被后台打扰就保持关闭，用面板的「一键重登」手动刷。
   *
   * 同 sessionCleanup：**不参与节流逻辑**，只是搭同一份设置文件与同一个设置页存储；
   * 真正的执行方是 `index.ts` 里的定时检查（`autoReloginOne`）。
   */
  autoRelogin?: boolean
  /**
   * 重开链时是否换一个**全新的网页端会话**。**默认关闭**（0.6.22）。
   *
   * 关闭（默认）：一个窗口始终一个网页端会话，重开链只是在原会话里发一条根消息。
   * 打开：恢复 0.6.10 的行为 —— 每次重开链都新建会话、旧会话交回清理（网页端会多出会话）。
   *
   * 为什么默认关：DSH 每轮都会刷新替换式的运行时注入，导致链几乎每个 turn 都要重开；
   * 实测"一个窗口聊两句 → 网页端三个会话"。详见 `context-feed.ts` 的
   * `currentFreshSessionOnRestart` 注释（那里有完整实测时间线）。
   *
   * 同 sessionCleanup：**不参与节流逻辑**，只是搭同一份设置文件与同一个设置页存储；
   * 真正的执行方是 `context-feed.ts` 的 `needsFreshSession`。
   */
  freshSessionOnRestart?: boolean
}

/** 节流设置文件：`${DSH_HOME || ~/.dsh}/web-login/gate.json`（插件自治，与凭证同目录）。 */
export function gateSettingsPath(): string {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'web-login', 'gate.json')
}

/**
 * 读设置页保存过的值。文件不存在/损坏都返回 undefined（回落到 cordis config）。
 * 优先级：**设置页（文件）> cordis config > 内置默认** —— 设置页是用户的显式操作，
 * 不该被配置文件里的旧值盖掉。
 */
export function readGateSettings(): Partial<GateSettings> | undefined {
  try {
    const file = gateSettingsPath()
    if (!existsSync(file)) return undefined
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const out: Partial<GateSettings> = {}
    if (typeof parsed?.allowConcurrent === 'boolean') out.allowConcurrent = parsed.allowConcurrent
    if (Number.isFinite(parsed?.minRequestIntervalMs)) {
      out.minRequestIntervalMs = clampInterval(Number(parsed.minRequestIntervalMs))
    }
    if (Number.isFinite(parsed?.maxRequestIntervalMs)) {
      out.maxRequestIntervalMs = clampInterval(Number(parsed.maxRequestIntervalMs))
    }
    // 老配置（0.1.20 只存了 min）= 固定间隔语义：上限跟随下限
    if (out.minRequestIntervalMs !== undefined && out.maxRequestIntervalMs === undefined) {
      out.maxRequestIntervalMs = out.minRequestIntervalMs
    }
    const cleanup = parsed?.sessionCleanup
    if (cleanup === 'immediate' || cleanup === 'deferred' || cleanup === 'keep') {
      out.sessionCleanup = cleanup
    }
    const batch = normalizeCleanupRange(parsed?.cleanupBatch, CLEANUP_BATCH_BOUNDS)
    if (batch) out.cleanupBatch = batch
    const delay = normalizeCleanupRange(parsed?.cleanupDelayMs, CLEANUP_DELAY_BOUNDS_MS)
    if (delay) out.cleanupDelayMs = delay
    const gap = normalizeCleanupRange(parsed?.cleanupGapMs, CLEANUP_GAP_BOUNDS_MS)
    if (gap) out.cleanupGapMs = gap
    if (Number.isFinite(parsed?.rateWindowMs)) {
      out.rateWindowMs = Math.max(60_000, Math.min(6 * 3_600_000, Math.round(Number(parsed.rateWindowMs))))
    }
    if (Number.isFinite(parsed?.rateMaxInWindow)) {
      out.rateMaxInWindow = Math.max(0, Math.min(200, Math.round(Number(parsed.rateMaxInWindow))))
    }
    if (Number.isFinite(parsed?.longRunThreshold)) {
      const n = Math.round(Number(parsed.longRunThreshold))
      out.longRunThreshold = Math.max(
        LONG_RUN_THRESHOLD_BOUNDS.min,
        Math.min(LONG_RUN_THRESHOLD_BOUNDS.max, n),
      )
    }
    const lrb = normalizeCleanupRange(parsed?.longRunBreakMs, LONG_RUN_BREAK_BOUNDS_MS)
    if (lrb) out.longRunBreakMs = lrb
    if (Number.isFinite(parsed?.maxPromptChars)) {
      out.maxPromptChars = clampMaxPromptChars(Number(parsed.maxPromptChars))
    }
    if (Number.isFinite(parsed?.maxRefImages)) {
      out.maxRefImages = clampMaxRefImages(Number(parsed.maxRefImages))
    }
    if (Number.isFinite(parsed?.contextWindow)) {
      out.contextWindow = clampContextWindow(Number(parsed.contextWindow))
    }
    if (Number.isFinite(parsed?.autoSwitchMinutes)) {
      out.autoSwitchMinutes = clampAutoSwitchMinutes(Number(parsed.autoSwitchMinutes))
    }
    // boolean 走 typeof，别套 Number.isFinite 那套（`Number(true)` 是 1，会被当成合法数字收下）
    if (typeof parsed?.serialToolCalls === 'boolean') out.serialToolCalls = parsed.serialToolCalls
    // 自动重登（0.6.14）：与 sessionCleanup 同一种"搭同一份设置文件存储"的字段，
    // 不参与节流逻辑，执行方是 index.ts 里的定时检查。**缺省 false**（要用户明确打开）。
    if (typeof parsed?.autoRelogin === 'boolean') out.autoRelogin = parsed.autoRelogin
    // 重开链换会话（0.6.22）：缺省 **false**（不换）—— 见 GateSettings 里的说明。
    if (typeof parsed?.freshSessionOnRestart === 'boolean') {
      out.freshSessionOnRestart = parsed.freshSessionOnRestart
    }
    return Object.keys(out).length > 0 ? out : undefined
  } catch {
    return undefined
  }
}

export function writeGateSettings(settings: GateSettings): void {
  const file = gateSettingsPath()
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, JSON.stringify(settings, null, 2) + '\n', 'utf8')
}

/** 把任意输入规整成合法间隔：非数 → 默认，负 → 0，超上限 → 上限。 */
export function clampInterval(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MIN_REQUEST_INTERVAL_MS
  return Math.min(MAX_INTERVAL_MS, Math.max(0, Math.floor(value)))
}

export interface RequestGateOptions {
  /** 允许同一账号并发（默认 false）。开启会恢复「标题与主回答同时发」的高风险行为。 */
  allowConcurrent?: boolean
  /** 两次调用之间的最小间隔（毫秒）。0 = 不限。 */
  minIntervalMs?: number
  /** 间隔上限（毫秒）。缺省且未给 minIntervalMs 时用默认上限；给了 minIntervalMs 则取同值（保持「固定间隔」老语义）。 */
  maxIntervalMs?: number
  /** 滚动窗口长度（毫秒，默认 1800000 = 30 分钟）。 */
  rateWindowMs?: number
  /** 滚动窗口内允许的最大请求数（0 = 关闭；默认 20）。 */
  rateMaxInWindow?: number
  /** 长任务保护：连续多少次请求后强制长休一次（0 = 关闭）。缺省 DEFAULT_LONG_RUN_THRESHOLD。 */
  longRunThreshold?: number
  /** 长休时长区间（毫秒）。缺省 DEFAULT_LONG_RUN_BREAK_MS。 */
  longRunBreakMs?: CleanupRange
  /** 随机源（单测注入用）。 */
  random?: () => number
  /**
   * 许可看门狗阈值（毫秒，R3）。缺省 DEFAULT_LEASE_WATCHDOG_MS。
   * 单测注入小值即可确定性触发强制回收。
   */
  leaseWatchdogMs?: number
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void; debug?: (msg: string) => void }
  /** prompt 字符上限（本模块不执行，只是存下来以便落盘与回显）。 */
  maxPromptChars?: number
  /** 一次请求最多带多少张图片（同上，本模块不执行，只是存下来以便落盘与回显）。 */
  maxRefImages?: number
  /** 对外声明的模型上下文窗口（同上，本模块不执行，只是存下来以便落盘与回显）。 */
  contextWindow?: number
  /** 自动切换账号的间隔（分钟，0 = 关闭；同上，本模块不执行，只是存下来以便落盘与回显）。 */
  autoSwitchMinutes?: number
  /** 关掉批量工具调用＝用「一次一个」版协议指令（同上，本模块不执行，只是存下来以便落盘与回显）。 */
  serialToolCalls?: boolean
  /** 到期前自动重登（同上，本模块不执行，只是存下来以便落盘与回显；执行方见 GateSettings 的说明）。 */
  autoRelogin?: boolean
  /** 重开链是否换新会话（同上，本模块不执行；执行方见 GateSettings 的说明）。缺省 false。 */
  freshSessionOnRestart?: boolean
  /**
   * 会话清理策略（本模块不执行，同样只是存下来以便落盘与回显）。
   *
   * ⚠️ 必须**传进来**（2026-09-14 修）：设置页保存时写的是 `settings()` 的返回值，
   * 而这些字段若没初始化就永远是 `undefined` → 保存时被静默丢掉。
   * 后果是实测过的：用户只是调了下请求间隔，清理设置就被从 gate.json 里抹掉，
   * 重启后悄悄回到内置默认 —— 正是「拖了滑块却像没生效」那一类问题。
   */
  sessionCleanup?: GateSettings['sessionCleanup']
  cleanupBatch?: CleanupRange
  cleanupDelayMs?: CleanupRange
  cleanupGapMs?: CleanupRange
  /** 便于单测注入。 */
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export interface RequestGate {
  /** 取得放行许可；返回的函数必须调用一次（幂等）以释放并让出队首。 */
  /** signal 可在排队/等间隔期间取消（F11）；取消时抛 AbortError 且闸门不会锁死。 */
  acquire(label?: string, signal?: AbortSignal): Promise<() => void>
  /** 当前状态（诊断/测试用）。 */
  stats(): { running: number; waiting: number; lastFinishedAt: number }
  /** 读取当前生效的节流设置。 */
  settings(): GateSettings
  /** 运行时改设置（设置页保存后调用）；返回改完后的值。 */
  configure(next: Partial<GateSettings>): GateSettings
}

export function createRequestGate(options: RequestGateOptions = {}): RequestGate {
  // 可运行时修改（设置页保存后立即生效，不必重启）
  let allowConcurrent = options.allowConcurrent === true
  let longRunThreshold = options.longRunThreshold ?? DEFAULT_LONG_RUN_THRESHOLD
  let longRunBreakMs: CleanupRange | undefined = options.longRunBreakMs
  /** 连续请求计数（长休后、或歇够了之后归零）。 */
  let consecutive = 0
  /**
   * 滚动窗口内的请求时刻（毫秒），用来算"这段时间一共发了多少次"。
   * 只保留窗口内的（每次 acquire 时剪枝），长度上限也就是阈值量级，不会涨。
   */
  let recentStarts: number[] = []
  let rateWindowMs = Number.isFinite(options.rateWindowMs as number)
    ? Math.max(60_000, Math.round(options.rateWindowMs as number))
    : DEFAULT_RATE_WINDOW_MS
  let rateMaxInWindow = Number.isFinite(options.rateMaxInWindow as number)
    ? Math.max(0, Math.round(options.rateMaxInWindow as number))
    : DEFAULT_RATE_MAX_IN_WINDOW

  let minIntervalMs = clampInterval(
    options.minIntervalMs ?? (options.maxIntervalMs !== undefined ? options.maxIntervalMs : DEFAULT_MIN_REQUEST_INTERVAL_MS),
  )
  let maxIntervalMs = clampInterval(
    options.maxIntervalMs ?? (options.minIntervalMs !== undefined ? options.minIntervalMs : DEFAULT_MAX_REQUEST_INTERVAL_MS),
  )
  if (maxIntervalMs < minIntervalMs) maxIntervalMs = minIntervalMs
  const random = options.random ?? Math.random
  const now = options.now ?? (() => Date.now())
  // R3 看门狗：最近一次许可的发放时刻与它的 release 回调（仅串行模式跟踪）。
  const leaseWatchdogMs = options.leaseWatchdogMs ?? DEFAULT_LEASE_WATCHDOG_MS
  let leasedAt = 0
  let activeRelease: (() => void) | undefined
  /**
   * 默认等待：把定时器**挂在 promise 上**，好让 `waitOrAbort` 在取消/结算时把它清掉。
   *
   * ⚠️ 0.1.82 的教训：这里**不能**用 `timer.unref()` 来"让进程不被拖住" ——
   * 被 `await` 的 promise 一旦失去 ref，事件循环可能直接空转退出，
   * 表现为进程/用例挂在 `await` 上**永不结算**（实测两个用例当场挂死）。
   * 长休确实不该拖住宿主关停，但正确做法是"取消时 clearTimeout"，不是 unref。
   */
  const sleep =
    options.sleep ??
    ((ms: number) => {
      let timer: ReturnType<typeof setTimeout>
      const promise = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
      }) as Promise<void> & { timer?: ReturnType<typeof setTimeout> }
      promise.timer = timer!
      return promise
    })
  const logger = options.logger

  /** 队尾：每个调用完成后才 resolve，保证 FIFO 且「上一个没结束就不放行下一个」。 */
  let tail: Promise<void> = Promise.resolve()
  let running = 0
  let waiting = 0
  let lastFinishedAt = 0
  /** 是否已经有调用结束过 —— 首次调用不该被间隔规则拖住。 */
  let hasFinished = false

  async function acquire(label = 'call', signal?: AbortSignal): Promise<() => void> {
    let releaseMine!: () => void
    const mine = new Promise<void>((resolve) => {
      releaseMine = resolve
    })
    const prev = tail
    tail = prev.then(() => mine)

    const aborted = (): Error => {
      const error = new Error(`「${label}」在闸门等待中被取消`)
      error.name = 'AbortError'
      return error
    }
    /** 让等待可被中断：abort 时立刻 reject，不等定时器/前序请求。 */
    const waitOrAbort = (inner: Promise<unknown>): Promise<void> => {
      // 取消或结算之后，别再让那个定时器继续跑（长休最长 180s，会拖住宿主关停）。
      // 注入的 sleep（单测用）没有 `.timer`，这里自然是个空操作。
      const clearInnerTimer = (): void => {
        const timer = (inner as { timer?: ReturnType<typeof setTimeout> })?.timer
        if (timer) clearTimeout(timer)
      }
      if (!signal) return inner.then(() => undefined)
      if (signal.aborted) {
        clearInnerTimer()
        return Promise.reject(aborted())
      }
      return new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          signal.removeEventListener('abort', onAbort)
          clearInnerTimer()
          reject(aborted())
        }
        signal.addEventListener('abort', onAbort, { once: true })
        inner.then(
          () => {
            signal.removeEventListener('abort', onAbort)
            clearInnerTimer()
            resolve()
          },
          (error) => {
            signal.removeEventListener('abort', onAbort)
            reject(error)
          },
        )
      })
    }

    // R3 看门狗（0.1.84）：宿主丢弃 generator（不再驱动也不 return）时，许可的 release 永远不会被调，
    // tail 永久卡死。检查点放在每次 acquire 进入时 —— 不需要定时器（本项目 unref 有前科），
    // 锁死后用户的下一条消息自然会走到这里解锁。
    // ⚠️ 只在串行模式生效：并发模式不排队（tail 不被 await），且同时活着的许可可能不止一个，
    //    全局跟踪会把刚发的合法许可误判成泄漏。
    if (!allowConcurrent && running > 0 && activeRelease && now() - leasedAt > leaseWatchdogMs) {
      const heldMin = Math.round((now() - leasedAt) / 60000)
      logger?.warn?.(
        `deepseek-web: 闸门许可已持有 ${heldMin} 分钟未释放 —— 通常是宿主丢弃了进行中的流。` +
          '强制释放，以免后续请求永久排队。',
      )
      activeRelease()
    }

    waiting += 1
    try {
      if (signal?.aborted) throw aborted()
      // 串行：等前面所有调用结束。并发模式跳过这一步（间隔仍然生效）。
      if (!allowConcurrent) {
        if (running > 0 || waiting > 1) {
          logger?.debug?.(`deepseek-web: 「${label}」排队等待（前面还有 ${running} 个在跑 / ${waiting - 1} 个在等）`)
        }
        await waitOrAbort(prev)
      }

    // 长任务保护：先算"是不是已经连着跑了很久"。
    // 距上次结束已经过了很久 → 说明人是歇过的，连续计数归零。
    if (hasFinished && now() - lastFinishedAt > LONG_RUN_IDLE_RESET_MS) consecutive = 0
    // 滚动窗口：只看"这段时间一共发了多少次"（小间隙洗不掉）
    recentStarts = recentStarts.filter((at) => now() - at < rateWindowMs)
    const rateBreach = rateMaxInWindow > 0 && recentStarts.length >= rateMaxInWindow
    const breakRange = longRunBreakMs ?? DEFAULT_LONG_RUN_BREAK_MS
    const consecutiveBreach = longRunThreshold > 0 && consecutive > 0 && consecutive >= longRunThreshold
    const needsBreak = consecutiveBreach || rateBreach

    // 间隔：在 [下限, 上限] 之间取值，按上一次调用结束时刻计算，避免长回答结束后立刻开始下一次。
    const gap = needsBreak ? Math.round(breakRange.min + random() * Math.max(0, breakRange.max - breakRange.min)) : nextGap()
    if (hasFinished && (needsBreak || maxIntervalMs > 0)) {
      const waitMs = lastFinishedAt + gap - now()
      if (needsBreak) {
        logger?.info?.(
          rateBreach
            ? `deepseek-web: 近 ${Math.round(rateWindowMs / 60000)} 分钟已发 ${recentStarts.length} 次（上限 ${rateMaxInWindow}）` +
              ` —— 长休 ${Math.round(gap / 1000)}s 再继续（滚动窗口限速：小间隙洗不掉这个计数）`
            : `deepseek-web: 已连续 ${longRunThreshold} 次请求 —— 长休 ${Math.round(gap / 1000)}s 再继续（长任务保护：本地节流）`,
        )
      }
      if (waitMs > 0) {
        if (!needsBreak) {
          logger?.info?.(
            `deepseek-web: 距上次请求不足 ${gap}ms（区间 ${minIntervalMs}~${maxIntervalMs}），` +
              `等 ${Math.round(waitMs)}ms 再发「${label}」（防账号级限流）`,
          )
        }
        await waitOrAbort(sleep(waitMs))
      }
    }

    // 2026-09-13 审计 N08：清计数必须放在**长休真正走完且未被取消之后**。
    // 旧写法在 sleep 之前就 `consecutive = 0`，于是「取消一次长休」等于把休息债务一笔勾销 ——
    // 下一次请求直接绕过长休（把「闸门可取消」的正确修复和长任务保护组合出了旁路）。
    if (signal?.aborted) throw aborted()
    if (needsBreak) consecutive = 0
    // 记进滚动窗口（长休/普通请求都算"发过一次"）
    recentStarts.push(now())

    } catch (error) {
      // 取消（或前序出错）时必须把自己从队列里摘掉：本节点的 mine 一旦不 resolve，
      // 后面排队的请求会在 tail 上永久卡住 —— 闸门就锁死了。
      releaseMine()
      throw error
    } finally {
      waiting -= 1
    }

    running += 1
    let released = false
    const release = () => {
      if (released) return
      released = true
      leasedAt = 0
      activeRelease = undefined
      running -= 1
      lastFinishedAt = now()
      hasFinished = true
      consecutive += 1
      releaseMine()
    }
    // R3：记录租约起始，供看门狗检查。
    leasedAt = now()
    activeRelease = release
    return release
  }

  /** 本次实际使用的间隔：区间内随机；上下限相等则固定。 */
  function nextGap(): number {
    if (maxIntervalMs <= minIntervalMs) return minIntervalMs
    return Math.round(minIntervalMs + random() * (maxIntervalMs - minIntervalMs))
  }

  /** 会话清理策略不在本模块实现，只借用设置文件存储（由宿主读取后交给 cleaner）。 */
  /** prompt 字符上限（同 cleanupMode：只是存着，执行在 adapter）。 */
  let maxPromptChars = clampMaxPromptChars(options.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS)
  // 图片数量上限（同 maxPromptChars：只是存着，真正的执行在 adapter 的 uploadRequestImages）。
  let maxRefImages = clampMaxRefImages(options.maxRefImages ?? DEFAULT_MAX_REF_IMAGES)
  // 上下文窗口（同上：只是存着，真正的执行在 adapter 解析模型信息时）。
  let contextWindow = clampContextWindow(options.contextWindow ?? DEFAULT_CONTEXT_WINDOW)
  // 自动切换账号的间隔（同上：只是存着，真正的执行在宿主的切号钩子 —— 见 AUTO_SWITCH_BOUNDS）。
  let autoSwitchMinutes = clampAutoSwitchMinutes(options.autoSwitchMinutes ?? DEFAULT_AUTO_SWITCH_MINUTES)
  // 工具调用是否允批量（同上：只是存着，真正的执行在 protocol.ts 的指令选择）。
  // 🔴 **缺省＝串行**（0.5.0 起改的默认）：只有**显式 false** 才允许批量。
  // 改默认的代价：升级后第一轮协议文本就变 ⇒ 投喂链断一次（全量重发 + 新会话）。
  let serialToolCalls = options.serialToolCalls !== false
  // 🔴 2026-10-10 外部审查 P1：`autoRelogin` 原先**只存在于 `gate.json`**、没有内存态。
  // 而 `writeGateSettings(applied)` 是**整对象覆盖写**、`applied = settings()` 里又没有它
  // ⇒ 面板保存时被静默丢掉（开关弹回关闭，`index.ts:680` 的定时检查永不触发）。
  //
  // 审查报告给的修法（`configure()` 里 `autoRelogin = next.autoRelogin`）会引用不存在的变量。
  // 正确修法是给它一个内存态：configure 收下 → settings 吐出来 → 覆盖写就带着它。
  // ⚠️ 执行方 `index.ts:680` 每轮都 `readGateSettings()` 重读文件，所以这里**只影响写盘与回显**，
  //    不需要"改完立刻生效"的即时性。
  let autoRelogin = readGateSettings()?.autoRelogin === true
  // 重开链是否换新会话（0.6.22）：**缺省＝不换**（只有显式 true 才换）。
  // 同样"只是存着"，真正的执行在 context-feed.ts 的 needsFreshSession。
  let freshSessionOnRestart = options.freshSessionOnRestart === true
  let cleanupMode = options.sessionCleanup
  // 会话清理的三个区间（同样不参与节流逻辑）。存在这里是为了**能落盘**：
  // writeGateSettings 写的是 settings() 的返回值，不存就丢。
  // ⚠️ 因此必须**从 options 初始化**（2026-09-14 修）：否则保存设置页时，
  // `settings()` 里没有这几个字段 → 用户调个间隔就把清理设置一起冲没了。
  let cleanupBatch = normalizeCleanupRange(options.cleanupBatch, CLEANUP_BATCH_BOUNDS)
  let cleanupDelayMs = normalizeCleanupRange(options.cleanupDelayMs, CLEANUP_DELAY_BOUNDS_MS)
  let cleanupGapMs = normalizeCleanupRange(options.cleanupGapMs, CLEANUP_GAP_BOUNDS_MS)

  function settings(): GateSettings {
    return {
      allowConcurrent,
      minRequestIntervalMs: minIntervalMs,
      maxRequestIntervalMs: maxIntervalMs,
      ...(cleanupMode ? { sessionCleanup: cleanupMode } : {}),
      ...(cleanupBatch ? { cleanupBatch } : {}),
      ...(cleanupDelayMs ? { cleanupDelayMs } : {}),
      ...(cleanupGapMs ? { cleanupGapMs } : {}),
      longRunThreshold,
      ...(longRunBreakMs ? { longRunBreakMs } : {}),
      rateWindowMs,
      rateMaxInWindow,
      maxPromptChars,
      maxRefImages,
      contextWindow,
      autoSwitchMinutes,
      serialToolCalls,
      freshSessionOnRestart,
      // 🔴 2026-10-10 外部审查 P1：漏了它 ⇒ `writeGateSettings(applied)` 用整对象覆盖写盘时
      // 把它丢掉 ⇒ 面板开关弹回关闭、定时检查永不触发（同 2026-09-14 那批字段的老问题）。
      //
      // ⚠️ **必须真的返回一个字段**（不能只靠 `readGateSettings()` 现读）：
      // 保存链是 `configure(patch)` → `applied = settings()` → `writeGateSettings(applied)`，
      // 而后者是**整对象覆盖写** ⇒ 这里少一个键，磁盘上那个就被抹掉。
      autoRelogin,
    }
  }

  function configure(next: Partial<GateSettings>): GateSettings {
    if (typeof next.allowConcurrent === 'boolean') allowConcurrent = next.allowConcurrent
    if (next.minRequestIntervalMs !== undefined) minIntervalMs = clampInterval(Number(next.minRequestIntervalMs))
    if (next.maxRequestIntervalMs !== undefined) maxIntervalMs = clampInterval(Number(next.maxRequestIntervalMs))
    if (next.sessionCleanup !== undefined) cleanupMode = next.sessionCleanup
    if (next.maxPromptChars !== undefined) maxPromptChars = clampMaxPromptChars(Number(next.maxPromptChars))
    if (next.maxRefImages !== undefined) maxRefImages = clampMaxRefImages(Number(next.maxRefImages))
    if (next.contextWindow !== undefined) contextWindow = clampContextWindow(Number(next.contextWindow))
    if (next.autoSwitchMinutes !== undefined) autoSwitchMinutes = clampAutoSwitchMinutes(Number(next.autoSwitchMinutes))
    if (typeof next.serialToolCalls === 'boolean') serialToolCalls = next.serialToolCalls
    if (typeof next.freshSessionOnRestart === 'boolean') {
      freshSessionOnRestart = next.freshSessionOnRestart
    }
    // 🔴 2026-10-10 外部审查 P1：同上，configure() 缺这个分支 ⇒ 开关存不下去
    if (typeof next.autoRelogin === 'boolean') {
      autoRelogin = next.autoRelogin
    }
    // 三个区间：非法的输入直接当"没给"（不报错、也不覆盖已有的有效值）
    if (next.cleanupBatch !== undefined) {
      const value = normalizeCleanupRange(next.cleanupBatch, CLEANUP_BATCH_BOUNDS)
      if (value) cleanupBatch = value
    }
    if (next.cleanupDelayMs !== undefined) {
      const value = normalizeCleanupRange(next.cleanupDelayMs, CLEANUP_DELAY_BOUNDS_MS)
      if (value) cleanupDelayMs = value
    }
    if (next.cleanupGapMs !== undefined) {
      const value = normalizeCleanupRange(next.cleanupGapMs, CLEANUP_GAP_BOUNDS_MS)
      if (value) cleanupGapMs = value
    }
    if (next.rateWindowMs !== undefined && Number.isFinite(next.rateWindowMs)) {
      rateWindowMs = Math.max(60_000, Math.min(6 * 3_600_000, Math.round(next.rateWindowMs)))
    }
    if (next.rateMaxInWindow !== undefined && Number.isFinite(next.rateMaxInWindow)) {
      rateMaxInWindow = Math.max(0, Math.min(200, Math.round(next.rateMaxInWindow)))
    }
    if (next.longRunThreshold !== undefined && Number.isFinite(next.longRunThreshold)) {
      longRunThreshold = Math.max(
        LONG_RUN_THRESHOLD_BOUNDS.min,
        Math.min(LONG_RUN_THRESHOLD_BOUNDS.max, Math.round(next.longRunThreshold)),
      )
    }
    if (next.longRunBreakMs !== undefined) {
      const value = normalizeCleanupRange(next.longRunBreakMs, LONG_RUN_BREAK_BOUNDS_MS)
      if (value) longRunBreakMs = value
    }
    // 设置页两个滑块可能拖出「上限 < 下限」，这里纠正（不报错，直接夹住）
    if (maxIntervalMs < minIntervalMs) maxIntervalMs = minIntervalMs
    logger?.info?.(
      `deepseek-web: 请求节流设置已更新 —— ${allowConcurrent ? '允许并发（不推荐）' : '串行'} · ` +
        `间隔 ${minIntervalMs}~${maxIntervalMs}ms（随机）` +
        (cleanupBatch ? ` · 清理阈值 ${cleanupBatch.min}~${cleanupBatch.max} 个` : '') +
        (cleanupDelayMs
          ? ` · 最长等待 ${Math.round(cleanupDelayMs.min / 1000)}~${Math.round(cleanupDelayMs.max / 1000)}s`
          : '') +
        (cleanupGapMs ? ` · 删除间隔 ${cleanupGapMs.min}~${cleanupGapMs.max}ms` : '') +
        ` · 长任务保护 ${longRunThreshold > 0 ? `每 ${longRunThreshold} 次长休 ${Math.round((longRunBreakMs ?? DEFAULT_LONG_RUN_BREAK_MS).min / 1000)}~${Math.round((longRunBreakMs ?? DEFAULT_LONG_RUN_BREAK_MS).max / 1000)}s` : '关闭'}`,
    )
    return settings()
  }

  return {
    acquire,
    stats: () => ({ running, waiting, lastFinishedAt }),
    settings,
    configure,
  }
}
