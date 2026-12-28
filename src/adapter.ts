/**
 * deepseek-web 适配器：把 DSH 的 LLM 调用翻译成 chat.deepseek.com 网页端对话。
 *
 * 与官方 dsh-llm-deepseek 的差异（受限于网页端能力）：
 *  - 网页接口只吃单段 `prompt` 字符串 → 由 protocol.ts 序列化整段转写
 *  - 无原生 function calling → 提示词 JSON 协议 + 流式解析（protocol.ts）
 *  - 无 temperature / stop / max_tokens 字段 → 忽略（不报错）
 *  - 每次调用新建 chat_session 并在结束后删除（保持无状态 + 不污染网页端列表）
 */
import { appendFileSync, mkdirSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join as joinPath } from 'node:path'
import { webLoginDir } from './paths.ts'
import { AdapterLlmError, httpErrorCode, maskIdentifier, readAuth, hasUsableAuth, type WebAuth } from './auth.ts'
import { staleAuthMessage } from './probe.ts'
import { createRequestGate, DEFAULT_MAX_PROMPT_CHARS, DEFAULT_MAX_REF_IMAGES, DEFAULT_MIN_REQUEST_INTERVAL_MS, type RequestGate } from './gate.ts'
import { summarizeCookieLife, type CookieLifeSummary } from './cookies.ts'
import {
  AUTH_FAILOVER_RETRY_MS,
  AUTH_GIVEUP_RETRY_MS,
  FAILOVER_RETRY_MS,
  MAX_THROTTLE_RETRY_MS,
  scheduleDeleteSession,
  discardSession,
  streamWebCompletion,
  uploadImageFile,
  type SessionCleaner,
} from './webapi.ts'
import { CONTINUE_INSTRUCTION, TOOL_CALL_RETRY_INSTRUCTION, collectImageRefs, collectToolParamNames, imageUploadName, looksLikeUnexecutedToolProgram, serializePromptParts, stripSystemMarkers, SystemMarkerStreamFilter, BoilerplateFilter, drainTextPipeline, ToolCallStreamFilter, ReasoningSanitizer, TranscriptEchoGuard, type ToolSchemaLike } from './protocol.ts'

/**
 * 把「被丢弃的完整载荷」落盘，专供事后定位。
 *
 * 为什么必须这么做：日志里只留前 400 字符，而实测的坏点几乎总在后半段
 * （长 PowerShell 命令、批量多调用）。没有完整原文就只能靠猜——
 * 2026-09-10 已经因此多绕了好几轮：先误判成 DSML 双竖线，真实原因却是未转义双引号。
 * 落盘后可以直接把原文喂进解析器复现，从「猜」变成「验」。
 *
 * 失败必须无声（诊断代码绝不能影响主流程）。
 */
/**
 * 丢弃载荷的**诊断元信息**落盘。
 *
 * ⚠️ 默认**不落原文**（审计 F23）：被丢弃的是模型吐坏的工具调用参数，里面完全可能带着
 * 命令里的 token、文件内容、个人信息 —— 以前默认把整段 raw 写进 `~/.dsh/deepseek-web/rejected.jsonl`，
 * 等于给这些内容在磁盘上留了一份没人在看的副本。而且那个路径是**硬编码 homedir** 的，
 * 无视 `DSH_HOME`（我们自己的测试就是被它坑到的：写到了真实用户目录）。
 *
 * 现在只记「什么时候 / 哪种模式 / 什么原因 / 多长 / 摘要」：
 * 足够回答"是不是同一段坏输出反复出现"，又不需要保存原文。
 * 需要看完整内容时，应该走"用户显式开启 + 有效期 + 0600 + 清理策略"的独立诊断，
 * 而不是默认打开（本版没做）。
 *
 * ⚠️ 摘要（sha256）挡不住低熵内容被猜出来，它只是"不存原文"而非"内容不可还原"。
 */
/**
 * 🔴 0.6.39：记一行「本轮发出的调用**是不是用 ` ```dsh-tool ` 围栏包裹的**」。
 *
 * ## 为什么必须有
 *
 * 0.6.38 把协议从裸 JSON 改成围栏，但**没法验证模型听不听话**：
 * 裸 JSON 走 fallback 路径**同样能执行成功**（功能看起来完全正常），
 * 而我们的轮次**不落 DSH 会话日志**（走插件 → 网页端）⇒ `~/.dsh/sessions/` 里查不到原文。
 * ⇒ 唯一能落盘的证据就是这一行。
 *
 * ## 为什么单独一个文件（不塞进 `feed-decisions.jsonl`）
 *
 * 时序：决策记录在**请求发出前**写，而这个形态要等**响应回来**才知道 ——
 * 塞进同一条记录只能记成"上一轮的"（字段名会骗人）。分开写就没有那个歧义。
 * 仿照已有的 `dumpRejectedPayload`（同一个 `diagnostics/` 目录、同样只记结构化事实）。
 *
 * ## 口径
 *
 * - `fenced` — 模型照 0.6.38 的新协议发围栏
 * - `bare`   — 发的是裸 JSON/XML（**模型没听话**，但功能正常）
 * - `none`   — 本轮没有发出任何调用
 */
export function noteCallShape(shape: 'fenced' | 'bare' | 'none', logger?: any): void {
  try {
    const dir = joinPath(webLoginDir(), 'diagnostics')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = joinPath(dir, 'call-shapes.jsonl')
    const line = JSON.stringify({ at: new Date().toISOString(), shape }) + '\n'
    let size = 0
    try {
      size = statSync(file).size
    } catch {
      /* 首次写入 */
    }
    // 环形：4MB 上限（与 rejected-meta 一致）—— 每天几轮的话能留很久
    if (size + Buffer.byteLength(line) > 4_000_000) return
    appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 })
  } catch {
    try {
      logger?.debug?.('deepseek-web: 调用形态留痕写入失败')
    } catch {}
  }
}

export function dumpRejectedPayload(raw: string, mode: string, reason: string | undefined, logger?: any): void {
  try {
    const dir = joinPath(webLoginDir(), 'diagnostics')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = joinPath(dir, 'rejected-meta.jsonl')
    const knownMode = ['json', 'xml', 'dsml'].includes(mode) ? mode : 'other'
    const knownReason = ['unbalanced', 'unparsable', 'oversize', 'echo'].includes(reason ?? '') ? reason : 'other'
    const line =
      JSON.stringify({
        at: new Date().toISOString(),
        mode: knownMode,
        reason: knownReason,
        length: raw.length,
        sha256: createHash('sha256').update(raw).digest('hex'),
      }) + '\n'
    let size = 0
    try {
      size = statSync(file).size
    } catch {
      /* 首次写入 */
    }
    if (size + Buffer.byteLength(line) > 4_000_000) return
    appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 })
  } catch {
    try {
      logger?.debug?.('deepseek-web: 诊断元信息写入失败')
    } catch {}
  }
}

/**
 * 图片上传缓存：`attachmentId → fileId`。
 *
 * ⚠️ 为什么必须按账号分作用域（审计 F06）：`fileId` 是**归属某个账号**的服务端对象。
 * 缓存原先只按 `attachmentId` 记，切到另一个账号后会把上一个账号的 `fileId` 复用出去 ——
 * 服务端是否接受是它的事（不能据此断言"跨账号能读到图"），但"把我们这边两个号的引用串了"
 * 本身就已经是错的。另外只检查"被查中的那一项"的 TTL 不叫淘汰：一直换新图、不换旧 key 时，
 * 旧项会永久滞留在内存里。
 *
 * 三条纪律：切账号（token 变）立刻整批清空；每次使用前清掉**所有**过期项；条数封顶。
 * `token` 只在本进程内存里当作用域，不写日志、不落盘。
 */
export class ImageUploadCache {
  private scope = ''
  private readonly entries = new Map<string, { fileId: string; at: number }>()
  // ⚠️ 不要写成「constructor 的参数属性」（`constructor(private readonly ttlMs: number)`）：
  // 测试是 `node src/xxx.ts` 直接跑的，而 Node 的类型剥离只支持「擦除型」语法 ——
  // 参数属性需要生成赋值代码，会被判为不支持的语法（实测报 ERR_INVALID_TYPESCRIPT_SYNTAX）。
  private readonly ttlMs: number
  private readonly maxEntries: number
  constructor(ttlMs = 2 * 60 * 60 * 1000, maxEntries = 256) {
    this.ttlMs = ttlMs
    this.maxEntries = maxEntries
  }

  /** 绑定当前账号：token 变了就整批清掉（上一个账号的 fileId 不能跨号复用）。 */
  useScope(token: string): void {
    if (this.scope !== token) {
      this.entries.clear()
      this.scope = token
    }
  }

  /** 当前作用域（`set` 前校验用：await 期间可能被别的账号切走）。 */
  currentScope(): string {
    return this.scope
  }

  /** 清掉**所有**过期项，返回清掉的条数（不只清理"这次要查的那一个"）。 */
  prune(now: number = Date.now()): number {
    let removed = 0
    for (const [key, value] of this.entries) {
      if (now - value.at >= this.ttlMs) {
        this.entries.delete(key)
        removed += 1
      }
    }
    return removed
  }

  /** 命中且未过期才返回；顺手清掉这一条过期项。 */
  get(key: string, now: number = Date.now(), expectScope?: string): string | undefined {
    const hit = this.entries.get(key)
    if (!hit) return undefined
    // ⚠️ 0.1.82：与 `set` 的 `expectScope` 对称 —— 作用域不符一律当未命中。
    // 少了这一步，并发（allowConcurrent）时 B 账号上传的 file_id 会被 A 账号的请求
    // 拿去引用，正是 F06 要防的"两个号的引用串了"。
    if (expectScope !== undefined && expectScope !== this.scope) return undefined
    if (now - hit.at >= this.ttlMs) {
      this.entries.delete(key)
      return undefined
    }
    return hit.fileId
  }

  /**
   * 写入并封顶（超出时丢最早写入的项）。
   * `expectScope` 用于防"await 期间账号被切走"：作用域已变则拒绝写入。
   */
  set(key: string, fileId: string, now: number = Date.now(), expectScope?: string): boolean {
    if (expectScope !== undefined && expectScope !== this.scope) return false
    this.entries.delete(key)
    this.entries.set(key, { fileId, at: now })
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
    return true
  }

  /** 当前条数（测试用）。 */
  get size(): number {
    return this.entries.size
  }

  /**
   * 定点删除指定的若干条（用于「这批 file_id 被服务端拒了」时的清理）。
   *
   * 为什么不做成全清（`reset()`）：一次请求可能只用到历史里的一小部分图，
   * 全清会让下一次请求把**所有**历史图重新传一遍 —— 白白多几十次上传请求，
   * 而上传本身也是要被风控看的。知道是哪几条被拒，就只清那几条。
   * 返回真正删掉的条数（便于测试与日志）。
   */
  invalidate(keys: Iterable<string>): number {
    let removed = 0
    for (const key of keys) {
      if (this.entries.delete(key)) removed += 1
    }
    return removed
  }

  /** 清空（测试隔离用）。 */
  reset(): void {
    this.entries.clear()
    this.scope = ''
  }
}

/**
 * 这次失败该不该走「重传 → 禁图」的降级重试。抽成纯函数是为了能直接测 ——
 * 尤其 `yielded` 那一支：用假的流很难构造「内容真的上屏过、然后又出错」的场景
 * （文本会被过滤器 hold 到轮末，而异常发生在轮末之前），只能这样钉住它。
 *
 * 三个条件缺一不可：
 *  · 错误是**请求侧的图片引用被拒**（上传侧的 code 9 是另一回事，见 isInvalidRefFileError）
 *  · 这次请求**一个字都还没吐给上层** —— generator 已 yield 的内容撤不回来，
 *    重试只会让用户看到重复输出
 *  · 还没用完两次机会
 */
export function canRetryImageReject(error: any, yielded: boolean, attempt: number): boolean {
  return error?.code === 'INVALID_REF_FILE' && !yielded && attempt < 2
}

/**
 * 被略过的图片份数至少要再多这么多，才值得再上屏一次截断提示。
 *
 * 为什么需要一个下限：首次提示时被略过的往往只有 1~2 份，若下一档就是"翻倍"，门槛会落在
 * 2→4 这种量级 ⇒ 每多读一两张图就又提示一次，等于没抑制。
 */
export const TRIM_NOTICE_FLOOR = 10

/**
 * 下一条截断提示的触发门槛（纯函数，可单测）。
 *
 * 语义（0.1.81）：**首次必说明；之后只有情况明显恶化才再说一次。**
 *  · 没提示过，或保留份数变了（用户改了 `maxRefImages`）⇒ 门槛 1（下一次就说明）
 *  · 否则 ⇒ `max(FLOOR, 上次的份数 × 2)`，即**翻倍**、且至少再多 `TRIM_NOTICE_FLOOR` 份
 *
 * 为什么不再用「总条数:保留数」那种精确签名（0.1.79 → 0.1.81 的修正）：
 * 「总条数」几乎每轮都在涨（模型每 `read_image` 一次就多一条内容）⇒ 签名天天变 ⇒
 * 提示照旧每轮上屏。**判据里只要含一个"单调增长且变化频繁"的量，抑制就等于没做。**
 */
export function nextTrimNoticeThreshold(
  previous: { kept: number; dropped: number } | undefined,
  keptCount: number,
): number {
  if (!previous || previous.kept !== keptCount) return 1
  return Math.max(TRIM_NOTICE_FLOOR, previous.dropped * 2)
}

export const PROVIDER = 'deepseek-web'

export interface ModelSpec {
  id: string
  name: string
  description: string
  /** 网页端路由字段：当前实际只有 default 可用（expert/vision 已被服务端停用）。 */
  modelType: 'default' | 'expert' | 'vision'
  /** 是否默认开启思考（thinking_enabled）。 */
  thinking: boolean
  /** 是否允许通过 reasoningEffort 开关思考。 */
  configurableThinking: boolean
  contextWindow: number
  maxOutputTokens: number
}

/**
 * 网页免费模型目录。
 *
 * 权威依据：`GET /api/v0/client/settings?scope=model` 的 `model_configs`
 * （服务器按账号返回，实测 configVersion 81）：
 *   default / 快速模式 → enabled=true,  switchable=true,  is_default=true
 *   expert  / 专家模式 → enabled=false, switchable=false
 *   vision  / 识图模式 → enabled=false, switchable=false
 * 即专家/识图已被服务端停用并合并进快速模式。**目录里的两条不是两个模型**，
 * 而是同一个「快速模式」的 `thinking_enabled` 开关两档预设（方便一键选）；
 * 也可以通过推理强度（reasoningEffort）在同一个档位上切换。
 * 旧档位选择由 LEGACY_ALIASES 回退承接。
 *
 * 容量（2026-09-11 直接抓服务端 `client/settings` 逐字段核对，configVersion 81）：
 *   `input_character_limit = 2621440`        —— **单请求输入字符数硬上限**（= 2.5 MiB 字符）
 *   `file_feature.token_limit = 890880`      —— 附件/文件的 token 预算（开不开思考都一样）
 *   `file_feature.token_limit_with_thinking = 890880`
 * ⚠️ 曾经的错误：把 `890880` 当成「模型上下文窗口」，还在文档里写成「1M 扣输出预留」。
 * 它是 **file_feature（附件）的 token 预算**，跟上下文窗口不是一回事；而且 890880 = 870×1024，
 * 面板按 ÷1024 显示就成了「870K」，于是看起来像「说好的 1M 变成了 870K」。
 * 服务端并没有给出「总上下文窗口」字段；可核对的硬约束只有上面那条字符上限。
 * 因此 contextWindow 按 DeepSeek 标称的 1M 取 1048576（1 Mi；服务端自己的数字也都是 1024 的整数倍：
 * 2621440 = 2.5×1048576、890880 = 870×1024），真正防越界的是 maxPromptChars（远低于字符硬上限）。
 */
export const MODEL_SPECS: ModelSpec[] = [
  {
    id: 'deepseek-chat',
    name: 'DeepSeek 网页 · 快速模式（不思考）',
    description: '同一模型，thinking 关闭：直接作答、最快、最省免费额度。适合工具调用/改写/检索类任务',
    modelType: 'default',
    thinking: false,
    configurableThinking: true,
    contextWindow: 1_048_576,
    maxOutputTokens: 16_384,
  },
  {
    id: 'deepseek-reasoner',
    name: 'DeepSeek 网页 · 快速模式（深度思考）',
    description: '同一模型，thinking 开启：先推理再作答（推理流作为思考块回传）。适合数学/多步调试/规划，更慢也更耗额度',
    modelType: 'default',
    thinking: true,
    configurableThinking: true,
    contextWindow: 1_048_576,
    maxOutputTokens: 32_768,
  },
]

/**
 * 旧档位兼容：expert/vision 被服务端停用后不再出现在 listModels 里，
 * 但历史会话/预设里若仍指向它们，这里做路由回退而不是直接报错。
 */
const LEGACY_ALIASES: Record<string, string> = {
  'deepseek-pro': 'deepseek-reasoner',
  'deepseek-expert': 'deepseek-reasoner',
  'deepseek-vision': 'deepseek-chat',
}

const EFFORT_OFF = 'off'
const EFFORT_LOW = 'low'
const EFFORT_HIGH = 'high'
const EFFORT_MAX = 'max'

const REASONING_EFFORTS = [
  { id: EFFORT_OFF, name: 'Off', description: '关闭思考（网页快速模式）' },
  { id: EFFORT_LOW, name: 'Low', description: '开启思考（网页只区分开/关，等同 High）' },
  { id: EFFORT_HIGH, name: 'High', description: '开启思考（默认）' },
  { id: EFFORT_MAX, name: 'Max', description: '开启思考（网页只区分开/关，等同 High）' },
]
const OFF_ONLY_EFFORTS = [{ id: EFFORT_OFF, name: 'Off', description: '该模型固定为非思考模式' }]

/** 估算 token 数（网页端不返回 usage；CJK/英文混合按 ~3.2 字符/token 粗估）。 */
function estimateTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (code >= 0x3000 && code <= 0x9fff) cjk += 1
  }
  const ascii = text.length - cjk
  return Math.ceil(cjk / 1.5 + ascii / 4)
}

/** 上下文超限的文案识别（网页端返回的是自然语言错误）。 */
function isContextTooLong(message: string): boolean {
  return /(?:content|prompt|context).{0,40}(?:too\s+long|too\s+large|length|limit|maximum)|too\s+many\s+tokens|内容.{0,12}(?:过长|太长)|上下文.{0,12}(?:过长|超出)|содержани|контекст/i.test(
    message,
  )
}

export interface AdapterConfig {
  /** prompt 字符上限（超出走中段截断）。服务端硬上限是 2621440 字符，默认留 ~43% 余量。 */
  maxPromptChars?: number
  /**
   * 一次请求最多带多少张图片（`ref_file_ids` 的长度上限）。
   *
   * 为什么要加（0.1.77，群友实测）：图片是**请求级**的，网页端对一批引用的数量有上限 ——
   * 实测最后一次成功 40 张、第一次失败 52 张（真值落在 (40, 52]）。超长会话里不同图片数会一路涨
   * （内容寻址去重对"重新截图/重新渲染"无效），越过之后 `biz_code 10 / too many ref file`
   * 会让**该会话此后每一轮都失败**。所以按时间只带最近的 N 张。
   * `0` ＝ 不限制（逃生舱，但等于把这个故障放回来，别设）。
   */
  maxRefImages?: number
  /**
   * 对外声明的模型上下文窗口（token）。默认 1_048_576（1Mi —— 即原来的硬编码值）。
   *
   * 调小它 ⇒ DSH 更早压缩/截断历史 ⇒ 每轮重发的转写更短。与 maxRefImages 同一条路：
   * 由 gate.json 存、index.ts 注入，这里只负责把它塞进模型信息（见 resolvedModelInfo）。
   */
  contextWindow?: number
  /**
   * 「一次只调用一个工具」：改用 `SERIAL_TOOL_PROTOCOL_INSTRUCTIONS` 那版协议指令。
   *
   * 与其它设置项同一条路：gate.json 存、index.ts 注入，这里只负责把它转给
   * `serializePromptParts`（**两处调用点都要传** —— 只传首轮的话，续写轮会退回批量版，
   * 同一会话里两版指令交替出现，head 抖动会把投喂链打断）。**缺省 = 串行**（0.5.0 起）。
   */
  serialToolCalls?: boolean
  /** SSE 空闲超时（毫秒）。 */
  idleTimeoutMs?: number
  /** 是否在调用结束后删除网页端会话（默认 true）。 */
  deleteWebSessions?: boolean
  /**
   * 回答在句中被截时自动发起新请求续写（默认开启）。
   * 续写内容无缝拼进同一条回答；无论续写是否补全，都不会再报 max-tokens
   * （应用户要求移除「已达到输出 token 上限」提示）。
   */
  autoContinue?: boolean
  /** 自动续写的最大轮数（默认 2；每轮是一次新的网页端请求）。 */
  maxContinuations?: number
  /**
   * 是否允许同一账号并发请求（默认 **false = 串行排队**）。
   *
   * 网页端同一账号同时只能生成一条：DSH 的**会话标题生成**（purpose=session-title）
   * 会和主回答撞在一起（实测 272 轮里有 16 对时间重叠），既会被拒、也会推高风控风险
   * （实测：双窗口并发生成不到 6 分钟即被限制 1 天）。只有明确知道自己在做什么时才打开。
   */
  allowConcurrent?: boolean
  /**
   * 最小间隔的**下限**（毫秒，默认 2000）。
   *
   * 实际等待时间在 [minRequestIntervalMs, maxRequestIntervalMs] 之间取值，
   * 按上一次调用的**结束**时刻计算。上下限相等时即为固定间隔。
   */
  minRequestIntervalMs?: number
  /** 最小间隔的**上限**（毫秒，默认 4000）；与下限相等即退化为固定间隔。 */
  maxRequestIntervalMs?: number
  /**
   * 临时会话清理策略（默认 `deferred`）。
   *
   * - `immediate`：调用后 1.5s 删掉（老行为，每轮 1 个 DELETE 请求）
   * - `deferred`：攒够 N 个或等满 T 秒再清理，且优先尝试一个请求批量删
   * - `keep`：完全不删（请求最少，但网页端会留下临时会话）
   */
  sessionCleanup?: 'immediate' | 'deferred' | 'keep'
  /**
   * 同一网页端会话复用的轮次上限（默认 20）。
   *
   * 0 = 关闭复用，回到「每请求建一个会话、用完即删」。
   * 复用的安全性由实测判定：每次都发 `parent_message_id: null`，服务端不带会话历史。
   */
  sessionReuseTurns?: number
  /** deferred 模式的等待上限（毫秒，默认 90000）。 */
  sessionCleanupDelayMs?: number
  /** deferred 模式攒够多少个立即清理（默认 8）。 */
  sessionCleanupBatchSize?: number
  /** 日志器（cordis logger；缺省静默）。 */
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void; debug?: (msg: string) => void }
}

export interface AdapterDeps {
  getAuth: () => WebAuth | undefined
  config: AdapterConfig
  /**
   * 读取 DSH 附件服务的图片字节（ctx.attachments.readImage）。
   * 缺省时图片输入不可用（会退化成文本占位提示）。
   */
  readImage?: (ref: any, signal?: AbortSignal) => Promise<{ data: Uint8Array; mediaType?: string; name?: string }>
  /**
   * 每次模型调用的结果上报（成功/失败、耗时、错误码、账号限制观察期限）。
   *
   * 宿主用它记录账号限制状态与本地调用台账；上报失败不得影响调用本身。
   */
  noteCall?: (info: {
    /** 调用用途（chat / session-title / compaction…）。 */
    purpose: string
    ok: boolean
    ms: number
    code?: string
    message?: string
    /** 服务端限制时间或缺少该时间时的本地观察期限。 */
    mutedUntilMs?: number
    /** 是否属于"限流"（发太频繁）而非"账号被限制"。 */
    throttled?: boolean
    /**
     * **发起这次调用时**的账号 id。
     * ⚠️ 不能由宿主在收到上报时现取 —— 见 F05 的说明。
     */
    accountId?: string
    /**
     * 本次调用用到的模型 id（「Token 统计」页按模型分布要用）。
     * 可能为空（调用方没指定）⇒ 存储侧写成 `(未标注)`。
     */
    model?: string
    /**
     * 本轮 token（就是适配器通过 `usage` 事件上报给宿主的同一组数）。
     * ⚠️ 与 `usage` 事件**同源、不要重复计算** —— 这里只是顺手回传一份给本地统计。
     * 语义见 adapter 末尾的估算说明：能拿到服务端 `accumulated_token_usage` 时用它，
     * 否则全是本地估算（输入按 prompt 字数、输出按正文+思考字数 / 3.2）。
     */
    tokens?: { inputTokens: number; outputTokens: number; reasoningTokens?: number; serverTotal?: boolean }
  }) => void
  /**
   * 取"当前账号 id"。宿主注入；适配器在**发起请求前**调一次，
   * 结果随 noteCall 回传，避免请求飞行途中切号导致记错账号。
   */
  currentAccountId?: () => string | undefined
  /** 返回当前账号记录的限制期限；仍处于限制窗口时，适配器不发请求。 */
  getRestrictionUntilMs?: () => number | undefined
  /** 注入自定义流函数（单测用假流验证自动续写）；缺省用 streamWebCompletion。 */
  streamCompletion?: (auth: WebAuth, params: any) => AsyncGenerator<any>
  /**
   * 注入自定义图片上传（单测用假上传验证 ref_file_ids 的组装）；缺省用 uploadImageFile。
   *
   * 为什么要留这个缝：真实上传要 PoW（sha3 wasm）+ 一次真网络往返，单测跑不动，
   * 于是「同一张图在历史里出现两次时，ref_file_ids 会不会重复」这条**接线级**行为
   * 长期零覆盖（只有纯函数 collectImageRefs 被测过，它压根不管去重）。
   */
  uploadImage?: typeof uploadImageFile
  /**
   * 外部注入的请求闸门（宿主在设置页里要能改它的配置，所以由 index.ts 创建并共享）。
   * 缺省时按 config 自建一个。
   */
  gate?: RequestGate
  /**
   * 外部注入的临时会话清理器（策略由宿主配置：immediate / deferred / keep）。
   * 缺省时退回「调用后 1.5s 删除」的老行为。
   */
  sessionCleaner?: SessionCleaner
  /**
   * 请求开始前的**钩子**：宿主用它做自动轮换账号（见 `index.ts` 的 `maybeAutoSwitch`）。
   *
   * 位置很讲究 —— 必须在闸门 `acquire` **之前**：换号要落在"两个请求之间"，
   * 而不能插进一个已经起飞的请求里（那次请求的 `auth` 早就解析完了，中途换号只会自相矛盾）。
   * 钩子自己吞异常：换号失败最多是这一轮不换，绝不能让请求失败。
   */
  maybeAutoSwitch?: () => Promise<void>
  /** 明确 AUTH 失败时，宿主可按用户设置判断是否存在可用切换账号。 */
  canFailover?: (kind?: 'auth') => boolean
}

function modelInfoFor(provider: string, spec: ModelSpec, requestedId?: string) {
  return {
    provider,
    id: requestedId ?? spec.id,
    name: spec.name,
    description: spec.description,
    // 图片输入走「上传成文件 + ref_file_ids」通道（网页端看图的实际机制），
    // 已实测：上传左红右蓝 PNG 后模型准确答出「左红色，右=蓝色」。
    inputModalities: ['text', 'image'] as const,
  }
}

/**
 * 组装模型信息。
 *
 * `contextWindowOverride` 来自设置页的「上下文范围」滑块（经 gate.json → index.ts → AdapterConfig）。
 * 传 undefined 就沿用 MODEL_SPECS 里的标称值（1Mi）—— 也就是不调这个开关时的原行为。
 *
 * ⚠️ 这个函数**每次请求都会被调用**（见下方 resolveModel / stream），所以滑块改完是即时生效的，
 * 不需要重启 DSH。
 */
function resolvedModelInfo(
  provider: string,
  spec: ModelSpec,
  requestedId?: string,
  contextWindowOverride?: number,
) {
  return {
    ...modelInfoFor(provider, spec, requestedId),
    context: { contextWindow: contextWindowOverride ?? spec.contextWindow },
    defaultMaxTokens: spec.maxOutputTokens,
    reasoning: spec.configurableThinking
      ? { efforts: REASONING_EFFORTS, defaultEffort: spec.thinking ? EFFORT_HIGH : EFFORT_OFF }
      : { efforts: OFF_ONLY_EFFORTS, defaultEffort: EFFORT_OFF },
    /**
     * 🔴 两项**路由能力声明**（2026-10-14 加）。它们不改我们发什么，而是改 **DSH 给我们什么**。
     *
     * 契约（官方 `LlmResolvedModelInfo`，`packages/llm/llm/src/types.ts`）：
     *  - `systemPromptUpdate: 'in-history'`
     *    —— 中途变化的系统提示词由模型"读历史里最后一条 system 消息"取得，
     *    所以 harness 不必重写会话首条消息（`SystemPromptProjection.project()`：
     *    `inHistory` 为真时改为 `append`，为假时 `replace` 首节点并把后续节点清空）。
     *  - `toolUpdate: 'in-history'`
     *    —— 工具集变更以 `role:'developer'` 消息（`tool-addition` / `tool-removal`）随历史下发，
     *    声明列表本身保持"只增不减"（`content.ts` 的 `toolDeclarations()`：`in-history`
     *    分支**不删**条目；`addition-only` 分支会把移除的工具从列表里删掉 ⇒ 目录仍会变）。
     *
     * **不声明会怎样**：`toolDeclarations` 之外还有一条 —— 每次工具集变化都被判为
     * "必须开新请求序列"（`agent.ts`：`preparedCall?.toolUpdate === undefined && this.toolsChanged(...)`），
     * 于是固定头（工具目录）变化 ⇒ 本地投喂链的前缀判据失败 ⇒ 全量重发。
     * 真机证据（2026-10-14 解 82 个会话日志）：`role:"developer"` 17 处、
     * `tool-addition` 181、`tool-removal` 78，其中一条一次会话中途新增 10 个工具 ——
     * 这在未声明时每一条都会打断投喂链。
     *
     * ⚠️ 三项配套缺一不可，否则会造出新的缺陷（与 2026-10-02 那个 `role:'tool'` 同类）：
     *  ① 这里声明；② `src/protocol.ts` 的 `role === 'developer'` 分支渲染变更块；
     *  ③ `buildToolSection()` 把 `deferLoading` 的工具挡在固定头之外。
     *
     * ⚠️ harness 会**校验**这两个字段（`llm/src/index.ts`：非法值直接抛
     * `adapter returned invalid system prompt update mode`），拼错比不写更糟。
     */
    systemPromptUpdate: 'in-history' as const,
    toolUpdate: 'in-history' as const,
  }
}

/**
 * 解析模型：命中目录直接用；命中旧档位（expert/vision）按别名回退到对应档位，
 * 但**保留请求时的 id** —— 运行时要求 resolveModel 返回的 id 必须与请求一致
 * （INVALID_MODEL_INFO），否则历史会话里的旧档位选择会直接报错。
 */
function resolveSpec(model: string): ModelSpec {
  const requested = String(model ?? '')
  const direct = MODEL_SPECS.find((spec) => spec.id === requested)
  if (direct) return direct
  const alias = LEGACY_ALIASES[requested]
  if (alias) {
    const mapped = MODEL_SPECS.find((spec) => spec.id === alias)
    if (mapped) return mapped
  }
  return MODEL_SPECS[0]
}

/** 解析本次请求的思考开关。 */
function resolveThinking(options: any, spec: ModelSpec): { thinkingEnabled: boolean } {
  // 辅助调用（会话标题/压缩）永远走非思考，省时省钱
  if (options?.purpose === 'session-title' || options?.purpose === 'compaction') return { thinkingEnabled: false }
  if (!spec.configurableThinking) return { thinkingEnabled: spec.thinking }
  const effort = options?.reasoningEffort
  if (effort === undefined) return { thinkingEnabled: spec.thinking }
  if (effort === EFFORT_OFF) return { thinkingEnabled: false }
  if (effort === EFFORT_LOW || effort === EFFORT_HIGH || effort === EFFORT_MAX) return { thinkingEnabled: true }
  throw new AdapterLlmError(`deepseek-web 不支持 reasoning effort "${String(effort)}"`, 'UNSUPPORTED_REASONING_EFFORT')
}



/**
 * 出现在末尾即「明显还有下文」的标点：列举 / 分句写到一半停了。
 * 正常写完的回答**不可能**以这些收尾（它们是分隔符，不是终止符）。
 *
 * 0.1.66 补：`；`（全角分号）与 `、`（顿号）在旧实现里都落到了「非标点字符」那条兜底规则上，
 * 被判成完整 —— 而这两个恰恰是最强的「没写完」信号（列举到一半、分句列到一半）。
 * 实测（源码函数直接求值）旧行为：`；` → false、`、` → false，而 `，`/`：`/`;` → true，
 * 同一个文件里两套标准。
 */
const MID_SENTENCE_TAIL = new Set(['，', '、', '；', '：', ',', ';', ':'])

/**
 * 出现在末尾即视为「正常收尾」的标点。
 *
 * ⚠️ `…` 放在这里是**刻意的取舍**：省略号既可能是"话没说完"，也可能是作者有意的收束语气，
 * 两种都常见。判 true 会让一句正常收尾的话被要求"接着写"（模型容易重复一遍），
 * 感知上比偶发漏判更打扰，所以保守放行。真被服务端切断（无 FINISHED）时走 `cutByServer`，
 * 不依赖这条判据。
 */
const COMPLETE_TAIL = new Set(['。', '！', '？', '!', '?', '…', '）', ')', '】', '》', '」', '』', '"', '”', '’'])

/**
 * 启发式：正文是否「在句中被截」。
 * 判据（尾部最后一个非空白字符）：
 *  - 是 CJK 汉字/字母/数字（没有任何标点收尾）→ 大概率被截；
 *  - 是 markdown 强调标记（`**` / `__`）→ 被截在标记中间；
 *  - 是逗号/顿号/分号/冒号 → 明显未完。
 *  正常结束的正文几乎总以句号/问号/感叹号/右引号/右括号/代码块收尾/表格行结尾出现。
 *
 * ⚠️ 这是启发式，**只在"明显没写完"时才敢返回 true**：误判 true 只是白发一次续写请求，
 * 误判 false 却是用户直接丢内容 —— 两种代价不同，所以判据本身要能读懂「分隔符 vs 终止符」。
 */
function looksMidSentence(text: string): boolean {
  const trimmed = text.trimEnd()
  if (trimmed.length === 0) return false
  // F29：短文本（< 40 字）不判「句中被截」——"我在""在吗"这类**完整短答**天然以汉字收尾，
  // 旧判据对它恒真，会白打 1~2 次续写请求。服务端真截断（cutByServer，无 FINISHED）不走
  // 这条判据、仍会续写，所以这里收窄只影响「有 FINISHED 但尾部是汉字」的场景。
  if (trimmed.length < 40) return false
  const last = trimmed[trimmed.length - 1]
  // markdown 标记收尾：`*` `_` `#` `~` `` ` `` 本身可能是「标记被截」，只有成对的一半才算
  if (last === '*' || last === '_' || last === '#' || last === '~' || last === '`') {
    return trimmed.endsWith('**') || trimmed.endsWith('__')
  }
  if (MID_SENTENCE_TAIL.has(last)) return true
  if (COMPLETE_TAIL.has(last)) return false
  // 字母/数字/汉字/其他非标点字符收尾 → 大概率被截
  return /[a-zA-Z0-9\u4e00-\u9fff\u3040-\u30ff]/.test(last)
}

/**
 * 自动续写只对**用户可见的回答**（purpose === 'chat'）生效。
 *
 * F26（2026-09-14 实测）：标题生成 / 上下文压缩这类内部调用天然**不以标点收尾**
 * （标题就是"以汉字结尾"），于是 `looksMidSentence` 对它**恒为真** →
 * 每轮都被判成"句中被截" → 自动发起续写、要求模型"接着写" → 模型把标题重复一遍，
 * 直到续写额度用尽。结果标题变成重复垃圾：实测 13 个会话里 **11 个**中招 ——
 * `"在吗在吗在吗"`、`"AI助手的记忆功能"×3`、`"安装 archify skills"×3`、
 * `"TCP 三次握手原因解析"×3` …（只有走 fallback 的两个标题是正常的）。
 *
 * 续写的本意是"帮用户把被截断的回答写完整"，对内部短文本没有意义，所以按用途白名单收口：
 * 只有 `chat`（或未指定）才续写 —— 将来新增别的内部用途也不会再踩进来。
 */
function allowsAutoContinue(purpose: unknown): boolean {
  return purpose === undefined || purpose === null || purpose === '' || purpose === 'chat'
}

/**
 * 交给 dsh-llm 的**重试策略**（`LlmAdapter.providerRetryPolicy` 的返回值）。
 *
 * 🔴 为什么必须显式声明、**不能返回 undefined**：不声明就用 dsh-llm 的默认策略，其中
 * `maxDelayMs = 10_000`；而我们的限流退避是 **40~117s**。normal 模式下策略一旦发现
 * 「提供方要的延迟 > maxDelayMs」就**直接放弃重试**（`return next()`）⇒ 整轮以 error 结束、
 * 用户得手点「继续」。
 *
 * 实测 2026-09-27 14:35:32（会话日志原文）：
 *   `failure:{code:"RATE_LIMIT", providerRetryAfterMs:49208}` → 默认上限 10s
 *   ⇒ **一次都没重试**，`turn/end` 直接是 error。这就是"自动换号了、但还得我发继续"的根因。
 *
 * 声明之后：提供方要的延迟 ≤ `maxDelayMs` 会被**照单等待并重试**（同一个打开的轮次里重跑
 * 失败步骤，历史保持一致），任务自己接下去 —— 重发时"自动换号"的检查点还会换上可用账号。
 *
 * ---
 *
 * 🔴🔴 **形状必须是「扁平」的，不能包一层 `backoff`**（0.6.3 就栽在这上面，0.6.5 修）：
 *
 * dsh-llm 的取法是 `adapter.providerRetryPolicy(provider) ?? resolveRetryPolicy(undefined, …)`
 * —— 我们一返回对象，右边的 `resolveRetryPolicy` **就不会执行**，也就**没人把
 * `backoff: {…}` 展开成扁平字段**。而运行期的消费方（`dsh-llm-retry`）读的是扁平字段：
 *
 *   ```js
 *   retryPolicyKey(policy)  → [policy.mode, policy.maxRetries, […], policy.initialDelayMs,
 *                              policy.maxDelayMs, policy.jitterRatio]
 *   localDelay(config, …)   → config.initialDelayMs / config.maxDelayMs / config.jitterRatio
 *   ```
 *
 * 写成嵌套时的实况（DSH 会话日志里 `llm/retry` 事件的 `policyKey`）：
 *   `["normal",5,[…],null,null,null]` ← 后三项全是 null，即三个字段 **undefined**
 * ⇒ 两个后果，第二个是致命的：
 *   ① `providerRetryAfterMs > maxDelayMs` 变成 `2000 > undefined` = false ⇒ **"要不要放弃"这条
 *      判断彻底失效**（长封禁的解除时间也会被照单等下去）；
 *   ② 失败**不带** provider 延迟时走 `localDelay()`，`initialDelayMs * 2**n` = `NaN`
 *      ⇒ `delayMs: NaN` ⇒ DSH 写会话事件时校验拒收（`walkJsonValue` 拒绝非有限数）
 *      ⇒ 整轮以 **`UNKNOWN: session event "llm/retry" carries non-JSON-serializable data`** 死掉。
 *      实测 2026-09-27 17:33:51（用户以为是"模型自己停了"）。
 *
 * ⇒ 结论：**要么返回扁平策略（本实现），要么干脆返回 `undefined` 走 dsh-llm 自己的默认策略**
 * （`resolveRetryPolicy` 会替我们规范化）。半吊子的中间形态最危险。
 * `tests/check-llm-retry.mjs` 守这条：断言扁平键齐全、无 `backoff` 嵌套、且 `localDelay` 算得出有限值。
 *
 * 取值理由：
 * - `initialDelayMs` = `FAILOVER_RETRY_MS`：本地退避起点与"能换号"那条路一致；
 * - `maxDelayMs` = `MAX_THROTTLE_RETRY_MS`（117s）：**必须 ≥ 我们可能上报的最大退避**，
 *   否则又回到"要等太久 ⇒ 放弃"。`tests/check-llm-retry.mjs` 守这个不变量；
 * - `maxRetries` = 5（与 dsh-llm 默认一致）：**有界** —— 避免账号真被封时无限打请求。
 *   想更激进可以调大，或改 `mode: 'always'`（无尝试上限）；那会在坏账号上一直重试，默认不开；
 * - `retryableCodes` 与 dsh-llm 默认一致（含 `RATE_LIMIT`、`EMPTY_RESPONSE`）—— 我们只抛这几个码。
 */
export const RETRY_POLICY = Object.freeze({
  mode: 'normal' as const,
  maxRetries: 5,
  // ⚠️ 'AUTH' 是 0.6.8 加进来的，但它**不是**无条件可重试 —— 见下面两档 AUTH 退避：
  // 能换号（自动换号开着 + 账号库里还有可用候选）⇒ 5s 后重发，重发进入适配器时换号检查点
  // 会换上可用账号，整轮任务自己接下去；不能换号 ⇒ 600s > maxDelayMs ⇒ 重试策略直接放弃
  // （重试一个已失效的凭证只会白打请求）。所以"包不包含 AUTH"这个问题的答案由退避值决定，
  // 不由这个数组决定 —— 数组里没有 AUTH 的话，那条 5s 永远没机会被用上。
  retryableCodes: Object.freeze(['EMPTY_RESPONSE', 'AUTH', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT']),
  initialDelayMs: FAILOVER_RETRY_MS,
  maxDelayMs: MAX_THROTTLE_RETRY_MS,
  jitterRatio: 0.2,
})

/** 构造 deepseek-web 适配器（鸭子类型满足 LlmAdapter 契约，无需继承）。 */
export function createAdapter(deps: AdapterDeps) {
  const logger = deps.config.logger
  // 流函数可注入（单测用假流验证自动续写）；缺省走真实网页端实现
  const runStream = deps.streamCompletion ?? streamWebCompletion
  // 图片上传同理可注入（单测验证 ref_file_ids 组装 / 失败告知）；缺省走真实上传
  const uploadImage = deps.uploadImage ?? uploadImageFile

  // 请求闸门：串行 + 最小间隔，覆盖**每一次**模型调用（含 DSH 的会话标题/压缩等辅助调用）。
  // 宿主（index.ts）会注入一个共享实例，好让设置页改完立即生效；缺省自建。
  const gate =
    deps.gate ??
    createRequestGate({
      allowConcurrent: deps.config.allowConcurrent === true,
      minIntervalMs: deps.config.minRequestIntervalMs ?? DEFAULT_MIN_REQUEST_INTERVAL_MS,
      logger,
    })

  const adapter = {
    providerInfo(provider: string) {
      return { id: provider, name: 'DeepSeek 网页版（免费）' }
    },

    /**
     * 重试策略：**必须显式给**（理由见 `RETRY_POLICY` 的注释）——
     * 返回 `undefined` 会落到 dsh-llm 的默认上限 10s，而我们的限流退避是 40~117s，
     * 于是"要等太久 ⇒ 放弃重试 ⇒ 用户手点继续"。
     */
    providerRetryPolicy(_provider: string) {
      return RETRY_POLICY
    },

    /**
     * 图片请求计价：本路由不声明 → undefined（消费者回落到自己的中性估算）。
     *
     * ⚠️ 这个方法**必须有**，不是可选装饰：dsh-llm 的适配器注册表在计量/压缩路径上**无条件**转调
     * `adapter.imageRequestPricing(provider, model)`（见 app.asar 内 LlmAdapterRegistry.imageRequestPricing）。
     * 而本适配器是鸭子类型的**普通对象**、不继承 `LlmAdapter` 基类，基类里那个「默认返回 undefined」的实现
     * 我们拿不到 → 缺了它就抛 `... .imageRequestPricing is not a function`，
     * 于是 basic-compaction-engine 每一步压缩都失败（实测 2026-09-10：69 次，压缩**静默失效**，
     * 长会话不再自动压缩，且只留一条 warn）。
     *
     * 契约：必须**同步、无 I/O**（token meter 每次测量都会调）。
     */
    imageRequestPricing(_provider: string, _model: string): undefined {
      return undefined
    },

    /**
     * 图片请求尺寸预算：DSH 0.4 起的 LlmAdapter 新增契约方法。
     *
     * 网页端按原图上传（不裁不缩），所以直接把归一化图片自身的宽高/字节当作目标上限；
     * 与基类 `LlmAdapter.imageRequestTarget` 的默认实现一致。缺了它，CUA 等调用方
     * `llm.imageRequestTarget()` 会因 `adapter.imageRequestTarget is not a function` 抛错。
     */
    imageRequestTarget(_provider: string, _model: string, image: { width: number; height: number; bytes: number }) {
      return {
        width: image.width,
        height: image.height,
        maxImageBytes: image.bytes,
        imageTargetBytes: image.bytes,
      }
    },

    listModels(provider: string) {
      return Promise.resolve(MODEL_SPECS.map((spec) => modelInfoFor(provider, spec)))
    },

    resolveModel(provider: string, model: string) {
      return Promise.resolve(
        resolvedModelInfo(provider, resolveSpec(model), String(model ?? ''), deps.config.contextWindow),
      )
    },

    /**
     * 运行时契约（dsh-llm 0.1.2-rc.1）：dispatch 前先取「精确模型元数据 + 该次调用的 stream」。
     * 返回的 stream 接收运行时补齐后的 options。
     */
    prepareCall(provider: string, model: string, _signal?: AbortSignal) {
      const spec = resolveSpec(model)
      return Promise.resolve({
        model: resolvedModelInfo(provider, spec, String(model ?? ''), deps.config.contextWindow),
        stream: (options: any) => gatedStream(options),
      })
    },

    stream(options: any): AsyncGenerator<any> {
      return gatedStream(options)
    },
  }

  /** 图片上传缓存：按账号作用域 + TTL + 条数封顶（见 ImageUploadCache 的说明）。 */
  const uploadCache = new ImageUploadCache()

  /**
   * 上一次请求**实际引用**了哪几张图（attachmentId 集合）。
   * 用途只有一个：请求被服务端以 `code 9 / invalid ref file id` 拒掉时，
   * 知道该清掉缓存里哪几条，好让重试时重新上传（见 streamWithImageFallback）。
   */
  let lastImageKeys: Set<string> = new Set()

  /**
   * 上一次**已经上屏过**的截断规模（保留数 + 当时被略过的份数）。
   *
   * 为什么要它：只要历史里的图片内容超过上限，`uploadRequestImages` 每轮都会算出同一条提示 ——
   * 实测 19 分钟里连着上屏 **52 次**（2026-09-21 那个 drawio 配图会话），用户直接问
   * "为啥每次都这么多提示"。同一件事说一遍就够了，重复的只写日志。
   *
   * 🔴 0.1.81 修正了抑制的粒度。0.1.79 用的是 `总条数:保留数` 这个**精确签名**，
   * 而"总条数"几乎每轮都在涨 —— 模型每 `read_image` 一次就多一条内容 ⇒ 签名变了 ⇒
   * 提示照旧每轮上屏（2026-09-22 现场：29 份 → 30 份又来一遍，用户说"频率还是有点高"）。
   * 改成**阶梯**：首次必说明；之后只有"被略过的份数"比上次翻倍（且至少再多 `TRIM_NOTICE_FLOOR`
   * 份）才再说一次。这样一条会话里它是 O(log n) 次，而不是 O(n) 次。
   * 保留数变了（用户改了 `maxRefImages`）⇒ 情况本身变了，重新说明一次。
   */
  let lastTrimNotice: { kept: number; dropped: number } | undefined

  /**
   * 把请求里出现的图片全部上传到网页端并返回 file_id 列表。
   * 失败不致命：记日志后跳过该图（prompt 里仍有 [image attached] 标记，模型会知道有图但看不到）。
   * 但**取消**要照常传播 —— 用户点了停止就不该继续传图，也不该把它降级成"纯文本继续跑"。
   */
  async function uploadRequestImages(
    auth: WebAuth,
    messages: readonly any[] | undefined,
    signal?: AbortSignal,
  ): Promise<{ ids: string[]; keys: string[]; keptKeys: Set<string>; notice?: string }> {
    signal?.throwIfAborted()
    uploadCache.useScope(auth.token)
    const scope = uploadCache.currentScope()
    const refs = collectImageRefs(messages)
    if (refs.length === 0) return { ids: [], keys: [], keptKeys: new Set() }
    // 去重（0.1.66）：同一张图可能在同一份历史里出现多次 —— 用户消息里一次、
    // `read_image` 的工具结果里又一次（工具结果内嵌图片本体），甚至模型对同一个文件
    // 连调两次 read_image。实测本机会话 `install-plugin/session-c1fb8208-*` 里就有
    // 两个 tool/result 各自内嵌同一张 `sha256:23c18a56…`（89962B JPEG）。
    //
    // 为什么必须去重：`attachmentId` 是**内容寻址**（sha256），同一张图必然是同一个 key，
    // 于是缓存命中时会把**同一个 file_id 再推一遍**，请求体变成 `ref_file_ids: [id, id]`。
    // 服务端不接受重复 id（biz_code 9 / invalid ref file id），一旦被拒，
    // 该会话**后续每一轮都会失败**（图留在历史里），只能新开对话。
    //
    // 每个 attachmentId 只产出一个 file id —— 这是最小、也最贴近语义的修法
    // （不同附件即使内容相同，也各有各的 id，不该在这里合并）。
    const seen = new Set<string>()
    const unique: any[] = []
    for (const ref of refs) {
      const key = String(ref?.attachmentId ?? '')
      if (!key || seen.has(key)) continue
      seen.add(key)
      unique.push(ref)
    }
    if (unique.length === 0) return { ids: [], keys: [], keptKeys: new Set() }
    if (!deps.readImage) {
      logger?.warn?.('deepseek-web: 收到图片但附件服务不可用（ctx.attachments），图片被忽略')
      return {
        ids: [],
        keys: [],
        keptKeys: new Set(),
        notice: imageNotice(unique.length, '宿主没有提供附件读取能力（ctx.attachments）'),
      }
    }
    // ── 0.1.77：图片数量阀门 ──────────────────────────────────────────────
    // 图片是**请求级**的（一次请求用一个 `ref_file_ids` 带一批），而网页端对这一批有数量上限。
    // 群友实测报告（2026-09-19）：最后一次成功是 40 张、第一次失败是 52 张 ⇒ 真值在 (40, 52]。
    // 超长会话里这个数字会一路涨，且**去重救不了**：`attachmentId` 是内容寻址的，
    // 重新截图 / 重新渲染的预览图每次内容都变 ⇒ 新 id ⇒ 历史里只增不减。
    // 越过上限后 `biz_code 10 / too many ref file` 会让**该会话此后每一轮都失败** ——
    // 图留在历史里，每轮重发都超标，用户只能丢掉整个会话。所以按时间取最近的 N 张。
    //
    // ⚠️ 标记必须一起收敛（见 protocol.ts 的 classifyBlockImages）：只截 id 不截标记，
    // 模型会以为它收到了那些图，转而对着没送出去的图瞎猜。
    const maxRefImages = deps.config.maxRefImages ?? DEFAULT_MAX_REF_IMAGES
    const overLimit = maxRefImages > 0 && unique.length > maxRefImages
    const kept = overLimit ? unique.slice(-maxRefImages) : unique
    // ⚠️ 0.1.82：keptKeys **不再**预先按裁剪结果算 —— 它会被当成"本轮真的带上的图"
    // 传给 `serializePromptParts`（后者据此写 `[image attached]` / `[earlier image omitted]`），
    // 而**上传失败**的图并没有进 `ref_file_ids` ⇒ 模型以为收到了，转而对着没送出去的图瞎猜。
    // 改成在上传循环里按"成功（含缓存命中）"累计，见下面的 sentKeys。
    // 提示按**阶梯**上屏（见 nextTrimNoticeThreshold）：首次必说明，之后只有被略过的份数
    // 翻倍（且至少再多 TRIM_NOTICE_FLOOR 份）才再说一次。日志照记不误，每轮的截断都能查。
    const dropped = unique.length - kept.length
    const trimNotice =
      overLimit && dropped >= nextTrimNoticeThreshold(lastTrimNotice, kept.length)
        ? imageTrimNotice(unique.length, dropped, kept.length)
        : undefined
    if (trimNotice) lastTrimNotice = { kept: kept.length, dropped }
    if (overLimit) {
      logger?.info?.(
        `deepseek-web: 本请求的图片共 ${unique.length} 张，超过上限 ${maxRefImages} ⇒ 只发最近的 ` +
          `${kept.length} 张（较早的 ${unique.length - kept.length} 张本轮略过）`,
      )
    }
    uploadCache.prune()
    const ids: string[] = []
    const failures: string[] = []
    // 0.1.80：`attempted` 数"真的发起过上传的张数"，`skippedByAuth` 记"因授权失效而放弃的张数"。
    // 只在授权失败时才有值 —— 那个数字要进用户可见的告知语（否则只报 1 张，看着像小事）。
    let attempted = 0
    let skippedByAuth = 0
    /** 真的进了 `ref_file_ids` 的那些 key —— 提示里的 `[image attached]` 只能写在这些图上。 */
    const sentKeys = new Set<string>()
    /** 与 `ids` **同序平行**的 key 数组 —— webapi 的 sentRefIds 按 key 记账需要这个对应关系。 */
    const sentKeyList: string[] = []
    for (const ref of kept) {
      signal?.throwIfAborted()
      const key = String(ref?.attachmentId ?? '')
      const cached = uploadCache.get(key, Date.now(), scope)
      if (cached) {
        ids.push(cached)
        sentKeys.add(key)
        sentKeyList.push(key)
        continue
      }
      attempted += 1
      try {
        const stored = await deps.readImage(ref, signal)
        const mediaType = stored.mediaType || String(ref.mediaType ?? 'image/png')
        const uploadedFile = await uploadImage(
          auth,
          {
            data: stored.data,
            mediaType,
            // 名字必须声明一个服务端支持的图片类型：宿主给 tool/result 内嵌图片的
            // `name` 是**纯 sha256（无后缀）**，实测会被以 code 9 拒（见 imageUploadName）。
            name: imageUploadName(stored.name ?? ref.name, mediaType),
          },
          signal,
        )
        uploadCache.set(key, uploadedFile.fileId, Date.now(), scope)
        ids.push(uploadedFile.fileId)
        sentKeys.add(key)
        sentKeyList.push(key)
      } catch (error: any) {
        if (signal?.aborted) throw error
        const message = String(error?.message ?? error)
        failures.push(message)
        logger?.warn?.(`deepseek-web: 图片上传失败（已降级为纯文本）：${message}`)
        // 0.1.80：授权失效是**全局**的 —— 同一个 token 上传剩下的图必然同样被拒。
        // 继续往下试纯粹是白跑请求：每张图都要先求一次 POW、再发一次上传。
        // 实测（2026-09-21）：14 张图 ⇒ 28 次注定失败的请求，而且这些无效请求
        // 同样暴露在风控下。第一张撞 AUTH 就停，把结论交给接下来的 completion ——
        // 它才是判断"这次凭证到底能不能用"的地方（万一只是单张图的问题，
        // 剩下的图不该被无辜牺牲，所以是 break 而不是 throw）。
        if (error?.code === 'AUTH') {
          skippedByAuth = kept.length - attempted
          logger?.warn?.(`deepseek-web: 图片上传遭遇授权失败，剩余 ${skippedByAuth} 张不再尝试`)
          break
        }
      }
    }
    // 图丢了必须让**用户**看见，不能只写日志（见 imageNotice 的说明）
    const notices: string[] = []
    if (trimNotice) notices.push(trimNotice)
    if (failures.length > 0) notices.push(imageNotice(failures.length, failures[0], skippedByAuth))
    // 这里回传的是**真的带上了**的集合（不是"打算带"的），调用方据此写提示标记
    return { ids, keys: sentKeyList, keptKeys: sentKeys, ...(notices.length > 0 ? { notice: notices.join('') } : {}) }
  }

  /**
   * 图片没能送进模型时的用户可见告知。
   *
   * 为什么必须写进回答：旧实现只 `logger.warn` 然后降级成纯文本，**界面上一声不响** ——
   * 用户会以为「模型看不懂图」，而实际上是图根本没发出去（2026-09-15 实测：本机 09-14
   * 有 36 次上传被服务端以 code 9 unsupported file type 拒绝，当轮 completion 正常
   * FINISHED，界面上看不到任何异常）。模型对外的 `inputModalities` 声明了 image，
   * 丢了却不告知，等于让用户对着一个「假装收到了」的输入提问。
   *
   * 与 F28 同一个原则：只要是「本该处理、但被丢弃」的输入，就必须显式说出来。
   *
   * `skipped`（0.1.80）：授权失效导致中途放弃时，**必须把"剩下的根本没试"说出来**。
   * 否则文案只报 `count`（实际只有第一张），用户会以为"只丢了一张图"、继续等结果，
   * 而真实情况是这一轮的图几乎全废了、且凭证已经不能用。
   */
  function imageNotice(count: number, reason: string, skipped = 0): string {
    // 失败原因可能很长（授权失败那条带整段引导语），截断后再放进正文
    const brief = reason.length > 120 ? `${reason.slice(0, 120)}…` : reason
    const tail =
      skipped > 0
        ? `；第一张被拒后即中止，剩余 ${skipped} 张未再尝试（授权失效是全局的，继续重试只是白跑请求）`
        : ''
    return `\n⚠️ [deepseek-web] 有 ${count} 张图片没能传给模型（${brief}）${tail}，本轮回答只基于文字内容。\n`
  }

  /**
   * 「本轮只带了最近 N 张图」的告知语。
   *
   * ⚠️ 措辞刻意**不带警告符号、也不用「没能」** —— 这是一次**正常的长度控制**，不是失败。
   * 用报错的口吻会让人以为出了问题，而在弄清原因之前，他很可能就把一个本可以继续用的会话丢掉了
   * （这正是 code 10 最恶劣的地方：会话看起来「坏了」，用户唯一出路是丢掉全部上下文）。
   * 所以这句里明确写了「不是错误」。
   *
   * 与上面那条的分工：那条讲「图发失败」（要警惕），这条讲「图按策略没发」（正常）。
   */
  function imageTrimNotice(total: number, dropped: number, kept: number): string {
    return (
      `\n[deepseek-web] 本轮只带了最近 ${kept} 份图片内容，更早的 ${dropped} 份未随请求发送` +
      `（历史累计 ${total} 份）。这里的「份」是**图片内容条目**、不是你贴的张数 ——` +
      '模型每读一次图就会多算一条，所以它远多于你亲手贴的张数。网页端对单次请求能引用的图片数有上限，' +
      '超了整轮都会被拒，因此按时间留最近的这些。正常的内容控制，不是错误。\n'
    )
  }

  /**
   * 图片引用被服务端拒绝时的降级重试（0.1.78）。
   *
   * `code 9 / invalid ref file id` 的恶劣之处是「**带上图就失败**」：图留在 DSH 的消息历史里，
   * 之后每一轮都会重新收集、重新引用、再撞一次 —— 用户除了丢掉整个会话没有别的出路。
   * 所以给它两级自救，每级各只做一次：
   *   ① 丢掉那几条上传缓存 → 重新上传拿新 file_id → 重发
   *   ② 仍被拒 → **不带任何图片**重发，至少让这一轮继续下去（正文里会告知）
   *
   * ⚠️ **只在一次都没吐出内容时才敢重试**：generator 一旦 yield 过，调用方已经收到那部分，
   * 撤回不了（会变成重复输出）。好在服务端的引用校验发生在生成之前，命中这条错误时
   * 一定还没有任何输出 —— `yielded` 守卫是第二道保险，不是判据本身。
   */
  async function* streamWithImageFallback(options: any): AsyncGenerator<any> {
    let attempt = 0
    let current = options
    while (true) {
      let yielded = false
      const inner = streamImpl(current)
      try {
        while (true) {
          const step = await inner.next()
          if (step.done === true) return
          yielded = true
          yield step.value
        }
      } catch (error: any) {
        if (!canRetryImageReject(error, yielded, attempt)) throw error
        attempt += 1
        current = attempt === 1 ? { ...options, __retryImages: true } : { ...options, __skipImages: true }
        logger?.warn?.(
          attempt === 1
            ? 'deepseek-web: 图片引用被服务端拒绝（code 9）—— 丢掉那几张的上传缓存，重新上传后重试一次'
            : 'deepseek-web: 重新上传后图片引用仍被拒（code 9）—— 本轮改为不带图片重发',
        )
      }
    }
  }

  /**
   * streamImpl 的闸门外壳：拿到许可后才真正开始请求，流结束（含被中断/抛错）才释放。
   *
   * ⚠️ 许可在 generator 体**内部**获取 —— 只有真正开始迭代（第一次 next()）才占位，
   * 消费者拿了 generator 却没迭代时不会泄漏名额；流被 abort 时 finally 一定会释放。
   */
  async function* gatedStream(options: any): AsyncGenerator<any> {
    const purpose = typeof options?.purpose === 'string' && options.purpose ? options.purpose : 'chat'
    // 自动轮换账号的检查点（宿主注入；不注入即无操作）。
    // ⚠️ 刻意放在 acquire **之前**：换号要落在"两个请求之间"，不能插进已经起飞的请求里。
    // 宿主侧已自己吞异常，这里再兜一层 —— 换号这种"顺带做的事"绝不该让请求失败。
    try {
      await deps.maybeAutoSwitch?.()
    } catch {}
    // F11：把调用方的取消信号交给闸门 —— 否则「点停止」之后，请求仍会在排队/
    // 等间隔里干等（间隔 2~4s、长休可达 180s），界面停了、闸门还在倒计时。
    const release = await gate.acquire(purpose, options?.signal)
    const startedAt = Date.now()
    // ⚠️ F05（2026-09-12 审计）：在**起飞前**就把账号 id 定下来。
    // 旧实现由宿主在上报时现取 `activeAccountId()`，而这次调用可能飞几十秒 ——
    // 期间用户若切了号，失败/限制就会被记到**切换后的账号**上：
    // 被限制的号反而清白，正在用的号却背了别人的处罚。
    const accountIdAtStart = deps.currentAccountId?.()
    let reported = false
    /**
     * 捕获本轮适配器算出的 token 数（就是下面 yield 出去的 `usage` 事件）。
     * 为什么在这里抓而不是让 streamImpl 再算一遍：**同一组数只能有一个来源**，
     * 两处各算一次迟早会漂（本地统计说 1000、界面用量说 980 这种事最难查）。
     */
    let capturedTokens: {
      inputTokens: number
      outputTokens: number
      reasoningTokens?: number
      serverTotal?: boolean
    } | undefined
    /** 上报一次结果。钩子是宿主给的，它自己负责不抛错；这里再兜一层，别让它影响调用。 */
    const report = (info: { ok: boolean; code?: string; message?: string; mutedUntilMs?: number; throttled?: boolean }): void => {
      if (reported) return
      reported = true
      try {
        deps.noteCall?.({
          purpose,
          ms: Date.now() - startedAt,
          accountId: accountIdAtStart,
          ...(typeof options?.model === 'string' && options.model ? { model: options.model } : {}),
          ...(capturedTokens ? { tokens: capturedTokens } : {}),
          ...info,
        })
      } catch {}
    }
    try {
      // 原样转发每个事件（宿主该收到的都得收到），只在路过时抄一份 `usage`。
      for await (const event of streamWithImageFallback(options)) {
        if (event?.type === 'usage' && event.usage) {
          const input = Number(event.usage.inputTokens)
          const output = Number(event.usage.outputTokens)
          if (Number.isFinite(input) && Number.isFinite(output)) {
            capturedTokens = {
              inputTokens: input,
              outputTokens: output,
              serverTotal: event.usage.serverTotal === true,
              ...(Number.isFinite(event.usage.reasoningTokens)
                ? { reasoningTokens: Number(event.usage.reasoningTokens) }
                : {}),
            }
          }
        }
        yield event
      }
      // 跑完没抛错 = 这次调用成功。宿主会用这个信号清理"已经过期的受限标记"。
      report({ ok: true })
    } catch (error: any) {
      report({
        ok: false,
        ...(typeof error?.code === 'string' ? { code: error.code } : {}),
        ...(typeof error?.message === 'string' ? { message: error.message.slice(0, 300) } : {}),
        ...(Number.isFinite(error?.mutedUntilMs) ? { mutedUntilMs: error.mutedUntilMs } : {}),
        ...(error?.failure?.rateLimitKind === 'throttled' || error?.rateLimitKind === 'throttled' ? { throttled: true } : {}),
      })
      throw error
    } finally {
      release()
    }
  }

  async function* streamImpl(options: any): AsyncGenerator<any> {
    const auth = deps.getAuth()
    if (!hasUsableAuth(auth)) {
      throw new AdapterLlmError(
        '尚未登录 DeepSeek 网页版：请在「设置 → DeepSeek 网页登录」里用浏览器窗口登录，或手动粘贴 userToken。',
        'MISSING_CREDENTIAL',
      )
    }
    // A previously observed account restriction is a local stop condition, not a reason to rotate.
    let restrictionUntilMs: number | undefined
    try {
      restrictionUntilMs = deps.getRestrictionUntilMs?.()
    } catch (cause) {
      throw new AdapterLlmError('无法读取当前账号的限制状态，本次请求未发送。请检查本地账号库后再试。', 'PROVIDER_ERROR', { cause })
    }
    if (Number.isFinite(restrictionUntilMs) && Number(restrictionUntilMs) > Date.now()) {
      const when = new Date(Number(restrictionUntilMs)).toLocaleString('zh-CN', { hour12: false })
      throw new AdapterLlmError(
        `当前账号此前收到服务端限制，本次请求未发送（本地限制记录至 ${when}；不代表服务端解除时间）。请遵循服务方提示。`,
        'ACCOUNT_RESTRICTED',
        { mutedUntilMs: Number(restrictionUntilMs) },
      )
    }
    // 0.1.80：已知**授权失效**的账号，请求根本不发。
    //
    // 现场（2026-09-21）：探活在 22:42 就判定了 token 失效并在账号上留了标记，
    // 但请求路径没人看那块牌子 —— 22:50 仍拿它去跑，14 张图逐个走一次 POW + 一次上传
    // （28 次注定失败的请求）才撞上 AUTH。更要紧的是：**这些无效请求同样暴露在风控下**。
    // 判据本身早就写好了（probe.ts 的 lastProbeFailed），只是没人在请求前调用。
    //
    // ⚠️ 只拦**授权类**失败（见 auth.ts isAuthFailureMessage）：断网 / 超时 / 5xx 不拦，
    // 否则一次网络抖动就会把健康账号锁住。误拦的出口是明确的：重新登录，或点一次
    // 「校验全部」（只读探活，成功即清掉标记）—— 所以错误里要把两句都写上。
    const stale = staleAuthMessage(auth)
    if (stale) {
      // 0.6.8：能自动换号时这里**不是终点** —— 给 5s 短退避让 dsh-llm-retry 立刻重发，
      // 重发进入适配器时会先跑 `maybeAutoSwitch`（就在上面几行），判据是同一个
      // "当前账号不可用"（标记就是靠 `stale` 读出来的）⇒ 死号被换掉、任务自己接下去。
      // 所以文案和退避都要跟着分流，别让用户以为必须手点「继续」或手输密码。
      const canSwap = deps.canFailover?.('auth') === true
      logger?.warn?.(
        `deepseek-web: 跳过请求 —— 该账号登录态已被判定失效（${stale}）` +
          (canSwap ? '；将自动换到另一个可用账号重试' : '；没有可换的账号，需手动切换或重新登录'),
      )
      throw new AdapterLlmError(
        canSwap
          ? `这个账号的登录态已失效（${stale}），本次请求没有发出 —— 正在自动换到另一个可用账号重试……`
          : `这个账号的登录态已失效（${stale}），本次请求没有发出。` +
            '请在「设置 → DeepSeek 网页登录」用浏览器窗口重新登录该账号，' +
            '或点该账号行上的「切换」换一个能用的号；' +
            '若确认它其实还能用，点「校验全部」重新确认一次即可（只读探活，不消耗额度）。',
        'AUTH',
        { providerRetryAfterMs: canSwap ? AUTH_FAILOVER_RETRY_MS : AUTH_GIVEUP_RETRY_MS },
      )
    }
    const spec = resolveSpec(String(options?.model ?? ''))
    const { thinkingEnabled } = resolveThinking(options, spec)

    // 0.1.78：上一轮的图片引用被服务端拒了 ⇒ 先把缓存里那几条丢掉，本轮重新上传。
    // 缓存里的 file_id 可能因为凭证变化 / 服务端回收而失效，重传是最可能奏效的一步。
    if (options?.__retryImages === true && lastImageKeys.size > 0) {
      const removed = uploadCache.invalidate(lastImageKeys)
      lastImageKeys = new Set()
      logger?.warn?.(`deepseek-web: 已丢弃 ${removed} 条上传缓存（它们对应的 file_id 被服务端拒绝过）`)
    }

    // 图片：读取附件 → 上传到网页端 → 用 file_id 随请求引用（网页端看图的实际机制）
    // notice：有图没能送出去时给用户的一句告知（下面会作为正文首段吐出去）
    //
    // `__skipImages`（降级重试的第二级）：连着两次都不被认，就**不带图**再发一次。
    // 宁可这一轮没有图，也不能让会话卡在"每轮都失败"上 —— 那等于整个会话作废。
    const uploaded =
      options?.__skipImages === true
        ? { ids: [], keys: undefined, keptKeys: undefined, notice: undefined }
        : await uploadRequestImages(auth, options?.messages, options?.signal)
    // ⚠️ 0.1.82：`__skipImages`（不带图重发）**绝不能**更新 lastImageKeys ——
    // 它记的是"上一轮那批 key 的 file_id 被服务端拒过"，抹成空集就等于下一轮
    // 又从中毒缓存出发，重演"2 次注定被拒 + 1 次无图"。
    if (uploaded.keptKeys) lastImageKeys = uploaded.keptKeys
    const refFileIds = uploaded.ids

    // 链式投喂需要 prompt 的**结构**（固定头 + 未截断的历史条目）才能算增量，
    // 所以这里取 parts、下面的 params 一起把 entries 传下去（见 context-feed.ts）。
    let promptParts = serializePromptParts({
      system: options?.system,
      messages: options?.messages ?? [],
      tools: (options?.tools ?? []) as ToolSchemaLike[],
      maxChars: deps.config.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS,
      // 「一次一个工具」开关：只换协议指令那一段，其余 prompt 结构不变（**缺省＝串行**）。
      serialToolCalls: deps.config.serialToolCalls !== false,
      // 只对**首轮**传：它才是真正带 ref_file_ids 的那一次（续写轮 refFileIds 传空）。
      // 传了之后，被长度控制略过的图会写成 `[earlier image omitted]` 而不是 `[image attached]`
      // —— 标记与实发必须一致，否则模型会对着没送出去的图瞎猜。
      keptImageKeys: uploaded.keptKeys,
    })
    const prompt = promptParts.full

    const knownNames = new Set<string>((options?.tools ?? []).map((tool: any) => String(tool?.name ?? '')))
    /**
     * 🔴 2026-11-04：把**这一轮真的下发的工具 schema** 交给解析器 —— 扁平形态
     * （`{"name":"write","file_path":…}`）只接受 schema 声明过的键，`meta` 之类信封字段
     * 不再混进 arguments。schema 缺失/未知工具仍保持宽松（未知工具要照实执行、让运行器报错）。
     */
    const toolParamNames = collectToolParamNames((options?.tools ?? []) as ToolSchemaLike[])
    // 自动续写的每一轮用全新的过滤器/守卫实例（上一轮的状态在轮次收尾时已吐净），
    // 否则跨请求的行缓冲会让续写内容与 hold 的尾部乱序。
    let filter = new ToolCallStreamFilter(knownNames, toolParamNames)
    // 思考通道净化器（0.6.28）：此前思考是**原样直通**的，标记既上网页端、又进历史
    // ⇒ 下一轮被当增量重发 ⇒ 变成网页端可见的正文垃圾。见 ReasoningSanitizer 的说明。
    let reasoningSanitizer = new ReasoningSanitizer()
    // 第二道网：模型会模仿 prompt 里的转写格式（`[Tool Result for …]` / `User:` / `Assistant:`…），
    // 把「对话转写」当回答吐出来。这与工具调用标记泄漏是两个独立来源，必须分开防。
    let echoGuard = new TranscriptEchoGuard()
    let systemMarkerFilter = new SystemMarkerStreamFilter()
    // 第四道网：网页端每轮末尾的免责声明（`本回答由 AI 生成…`）不是回答内容，必须剥掉。
    let boilerplate = new BoilerplateFilter()

    let nextIndex = 0
    let textBlock: { index: number; text: string } | null = null
    let textStarted = false
    let reasoningBlock: { index: number; text: string } | null = null
    let reasoningStarted = false
    let toolCallCount = 0
    let finishReason: string | undefined
  // 服务端上报的 token 总量（跨续写轮次累加）。>0 时才信它。
  const usageRounds: {prompt:string; outputChars:number; total?:number}[] = []
    let rejectedProtocol = ''
    let rejectedReason: 'unbalanced' | 'unparsable' | 'oversize' | 'echo' | undefined
  /**
   * 🔴 0.6.39：本轮**至少有一个调用是围栏包裹的**（模型照 0.6.38 的新协议发）。
   *
   * **为什么必须记**：0.6.38 换了协议格式，但**无法验证模型听不听话** ——
   * 裸 JSON 走 fallback 路径同样能执行成功，而我们的轮次**不落 DSH 会话日志**
   * （走插件 → 网页端），`~/.dsh/sessions/` 里查不到原文。
   * ⇒ 只能在解析时记这一笔，由 `webapi` 写进 `feed-decisions.jsonl`。
   *
   * 三态（与 `rejectedProtocol` 同一套模式）：
   *  - `'fenced'`  = 模型照新协议发了围栏
   *  - `'bare'`    = 模型没听话，发的是裸 JSON/XML（走 fallback，功能正常但没验证到围栏）
   *  - `undefined` = 本轮没有发出任何调用（没数据，别当成 false）
   */
  let callShape: 'fenced' | 'bare' | undefined
    let echoedTranscript = false
    /** 被回声守卫砍掉后半段时追加的告知字符数（从 usage 估算里扣掉，别当成模型的输出）。 */
    let echoNoticeChars = 0
    let systemMarkersStripped = false
    /** 本轮是否剥掉了网页端免责声明（`本回答由 AI 生成…`）。 */
    let disclaimerStripped = false

    const openText = (): { index: number; text: string } => {
      if (!textBlock) textBlock = { index: nextIndex++, text: '' }
      return textBlock
    }
    const openReasoning = (): { index: number; text: string } => {
      if (!reasoningBlock) reasoningBlock = { index: nextIndex++, text: '' }
      return reasoningBlock
    }

    const emitCalls = function* (calls: readonly { id: string; name: string; arguments: string }[], fenced?: boolean): Generator<any> {
      // 🔴 0.6.39：记下这批调用是不是围栏包裹的（`undefined` = 本次没发出调用，不覆盖已有值）。
      if (calls.length > 0) callShape = fenced ? 'fenced' : 'bare'
      for (const call of calls) {
        const index = nextIndex++
        toolCallCount += 1
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: call.arguments }
        yield {
          type: 'block-end',
          index,
          block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments },
        }
      }
    }

    try {
      // 图片丢失的告知放在最前面：它是**本次调用的输入状态**，不是回答的一部分，
      // 但界面只有"正文"这一个通道能保证被用户看到（设置页不会自动弹）。
      if (uploaded.notice) {
        const noticeBlock = openText()
        textStarted = true
        yield { type: 'block-start', index: noticeBlock.index, blockType: 'text' }
        noticeBlock.text += uploaded.notice
        yield { type: 'text-delta', index: noticeBlock.index, text: uploaded.notice }
      }
      // ── 自动续写循环 ──
      // 服务端会在句中截断生成（实测：两个窗口共用同一账号时，后来的请求会抢占在生成中的流，
      // 被抢占的流以 FINISHED 收尾）。截断发生时，这里自动发起新请求让模型「接着写」，
      // 并把续写内容无缝拼进同一条回答 —— 等价于用户手动说「继续」，但无需用户参与。
      let rounds = 0
      /** 本步已因「把工具程序写成正文」纠正过一次 —— 只给一次机会，别把请求密度打上去。 */
      let toolCallRetried = false
      let currentPrompt = prompt
      /** 本轮开始前已累计的正文长度（用来量出「这一轮到底吐了多少字」）。 */
      let textLenAtRoundStart = 0
      /** 本轮开始的时刻（用来量出「这一轮到底跑了多久」）。 */
      let roundStartedAt = Date.now()
      for (;;) {
        let roundError: AdapterLlmError | undefined
        const roundUsage: {prompt:string; outputChars:number; total?:number} = {prompt:currentPrompt,outputChars:0}
        usageRounds.push(roundUsage)
        // 每轮重置：finish 标记只反映**本轮**流，累积值会把上一轮的 FINISHED 带进来。
        finishReason = undefined
        textLenAtRoundStart = textBlock?.text?.length ?? 0
        roundStartedAt = Date.now()
        // 0.6.18：只有 chat 才配网页端投喂链；session-title/compaction 等内部调用不该抢链。
        const chatLike = allowsAutoContinue(options?.purpose)
        try {
      for await (const event of runStream(auth as WebAuth, {
        prompt: currentPrompt,
        // 当前账号被限时，由宿主回答"换个号还能不能接着干"。
        // 能 ⇒ webapi 给短退避（而不是解除时间）⇒ 重试策略立刻重发 ⇒
        // 重发时 maybeAutoSwitch 换上可用账号 ⇒ 整轮任务不用人插手就能接下去。
        canFailover: deps.canFailover,
        // 链式投喂用：把结构与 prompt 一起传下去，webapi 才能算出"这一轮新增了哪几条"。
        // 漏传 = 链式模式静默退化成全量（有产物断言守着）。
        // ⚠️ 只有用户可见的 chat 才走链：内部用途（session-title / compaction 等）
        // 也共享同一个 DSH sessionId，传 promptParts 会让它们的条目去撞 chat 的链，
        // 结果每条标题/压缩请求都触发「历史不是严格追加 → 重开链 → 强制换新会话」，
        // 把当前窗口的网页端会话活活冲掉（用户看到"其他窗口/上一句的会话又没了"）。
        ...(chatLike
          ? {
              promptParts: {
                head: promptParts.head,
                entries: promptParts.entries,
                // 重发（replay）时用来省掉固定头 —— 它在会话首条消息里已经给过了。
                // 不传 ⇒ 退回旧行为（整份重发），所以漏传只是"少省一点"，不会错。
                transcript: promptParts.transcript,
                maxChars: deps.config.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS,
              },
            }
          : {}),
        // 链式投喂的决策回执（0.1.63）→ 一行日志。webapi 只在「原因变化」时回调，
        // 所以不会每轮刷屏，但"哪一轮开始不再发增量、为什么"一定看得见。
        onContextFeed: (report) => {
          logger?.info?.(
            report.reason === 'chained'
              ? `deepseek-web: 上下文投喂=链式：本轮只发增量 ${report.promptChars} 字（历史由服务端维护${
                  report.echoDropped > 0 ? `，另略过 ${report.echoDropped} 条模型回声` : ''
                }）`
              : report.reason === 'mode-full'
                ? 'deepseek-web: 上下文投喂=每轮全量：重发完整 prompt'
                : `deepseek-web: 链式投喂退回全量重发（原因=${report.reason}）`,
          )
        },
        thinkingEnabled,
        modelType: spec.modelType,
        refFileIds: rounds === 0 ? refFileIds : [],
        refKeys: rounds === 0 ? uploaded.keys : [],
        signal: options?.signal,
        idleTimeoutMs: deps.config.idleTimeoutMs ?? 120_000,
        // 会话复用：同一账号连续多个回合共用一个网页端会话（见 webapi.ts 的实测判定）
        ...(deps.config.sessionReuseTurns !== undefined ? { sessionReuseTurns: deps.config.sessionReuseTurns } : {}),
        // 🔴 宿主给的 DSH 会话身份（`GenerateOptions.sessionId`，宿主内核类型定义原话是
        // "Session identity stamped by the loop for listener routing"，适配器本该忽略）。
        // 我们借它把"网页端会话 + 投喂链"**按窗口分开** —— 不然换窗口的请求会落进上一个
        // 窗口的会话里（用户报"换窗口就把上下文清一次、网页端还长出 n/n 分支"）。
        ...(typeof (options as any)?.sessionId === 'string' && (options as any).sessionId
          ? { dshSessionId: String((options as any).sessionId) }
          : {}),
        onDeleteSession:
          deps.config.deleteWebSessions === false
            ? undefined
            : (sessionId: string) => {
                // 清理策略由宿主注入（攒批 / 立即 / 不删），缺省退回老行为
                if (deps.sessionCleaner) deps.sessionCleaner.schedule(auth as WebAuth, sessionId)
                else scheduleDeleteSession(auth as WebAuth, sessionId)
              },
        // 🔴 内部请求（不带 promptParts 的 session-title / 压缩）的会话是**脚手架**：
        // `sessionCleanup: keep` 与 `manualOnly` 都拦不住它 —— 那两道只管用户的对话。
        // 不丢它 ⇒ 网页端会凭空多出一个会话（2026-10-02 用户报「就发了一句话、网页版俩窗口」）。
        // ⚠️ 仍然受 `deleteWebSessions === false` 约束：那个开关的语义是"一个都不许删"。
        onDiscardSession:
          deps.config.deleteWebSessions === false
            ? undefined
            : (sessionId: string) => {
                if (deps.sessionCleaner) void deps.sessionCleaner.discard(auth as WebAuth, sessionId)
                else discardSession(auth as WebAuth, sessionId)
              },
      })) {
        if (event.kind === 'thinking' || event.kind === 'text') roundUsage.outputChars += event.text.length
        if (event.kind === 'thinking') {
          // 🔴 0.6.28 之前这里是 `block.text += event.text` 直接透出 —— 思考通道**一道网都没有**。
          // 见 protocol.ts 的 ReasoningSanitizer：只净化和丢弃标记，不提取调用、不报拒绝。
          const clean = reasoningSanitizer.push(event.text)
          if (!clean) continue
          const block = openReasoning()
          if (!reasoningStarted) {
            reasoningStarted = true
            yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
          }
          block.text += clean
          yield { type: 'reasoning-delta', index: block.index, text: clean }
          continue
        }
        if (event.kind === 'text') {
          const out = filter.push(event.text)
          // 第四道网：网页端每轮末尾自动追加的免责声明（不是模型回答）。
          // ⚠️ 必须排在回声守卫**之前**：守卫会扣住「最后一个换行之后」的整行（说明它常在那里），
          // 放到守卫后面就永远看不到被扣住的那行 —— 声明照旧上屏，还会让句中判据每轮误触发。
          const boiled = boilerplate.push(out.text)
          const guarded = echoGuard.push(boiled.text)
          if (guarded.echoed) echoedTranscript = true
          // 第三道网：模型偶尔吐出成串的伪系统标记（<ds_system>…</ds_system> / <system>…</system>），
          // 实测一条消息里出现过 13 个编造调用 ID 的 <ds_system>Tool result…，全是垃圾，必须剥掉
          const cleaned = systemMarkerFilter.push(guarded.text)
          if (cleaned.stripped) {
            systemMarkersStripped = true
            logger?.debug?.('deepseek-web: 已剥离伪系统标记（<ds_system>/<system>）')
          }
          if (cleaned.text) {
            const block = openText()
            if (!textStarted) {
              textStarted = true
              yield { type: 'block-start', index: block.index, blockType: 'text' }
            }
            block.text += cleaned.text
            yield { type: 'text-delta', index: block.index, text: cleaned.text }
          }
          if (out.calls.length > 0) yield* emitCalls(out.calls, out.fenced)
          continue
        }
        if (event.kind === 'status') {
          logger?.debug?.(`deepseek-web: status=${event.value}`)
          continue
        }
        if (event.kind === 'error') {
          if (isContextTooLong(event.message)) {
            throw new AdapterLlmError(`DeepSeek 网页端上下文超限：${event.message}`, 'CONTEXT_WINDOW_EXCEEDED')
          }
          // webapi 层已按语义归类（并发生成 → RATE_LIMIT + retryAfterMs）：
          // 这类错误交给 dsh-llm-retry 自动重发，而不是让整轮直接失败。
          if (event.code === 'RATE_LIMIT') {
            // 两种 RATE_LIMIT 的成因不同，后缀别串台（曾经把「账号节流」说成「另一个窗口正在生成」）；
            // 但**前缀统一叫「网页版限流」** —— 用户只需要知道"被限了、会自动重试"，
            // 机制解释（登录态其实有效、建会话也正常、每轮工具调用都是一次请求……）留在代码注释里。
            const throttled = event.rateLimitKind === 'throttled'
            throw new AdapterLlmError(
              throttled
                ? '网页版限流：发得太频繁，稍后自动重试'
                : '网页版限流：同一账号同时只能生成一条消息，稍后自动重试',
              'RATE_LIMIT',
              {
                ...(event.retryAfterMs !== undefined ? { providerRetryAfterMs: event.retryAfterMs } : {}),
                ...(throttled ? { rateLimitKind: 'throttled' } : {}),
              },
            )
          }
          throw new AdapterLlmError(`DeepSeek 网页端返回错误：${event.message}`, 'PROVIDER_ERROR')
        }
        if (event.kind === 'finish') {
          finishReason = event.reason
          if (typeof event.totalTokens === 'number' && Number.isSafeInteger(event.totalTokens) && event.totalTokens >= 0) {
            roundUsage.total = event.totalTokens
          }
        }
      }
        } catch (error: any) {
          // 续写轮次失败：保留已上屏的部分并正常收尾（正文已经给用户看到一部分，
          // 此时让整轮失败只会更糟）。仅中止（用户取消）向上抛。
          if (rounds > 0) {
            if (options?.signal?.aborted) throw new AdapterLlmError('deepseek-web 请求被调用方取消', 'ABORTED', { cause: error })
            roundError = error instanceof AdapterLlmError
              ? error
              : new AdapterLlmError(`deepseek-web 自动续写失败：${error?.message ?? error}`, 'TRANSPORT', { cause: error })
            logger?.warn?.(`deepseek-web: 自动续写第 ${rounds} 轮失败，保留已输出部分：${roundError.message}`)
          } else {
            throw error
          }
        }
        // ── 轮次收尾：把三层缓冲里 hold 的残余吐净（每轮都做，续写才有正确的拼接基准）──
        //
        // ⚠️ 只有「按流水线反序 flush」还不够：过滤器扣住的最后 ≤24 个字符**从没经过**声明剥离
        // 那一层，而免责声明恰好 23 字 —— 实测整段从尾巴漏出去（会话 6c0dbc47：它是一个只有单个
        // delta 的独立 text 块，跟在工具调用后面）。所以轮末统一走 drainTextPipeline：
        // 反序吐净 + 对残余做一次性剥声明 / 剥伪系统标记。
        // 思考通道收尾：吐出净化器扣住的尾巴（跨包半截标记的 hold-back）。
        // ⚠️ 漏了这一步，被扣住的思考尾巴会**静默消失** —— 用户看到思考区莫名少一截。
        const reasoningTail = reasoningSanitizer.flush()
        if (reasoningTail) {
          const block = openReasoning()
          if (!reasoningStarted) {
            reasoningStarted = true
            yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
          }
          block.text += reasoningTail
          yield { type: 'reasoning-delta', index: block.index, text: reasoningTail }
        }
        const drained = drainTextPipeline(filter, boilerplate, echoGuard, false)
        if (drained.echoed) echoedTranscript = true
        if (drained.disclaimers > 0) disclaimerStripped = true
        const markerPending = systemMarkerFilter.push(drained.text)
        const markerEnd = systemMarkerFilter.flush()
        const tailText = markerPending.text + markerEnd.text
        if (markerPending.stripped || markerEnd.stripped) systemMarkersStripped = true
        if (tailText) {
          const block = openText()
          if (!textStarted) {
            textStarted = true
            yield { type: 'block-start', index: block.index, blockType: 'text' }
          }
          block.text += tailText
          yield { type: 'text-delta', index: block.index, text: tailText }
        }
        if (drained.calls.length > 0) yield* emitCalls(drained.calls, drained.fenced)
        if (drained.rejected) {
          // 协议块解析失败：**绝不**把原始 JSON/标记当正文（Web GUI 会把里面的 `$…$` 渲染成
          // KaTeX 行内公式，用户看到的是「一个字符一行」的乱码，且内容毫无意义）。
          // 只落**元信息**（长度 + 摘要，不落原文，见 dumpRejectedPayload 的说明）；
          // 下面这段截断内容只写进宿主日志、不写盘，方便当场看出"坏在哪一步"。
          dumpRejectedPayload(drained.rejected.raw, drained.rejected.mode, drained.rejected.reason ?? 'unparsable', logger)
          logger?.warn?.(
            `deepseek-web: 工具调用${drained.rejected.mode === 'xml' ? '（XML）' : ''}解析失败` +
              `[${drained.rejected.reason ?? 'unparsable'}]` +
              `，已丢弃 ${drained.rejected.raw.length} 字符（原文不落盘；以下片段仅写入宿主日志）：` +
              drained.rejected.raw.slice(0, 2000),
          )
          // 只有**首轮**的丢弃才触发整步重试；续写轮的丢弃记日志即可
          // （正文已上屏一部分，此时让整轮失败只会更糟）。
          if (rounds === 0) {
            rejectedProtocol = drained.rejected.raw
            rejectedReason = drained.rejected.reason ?? 'unparsable'
          } else {
            // F28：续写轮的丢弃不能全静默 —— 已上屏的正文保留（不整轮重试，原原则不变），
            // 但模型和用户都得知道「这次调用没执行」：否则模型下轮无从重发，
            // 用户只会在网页端看到一段没人处理的乱码（实测 14:29 / 14:52 的 DSML 变体）。
            const notice =
              `\n[deepseek-web] 本次输出的一个工具调用因格式无法解析（${drained.rejected.reason ?? 'unparsable'}）` +
              `被丢弃，该调用未执行；请改用约定的 JSON 格式重发。\n`
            const noticeBlock = openText()
            if (!textStarted) {
              textStarted = true
              yield { type: 'block-start', index: noticeBlock.index, blockType: 'text' }
            }
            noticeBlock.text += notice
            yield { type: 'text-delta', index: noticeBlock.index, text: notice }
          }
        }
        // ── 一轮流结束：判断是否需要自动续写 ──
        const partial = textBlock?.text ?? ''
        const roundChars = partial.length - textLenAtRoundStart
        const maxRounds = deps.config.maxContinuations ?? 2
        // 没收到 `response/status: FINISHED` = 流被服务端切断（不是模型自己写完）。
        // 旧版靠这个信号报 max-tokens；现在用它触发续写 —— 否则截在标点/反引号处（判据看不出
        // 「没写完」）就会**静默**少一段，用户只看到回答末尾莫名其妙没了。
        const cutByServer = finishReason === undefined
        const midSentence = looksMidSentence(partial)
        logger?.info?.(
          `deepseek-web: 第 ${rounds + 1} 轮流结束：[本轮 ${roundChars} 字 / 累计 ${partial.length} 字 / ` +
            `耗时 ${Date.now() - roundStartedAt}ms] finish=${finishReason ?? '(无 FINISHED → 服务端截断)'}` +
            `${midSentence ? '，尾部是句中' : ''}` +
            // F27 诊断：正文 0 字而本轮确实有输出时，多半是内容全走了思考通道
            // （模型把回答写进思考 / 通道错位）。留一行显式提示，下次一眼可判。
            // 0.1.70：旧文案把"正文 0 字"一律说成"内容可能全在思考通道"，读日志的人（含另一个
            // 模型窗口）据此把**健康的调工具轮**当成了故障规模（实测把它们算成了 127 次/天）。
            // 工具调用是被工具过滤器从正文流里取走的 ⇒「正文 0 字 + 有工具调用」是正常形态，必须分开说。
            `${roundChars === 0 && rounds === 0 ? (toolCallCount > 0 ? '（本轮正文 0 字，但已提取到工具调用 —— 正常形态）' : '（本轮正文 0 字、且无工具调用 —— 内容可能全在思考通道）') : ''}`,
        )
        const eligible =
          // F26：只对用户可见的回答续写（见 allowsAutoContinue 的说明）。
          // 少了这一条，标题生成会被无尽续写、标题变成重复垃圾。
          allowsAutoContinue(options?.purpose) &&
          roundError === undefined &&
          deps.config.autoContinue !== false &&
          rounds < maxRounds &&
          toolCallCount === 0 &&
          !options?.signal?.aborted &&
          partial.length > 0 &&
          roundChars > 0 &&
          (midSentence || cutByServer)
        // 0.1.74：另一种「这一轮等于什么都没做」的形态 —— 模型把要执行的程序写进了正文
        // （判据见 protocol.ts 的 looksLikeUnexecutedToolProgram，现场见其注释）。
        // 它与续写**互斥**：续写是"话没说完"，这个是"话说完了、但该发的动作没发出去"，
        // 两者要发的指令完全不同，所以走两条分支。
        // 只给一次机会（toolCallRetried）：纠正不成就正常收尾，不把请求密度打上去。
        const unexecutedProgram =
          !eligible &&
          allowsAutoContinue(options?.purpose) &&
          roundError === undefined &&
          deps.config.autoContinue !== false &&
          rounds < maxRounds &&
          toolCallCount === 0 &&
          !toolCallRetried &&
          !options?.signal?.aborted &&
          partial.length > 0 &&
          looksLikeUnexecutedToolProgram(partial)
        if (!eligible && !unexecutedProgram) break
        rounds += 1
        if (unexecutedProgram) toolCallRetried = true
        logger?.info?.(
          unexecutedProgram
            ? `deepseek-web: 本轮把工具程序写进了正文（零工具调用），已要求它改发工具调用（第 ${rounds}/${maxRounds} 轮）……`
            : `deepseek-web: 回答疑似在句中被截，自动续写（第 ${rounds}/${maxRounds} 轮）……`,
        )
        // 续写/纠正 prompt = 原对话 + 已输出的那一轮（作为 assistant 消息）+ 指令
        promptParts = serializePromptParts({
          system: options?.system,
          messages: [
            ...(options?.messages ?? []),
            { role: 'assistant', content: [{ type: 'text', text: partial }] },
            {
              role: 'user',
              content: [{ type: 'text', text: unexecutedProgram ? TOOL_CALL_RETRY_INSTRUCTION : CONTINUE_INSTRUCTION }],
            },
          ],
          tools: (options?.tools ?? []) as ToolSchemaLike[],
          maxChars: deps.config.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS,
          // 续写轮用**同一份**设置 —— 否则同一会话里首轮串行、续写退回批量，指令来回变。
          serialToolCalls: deps.config.serialToolCalls !== false,
        })
        currentPrompt = promptParts.full
        // 上一轮的过滤器/守卫状态已在上面收尾时吐净；续写用全新实例
        filter = new ToolCallStreamFilter(knownNames, toolParamNames)
        reasoningSanitizer = new ReasoningSanitizer()
        echoGuard = new TranscriptEchoGuard()
        systemMarkerFilter = new SystemMarkerStreamFilter()
        boilerplate = new BoilerplateFilter()
      }
    } catch (error: any) {
      if (error instanceof AdapterLlmError) throw error
      if (options?.signal?.aborted) throw new AdapterLlmError('deepseek-web 请求被调用方取消', 'ABORTED', { cause: error })
      throw new AdapterLlmError(`deepseek-web 流失败：${error?.message ?? error}`, 'TRANSPORT', { cause: error })
    }

    // 0.1.71：回声守卫是「从命中行起砍到结尾」—— 所以「有正文 + 本轮有回声」意味着**后半段很可能被砍掉了**。
    // 不能静默：实测 2026-09-16 17:35（1ceshi 会话 e17f4ccf）两次都因此断在「问题项 4」处，
    // 丢的正是问题项 4、5 与结论，而 turn/end 却是 completed、界面上一个字都没有 ——
    // 用户只能以为"它没说完就停了"。这里补一句告知，让他知道是被过滤而不是模型罢工。
    // **不重试也不续写**：正文已有价值；回声意味着模型正在复读历史，续写大概率又是回声。
    if (echoedTranscript && toolCallCount === 0 && textBlock && textBlock.text.length > 0) {
      const echoNotice =
        '\n\n[deepseek-web] 本轮有一部分「历史回放格式」的内容被过滤（未上屏），回答可能因此不完整。\n'
      textBlock.text += echoNotice
      echoNoticeChars = echoNotice.length
      yield { type: 'text-delta', index: textBlock.index, text: echoNotice }
    }

    // 关闭未闭合的块
    if (reasoningBlock) {
      yield { type: 'block-end', index: reasoningBlock.index, block: { type: 'reasoning', text: reasoningBlock.text } }
    }
    if (textBlock) {
      yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: textBlock.text } }
    }

    const outputChars =
      (textBlock?.text?.length ?? 0) + (reasoningBlock?.text?.length ?? 0) - echoNoticeChars
    let inputTokens = 0, outputTokens = 0
    // 「本轮总 token 是不是服务端口径」——网页端只在小部分响应里上报 `accumulated_token_usage`。
    // 取 `every`（有一轮是估的就算估）：本地统计页要把它当"这组数可不可信"的标签用，
    // 宁可少标（说"估算"但其实有服务端锚点）也不能多标（把估算说成精确值）。
    let serverTotal = usageRounds.length > 0
    for (const round of usageRounds) {
      const estimateOutput = Math.ceil(round.outputChars / 3.2)
      if (round.total !== undefined) {
        const output = Math.min(round.total, estimateOutput)
        outputTokens += output
        inputTokens += round.total - output
      } else {
        serverTotal = false
        outputTokens += estimateOutput
        inputTokens += estimateTokens(round.prompt)
      }
    }
    yield { type: 'usage', usage: { inputTokens, outputTokens, serverTotal,
      ...(reasoningBlock ? { reasoningTokens: Math.min(outputTokens, estimateTokens(reasoningBlock.text)) } : {}) } }

    if (toolCallCount > 0) {
      // 🔴 0.6.39：留痕"这批调用是不是围栏包裹的"（`callShape` 由 `emitCalls` 累加得出）。
      // ⚠️ `undefined` = 本轮没有调用（区别于 'bare'：那是"没听话但执行了"）。
      noteCallShape(callShape ?? 'none', logger)
      yield { type: 'finish', reason: { kind: 'tool-calls' }, callShape }
      return
    }    const hasVisibleText = (textBlock?.text?.length ?? 0) > 0
    if (echoedTranscript) {
      // 已把回声段从可见正文里剔除；这里只留痕，方便事后定位。
      logger?.warn?.('deepseek-web: 模型回声了「对话转写格式」（[Tool Result for …] / User: / Assistant: 等），该段已丢弃、不上屏')
    }
    if (disclaimerStripped) {
      // 网页端在每轮末尾追加的免责声明已经剥掉（它本来会卡在两条回答中间，
      // 而且结尾的「甄别」是汉字 → 会让「句中截断」判据每轮误触发）。
      logger?.info?.('deepseek-web: 已剥离网页端免责声明（本回答由 AI 生成，内容仅供参考，请仔细甄别）')
    }
    if (echoedTranscript && !hasVisibleText && toolCallCount === 0) {
      // 整轮输出就是一段转写回声、没有任何真内容 → 当作空响应重试（与坏掉的调用同一处理）。
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            message: 'DeepSeek 网页端把「对话转写格式」当成回答输出了（已丢弃，未上屏），本次没有产生有效内容。',
            code: 'EMPTY_RESPONSE',
          },
        },
      }
      return
    }
    if (rejectedProtocol) {
      // 调用被丢弃 → **必须报可重试错误**，不管有没有正文。
      //
      // ⚠️ 这里曾经分两种处理：无正文 → 报错重试；有正文 → 只补一句提示、然后**当作正常完成**。
      // 结果是一个很隐蔽的故障：模型先写了半句话、再吐出坏掉的调用 JSON，调用被丢弃后
      // 这一轮**没有任何工具调用** → agent loop 判定回合结束 → 用户看到「说半句就停了」，
      // 而且 turn/end 的 reason 是 `completed`，连报错都看不到（实测 2026-09-10 23:27:13，
      // 症状复现多次，用户反复重启也无法恢复）。
      //
      // EMPTY_RESPONSE 在 dsh-llm-retry 默认可重试集合里 → 自动重发这一步；
      // 重试仍失败时用户看到的是下面这句人话，而不是一段渲染成乱码的 JSON 或一次静默停止。
      //
      // 文案按失败原因分档：实测「回声」是最常见的一种，而它其实是**我们主动拒绝**了
      // 一段历史回放，不是故障——用「格式无法解析」来描述会让用户以为程序坏了。
      const reasonText =
        rejectedReason === 'echo'
          ? '网页端本次输出的是一段历史内容回放（不是真要执行调用），已丢弃并自动重试；无需处理。'
          : rejectedReason === 'unbalanced'
            ? '网页端本次输出被截断，调用没收全，已丢弃并自动重试；无需处理。'
            : '网页端本次的调用格式无法解析，已丢弃并自动重试；无需处理。'
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { message: reasonText, code: 'EMPTY_RESPONSE' },
        },
      }
      return
    }
    // 0.1.70：判据只看**正文**（`hasVisibleText` 在上面已声明）。
    // 旧写法用 `outputChars > 0`，而 `outputChars` 含思考通道 ⇒「思考写了一堆、正文与工具调用
    // 都没有」的轮次会跳过这里、一路落到下面的 stop（＝正常完成）；agent loop 收到"回合干完了、
    // 零个工具调用"就结束回合 —— 用户看到的是"模型莫名停住，只能手动说『继续』"。
    // 实测（2026-09-16）：该形态全局 3/885，但长思考的会话里 2/15；共同成因是**思考不收敛**
    // （实测那一轮思考 11 万字）→ 服务端始终没进入正文阶段 → 流被截断。
    // 报 EMPTY_RESPONSE 会被 dsh-llm-retry 自动重发，比静默停住强。
    // 注：走到这里 toolCallCount 必为 0（上面已对 >0 提前 return）⇒ 不会误伤健康的调工具轮。
    if (!hasVisibleText) {
      const onlyThinking = outputChars > 0
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            message: onlyThinking
              ? 'DeepSeek 网页端本轮没有正文、也没有工具调用（内容可能全落在思考通道 —— 通常是思考不收敛后被截断），已按可重试错误上报'
              : 'DeepSeek 网页端返回了空响应（可能触发频控或长上下文截断）',
            code: 'EMPTY_RESPONSE',
          },
        },
      }
      return
    }
    // 0.1.12：不再报 max-tokens（应用户要求移除「已达到输出 token 上限」提示）。
    // 截断由「自动续写」兜底（绝大多数被无声补全）；续写额度用尽仍被截时，
    // 按正常完成（stop）上报并留痕 —— 用户可手动说「继续」。
    if (textBlock?.text && looksMidSentence(textBlock.text)) {
      if (!allowsAutoContinue(options?.purpose)) {
        // F29：内部用途（标题 / 压缩）的回答天然以汉字收尾 —— 旧版在这里打
        // 「额度已用尽」会让人误判成"标题还在被无尽续写"（实际白名单早就拦住了，
        // 日志里根本没有续写动作行）。按事实分档打日志。
        logger?.info?.(
          `deepseek-web: 内部用途（purpose=${String(options?.purpose)}）的回答以非标点收尾，按约定不自动续写，正常收尾（尾部：${JSON.stringify(textBlock.text.slice(-40))}）`,
        )
      } else {
        logger?.warn?.(
          `deepseek-web: 回答在句中被截且自动续写额度已用尽，按正常完成上报（尾部：${JSON.stringify(textBlock.text.slice(-60))}）`,
        )
      }
    }
    // 🔴 0.6.39：没有工具调用的轮次也记一行 `none` ——
    // 否则"日志里没有这一轮"与"这轮没有调用"分不开（前者是记录坏了，后者是事实）。
    noteCallShape('none', logger)
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  return adapter
}

/** 供 UI 展示的账号摘要。 */
export function describeAuth(auth: WebAuth | undefined): {
  loggedIn: boolean
  display?: string
  capturedAt?: string
  hasCookie: boolean
  hasFingerprint: boolean
  wasmHost?: string
  unverified?: boolean
  tokenLength?: number
  /**
   * cookie 的过期构成（捕获时记下的）。没有记录时为 `undefined`。
   *
   * ⚠️ 展示时务必说清它**不是登录态寿命**：实测真正鉴权用的是 `token`
   * （只发 token 不带 cookie 能通过，只发 cookie 不带 token 直接被拒），
   * 所以这里最晚的到期时间只是"浏览器侧的上界"。
   */
  cookieLife?: CookieLifeSummary
} {
  if (!hasUsableAuth(auth)) return { loggedIn: false, hasCookie: false, hasFingerprint: false }
  let wasmHost: string | undefined
  try {
    wasmHost = auth.wasmUrl ? new URL(auth.wasmUrl).host : undefined
  } catch {
    wasmHost = undefined
  }
  return {
    loggedIn: true,
    ...(auth.user?.display ? { display: maskIdentifier(auth.user.display) } : auth.user?.id ? { display: `id:${maskIdentifier(auth.user.id)}` } : {}),
    ...(auth.capturedAt ? { capturedAt: auth.capturedAt } : {}),
    hasCookie: !!auth.cookie,
    hasFingerprint: !!(auth.hifDliq || auth.hifLeim),
    ...(wasmHost ? { wasmHost } : {}),
    ...(auth.unverified ? { unverified: true } : {}),
    tokenLength: auth.token.length,
    ...(() => {
      const life = summarizeCookieLife(auth.cookieMeta)
      return life ? { cookieLife: life } : {}
    })(),
  }
}
