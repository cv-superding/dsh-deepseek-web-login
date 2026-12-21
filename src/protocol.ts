/**
 * 提示词协议层：
 *  1) 把 DSH 的消息词汇（system / user / assistant / tool-result / reasoning / tool-call）
 *     序列化成网页端可吃的单段 prompt（网页 API 只有 `prompt` 字符串，无 tools 字段）。
 *  2) 工具调用桥：网页模型没有原生 function calling，改用「JSON 协议 + 流式解析」——
 *     指令要求模型只输出 {"tool_calls":[{"name":…,"arguments":{…}}]}，
 *     本模块在流式文本上做 hold-back 扫描，命中即转成 tool-call 块，不命中则原样透传正文。
 */
import { randomUUID } from 'node:crypto'
import { AdapterLlmError } from './auth.ts'

export interface ToolSchemaLike {
  name: string
  description: string
  parameters: Record<string, unknown>
  /**
   * 🔴 DSH 的「延迟加载」标记（`ToolSchema.deferLoading`，官方 0.2.x 契约）。
   *
   * 语义（官方原文）：*Requests deferred loading of the tool definition into model context,
   * independently of whether a tool-addition block records the tool.*
   *
   * 谁会带上它：只有**中途新增**（MCP / 技能加载）的工具 —— harness 的
   * `projectToolUpdates()` 在 `toolDeclarations()` 里给 `history.updates` 里的新增项
   * 补 `{...tool, deferLoading: true}`（`harness/packages/llm/llm/src/content.ts:391`）。
   * 会话起始就存在的工具是基线，**不带**这个标记。
   *
   * 🔴 为什么必须认它：带标记的工具**不能进固定头**。它一旦出现在工具目录里，
   * 新增一个工具就改一次 head ⇒ 投喂链断 ⇒ 全量重发（见 2026-10-14 的取证）。
   * 正确做法是让它们在历史里按需激活，见 `renderDeveloperUpdates()`。
   */
  deferLoading?: true
}

export interface ToolCallRequest {
  id: string
  name: string
  /** 原始 JSON 字符串（DSH ToolCallBlock.arguments 语义）。 */
  arguments: string
}

/** 单次 push/flush 的产出。 */
export interface FilterOutput {
  text: string
  calls: ToolCallRequest[]
  /**
   * 🔴 本次 `push`/`flush` 里发出的调用**是不是用围栏包着的**（0.6.39 加）。
   *
   * **为什么需要这个字段**：0.6.38 把协议改成 ` ```dsh-tool ` 围栏，但**无法验证它是否真的
   * 被模型遵守** —— 裸 JSON 走 fallback 路径同样能执行成功，而我们的轮次**不落 DSH 会话
   * 日志**（走插件 → 网页端），所以 `~/.dsh/sessions/` 里查不到原文。
   * ⇒ 只能**在解析时记一笔**，写进 `feed-decisions.jsonl`，之后一眼能回答
   * 「模型到底听没听话」。
   *
   * 语义：
   *  - `true`  = 至少一个调用是**围栏包裹**的（模型照新协议）
   *  - `false` = 至少一个调用是**裸 JSON/XML**（模型没听话，走 fallback）
   *  - `undefined` = 本次没有发出任何调用
   *
   * ⚠️ 统计口径：**一条调用算一次**（多个调用都是围栏才为 true）。
   */
  fenced?: boolean
  /**
   * 捕获到的协议块**无法解析**（raw = 原文，mode = 标记家族）。
   * ⚠️ 这个字段的意义：绝不再把这种残留当正文吐出去 —— 它既不是模型想说的话，
   * 又会被 Web GUI 的 markdown 渲染器当成垃圾（实测 2026-09：泄漏文本里的
   * `$ErrorActionPreference='…'` 被渲染成 KaTeX 行内公式 → 用户看到「一个字符一行 +
   * 弯引号」的乱码）。调用方据此决定「重试」或「给一句人话提示」。
   *
   * `reason` 区分失败形态，用于诊断（实测日志只留前 400 字符，看不到后半段的坏点）：
   *  - `unbalanced`：块没配平/没收全 —— 多半是流被服务端 60s 上限截断，不是模型写错；
   *  - `unparsable`：块是完整的，但结构不符（漏括号、引号没转义等）；
   *  - `echo`      ：载荷里裹着转写回声（`[Tool Result for …]` 等）—— 模型在**复述历史**，
   *                  不是真在调用。此类**必须丢弃**：实测抓到过一个 8152 字符、含 15 条
   *                  「调用」的载荷，全部是历史回放，执行它等于把旧命令重跑一遍；
   *  - `oversize`  ：超过捕获上限，放弃。
   */
  rejected?: { raw: string; mode: 'json' | 'xml'; reason?: 'unbalanced' | 'unparsable' | 'oversize' | 'echo' }
}

/**
 * 单个工具描述的上限。
 *
 * 2026-09-12 从 400 提到 3200。理由：DSH 实际下发 61 个工具，其中 17 个描述超过 400 字符，
 * 而**被砍掉的恰恰是最要紧的部分** —— `pwsh` 的 3010 字符里有 2610 个字符在讲
 * 「沙箱拒绝（file access denied）是策略判定、不是命令的 bug，别换个方式重试」
 * 「命名管道不可用时 stdio:'pipe' 的 spawn 会报 EPERM，同样别换方式」
 * 「只读沙箱下 .NET 静态调用 / Add-Type / COM / 反射会失败」这类**遇错该怎么办**的指引；
 * `workflow` 的 2500 字符里是 agent() / pipeline() / parallel() 的钩子签名。
 * 把它们砍掉，模型一遇错就只能瞎猜 —— 实测这两个工具正是 rejected.jsonl 里失败最多的。
 */
/**
 * 🔴 2026-11-04（用户实测：首屏仍然太长）：**紧凑工具目录**（默认开）。
 *
 * 现实：宿主给的单个工具描述能到**两千字符**（shell 那个工具把沙箱规则、命名管道、
 * ConstrainedLanguage 全写了进去）。我们原来逐字照发、上限 3,200 —— 十个核心工具就是一万多字符，
 * 比协议本身大四倍。
 *
 * 紧凑模式只保留「这工具干什么」的一句话；参数只留名字与类型（签名行里已经有了）。
 * 长解释在工具报错/结果里会再出现，不必每轮预支。
 * 开关：`DSH_WEB_LOGIN_COMPACT_TOOLS=0` 关掉（回到逐字照发）。
 */
/**
 * ⚠️ **必须每次读环境变量**，不能在模块加载时定成常量：ESM 的 import 会在模块体之前求值，
 * 用例文件里 `process.env.… = '0'` 永远晚一步 ⇒ 测试测不到另一档（2026-11-04 踩过）。
 */
function compactTools(): boolean {
  return String(process.env.DSH_WEB_LOGIN_COMPACT_TOOLS ?? '').trim() !== '0'
}

/** 工具级描述上限：紧凑 220（一句话），详细 3,200（宿主原文照发）。 */
function descriptionLimit(): number {
  return compactTools() ? 220 : 3_200
}

/**
 * 「核心工具」白名单 —— 只有它们值得在**每轮上下文**里都带上完整描述。
 *
 * 依据（2026-09-27 实测）：扫最近 8 个会话的 **826 次真实工具调用**，
 *   pwsh 27.8% / run_code 24.9% / edit 16.9% / read 9.7% / write 8.0% / bash 5.6%
 *   ⇒ **覆盖 90% 的调用只需要这几个**。
 * 其余 50 多个工具（jobs / goal / ralph / workflow / web / subagent / cordis_*…）
 * 在那 8 个会话里**一次都没被调用过**，却每个都在每轮上下文里占几百字符。
 *
 * ⚠️ 分级只压**说明文字**：工具名与参数签名字字不少 ⇒ 模型照样能调用它们，
 * 只是看不到长篇说明（"遇错怎么办"那类指引只对常用工具才值得每轮都带着）。
 * 要调整就把名字增删进这个集合 —— 这是唯一的开关。
 */
/**
 * 长尾工具策略（**只作用于本 provider 发出的提示词**，不动宿主的 profile）：
 *  - `hide`（默认）：只留一张"还有这些工具"的白名单，其余**不列**（模型不会去用它们）；
 *  - `names`：全部长尾只列签名（名字 + 参数），不带描述；
 *  - `full`：老行为（签名 + 描述）。
 *
 * 为什么需要：宿主的实验性 bundle 会带进二十多个工具（团队/会话搜索/终端/ralph/worktree…），
 * 对"用网页版求稳"的场景纯属噪声。**改宿主 profile 是错的做法** —— 那是全局的，
 * 用户切到 API 调别的模型时那些功能就没了；而这里的裁剪**只影响网页版请求**。
 * ⚠️ 模型看不见的工具不会被调用；万一它从历史里学到一个，调用照样能执行（我们只转发）。
 */
type TailMode = 'hide' | 'names' | 'full'

function tailMode(): TailMode {
  const raw = String(process.env.DSH_WEB_LOGIN_TAIL_TOOLS ?? '').trim().toLowerCase()
  if (raw === 'full') return 'full'
  if (raw === 'names') return 'names'
  return 'hide'
}

/** `hide` 档下仍然值得列出来的长尾工具（日常真会用到、参数又不直观的那几个）。 */
const TAIL_KEEP: ReadonlySet<string> = new Set(['web_search', 'web_fetch', 'read_image', 'present'])

const CORE_TOOLS = new Set([
  'pwsh',
  'bash',
  'run_code',
  'read',
  'write',
  'edit',
  'grep',
  'glob',
  'ls',
  'todo_write',
  'skill',
  'present',
  'ask_user_question',
])

/**
 * 长尾工具「一行说明」里那句话的上限。
 *
 * 长尾工具只占**一行**：`` `name(签名)` — 首句 ``（抄 cuckoo 的 `getFormattedJsApiForPrompt`，
 * 它对每个工具就是 `` 1. `read(path)` — 读取文件 ``）。
 * 取**首句**而不是开头 160 字 —— 描述的第一句才是"这工具干什么"，后面的多是用法细节。
 */
const MAX_TAIL_DESCRIPTION_CHARS = 160

/** 工具是否属于核心组（决定描述给多长、要不要带参数说明）。 */
function isCoreTool(name: unknown): boolean {
  return CORE_TOOLS.has(String(name ?? ''))
}

/** 取描述的首句（到第一个句末点），再按上限截断。 */
function tailSentence(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const stop = flat.search(/\.(\s|$)/)
  return truncate(stop >= 0 ? flat.slice(0, stop + 1) : flat, MAX_TAIL_DESCRIPTION_CHARS)
}

/**
 * 长尾工具的**一行**形式：`` `name(签名)` — 首句 ``。
 *
 * 名字、签名、一句话三样都在，但只占一行 —— 长尾工具的价值就是"让模型知道它存在、怎么传参"。
 * ⚠️ 签名认不出来时（`buildToolSignature` 返回 null）不冒险拼一行，只给名字 + 首句，
 * 让模型知道有这个工具、但不会照着残缺签名瞎传参（它会被兜底文案要求去问用户）。
 */
function formatTailTool(tool: ToolSchemaLike): string {
  const signature = buildToolSignature(tool, false)
  /**
   * 紧凑模式：长尾**只留签名，不要描述**。
   *
   * 实测（2026-11-04）：40 个长尾工具里描述占了大头（3,691 → 约 1,700 字符），
   * 而模型要做的判断只是"有没有一个能干这事的工具"—— 名字 + 参数签名就够，
   * 那句 "Read one full unabridged event…" 在调用时也帮不上忙。
   */
  // 是否带描述由**长尾档位**决定（`full` 才带），与"工具描述整体压不压"无关：
  // 两档混用会出现"选了 full 却看不到描述"（2026-11-04 用例当场抓到）。
  if (tailMode() !== 'full') {
    return signature === null ? `\`${tool.name}\`` : `\`${signature.replace(/\s+/g, ' ').trim()}\``
  }
  // 详细模式：描述受 220 上限管 —— 否则一句两万字的描述照样把目录撑爆
  const sentence = truncate(tailSentence(String(tool.description ?? '')), descriptionLimit())
  if (signature === null) return `\`${tool.name}\` — ${sentence}`
  return `\`${signature.replace(/\s+/g, ' ').trim()}\` — ${sentence}`
}

/**
 * 工具目录（一节）的总预算。
 *
 * 2026-09-12 从 24_000 提到 56_000。理由：实测 DSH 下发 61 个工具、不截描述时共需
 * **50,942 字符**，旧预算只装得下 35 个。更糟的是**截断是按字母序发生的**（工具按名排序），
 * 于是 `write`(w)、`web_search`、`web_fetch`、`subagent`、`todo_write`、`skill`、`read_image`、
 * 全部 `ssh_*`/`sftp_*` 被砍，而极少用的 `db_tx_rollback`、`db_list_connections` 反而留下。
 * 取 56_000 留约十分之一余量（够再添几个中等大小的工具）；再超就走下面的"列出名字"兜底。
 * 不至于撑爆上下文：DeepSeek 网页端上下文 1M token，而实际生效的 maxChars 是
 * **150 万字符**（`index.ts` 的 `maxPromptChars` 默认值；这里 12 万那个旧注释已过时 ——
 * 2026-09-13 核对时发现写的还是旧默认值，容易让人误判 prompt 体量）。
 */
const MAX_TOOLS_SECTION_CHARS = 56_000
const HOLD_BACK_CHARS = 24
const MAX_CAPTURE_CHARS = 256 * 1024

/** 工具调用协议指令（固定文本，进 prompt 前缀，保持前缀缓存友好）。 */
/**
 * head（system + 工具协议 + 工具目录）在 prompt 里最多占的比例。
 * 0.62 是 0.1.33 调的：实测 61 个工具时 head 约 6.35 万字符，而 0.45 × 12 万 = 5.4 万装不下。
 * 转写仍余约 5.6 万字符 —— 历史可以截，工具定义不可以。
 */
const HEAD_RATIO = 0.62
/** 协议段拼接时的固定开销（换行、`---` 分隔、省略标记等）。 */
const PROTOCOL_SLACK_CHARS = 96

export const TOOL_PROTOCOL_INSTRUCTIONS = `# Tool Calling Protocol

To call a tool, write one line that begins with LIDOW: followed by exactly one JSON object, nothing else on that line:

LIDOW:{"name":"<tool-name>","arguments":{<json-arguments>}}

Rules:
1. One call per line. To run several tools, put each on its own LIDOW: line (a batch is allowed; usually exactly one).
2. Stop immediately after the last LIDOW: line. The runner executes the call(s) and returns the results to you as the next message.
3. Never fabricate, guess, or simulate tool output — always wait for the real result.
4. When no tool is needed, answer normally in plain text and do NOT write any LIDOW: line.
5. "arguments" must be valid JSON: double-quoted strings, no trailing commas. Escape inner double quotes as \", never put a real line break inside a value (write \n), escape Windows backslashes as \\ (e.g. "C:\\Users\\me"), and close every brace — one missing "}" discards the call.
6. LIDOW: is the form to use — do NOT wrap the object in a markdown fence. Do NOT use XML/HTML-like markup instead: no angle-bracket tags (no <tool_calls>, <invoke>, <parameter>), and **never emit DSML**, i.e. the private delimiter-prefixed variants of the web model: not executed here, rendered as literal garbage.
7. Always answer in the same language the user writes in (the JSON itself is language-neutral).
8. NEVER reproduce the transcript. Do not restate previous turns, "[Tool Result …]" blocks, tool output, or the current prompt. Emit ONLY the calls you want to run right now.
9. Keep each batch SMALL — at most 3 calls, prefer exactly 1. Long payloads come out malformed most often.
10. Each call must run on its own: no shared shell variables, no dependence on another call in the same batch.`

/**
 * 「一次只调用一个工具」版协议指令 —— **0.5.0 起的默认**（用户可在「请求控制」页切回批量）。
 *
 * 只有 rule 1 / 2 / 9 / 10 不同（rule 2 在串行模式下按**单数**写：确实只有一个调用）。
 * rule 3~8 **必须与上面那份逐字相同** —— 那几条是 JSON 正确性的防线
 * （转义、换行、不许复述转写…），跟批量无关，改一处忘另一处就会让其中一版丢掉防线。
 * `tests/check-tool-serial.mjs` 断言这两段逐字一致。
 *
 * ⚠️ 这是**引导模型**，不是强制：我们只改发给模型的文本，不拦截、不改写模型输出的
 * tool_calls（那会破坏 DSH 的工具执行链路 —— 它从我们转发的事件里解析调用）。
 * 模型偶尔仍可能发多个，那种情况下 DSH 照旧并行执行。文案里刻意不写"会被拒绝"，
 * 因为我们确实不拒绝 —— 写了就是撒谎，模型学会忽略之后这条指令就废了。
 */
export const SERIAL_TOOL_PROTOCOL_INSTRUCTIONS = `# Tool Calling Protocol

To call a tool, write one line that begins with LIDOW: followed by exactly one JSON object, nothing else on that line:

LIDOW:{"name":"<tool-name>","arguments":{<json-arguments>}}

Rules:
1. Exactly ONE LIDOW: line per message — one call, never a batch.
2. Stop immediately after the LIDOW: line. The runner executes the call and returns the result to you as the next message.
3. Never fabricate, guess, or simulate tool output — always wait for the real result.
4. When no tool is needed, answer normally in plain text and do NOT write any LIDOW: line.
5. "arguments" must be valid JSON: double-quoted strings, no trailing commas. Escape inner double quotes as \", never put a real line break inside a value (write \n), escape Windows backslashes as \\ (e.g. "C:\\Users\\me"), and close every brace — one missing "}" discards the call.
6. LIDOW: is the form to use — do NOT wrap the object in a markdown fence. Do NOT use XML/HTML-like markup instead: no angle-bracket tags (no <tool_calls>, <invoke>, <parameter>), and **never emit DSML**, i.e. the private delimiter-prefixed variants of the web model: not executed here, rendered as literal garbage.
7. Always answer in the same language the user writes in (the JSON itself is language-neutral).
8. NEVER reproduce the transcript. Do not restate previous turns, "[Tool Result …]" blocks, tool output, or the current prompt. Emit ONLY the calls you want to run right now.
9. Do NOT batch. Emit one call, stop, and wait for its real result before deciding the next step. Needing several tools means several successive messages, one call each — the user has turned batching off for this session, so a multi-call array works against them.
10. A call MAY build on the previous step's result — read what came back and use it. But never invent a result you have not received.`

/**
 * 本次请求该用哪一份协议指令。
 *
 * ⚠️ 参数缺省仍是批量版（纯函数层），但**调用方传的是 `config.serialToolCalls !== false`**
 * ⇒ 实际默认是**串行版**（0.5.0 起改的默认）。别只看这里就以为默认是批量。
 */
export function toolProtocolInstructions(serial?: boolean): string {
  return serial === true ? SERIAL_TOOL_PROTOCOL_INSTRUCTIONS : TOOL_PROTOCOL_INSTRUCTIONS
}

/** 判定「这是一段要执行的程序」的最小长度：短于它的多半只是行内提及某个 API。 */
const MIN_TOOL_PROGRAM_CHARS = 80

/**
 * 围栏 info string 是这些 ⇒ 该块是「一段要执行的命令」，而不是解释性代码。
 *
 * issue #14：网页渠道下模型把要跑的 shell 命令贴进了正文（```pwsh + curl.exe …），
 * 那一轮 `toolCallCount` 仍是 0，`eligible` 分支也救不了它（正文以完整句子收尾，
 * 不是 midSentence / cutByServer）⇒ 两条判据都不满足 ⇒ break ⇒ 回合被判 completed。
 * 用户看到的是「它说了要去做，然后什么都没做」，而且下一轮会被历史里的假命令继续带偏。
 *
 * shell 块是 agent 场景里最自然的这种形态，比 `tools.<name>(` 常见得多 —— 所以单独认。
 */
const SHELL_FENCE_LANGUAGES = new Set(['pwsh', 'powershell', 'ps1', 'bash', 'sh', 'shell', 'zsh', 'fish', 'cmd', 'bat'])

/**
 * shell 块的长度下限，与 PTC 的 80 字符不同：`ls -la` 本身就是一个真命令。
 * 有误判代价，但方向是安全的：多打一次纠正请求，比静默什么都不做便宜得多。
 */
const MIN_SHELL_COMMAND_CHARS = 2

/** `bash`、`bash title=x`、`language-bash` 都算 shell 块。 */
function isShellFence(infoString: string): boolean {
  const name = (infoString.trim().toLowerCase().split(/[\s,;:]/)[0] ?? '').replace(/^language-/, '')
  return SHELL_FENCE_LANGUAGES.has(name)
}

/** 每一条 shell 的注释写法：`#`（POSIX/PowerShell）、`//`、`::` 与 `rem`（cmd/bat）。 */
const SHELL_COMMENT = /^(?:#|\/\/|::|rem(?:\s|$)|<#)/i

/**
 * 至少一行是「命令」，而不是空行或注释。
 *
 * cmd/bat 用 `::` 与 `rem` 注释、PowerShell 还多一个块注释 `<# … #>`：只认 `#`/`//` 的话，
 * 一个全是注释的 ```cmd 或 ```pwsh 块会被判成「要执行的命令」，与「纯注释块判假」这条
 * 自相矛盾（复核实测：`:: 只是注释`、`rem 说明`、`<# … #>` 都返回 true）。
 */
function hasExecutableLine(body: string): boolean {
  // PowerShell's `<# … #>` block comment spans lines, so it is removed first — a body that
  // is one long block comment has no command line.
  const withoutBlockComments = body.replace(/<#[\s\S]*?#>/g, '')
  return withoutBlockComments.split('\n').some((line) => {
    const trimmed = line.trim()
    return trimmed.length > 0 && !SHELL_COMMENT.test(trimmed)
  })
}

/**
 * 检测「模型把工具程序写成了正文」——而不是作为工具调用发出。
 *
 * 现场一（2026-09-17 11:00，`--F-Code-DSH-Code-gongji--`）：第三方 preset 的 `tool-bootstrap.mjs`
 * 注入 PTC 说明「所有动作必须通过 run_code 写 TypeScript 程序完成」，模型把 code 参数原样贴进正文，
 * 三轮里 `toolCallCount` 始终为 0 ⇒ 回合结束 ⇒ 用户看到「它停下来了」。
 *
 * 现场二（issue #14，2026-10-05，`session-bcee8d6a`）：模型把**要执行的 shell 命令**写进 ```pwsh 围栏
 * 当正文（`curl.exe -s -m 10 ".../api/status"`），本轮零工具调用、正文以完整句子收尾 ⇒ 上面的
 * `eligible` 分支（要求 midSentence / cutByServer）不成立，而当时的判据只认 `tools.<name>(` ⇒ 同样静默
 * 判定 completed。
 *
 * 判据（命中其一）：
 *   1. 正文里出现**围栏代码块**且块内含 `tools.<name>(…)` 形态的调用 —— PTC 程序体的特征；
 *   2. 围栏的 info string 是 **shell 语言**（见 SHELL_FENCE_LANGUAGES）且块内有非注释内容 ——
 *      「把要跑的命令贴进正文」的形态；
 *   3. 没有任何围栏时，只认带 `await` 的 `tools.<name>(`，更严格，免得把「提到某个 API」错判成「写了程序」。
 *
 * ⚠️ 这**只是判据**：调用方还要确认「本轮零工具调用」，否则健康的程序化调用轮会被误伤。
 * 误判的代价是多打一次网页端请求；漏判的代价是那一轮等于什么都没做，而且会自我强化
 * （下一轮照抄正文里的假命令）—— 所以宁可偏宽，但不宽到认不出「这确实是一段 shell」。
 */
export function looksLikeUnexecutedToolProgram(text: string): boolean {
  const source = String(text ?? '')
  if (!source) return false
  const blocks: Array<{ language: string; body: string }> = []
  const fence = /```([^\n]*)\n([\s\S]*?)```/g
  let match: RegExpExecArray | null
  while ((match = fence.exec(source)) !== null) blocks.push({ language: match[1], body: match[2] })
  if (blocks.length === 0) {
    return /await\s+tools\.[A-Za-z_$][\w$]*\s*\(/.test(source)
  }
  return blocks.some((block) =>
    (block.body.length >= MIN_TOOL_PROGRAM_CHARS && /tools\.[A-Za-z_$][\w$]*\s*\(/.test(block.body))
    || (isShellFence(block.language) && block.body.trim().length >= MIN_SHELL_COMMAND_CHARS && hasExecutableLine(block.body)),
  )
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max - 3)}...`
}

/**
 * 参数级描述的截断长度。
 *
 * 紧凑签名保留的是「参数名 + 类型 + 必填性」—— 那是模型写出正确 arguments 的**最小信息集**。
 * 参数描述是锦上添花：第 160 字符之后通常是举例或边角说明（`path` 这类参数压根没有），
 * 砍掉它比砍掉工具级描述划算得多 —— 工具级描述里藏的是「遇错怎么办」。
 */
/**
 * 参数说明上限：紧凑 0（不发），详细 160。
 * 名字与类型在签名行里已经有了，参数说明只是散文。
 */
function paramDescLimit(): number {
  return compactTools() ? 0 : 160
}

/** 嵌套展开的深度上限：异常 schema（自引用、深层嵌套）不该把工具目录撑爆。 */
const MAX_SIGNATURE_DEPTH = 4

/** `parameters` 是对象时才当映射用（`parameters: []` 这类异常值直接忽略）。 */
function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/**
 * 「标准 JSON Schema 包裹」形态的顶层关键字。顶层**只**出现这些键 ⇒ 是
 * `{type:'object',properties:{…},required:[…]}` 包裹；出现别的键 ⇒ 那些键就是参数名。
 */
const SCHEMA_TOP_KEYS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'description',
  'title',
  'default',
  'examples',
  '$schema',
  'definitions',
  '$defs',
])

/**
 * `parameters` 是「标准包裹」还是「DSH 扁平写法」。
 *
 * ⚠️ 两种都得认（2026-09-27 读 `@deepseek-ai/dsh-tools/lib/index.js` 的 `schemaOf()` 确认）：
 * 它把工具定义里的 `parameters` **原样透传**给 provider，不做任何规范化。而 DSH 自家工具
 * 清一色写**扁平**形态 —— 顶层键直接是参数名、`required: true` 写在参数自己身上：
 *
 *     parameters: { command: { type: 'string', required: true, description: '…' },
 *                   description: { type: 'string', required: true, description: '…' } }
 *
 * 常见的标准包裹形态仍要支持（第三方工具可能按 OpenAI 惯例写）。
 */
function isWrappedSchema(node: Record<string, unknown>): boolean {
  const properties = asRecord(node.properties)
  if (!properties || Object.keys(properties).length === 0) return false
  // `properties` 的**每个值都必须是对象**（标准 JSON Schema 必然如此）。少了这层判断，
  // 一个"恰好叫 properties、类型是 string"的普通参数（值形如 `{type:'string', required:true}`，
  // 它的**值**是 `'string'` / `true`）会被误判成包裹形态 ⇒ 发出去的参数名变成 `type` / `required`。
  if (!Object.values(properties).every((value) => asRecord(value) !== null)) return false
  return Object.keys(node).every((key) => SCHEMA_TOP_KEYS.has(key))
}

/** 参数自己身上的必填标记（DSH 扁平写法）。 */
function isRequiredParam(def: unknown): boolean {
  return asRecord(def)?.required === true
}

/** 读参数描述并压平空白。 */
function paramDescription(schema: unknown): string {
  const description = asRecord(schema)?.description
  return typeof description === 'string' ? description.replace(/\s+/g, ' ').trim() : ''
}

/**
 * 渲染**一层参数映射**（`{参数名: 定义}`）→ `['a: string', 'b?: number']`。
 *
 * ⚠️ `depth` 必须**由调用方透传**。第一版在这里硬编码了 `1`，于是每下沉一层深度就重置，
 * `MAX_SIGNATURE_DEPTH` 完全失效 —— 深层嵌套（甚至自引用 schema）会一路展开到栈溢出，
 * 再被 catch 吞掉，表现为"莫名其妙回退到原始 JSON"。
 */
function renderParamMap(map: Record<string, unknown>, requiredList: readonly string[], depth: number): string[] {
  const fromList = new Set(requiredList)
  return Object.entries(map).map(([name, def]) => {
    const required = fromList.has(name) || isRequiredParam(def)
    return `${name}${required ? '' : '?'}: ${renderParamType(def, depth)}`
  })
}

/**
 * 渲染一个参数的类型表达式：`string` / `T[]` / `{a: T, b?: U}` / `"x" | "y"`。
 *
 * 认不出来的形态一律退化成 `any` —— 签名本身永远合法。只有整份 parameters
 * 都不敢降级时，才由 `buildToolSignature` 返回 null 让调用方回退到原始 JSON。
 */
function renderParamType(schema: unknown, depth: number): string {
  const node = asRecord(schema)
  if (!node) return 'any'
  if (depth > MAX_SIGNATURE_DEPTH) return 'any'

  // 枚举是**值**联合（带引号），anyOf/oneOf 是**类型**联合（不带）—— 别混。
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    return node.enum.map((value) => JSON.stringify(value)).join(' | ')
  }
  const variants = Array.isArray(node.anyOf) ? node.anyOf : Array.isArray(node.oneOf) ? node.oneOf : null
  if (variants && variants.length > 0) {
    const rendered = variants.map((item) => renderParamType(item, depth + 1))
    return [...new Set(rendered)].join(' | ')
  }

  const declared = typeof node.type === 'string' ? node.type : ''
  if (declared === 'array' || (!declared && node.items !== undefined)) {
    const item = renderParamType(node.items, depth + 1)
    // 联合类型必须加括号：`(string | number)[]`，否则读成 `string | number[]`。
    return item.includes('|') ? `(${item})[]` : `${item}[]`
  }

  const properties = asRecord(node.properties)
  if (declared === 'object' || properties) {
    const inner = properties ? renderParamMap(properties, [], depth + 1) : []
    // 只渲染"有实质约束"的 additionalProperties。`false` / `true` 都不渲染 ——
    // 模型的默认心智就是"只传列出来的键"，为它们多写一行纯属噪音。
    // ⚠️ 这段必须在 `properties` 为空时也跑：只有 `additionalProperties` 而没有
    // `properties` 的 object 参数，第一版会提前 `return 'object'` 把约束丢掉。
    const extra = asRecord(node.additionalProperties)
    if (extra) inner.push(`[key: string]: ${renderParamType(extra, depth + 1)}`)
    if (inner.length === 0) return 'object'
    return `{${inner.join(', ')}}`
  }
  return declared || 'any'
}

/**
 * 把工具参数渲染成紧凑签名（0.6.0）：
 *
 *     read_file(file_path: string, offset?: number, limit?: number)
 *       file_path: Path to read, resolved by the filesystem backend.
 *
 * 为什么值得做：原先直接贴 `JSON.stringify(parameters)`。那串文本里**结构性样板**占了大头
 * —— 每个参数都要套一层 `{"type":"…","description":"…"}`、键名与类型值全带引号，
 * 而模型写出 arguments 真正需要的只是**参数名、类型、必填性**。
 *
 * ⚠️ 返回 `null` = "这份 parameters 不敢降级"，调用方必须回退到原始 JSON：
 * 宁可多花字符，也不能让模型看不见参数。
 *
 * @param withParamDocs 是否附上每个参数的说明。核心工具传 `true`，长尾工具传 `false`
 *   —— 签名里已经有参数名、类型、必填性，那是模型写出正确 arguments 的**最小信息集**。
 */
export function buildToolSignature(tool: ToolSchemaLike, withParamDocs = true): string | null {
  try {
    const node = asRecord(tool.parameters)
    if (!node) return `${tool.name}()`

    const wrapped = isWrappedSchema(node)
    const map = wrapped ? (asRecord(node.properties) as Record<string, unknown>) : node
    const requiredList =
      wrapped && Array.isArray(node.required)
        ? node.required.filter((key): key is string => typeof key === 'string')
        : []

    const args = renderParamMap(map, requiredList, 1)
    if (args.length === 0) {
      // 空对象 = 真的没有参数。**有键却渲染不出参数**说明形态没认出来 ⇒ 必须回退到原始 JSON：
      // 悄悄发一个 `name()` 会让模型以为这工具不要参数，比多花字符糟得多。
      return Object.keys(node).length === 0 ? `${tool.name}()` : null
    }

    /**
     * 紧凑模式：从签名里去掉**只在被拒后才用**的那两个参数
     * （`sandbox_permissions` / `justification`）。它们每个约 120 字符，十个工具就是一千二，
     * 而模型平时根本不该主动传 —— 真被沙箱拦了，宿主的报错会告诉它怎么办。
     * ⚠️ 只是**不展示**，不影响调用：模型若从别处得知，传了也照收。
     */
    const hidden = new Set(compactTools() ? ['sandbox_permissions', 'justification'] : [])
    const kept = args.filter((arg) => !hidden.has(arg.split(':')[0].replace('?', '').trim()))
    const lines = [`${tool.name}(${kept.join(', ')})`]
    // 长尾工具不带参数说明（`withParamDocs=false`）—— 那是它们体积的另一半。
    // 紧凑模式上限为 0 ⇒ 一行参数说明都不发（名字 + 类型在签名行里）
    const limit = paramDescLimit()
    if (withParamDocs && limit > 0) {
      for (const [name, def] of Object.entries(map)) {
        const description = paramDescription(def)
        if (description) lines.push(`  ${name}: ${truncate(description, limit)}`)
      }
    }
    return lines.join('\n')
  } catch {
    return null
  }
}

/**
 * 渲染工具目录。
 *
 * 结构（0.6.2）：
 *
 *     ## Available tools   ← 核心工具：一段一个（`### 名字` / 完整描述 / 紧凑签名 / 参数说明）
 *     ## Other tools       ← 长尾工具：**一行一个** —— `` - `name(签名)` — 首句 ``
 *
 * 长尾用一行格式是抄 cuckoo 的（它的 `getFormattedJsApiForPrompt` 对每个工具就是
 * `` 1. `read(path)` — 读取文件 ``）：同样三样信息（名字 / 签名 / 一句话），
 * 三行能装下的，一行就够 —— 而 61 个工具里有 48 个是长尾。
 *
 * ⚠️ **两级都保留工具名与参数签名** ⇒ 模型照样能调用长尾工具，只是看不到长篇说明。
 */
export function buildToolSection(
  tools: readonly ToolSchemaLike[] | undefined,
  maxChars: number = MAX_TOOLS_SECTION_CHARS,
): string {
  if (!tools || tools.length === 0) return ''
  // 🔴 延迟加载的工具（`deferLoading: true`）**不进固定头**。
  // 它们由历史里的 `[Tool added: …]` 块按需激活（见 renderDeveloperUpdates）。
  // 判据：只要它们出现在目录里，中途新增一个工具就会改 head ⇒ 投喂链断 ⇒ 全量重发。
  const immediate = tools.filter((tool) => tool?.deferLoading !== true)
  // 🔴 **失效保护**：全被标成延迟项时**回退到渲染全部**。
  //
  // 什么时候会全被标上：harness 的 `toolDeclarations()` 以 `history.tools`
  // （本次会话序列起始时的活动工具表）为基线，只给**之后新增**的补 `deferLoading`。
  // 若基线为空、而当前工具全都算"新增"，就会全部带标记。
  //
  // 取舍写清楚：**目录为空 = agent 完全不能用工具**，这比"head 会变 ⇒ 链断"严重得多。
  // 所以宁可牺牲这一次的链稳定性，也不允许发一份没有工具目录的提示词。
  const usable = immediate.length > 0 ? immediate : tools
  const parts: string[] = ['', '## Available tools']
  // 预算取「内置上限」与「调用方给的额度」的较小值。
  // 调用方（serializePrompt）会按剩余空间算一个动态额度传进来 —— 见下面 F18 的注释。
  let budget = Math.max(0, Math.min(MAX_TOOLS_SECTION_CHARS, maxChars))

  const coreTools = usable.filter((tool) => isCoreTool(tool?.name))
  const tailTools = usable.filter((tool) => !isCoreTool(tool?.name))

  /**
   * 预算用尽时的兜底：**必须把剩下的工具名说出来**，并明确要求别猜参数。
   * 旧写法只有一句 "(remaining tools omitted for length)"，模型连"还有哪些工具存在"
   * 都不知道，只能盲猜名字和参数 —— 实测 61 个工具里 26 个就是这样静默消失的。
   */
  const omittedNotice = (rest: readonly ToolSchemaLike[]): string => {
    const names = rest.map((item) => String(item?.name ?? '')).filter(Boolean)
    return (
      `\n(⚠️ The following ${names.length} tools are NOT described above (omitted for length): ` +
      `${names.join(', ')}. If you need one of them, ask the user for its exact parameters — ` +
      'do NOT guess them.)'
    )
  }

  // ① 核心工具：一段一个，带完整描述与参数说明
  for (let index = 0; index < coreTools.length; index += 1) {
    const tool = coreTools[index]
    // 优先紧凑签名；只有 schema 不敢降级时才贴原始 JSON（见 buildToolSignature 的注释）。
    const signature = buildToolSignature(tool, true)
    let parametersText = signature ?? ''
    if (signature === null) {
      let schemaText = ''
      try {
        schemaText = JSON.stringify(tool.parameters ?? {})
      } catch {
        schemaText = '{}'
      }
      parametersText = `Parameters (JSON Schema): ${schemaText}`
    }
    const block = [
      '',
      `### ${tool.name}`,
      truncate(String(tool.description ?? '').replace(/\s+/g, ' ').trim(), descriptionLimit()),
      parametersText,
    ].join('\n')
    if (budget - block.length < 0) {
      parts.push(omittedNotice([...coreTools.slice(index), ...tailTools]))
      return parts.join('\n')
    }
    budget -= block.length
    parts.push(block)
  }

  // ② 长尾工具：一行一个（策略见 tailMode）
  if (tailTools.length > 0 && tailMode() === 'hide') {
    const kept = tailTools.filter((tool) => TAIL_KEEP.has(String(tool?.name ?? '')))
    const hidden = tailTools.length - kept.length
    if (kept.length > 0) parts.push('', '## Other tools', '', 'Same syntax; signature only.')
    for (const tool of kept) {
      const line = `- ${formatTailTool(tool)}`
      if (budget - line.length < 0) break
      budget -= line.length
      parts.push(line)
    }
    if (hidden > 0) {
      /**
       * 明确告诉模型"还有别的工具但这里没写"。
       * 不写这句的后果：模型会**猜**工具名和参数（实测过 61 个工具里 26 个被静默猜错）。
       * 写这句 + 要求它先问用户，才是可用的降级。
       */
      parts.push(
        `\n(${hidden} more tools exist in this session but are not described here — ` +
          'their names and parameters are NOT guessable. If the task truly needs one, ask the user.)',
      )
    }
  } else if (tailTools.length > 0) {
    const header = [
      '',
      '## Other tools',
      '',
      'Call these the same way. Parameter names and types are in the parentheses.',
    ].join('\n')
    if (budget - header.length < 0) {
      parts.push(omittedNotice(tailTools))
      return parts.join('\n')
    }
    budget -= header.length
    parts.push(header)
    for (let index = 0; index < tailTools.length; index += 1) {
      const line = `- ${formatTailTool(tailTools[index])}`
      if (budget - line.length < 0) {
        parts.push(omittedNotice(tailTools.slice(index)))
        break
      }
      budget -= line.length
      parts.push(line)
    }
  }
  return parts.join('\n')
}

function flattenText(blocks: readonly any[] | undefined, out: string[] = []): string[] {
  for (const block of blocks ?? []) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') out.push(block.text)
    else if (block.type === 'tool-result' && Array.isArray(block.content)) flattenText(block.content, out)
  }
  return out
}

/**
 * 逐张产出图片占位标记，**按图片在消息里的实际顺序**。
 *
 * 为什么要分「带上」与「略过」（0.1.77，群友实测报告 `code 10 / too many ref file`）：
 * 图片是**请求级**的（一次请求用 `ref_file_ids` 带一批），而网页端对这一批的数量有上限 ——
 * 实测最后一次成功是 40 张、第一次失败是 52 张，真值落在 (40, 52]。超长会话里我们只发
 * 最近的 N 张，更早的会被略过；此时若标记仍一律写 `[image attached]`，模型就会**以为它
 * 收到了那些图**，然后对着没送出去的图瞎猜。所以分两种标记写。
 *
 * ⚠️ **必须按顺序逐个产出，不能写成「N 个 attached 再 M 个 omitted」** ——
 * 那样标记的先后就不再对应图片的时间先后，模型会搞不清被省略的是哪几张。
 *
 * `kept` 为 undefined 时全部算「已发出」（＝ 0.1.77 之前的行为，续写轮与既有单测走这条路）；
 * 图没有 `attachmentId` 时也算「已发出」—— 那种情况判断不了，保守起见别把真发出去的标成省略。
 */
function blockImageMarks(
  blocks: readonly any[] | undefined,
  kept: ReadonlySet<string> | undefined,
): string[] {
  const marks: string[] = []
  const walk = (list: readonly any[] | undefined): void => {
    for (const block of list ?? []) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'image') {
        const key = String(block.attachment?.attachmentId ?? '')
        marks.push(!kept || !key || kept.has(key) ? '[image attached]' : '[earlier image omitted]')
      } else if (block.type === 'tool-result' && Array.isArray(block.content)) walk(block.content)
    }
  }
  walk(blocks)
  return marks
}

/** 按出现顺序收集消息里的图片附件引用（含 tool-result 内嵌图片）。 */
export function collectImageRefs(messages: readonly any[] | undefined): any[] {
  const refs: any[] = []
  const walk = (blocks: readonly any[] | undefined): void => {
    for (const block of blocks ?? []) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'image' && block.attachment) refs.push(block.attachment)
      else if (block.type === 'tool-result' && Array.isArray(block.content)) walk(block.content)
    }
  }
  for (const message of messages ?? []) {
    if (!message || typeof message !== 'object') continue
    walk(Array.isArray(message.content) ? message.content : undefined)
  }
  return refs
}

/** mediaType → 文件名后缀。服务端按**后缀**判类型（不看 multipart 里的 content-type）。 */
const IMAGE_EXT_BY_MEDIA_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/** 服务端认得的图片后缀。不在此列的一律重建名字，别把 bmp/tiff 之类原样发过去再被拒一次。 */
const KNOWN_IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif'])

/**
 * 上传时该用的文件名。
 *
 * 为什么必须归一（2026-09-15 真机 A/B，三组对照，同一份 PNG 字节只改名字）：
 *   `image.png` ✅ / `<64位hex>.png` ✅ / **纯 64 位 hex ❌ `code 9 unsupported file type`** /
 *   不给 name（走缺省 image.png）✅
 * ⇒ 服务端**按文件名后缀**判类型，content-type 说了不算。
 * 而宿主给 `tool/result` 内嵌图片的 `name` 正是**纯 sha256（没有后缀）**，
 * `user/message` 与 `agent/inbox` 给的是 `image.png` —— 于是"凡是经工具返回的图一律传不上去"：
 * 本机 09-14 的 36 次 + 09-15 的 6 次被拒，全部是这个原因（会话日志里
 * `tool/result` 的 name 无一例外是 64 位 hex，user/message 无一例外带 .png）。
 *
 * 所以这里只保留**受支持的后缀**，其余按 mediaType 重建为 `image.<ext>`
 * ——保证发出去的文件名总是声明了一个服务端支持的类型。
 */
export function imageUploadName(name: unknown, mediaType: unknown): string {
  const ext = IMAGE_EXT_BY_MEDIA_TYPE[String(mediaType ?? '').trim().toLowerCase()] ?? 'png'
  const raw = typeof name === 'string' ? name.trim() : ''
  // 只取基名：万一宿主给的是路径，别把目录带进 multipart 的文件名
  const base = raw.split(/[\\/]/).pop() ?? ''
  const matched = /\.([a-z0-9]{2,5})$/i.exec(base)
  if (matched && KNOWN_IMAGE_EXT.has(matched[1].toLowerCase())) return base
  return `image.${ext}`
}

/** 把一条 assistant 消息里的 tool-call 块渲染回协议 JSON（供历史学习格式）。 */
function renderToolCalls(blocks: readonly any[]): string | null {
  const calls = (blocks ?? []).filter((block) => block?.type === 'tool-call')
  if (calls.length === 0) return null
  const payload = {
    tool_calls: calls.map((call) => {
      let args: unknown = {}
      try {
        args = call.arguments ? JSON.parse(call.arguments) : {}
      } catch {
        args = { _raw: String(call.arguments ?? '') }
      }
      return { name: String(call.name ?? ''), arguments: args }
    }),
  }
  return JSON.stringify(payload)
}

/** 中间截断：保留开头（任务/协议）与结尾（最近回合），并把省略标记计入预算。 */
function truncateMiddle(text: string, maxChars: number, tailRatio = 0.7): string {
  if (text.length <= maxChars) return text
  const RESERVE = 64 // 标记串预留（"...[N chars omitted]..." 远小于此）
  const budget = Math.max(0, maxChars - RESERVE)
  const tail = Math.floor(budget * tailRatio)
  const head = Math.max(0, budget - tail)
  const dropped = text.length - head - tail
  const marker = `\n\n...[${dropped} chars omitted]...\n\n`
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`
}

export interface SerializeOptions {
  system?: string
  messages: readonly any[]
  tools?: readonly ToolSchemaLike[]
  maxChars?: number
  /**
   * 本次请求**真正会带上**的图片 key 集合（各图的 `attachmentId`）。
   *
   * 给了它就按它区分「这张图在不在本次请求里」，占位标记相应写成
   * `[image attached]`（带上了）或 `[earlier image omitted]`（被长度控制略过）。
   *
   * **不给**（undefined）＝ 一律按「带上了」处理 —— 那是 0.1.77 之前的行为。
   * 续写轮与既有单测走的就是这条路，prompt 形态必须逐字节不变。
   */
  keptImageKeys?: ReadonlySet<string>
  /**
   * 用「一次只调用一个工具」那版协议指令（见 `SERIAL_TOOL_PROTOCOL_INSTRUCTIONS`）。
   *
   * **不给**（undefined）＝ 批量版（纯函数层）。⚠️ 但**调用方传的是 `config.serialToolCalls !== false`**
   * ⇒ 实际默认走的是**串行版**（0.5.0 起改的默认）。别只看这里就以为默认是批量。
   */
  serialToolCalls?: boolean
}

/**
 * 序列化为网页端单段 prompt。
 * 结构：system → 工具协议与目录 → 对话转写（User:/Assistant:/[Tool Result]）。
 */
export interface PromptParts {
  /** 固定头：system + 协议指令 + 工具目录（可能为空串）。 */
  head: string
  /** 历史条目（**未截断**）。链式投喂按它算增量，所以不能受截断影响。 */
  entries: string[]
  /** 真正发出去的那份字符串（超预算时是截断后的）—— 与 serializePrompt 的返回值一致。 */
  full: string
  /**
   * `full` 里**属于历史的那一段**（不含固定头；超预算时是截断后的那份）。
   * 恒有 `full === head + '\n\n---\n\n' + transcript`（历史为空时 `transcript` 为空串）。
   *
   * 🔴 为什么需要它（2026-10-02）：链式投喂"退回全量重发"时，固定头**已经在会话首条消息里
   * 给过了** —— 只要它没变，重发纯属重复。而实测这段固定头约 **6.35 万字符**，
   * 占一轮的大头：用户在网页端看到的就是"同一大段又出现一次"。
   * 有了它，重发时可以只发历史那一段（见 `context-feed.ts` 的 `replay`）。
   */
  transcript: string
}

/**
 * 渲染一条 DSH `developer` 消息里的**工具变更块**（2026-10-14 加）。
 *
 * 背景：harness 会为「中途新增 / 移除的工具」写一条 `role:'developer'`
 * （`source.kind === 'tool-registry'`）的消息，content 形如
 * `[{type:'tool-addition', toolName:'multi_search'}, …]`。
 *
 * 真机证据（2026-10-14 解开 82 个真机会话日志）：`role:"developer"` 17 处、
 * `tool-addition` 181、`tool-removal` 78；抽到完整事件行来确认过形态，其中一条
 * 一次会话中途新增了 **10 个工具**。
 *
 * 🔴 **必须与 adapter 里的 `toolUpdate` 声明成对出现**：harness 只在路由声明了该能力时
 * 才把这些消息交给我们（未声明时 `harness/.../content.ts` 的 `withoutDeveloperMessages()`
 * 会把它们整体剥掉）。只声明不加这个分支的话，developer 消息会掉进下面的 `user` 分支、
 * 被渲染成 `User: {"type":"tool-addition",…}` —— 与 2026-10-02 那个 `role:'tool'` 的
 * 缺陷完全同类。
 *
 * ⚠️ 新增工具的 schema **只能在这里给**：带 `deferLoading` 的工具被
 * `buildToolSection()` 挡在了固定头之外（否则新增一个工具就改一次 head ⇒ 链断）。
 *
 * @param blocks - developer 消息的 content 数组，原样来自 DSH。
 * @param tools - 本次请求的完整工具列表（**含** `deferLoading` 的），用于按名字取 schema。
 * @returns 逐行文本；未识别的块类型被忽略（保持向前兼容）。
 */
export function renderDeveloperUpdates(
  blocks: readonly any[],
  tools: readonly ToolSchemaLike[] | undefined,
): string[] {
  const byName = new Map<string, ToolSchemaLike>()
  for (const tool of tools ?? []) {
    if (tool && typeof tool.name === 'string') byName.set(tool.name, tool)
  }
  const lines: string[] = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text') {
      const text = String(block.text ?? '').trim()
      if (text) lines.push(text)
      continue
    }
    if (block.type !== 'tool-addition' && block.type !== 'tool-removal') continue
    // 官方字段名是 `toolName`（真机日志原文如此）；`name` 只作防御性别名。
    const name = String(block.toolName ?? block.name ?? '').trim()
    if (!name) continue
    if (block.type === 'tool-removal') {
      lines.push(`[Tool removed: ${name}] — it is no longer available, do not call it.`)
      continue
    }
    const tool = byName.get(name)
    const signature = tool ? buildToolSignature(tool, true) : null
    let parametersText = signature ?? ''
    if (signature === null) {
      let schemaText = '{}'
      try {
        schemaText = JSON.stringify(tool?.parameters ?? {})
      } catch {
        schemaText = '{}'
      }
      parametersText = `Parameters (JSON Schema): ${schemaText}`
    }
    const description = String(tool?.description ?? '').replace(/\s+/g, ' ').trim()
    lines.push(
      [`[Tool added: ${name}]`, description, parametersText].filter((part) => part !== '').join('\n'),
    )
  }
  return lines
}

export function serializePrompt(options: SerializeOptions): string {
  return serializePromptParts(options).full
}

/**
 * 与 serializePrompt 同源，但额外交出 `head` 与未截断的 `entries`。
 *
 * 为什么需要（2026-09-14，链式投喂）：增量 = 本轮条目减去上一轮条目，必须拿
 * **结构化**的条目数组去比前缀；而最终字符串可能被 truncateMiddle 从中间截过，
 * 用字符串切前缀会把截断位置算错（截断点之后的"新增"其实是被挖掉的中段）。
 */
export function serializePromptParts(options: SerializeOptions): PromptParts {
  const maxChars = options.maxChars ?? 120_000
  // N07：小数/NaN/极小值直接拒绝，别让它们一路漂到后面的算术里（`new Array(小数)` 这类坑在旁边就有）
  if (!Number.isSafeInteger(maxChars) || maxChars < 128) {
    throw new RangeError('maxChars 必须为至少 128 的整数')
  }
  // 技能目录在这里就剥掉（见 stripSkillsCatalog）：宿主每轮都塞，模型用不上。
  const system = stripSkillsCatalog(String(options.system ?? '').trim())
  // ⚠️ F18（2026-09-12 审计）：**按剩余空间给工具目录算预算**，而不是"先渲染满、事后截 head"。
  // 旧做法是先把工具目录渲染到 5.6 万字符，再发现 head 超过 `maxChars * 比例`，
  // 于是 `truncateMiddle` 从**中间**挖掉一块 —— 留下的是**残缺的 JSON Schema**：
  // 模型会照着半截定义猜参数，比"干脆不列这个工具"更糟；而且 maxChars 越小时越容易触发。
  // 现在反过来：先把 system 与协议指令的固定开销扣掉，剩下的才是工具目录能用的额度。
  // 装不下就走 buildToolSection 自己的兜底（列出被省略的工具名），head 永远完整。
  // ⚠️ 预算必须按**本次实际要发的那份**协议文本算（两份长度不同：串行版少了 rule 10 的一句、
  // rule 1/9 也更短）—— 拿错一份，工具目录的额度就会算偏，head 可能超出 HEAD_RATIO。
  const protocolText = toolProtocolInstructions(options.serialToolCalls)
  const toolBudget = Math.max(
    0,
    Math.floor(maxChars * HEAD_RATIO) - system.length - protocolText.length - PROTOCOL_SLACK_CHARS,
  )
  const toolSection = buildToolSection(options.tools, toolBudget)
  const protocol = toolSection ? `\n\n${protocolText}${toolSection}` : ''

  const lines: string[] = []
  /**
   * ⚠️ **次要防线**（主路径是下面 `role === 'tool'` 那一段 —— 那才是有证据的权威形状）。
   *
   * 这里兜的是另一种可能存在的形状：**工具返回被折进一条普通 `user` 文本消息**。
   * 判据：在 agent 循环里 assistant 发出工具调用后**必须先有工具返回**才轮得到下一条用户输入，
   * 所以紧跟其后的那条 user 文本只可能是工具返回。
   *
   * ⚠️ 不要把它当成主要依据 —— 2026-10-02 我先用这个推断去修，后来读会话日志才发现
   * 真机用的是 `role:'tool'`。推断能修好只是**碰巧**（两种形状的期望输出一致）。
   * 主路径落地后 `pendingToolCallIds` 会被清空，这里不会再误触发。
   */
  let pendingToolCallIds: string[] = []
  for (const message of options.messages ?? []) {
    if (!message || typeof message !== 'object') continue
    const blocks: any[] = Array.isArray(message.content) ? message.content : []
    if (message.role === 'developer') {
      // 🔴 **只有 adapter 声明了 `toolUpdate` 才会走到这里** —— 未声明时 harness 会在
      // `projectToolUpdates()` 里把 developer 消息整体剥掉（`content.ts` 的
      // `withoutDeveloperMessages`）。它与 src/adapter.ts 的 `resolvedModelInfo()` 是一对。
      // 混进来的工具变更块在这里落成历史条目 ⇒ 固定头（工具目录）不必跟着变 ⇒ 投喂链可续。
      for (const line of renderDeveloperUpdates(blocks, options.tools)) lines.push(line)
      // 工具集变更意味着上一轮的工具调用必然已经收尾，清掉"下一个 user 文本 = 工具返回"的预期。
      pendingToolCallIds = []
      continue
    }
    if (message.role === 'system') {
      const text = flattenText(blocks).join('')
      if (text.trim()) lines.push(`[System]\n${stripSkillsCatalog(text)}`)
      continue
    }
    if (message.role === 'assistant') {
      /**
       * 🔴 回灌的历史里必须**先剥掉 DSML/残留标记**。
       *
       * 实测（2026-11-03，用户截图）：某一轮模型把 DSML 写进了正文/思考并被网页端渲染出来；
       * 我们把那条 assistant 文本原样当历史回灌 ⇒ 模型**照抄** ⇒ 泄漏自我强化。
       * `stripResidualDsml` 是围栏感知的（解释性代码块里的示例不会被吃）。
       */
      const text = stripDoCalls(stripResidualDsml(flattenText(blocks).join('')))
      const renderedCalls = renderToolCalls(blocks)
      // 只有**带工具调用**的这一轮才把"下一个 user 文本"预期成工具返回（见上面说明）
      pendingToolCallIds = renderedCalls
        ? blocks.filter((block) => block?.type === 'tool-call').map((block) => String(block.toolCallId ?? block.id ?? ''))
        : []
      if (renderedCalls) lines.push(`Assistant: ${renderedCalls}`)
      else if (text.trim()) lines.push(`Assistant: ${text}`)
      continue
    }
    if (message.role === 'tool') {
      // 🔴🔴 **DSH 的工具返回是 `role: 'tool'`**（会话日志里记作 `tool/result` 事件：
      // `{role:'tool', toolCallId, content:[{type:'text',…}], isError}`）——
      // **不是** `role:'user'` + `tool-result` 块（测试夹具长的是后者，真机不是）。
      //
      // 2026-10-02 现场（用户报"提示词把答案直接告诉模型了，所以它回『收到，…』"）：
      // 我们原来**没有这个分支**，它掉进下面的 user 分支 ⇒ 渲染成
      // `User: 2026-10-02 18:54:28 星期五` ⇒ 模型以为"用户告诉了我时间"。
      // 它自己的思考原话：「**我没拿到工具结果，用户直接给了时间**。那就接受。」
      // ⇒ 回答从"回答几点"变成"收到，…"。
      const body = flattenText(blocks).join('') || '(no output)'
      const errorMark = message.isError === true ? ' [ERROR]' : ''
      lines.push(`[Tool Result${errorMark} for ${String(message.toolCallId ?? '')}]\n${body}`)
      // 工具返回已经落地 ⇒ 清掉"预期下一个 user 文本是工具返回"的待办（见 pendingToolCallIds）
      pendingToolCallIds = []
      continue
    }
    // user 角色：可能是纯文本、也可能携带 tool-result 块
    const toolResults = blocks.filter((block) => block?.type === 'tool-result')
    // 技能目录常被宿主塞在 user 条目里（`<system-reminder>` 包着）⇒ 这里也要剥
    const text = stripSkillsCatalog(flattenText(blocks.filter((block) => block?.type !== 'tool-result')).join(''))
    const imageMarks = blockImageMarks(blocks, options.keptImageKeys)
    const images = imageMarks.length
    if (toolResults.length === 0 && pendingToolCallIds.length > 0 && images === 0 && text.trim()) {
      // 工具返回被 DSH 塞成了普通 user 文本 ⇒ 标出来，别让模型以为"这是用户告诉我的"
      const textBlocks = blocks
        .filter((block) => block?.type === 'text' && typeof block.text === 'string' && block.text.trim())
        .map((block) => block.text as string)
      const ids = pendingToolCallIds
      pendingToolCallIds = []
      if (textBlocks.length === ids.length && ids.length > 0) {
        // 一一对应：一个调用一条返回，逐条标（最常见的形状）
        for (let i = 0; i < ids.length; i += 1) lines.push(`[Tool Result for ${ids[i]}]\n${textBlocks[i]}`)
      } else {
        // 对不上就合并成一条 —— 宁可少标一层对应关系，也不能让它看起来像用户说的话
        lines.push(`[Tool Result for ${ids.filter(Boolean).join(', ')}]\n${text}`)
      }
      continue
    }
    pendingToolCallIds = []
    if (text.trim() || (toolResults.length === 0 && images === 0) || images > 0) {
      // 图片本体由调用方上传后经 ref_file_ids 附在请求上；这里只放可定位的占位标记，
      // 让模型知道「图几」对应哪条消息（顺序与 uploadedImages 收集顺序一致）。
      //
      // 0.1.77：被长度控制略过的那些**不能也写 `[image attached]`** —— 逐张按实发情况写，
      // 模型才知道哪些是真有的（见 blockImageMarks 的说明）。
      const imageNote = imageMarks.length > 0 ? `\n${imageMarks.join(' ')}` : ''
      lines.push(`User: ${text}${imageNote}`)
    }
    for (const result of toolResults) {
      const body = flattenText(result.content).join('') || '(no output)'
      const errorMark = result.isError ? ' [ERROR]' : ''
      lines.push(`[Tool Result${errorMark} for ${String(result.toolCallId ?? '')}]\n${body}`)
    }
  }

  const transcript = lines.join('\n\n')
  const head = system ? `${system}${protocol}` : protocol.trim()
  const merged = transcript ? `${head}\n\n---\n\n${transcript}` : head

  if (merged.length <= maxChars) return { head, entries: lines, full: merged, transcript }

  // ⚠️ N07（2026-09-13 第二轮审计）：**固定头（system + 协议 + 工具目录）必须完整**，
  // 不能再按 `maxChars * HEAD_RATIO` 去截它。
  // 旧写法是 `headBudget = min(head.length, floor(maxChars * 0.62))`：
  // 只要 system 长到超过预算的 62%，就会从**中间**被挖掉一块 ——
  // 于是"预算明明够放完整 system"的请求，也会静默丢掉系统指令（模型照着残缺策略干活）。
  // 现在：固定头独占它的长度，剩余预算全给历史；**固定头自己放不下就明确报错**。
  // 代价：以前"静默丢指令还能生成"的请求现在会失败 —— 这是有意的，丢失系统指令比失败更糟。
  const separator = transcript ? '\n\n---\n\n' : ''
  const budget = maxChars - head.length - separator.length
  if (budget < 128) {
    throw new AdapterLlmError(
      '系统/工具定义超出 prompt 预算，请减少固定输入或扩大上限',
      'CONTEXT_WINDOW_EXCEEDED',
    )
  }
  // ⚠️ `transcript` 交出去的必须是**截断后**那一份 —— 否则"只发历史"的重发路径会比
  //    原来的全量还长（超出 maxChars），那就把一次优化做成了事故。
  const sentTranscript = truncateMiddle(transcript, budget, 0.7)
  return { head, entries: lines, full: head + separator + sentTranscript, transcript: sentTranscript }

}

// ── 流式工具调用过滤器 ────────────────────────────────────

/**
 * 完整 JSON 调用标记：`{"tool_calls":` 或 `{"tool_call":`（允许空白）。
 *
 * 🔴 2026-10-04：原先要求对象**以 `{"tool_calls":` 开头**，于是模型把调用写成
 * `{"tool_ancestors":["pwsh"],"tool_calls":[…]}`（首个键是别的字段）时 `jsonMarker`
 * 永不命中 ⇒ 不进捕获态 ⇒ 整个围栏块被当正文透传 ⇒ 该轮零工具调用、agent loop
 * 判定回合完成（现场表现为「停顿」）。更糟的是泄漏正文会进历史，模型下一轮照抄自己，
 * 于是从偶发变成持续复现（实测同一会话 turn3/turn4 逐字相同的泄漏块）。
 *
 * 而下游 `parseToolCallJson` 本来就是宽容的（直接读 `parsed.tool_calls`，
 * 不要求它是首键），所以这纯粹是**入口判定**的缺口 —— 能进捕获态就能正确解析。
 *
 * 现在容忍 `tool_calls` 之前的其它字段：前缀部分限 240 字符，且要求 `{` 之后紧跟一个
 * **带引号的键**（而不是任意字符），以免把正文里恰好含 `, "tool_calls":` 的片段
 * 误判成调用对象。
 */
const MARKER_RE = /\{\s*(?:"(?:[^"\\]|\\.)*"\s*:[\s\S]{0,240}?)?\s*"tool_calls?"\s*:/
/**
 * 🔴 2026-11-04 **主协议**：`DO:{...}`（与模型自己思考链里的工具调用写法一致）。
 *
 * 为什么换（用户实测 + 提案）：网页版模型在**思考链**里就是用 `DO:` 写调用的，
 * 让它用同一套写法，它不需要在两套语法之间切换 —— 我们原来要求的 ```dsh-tool 围栏
 * 对它来说是"另一种方言"，它时不时退回原生标记（DSML）就是我们一直在擦的泄漏。
 *
 * 判据：**行首**（可带缩进）的 `DO:`，后面必须是 `{`（允许空格）。
 * 行首这个约束很重要 —— 正文里偶尔出现的 "DO:"（解释协议时）不会被当成调用。
 * 围栏 / XML / DSML 三种**仍然全部支持**（兜底，防模型旧习惯），见 `drain()` 的三路分支。
 */
const DO_MARKER_RE = /(^|\n)[ \t]*(?:LIDOW|DO):[ \t]*(?=\{)/i
/**
 * 行首的**裸单调用** `{"name":…}`。
 *
 * 为什么需要：`context-feed` 的**末尾预填**会在 prompt 最后写下 `DO:` ——模型于是只续写
 * `{"name":"…","arguments":{…}}`，**不带** `DO:` 前缀。不认这个形态，预填就等于白加
 * （模型按我们的引导输出了，我们却看不见）。
 * 行首限定是关键：正文里出现的 JSON 示例通常有缩进/语言前缀，不会正好顶格 `{"name":`。
 */
const BARE_CALL_RE = /(^|\n)[ \t]*\{\s*"name"\s*:\s*"[^"]*"\s*,\s*"arguments"\s*:/
/**
 * JSON 对象的开头（`{` + 一个带引号的键）。
 *
 * 用途只有一个：当**裸 JSON**（无围栏）的调用对象前缀比 `HOLD_BACK_CHARS` 窗口还长时，
 * 末尾窗口里已经找不到那个 `{`，`partialMarkerSuffixLength` 就判不出该扣留
 * ⇒ 半截对象当正文吐出。这里用它给 pending 里的对象开头找一个**锚点**，
 * 扣留方式与上面的围栏分支同构。
 *
 * 要求 `{` 之后是**带引号的键**（不是任意字符），把正文里 `{` 后接散文的情形挡在外面。
 */
const JSON_OBJECT_OPEN_RE = /\{\s*"(?:[^"\\]|\\.)*"\s*:/
/**
 * XML 风格调用标记（实测：思考模式下模型偶尔改用这套标记，形如
 * `<tool_calls><invoke name="read"><parameter name="file_path">…</parameter></invoke></tool_calls>`；
 * 亦兼容 DeepSeek 自家的 DSML 前缀与 `dsml-` 连字符变体）。
 *
 * ⚠️ 2026-09-10 实测泄漏样本（真正的乱码来源）：模型把 DSML 前缀写成**重复的全角竖线**，
 * 且包裹标签名退化成 `calls`：
 *   `<` + `｜｜` + `DSML` + `｜｜` + ` ` + `calls>`
 * 旧写法只容忍单个竖线（`[|｜]`），于是 `<` 后吃掉一个 `｜` 就要求紧跟 `DSML`，
 * 却撞上第二个 `｜` → 整个标记认不出来 → 不进捕获态 → 原样进正文 → GUI 渲染成乱码。
 * 现在竖线按 `+` 容忍（含全角/半角混用），并把 `calls` 也列入包裹标签名。
 */
const WRAPPER_NAMES = 'tool_calls|tool_call|function_calls|calls'
/**
 * DSML 前缀（竖线段**或** `dsml-` 连字符段），**整组可选**。
 *
 * 🔴 2026-10-03 修掉一个连踩两次的坑：此前是两个**各自独立**的可选片段
 * （`DSML_PREFIX` 自带 `?`，再串一个 `(?:dsml-)?`）。写成 `A? B? invoke` 时，
 * `A?` 里的 `?` 会让**整组都能为空** ⇒ "无前缀也匹配 invoke" ⇒ 正文里正常讨论的
 * `<invoke>` 被吞（logic-test 守着这条）。**可选性只能写在整个片段的外层**，
 * 两个变体必须放进同一个交替里。现在 `stripStrayToolMarkup` 里 `invoke` 用的就是这个
 * 片段的**非可选**写法 `DSML_PREFIX_ONLY`。
 *
 * 另修：`dsml-` 与标签名之间**允许空白**（`<dsml- calls>`）。旧写法只认 `<dsml-calls>`，
 * 而模型两种都吐 ⇒ 带空格那种整块原样上屏（144 组合矩阵里 24 个泄漏）。
 * ⚠️ 之所以一直没暴露：现有用例只写了无空格形态（`check-dsml-stray.mjs` / `logic-test.mjs`）——
 * **测的形态和现场形态不是同一个**。与「0.6.28 思考分支跳过全部四道网」同类。
 */
/**
 * DSML 前缀：竖线段或 `dsml-` 连字符段。
 *
 * ⚠️ 竖线**之间允许空白**：实测形态除了 `<｜｜DSML｜｜`，还有 `<｜ ｜DSML｜｜`（模型把两根竖线
 * 拆开写）。旧写法 `[|｜]+\s*DSML` 只认"连续竖线"，于是这种形态整套判据都认不出来
 * （解析、剥离、半截 hold-back 三处各写一份口径，改一处没用）。
 * 改成 `(?:[|｜]\s*)+` 后统一覆盖：单根、多根、带空格都算。
 */
const DSML_PREFIX_BODY = '(?:[|｜]\\s*)+DSML\\s*[|｜]+\\s*|\\s*dsml-\\s*'
/** 整组可选（前缀可有可无）。 */
const DSML_PREFIX = `(?:${DSML_PREFIX_BODY})?`
/** 整组**必需**（给"必须有前缀才剥"的场合用，如 `invoke`）。 */
const DSML_PREFIX_ONLY = `(?:${DSML_PREFIX_BODY})`
const XML_STARTER_RE = new RegExp(
  // 带前缀的 `parameter` 也算调用开始：模型丢掉包裹层/只剩参数标签时，
  // 不认它 ⇒ drain() 会把 `<｜｜DSML｜｜parameter …>` 当正文直接吐出去（实测漏标路径）。
  `<\\s*${DSML_PREFIX}(${WRAPPER_NAMES}|invoke)\\b` + `|<\\s*${DSML_PREFIX_ONLY}parameter\\b`,
  'i',
)
/**
 * 代码围栏：模型常把调用块放进 ``` 里。
 *
 * 🔴 0.6.38：`FENCE_HEAD_RE` 原来只认**行首的裸围栏**（`^[ \t]*\n?```[ \t]*\n?`），
 * 于是「散文 + 换行 + ```dsh-tool + JSON」这种现场形态剥不掉开栏，围栏标签整行漏到正文。
 * 判据按**实测**写：允许围栏带语言名，且不要求它在行首（前面可能有同一段散文）。
 * ⚠️ 不能无脑放宽到"任何位置的 ```" —— 正文里正常讨论的代码块会被吃掉。
 * 所以分两种：`FENCE_HEAD_RE` 宽松（用于**已进入捕获态**的缓冲，此时围栏必是调用块的一部分），
 * 而 `drain()` 里对**尚未捕获**的普通正文仍用保守的行首判据。
 */
const FENCE_TAIL_RE = /\n?[ \t]*```[a-zA-Z0-9_-]*[ \t]*\n?$/
const FENCE_HEAD_RE = /^[ \t]*\n?```[ \t]*\n?/
/** 捕获态里出现的围栏（含语言名、不要求行首）。 */
const FENCE_ANY_HEAD_RE = /\n?[ \t]*```[ \t]*[a-zA-Z0-9_-]*[ \t]*\n?/

/**
 * 我们自己的调用围栏**开栏**：` ```dsh-tool `（0.6.38）。
 *
 * ⚠️ **只认带这个语言名的开栏**，绝不能碰裸 ` ``` ` —— 裸围栏是正常回答里的代码块
 * （`check-auto-continue` N03 与 `check-tools-section` 各有用例守着）。
 * ⚠️ 判据里**不能加"后面不是闭栏"的负向断言**：逐字符分块时开栏先到（JSON 还没来），
 * 那条断言会把它误判成闭栏而放行出去 ⇒ 开栏整行漏进正文（实测第 24 字符处）。
 * 开栏/闭栏之分交给 `sawCallFence` 记录去分辨，不在这里猜。
 */
const CALL_FENCE_NAME = 'dsh-tool'
const CALL_FENCE_OPEN_RE = new RegExp(`\`\`\`[ \\t]*${CALL_FENCE_NAME}[ \\t]*\\n?`, 'i')
/**
 * 闭栏（可能带语言名）。**只在 sawCallFence 为真时使用** ——
 * 那表示开栏已经被剥掉，这个闭栏必定是调用块的另一半。
 *
 * ⚠️ 闭栏**不能**在 `drain()` 里按"位置"裸判（`/\n?```…$/` 那种）：用户正常回答里的
 * 代码块闭栏也会命中，逐字符分块时必现（`check-auto-continue` N03 抓到过）。
 */
const CALL_FENCE_TAIL_RE = /\n?[ \t]*```[ \t]*(?:[a-zA-Z0-9_-]*)[ \t]*\n?$/

/**
 * 剥掉**属于调用块**的围栏（0.6.38）。
 *
 * ⚠️ 这里可以**无条件剥所有围栏**（包括裸 ``` 和 ```json）：进入本函数的文本都已经
 * 确定属于一个调用块 —— 捕获态的 buffer，或紧跟其后残留的部分。
 * 那个"不要误伤用户代码块"的约束在**别处**（`drain()` 里对**普通正文**的判据），
 * 那里用 `CALL_FENCE_OPEN_RE` + `sawCallFence` 把关。
 * 模型也常用 ```json 包裹调用（`logic-test` 有用例守着），那些围栏同样该剥。
 */
function stripCallFence(text: string): string {
  return text.replace(/```[ \t]*[a-zA-Z0-9_-]*[ \t]*\n?/g, '')
}

/**
 * 开/收标签前缀（宽容写法）。严格解析与宽容解析**必须共用同一套**，否则会出现
 * 「findXmlToolCallEnd 认得出收尾、parseXmlToolCalls 认不出 invoke」→ 整块被降级成正文泄漏。
 * 覆盖：`< invoke`（标签名带空白）、单/重复竖线的 DSML 前缀（含全角）、`<dsml-invoke>`。
 */
const TAG_OPEN_PREFIX = `<\\s*${DSML_PREFIX}`
const TAG_CLOSE_PREFIX = `<\\/\\s*${DSML_PREFIX}`
const XML_CLOSE_NAMES = `parameter|invoke|${WRAPPER_NAMES}`

/**
 * 归一化 DSML 噪声 → 标准标签。
 * 竖线支持**重复与全角**（实测样本是双全角竖线），并连带吃掉其后的空白，
 * 让标签名紧跟在 `<` 之后（`<` + 前缀 + ` ` + `invoke` → `<invoke`）。
 */
function normalizeDsml(text: string): string {
  return text
    .replace(new RegExp(`<(/?)${DSML_PREFIX}`, 'gi'), '<$1')
    // ⚠️ 连字符与其后的空白都要吃掉（`<dsml- calls>` / `<dsml-calls>` 两种现场都出现过），
    // 否则归一化后仍剩下 `< calls>`，标签名与 `<` 之间多了空格，后面所有匹配继续失败。
    .replace(/<\s*dsml-\s*/gi, '<')
    .replace(/<\/\s*dsml-\s*/gi, '</')
}

/**
 * JSON 调用标记前缀（用于跨包 hold-back 判断）。
 * ⚠️ 2026-09 事故：真实分块会把标记切成 `{"tool` + `_calls":[{"name":…` 两半。
 * 旧实现比较时多拼了一个引号（`{'{"' + body}`，而 body 已含前引号 → `{""tool`），
 * 于是「末尾是潜在前缀」永远判 false → 半截标记被当正文吐出去、后半个再也拼不回完整标记
 * → 整个 JSON 泄漏成正文。修复见 partialMarkerSuffixLength。
 */
const JSON_MARKER_STARTERS = ['{"tool_calls"', '{"tool_call"']

/**
 * XML 标记前缀（用于跨包 hold-back 判断）。`calls` 是实测出现的退化包裹名。
 *
 * ⚠️ `dsml-` 连字符条目必须同时列**带空格**形态（`<dsml- calls>`）：hold-back 判据是
 * "逐字符比对 starter 前缀"，少列一种 ⇒ 跨包切分时判不出前缀 ⇒ 半截标记当正文吐出。
 * 这条与 dsml- 前缀的修复是同一根因（2026-10-03）。
 */
const XML_MARKER_STARTERS = [
  '<tool_calls',
  '<tool_call',
  '<function_calls',
  '<calls',
  '<invoke',
  '<dsml-tool_calls',
  '<dsml-invoke',
  '<dsml- tool_calls',
  '<dsml- invoke',
  '<dsml- calls',
]

/**
 * 判断 text 末尾是否是（可能的）标记前缀 —— 决定是否 hold back。
 * @returns 需要保留在缓冲区里的尾部字符数（0 = 无需保留）
 */
function partialMarkerSuffixLength(text: string): number {
  // ⚠️ 围栏前缀**不在这里判**（0.6.38）：本函数只在 `pending.length > HOLD_BACK_CHARS` 时被调用，
  // 而逐字符分块时 pending 只有二十来字符 ⇒ 永远到不了这里。围栏的扣留由 drain() 里
  // `trailingFenceLength` 在 HOLD_BACK 早退**之前**完成（那才是能覆盖小 pending 的位置）。
  const LIMIT = 32
  const from = Math.max(0, text.length - LIMIT)
  const raw = text.slice(from)
  // 候选起点：最后一个 `{` 或 `<`（在**原始**切片上定位，保证 held 长度与原文对齐）
  const braceAt = raw.lastIndexOf('{')
  const angleAt = raw.lastIndexOf('<')
  const startAt = Math.max(braceAt, angleAt)
  if (startAt === -1) return 0
  const held = raw.length - startAt
  const normalized = normalizeDsml(raw.slice(startAt))

  if (normalized.startsWith('{')) {
    if (MARKER_RE.test(normalized)) return 0 // 已是完整标记，交给捕获逻辑
    const body = normalized.replace(/^\{\s*/, '').replace(/\s+/g, '')
    // body 已含前引号（如 `"tool`）→ 与 starter 比较时应拼 `{` + body
    const ok = JSON_MARKER_STARTERS.some((starter) => starter.startsWith(`{${body}`))
    if (ok) return held
    // 🔴 2026-10-04：starter 清单只能覆盖**首键就是 `tool_calls`** 的形状。模型漂移出
    //    `{"tool_ancestors":…,"tool_calls":…}` 时，逐字符分块下末尾停在 `{"tool_anc`，
    //    上面那条不命中 ⇒ 半截对象被当正文吐出、后续再也拼不回完整标记（实测必现）。
    //    兜底：最后这个 `{` **还没闭合**（其后无 `}`）就先扣住。
    //    扣留上限就是本函数的 LIMIT（32 字符），对象一旦闭合或流结束即放行，
    //    所以最坏代价是**最多 32 字符的延迟**，不会让 pending 无限增长。
    if (!normalized.includes('}')) return held
    return 0
  }
  if (normalized.startsWith('<')) {
    if (XML_STARTER_RE.test(normalized)) return 0 // 已是完整标记
    const lower = normalized.toLowerCase().replace(/\s+/g, '')
    if (XML_MARKER_STARTERS.some((starter) => starter.startsWith(lower))) return held
    // ⚠️ DSML 前缀可能**只到了一半**：`<|DSML` 还差最后一个竖线，
    // 于是 normalizeDsml（要求「竖线 DSML 竖线」）认不出来 → 上面这条 hold 判定失效。
    // 2026-09-12 实测泄漏路径正是这里：pending 停在半截前缀时 hold 判定给了 0，
    // 半截标记被当正文吐出，随后几个字符补成 `<|DSML|calls>` 就成了正文里的乱码。
    // 兜底：把候选里的竖线与 `dsml` 一并擦掉再看是不是某个 starter 的前缀。
    const loose = lower.replace(/[|｜]|dsml/g, '')
    if (/^<\/?[a-z_]*$/.test(loose) && XML_MARKER_STARTERS.some((starter) => starter.startsWith(loose))) {
      return held
    }
    return 0
  }
  return 0
}

/** 从 index 0 起抽取一个配平的 JSON 对象；不完整返回 null。 */
export function extractBalancedJson(text: string): { json: string; end: number } | null {
  if (text[0] !== '{') return null
  let depth = 0
  let inString = false
  let escape = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (escape) {
      escape = false
      continue
    }
    if (ch === '\\' && inString) {
      escape = true
      continue
    }
    if (ch === '"') {
      inString = !inString
      continue
    }
    if (inString) continue
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return { json: text.slice(0, i + 1), end: i + 1 }
    }
  }
  return null
}

/** 读取一个 XML 属性值（支持双引号/单引号/裸值）。 */
function readAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>/]+))`, 'i')
  const match = re.exec(attrs)
  if (!match) return undefined
  return match[1] ?? match[2] ?? match[3]
}

/**
 * 宽容 JSON 解析。实测场景：模型把 Windows 路径写成 `"D:\apps\DSH"`（单个反斜杠，
 * 非法转义），JSON.parse 直接抛错 → 工具调用解析失败、整段标记被当正文吐给用户。
 * 先试原样；失败则修补：非法转义补成字面反斜杠、字符串内裸换行转义、去尾逗号。
 */
export function parseJsonLenient(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {}
  for (const candidate of jsonRepairCandidates(text)) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed !== undefined) return parsed
    } catch {}
  }
  return undefined
}

/**
 * 依次尝试的修复候选（只在原样解析失败时使用）。顺序有讲究：
 *
 * 先跑「路径尾反斜杠」启发式（`"…\app.asar\"` 里的 `\"` 是转义引号 → 字符串不终止，
 * 必须在切分字符串**之前**修，否则整个字符串范围都会错），再跑字符串级修复。
 *
 * 字符串级修复的智能规则：若某字符串里出现**非法转义**（如 `\A`），说明模型是「原样写出」
 * 未转义的反斜杠 —— 此时该字符串内所有反斜杠都按字面处理，否则 `\resources` 里的 `\r`
 * 会被 JSON 当成回车，路径被悄悄改坏（实测用户样本 #2）。
 * 若字符串里没有非法转义，则只做保守修补（保留 `\\`、`\"` 等合法转义）。
 */
/**
 * 修复「**字符串值里出现未转义的双引号**」——实测最高频的坏法，也是「自动停止」的元凶。
 *
 * 实测（2026-09-10 23:27:13，deepseek-reasoner）：命令天然写作
 *   `Get-ChildItem "$env:USERPROFILE\.dsh" | Select-Object Name`
 * 模型把这串里的引号**原样**塞进 JSON 字符串 → `Expected ',' or '}' after property value`
 * → 整条调用被丢弃 → 那一轮没有工具调用 → agent loop 认为回合正常结束
 * → 用户看到的症状就是「说半句就停了」。
 *
 * 判据（对 JSON 语法是稳的）：在字符串内部遇到双引号时，向后跳过空白看一个字符 ——
 * 只有它还是 `,` `}` `]`（或文本结束）时才说明字符串真的结束；否则该引号是内容里的字面引号。
 *
 * ⚠️ 冒号必须**按位置**区别对待：`"` 后面跟 `:` 只在「键的位置」才是结构符。
 * 若把值里的 `"` + `:` 也当成结束，那么命令内嵌 JSON 时会误判，例如
 *   `node -e "const o={"a":1}"`
 * 里的 `"a"` 会被当成字符串收尾 → 后面全部错位 → 整条调用照样被丢弃（我第一版就踩了这个洞）。
 * 因此这里跟踪「进入字符串时是否处于键位置」（上一结构符是 `{` / `,` / `[`）。
 */
export function escapeInnerQuotes(text: string): string {
  let out = ''
  let inString = false
  let keyPosition = false
  let lastStructural = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (!inString) {
      if (ch === '"') {
        inString = true
        keyPosition = lastStructural === '{' || lastStructural === ',' || lastStructural === '['
        out += ch
        continue
      }
      if (!' \t\n\r'.includes(ch)) lastStructural = ch
      out += ch
      continue
    }
    if (ch === '\\') {
      out += ch + (text[i + 1] ?? '')
      i += 1
      continue
    }
    if (ch === '"') {
      let j = i + 1
      while (j < text.length && ' \t\n\r'.includes(text[j])) j++
      const next = text[j]
      // 冒号只有在键位置才是结构符；值里的引号 + 冒号属于内容（内嵌 JSON 的常态）
      const isStructural =
        next === ',' || next === '}' || next === ']' || next === undefined || (next === ':' && keyPosition)
      if (isStructural) {
        inString = false
        lastStructural = next === undefined ? '' : next
        out += ch
      } else {
        out += '\\"'
      }
      continue
    }
    out += ch
  }
  return out
}

/**
 * ⚠️ 刻意**不提供**「更激进的猜测」候选（例如把 `"` 后跟 `}` 也一律当内容）。
 * 试过，结果是灾难：外层键的收尾引号也会被转义 → 整个载荷被搅坏；
 * 而且即使侥幸解析成功，也可能交出一条**被改坏的命令**并真的执行它。
 * 嵌套引号（`node -e "console.log({"k":"v"})"`）在原理上无法靠单字符前瞻消歧 ——
 * 这种极端用例的正确处置是**拒绝 + 重试**（重试后模型通常会改用更简单的写法），
 * 而不是猜。宁可拒绝，也绝不交出坏命令。
 */
export function* jsonRepairCandidates(text: string): Generator<string> {
  const pathTail = (value: string): string => value.replace(/([A-Za-z]:[^"]*?)\\"(?=[,}\]\s])/g, '$1\\\\"')
  // 依次尝试：原样 → 补未转义引号 → 结构性补括号；每种再各跑一遍字符串级修复。
  // 所有候选都由 JSON.parse 验证，取先成功的那个。
  for (const base of [text, ...structuralRepairCandidates(text)]) {
    for (const variant of [base, escapeInnerQuotes(base)]) {
      yield repairJsonText(pathTail(variant), { mode: 'smart' })
      yield repairJsonText(variant, { mode: 'smart' })
      yield repairJsonText(pathTail(variant), { mode: 'conservative' })
      yield repairJsonText(variant, { mode: 'conservative' })
    }
  }
}

/**
 * 结构性修复候选：模型写的 tool_calls JSON 常有**括号结构错误**（漏写闭合、数组/对象闭合顺序错乱）。
 *
 * 已覆盖的实测形态：
 *  - 每个调用对象少写一个 `}`（2026-09 事故 #4：批量 3 个调用各少一个）
 *  - arguments 写成数组、且 `]`/`}` 顺序错乱（2026-09-11 事故 #5：
 *    `{"tool_calls":[{"name":"pwsh","arguments":[{…}}]}`  ← args 数组没闭合就写了 `}`）
 *  - 外层对象少写收尾 `}`
 *
 * 做法（rebuildToolCallJson）：栈引导重排 —— 遇到不匹配的闭合符时，**插入缺失的容器闭合**
 * 使其匹配。只插入括号，绝不改写字符串内容。配合 parseToolCallJson 的
 * 「arguments 数组 → 取唯一元素」解包，这类调用可以完整恢复并执行。
 */
export function* structuralRepairCandidates(text: string): Generator<string> {
  const marker = /^\s*\{\s*"tool_calls?"\s*:\s*\[/.exec(text)
  if (!marker) return
  const rebuilt = rebuildToolCallJson(text)
  if (rebuilt && rebuilt !== text) yield rebuilt
}

/**
 * 栈引导的 tool_calls JSON 重排（只在严格解析失败后使用，**只插入括号、绝不改写字符串内容**）。
 *
 * 规则：
 *  1) 正常的开/闭符合配 → 原样输出并弹栈；
 *  2) 闭合符与栈顶不匹配 → 在其前**插入**能使它匹配的闭合序列（有上限保护），再正常闭合；
 *  3) `,` 出现在 tool_calls 数组的元素层级、而栈顶是未闭合的调用对象 → 先补 `}`
 *     （实测形态：批量调用每个元素都少写一个 `}`）；
 *  4) 收尾按栈补齐剩余闭合。
 *
 * ⚠️ 安全闸门：扫描结束时若**仍在字符串内**（流被服务端 60s 上限截断的典型特征）→ 返回 null。
 * 此时补括号会得到一条**被截断的命令**并真的执行它 —— 宁可拒绝（→ 重试），也不执行半条命令。
 */
export function rebuildToolCallJson(text: string): string | null {
  if (!/^\s*\{\s*"tool_calls?"\s*:\s*\[/.test(text)) return null
  let out = ''
  const stack: string[] = []
  let inString = false
  let escape = false
  let insertions = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      out += ch
      if (escape) escape = false
      else if (ch === '\\') escape = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === '{' || ch === '[') {
      stack.push(ch)
      out += ch
      continue
    }
    if (ch === '}' || ch === ']') {
      const want = ch === '}' ? '{' : '['
      while (stack.length > 0 && stack[stack.length - 1] !== want) {
        if (insertions >= 8) return null
        out += stack[stack.length - 1] === '{' ? '}' : ']'
        stack.pop()
        insertions += 1
      }
      if (stack.length === 0) return null
      stack.pop()
      out += ch
      continue
    }
    if (ch === ',') {
      // `,` 在 tool_calls 数组的**元素层级**（数组之上只有一层调用对象）而栈顶未闭合
      // → 模型忘了写这个元素的 `}`，补上（实测：批量调用每个都少一个 `}`）。
      // 数组之上超过一层 = 逗号在元素内部的合法位置（args 对象/数组里），不动。
      // ⚠️ 还必须带前瞻：调用对象内部的键分隔逗号（"name" 与 "arguments" 之间）在这一刻的
      // 深度同样是 1，但后面跟的是 `"arguments"` 而不是 `{"name"` —— 不带前瞻会把每个调用对象拦腰补坏。
      const bracketIndex = stack.indexOf('[')
      if (
        bracketIndex === 1 &&
        stack.length - bracketIndex - 1 === 1 &&
        stack[stack.length - 1] === '{' &&
        /^\s*\{\s*"name"\s*:/.test(text.slice(i + 1))
      ) {
        out += '}'
        stack.pop()
        insertions += 1
      }
      out += ch
      continue
    }
    out += ch
  }
  if (inString) return null // 安全闸门（见上）
  if (insertions > 8) return null
  while (stack.length > 0) {
    out += stack[stack.length - 1] === '{' ? '}' : ']'
    stack.pop()
  }
  return out
}

/**
 * 修复常见 JSON 语法问题。
 * @param options.mode - `smart`（默认）：字符串内出现非法转义时，把该字符串所有反斜杠按字面
 *   处理（模型原样写路径的常态，避免 `\r`/`\n`/`\t` 被误当转义）；
 *   `conservative`：只补非法转义，其余原样保留。
 */
export function repairJsonText(text: string, options: { mode?: 'smart' | 'conservative' } = {}): string {
  const mode = options.mode ?? 'smart'
  let out = ''
  let inString = false
  let buf = ''
  const flushString = (): void => {
    const raw = buf
    // smart：整串都是「原样写出」的反斜杠 → 全部按字面；否则只补非法转义
    const body =
      mode === 'smart' && hasInvalidEscape(raw)
        ? literalizeBackslashes(raw) // 整串按字面处理（模型原样写路径的常态）
        : escapeInvalidEscapes(raw)
    out += `"${body}"`
    buf = ''
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (!inString) {
      if (ch === '"') {
        inString = true
        buf = ''
        continue
      }
      out += ch
      continue
    }
    if (ch === '\\') {
      const next = text[i + 1]
      if (next === undefined) {
        buf += '\\\\'
        continue
      }
      buf += ch + next
      i += 1
      continue
    }
    if (ch === '"') {
      flushString()
      inString = false
      continue
    }
    if (ch === '\n') {
      buf += '\\n'
      continue
    }
    if (ch === '\r') {
      buf += '\\r'
      continue
    }
    if (ch === '\t') {
      buf += '\\t'
      continue
    }
    buf += ch
  }
  if (inString) flushString()
  // 去掉对象/数组结尾的多余逗号
  return out.replace(/,(\s*[}\]])/g, '$1')
}

/** 字符串里是否存在「非法转义」（判断模型是否原样写出了未转义的反斜杠）。 */
function hasInvalidEscape(body: string): boolean {
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== '\\') continue
    const next = body[i + 1]
    if (next === undefined) return true
    if (!'"\\/bfnrtu'.includes(next)) return true
    i += 1
  }
  return false
}

/**
 * 把「模型原样写出的字符串」按字面语义重新转义。
 * 逐字符处理以避免正则的重复加倍：`\\` 保留为一个字面反斜杠、`\"` 保留为转义引号，
 * 其余单个反斜杠一律补成 `\\`（关键：让 `\resources` 里的 `\r` 不再变成回车）。
 */
function literalizeBackslashes(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch !== '\\') {
      out += ch
      continue
    }
    const next = raw[i + 1]
    if (next === '\\') {
      out += '\\\\'
      i += 1
      continue
    }
    if (next === '"') {
      out += '\\"'
      i += 1
      continue
    }
    out += '\\\\'
  }
  return out
}

/** 只把「非法转义」补成字面反斜杠，合法转义原样保留。 */
function escapeInvalidEscapes(body: string): string {
  let out = ''
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch !== '\\') {
      out += ch
      continue
    }
    const next = body[i + 1]
    if (next === undefined) {
      out += '\\\\'
      continue
    }
    if ('"\\/bfnrtu'.includes(next)) {
      out += ch + next
      i += 1
      continue
    }
    out += '\\\\'
  }
  return out
}

/** 去掉 CDATA 包装并按 JSON 解析值（解析不出就当字符串）。 */
function parseParameterValue(raw: string, stringAttr?: string): unknown {
  let text = raw.trim()
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(text)
  if (cdata) text = cdata[1]
  if (text === '') return ''
  /**
   * 🔴 显式 `string="true"` ⇒ **保持字符串**，不做 JSON 解码。
   *
   * 语义来自 DSML 本身：`string="false"` 表示「值按 JSON 解」，缺省/true 表示「原样当字符串」。
   * 我们缺省仍是"能解析就解析"（兼容既有行为：数字/布尔参数会被 schema 校验需要），
   * 但**显式声明 true 时必须尊重** —— 否则
   *   <parameter name="code" string="true">123</parameter>
   * 会变成数字 123，把「内容就是这几个字符」的字段类型改掉。
   */
  if (stringAttr !== undefined && /^(?:true|yes|1)$/i.test(stringAttr.trim())) return text
  const parsed = parseJsonLenient(text)
  return parsed === undefined ? text : parsed
}

/**
 * 🔴 0.6.40：剥掉 DSML 的 `<parameter name="arguments">` **包装层**。
 *
 * ## 为什么必须剥
 *
 * 真机实测（2026-10-04 20:03，DSH 会话 `8a66f573`）第一次抓到 **DSML 被当成调用执行**：
 * 模型写成
 * ```
 * <｜｜DSML｜｜invoke name="pwsh">
 *   <｜｜DSML｜｜parameter name="arguments" string="false">{"command":"node …"}</parameter>
 * </｜｜DSML｜｜invoke>
 * ```
 * `parseParameterValue` 会把那段 JSON **解析成对象**，于是参数表变成
 * `{arguments: {command: …}}` ⇒ 执行器报 `missing required property "command"`，
 * 而**模型看不懂这条报错**（它并不知道参数被包了一层），下一轮继续写错的。
 *
 * ⇒ 这一层必须在解析时剥掉，而不是指望模型自己发现。
 *
 * ## 为什么两种形态都要处理
 *
 * - **对象**：`parseParameterValue` 已把内文解析成对象（上面那种，最常见）
 * - **字符串**：整份 JSON 被当字符串塞进来（值不是对象）⇒ 补一次解析
 *
 * ⚠️ **只剥"只有一个 `arguments` 键"的情况** —— 多个键时那不是包装层，
 * 硬剥会把真的参数名（某个工具恰好有 `arguments` 参数）丢掉。
 *
 * 两条解析路径（`parseXmlToolCalls` 与 `salvageXmlToolCalls`）**都要走这里** ——
 * salvage 是"收尾不全"的兜底，遇到坏形态的概率更高。
 */
function unwrapDsmlArguments(args: Record<string, unknown>): Record<string, unknown> {
  const wrapped = args.arguments
  if (wrapped === undefined) return args
  if (typeof wrapped === 'string') {
    // 值是字符串 ⇒ 整份 JSON 被当字符串塞进来，补一次解析
    const reparsed = parseJsonLenient(wrapped)
    if (reparsed && typeof reparsed === 'object' && reparsed !== null && !Array.isArray(reparsed)) {
      // 🔴 2026-10-10 外部审查 P2：这里原来**无条件 return reparsed**，缺了对象分支
      //   才有的多键保护 ⇒ `arguments` 是字符串、且同时有其它参数键时，
      //   那些真参数名被**静默丢弃**（函数头注释声明的判据在这条分支上没实现）。
      if (Object.keys(args).length === 1) return reparsed as Record<string, unknown>
    }
    return args
  }
  if (wrapped && typeof wrapped === 'object' && !Array.isArray(wrapped)) {
    if (Object.keys(args).length === 1) return wrapped as Record<string, unknown>
  }
  return args
}

/**
 * 解析 XML/DSML 风格的工具调用块（整块文本，可能含多个 invoke）。
 * 支持：`<tool_calls>`/`<function_calls>` 包裹、裸 `<invoke>`、`|DSML|` 前缀、
 * CDATA 值、属性任意顺序、围栏包裹。
 */
/**
 * XML 家族里**最后一个闭合调用块之后**的正文。
 *
 * 为什么需要它（0.1.82）：XML 捕获态是一直吃到轮末的（`flush` 才结算）。收不到包裹收尾时，
 * 整段——包括调用块**之后的正文**——都留在 buffer 里；而 `flush` 只回吐 `calls`，
 * 那段正文既不回吐也不计入 rejected ⇒ 回答"凭空中断"，且日志里零线索。
 * 这里只负责定位"最后一个 `</invoke>` 家族收尾之后"的部分，交给 flush 剥残片后透出。
 * 找不到收尾标签（抢救解析路径）时返回空串 —— 保持旧行为，不猜。
 */
export function xmlToolCallTail(block: string): string {
  const text = normalizeDsml(block).replace(FENCE_HEAD_RE, '').replace(/```\s*$/, '')
  const closeRe = new RegExp(`${TAG_CLOSE_PREFIX}invoke\\s*>`, 'gi')
  let end = -1
  let match: RegExpExecArray | null
  while ((match = closeRe.exec(text)) !== null) end = match.index + match[0].length
  return end >= 0 ? text.slice(end) : ''
}

export function parseXmlToolCalls(block: string): ToolCallRequest[] | null {
  const text = normalizeDsml(block).replace(FENCE_HEAD_RE, '').replace(/```\s*$/, '')
  const invokeRe = new RegExp(`${TAG_OPEN_PREFIX}invoke\\b([^>]*)>([\\s\\S]*?)${TAG_CLOSE_PREFIX}invoke\\s*>`, 'gi')
  const calls: ToolCallRequest[] = []
  let invoke: RegExpExecArray | null
  while ((invoke = invokeRe.exec(text)) !== null) {
    const name = readAttr(invoke[1], 'name')
    if (!name) continue
    const body = invoke[2]
    let args: Record<string, unknown> = {}
    let sawParam = false
    const paramRe = new RegExp(`${TAG_OPEN_PREFIX}parameter\\b([^>]*)>([\\s\\S]*?)${TAG_CLOSE_PREFIX}parameter\\s*>`, 'gi')
    let param: RegExpExecArray | null
    while ((param = paramRe.exec(body)) !== null) {
      const key = readAttr(param[1], 'name')
      if (!key) continue
      sawParam = true
      args[key] = parseParameterValue(param[2], readAttr(param[1], 'string'))
    }
    if (!sawParam) {
      // 没有 parameter 子元素：尝试把内文当 JSON 参数，否则按 _raw 保留
      const inner = body.trim()
      if (inner) {
        /**
         * ⚠️ 必须用 `parseJsonLenient`：模型写 Windows 路径（`"D://apps"`）是**非法 JSON 转义**，
         * 用 `JSON.parse` 直接抛 ⇒ 掉进 `_raw` ⇒ 参数全丢、执行器报缺参。
         * 抢救路径一直用的是 lenient，两条路径不能分叉。
         */
        const parsed = parseJsonLenient(inner)
        if (parsed !== undefined && parsed && typeof parsed === 'object') {
          Object.assign(args, parsed as Record<string, unknown>)
        } else if (parsed !== undefined) {
          args._raw = parsed
        } else {
          args._raw = inner
        }
      }
    }
    // 🔴 0.6.40：剥掉 DSML 的 `parameter name="arguments"` 包装层
    //（真机样本与两种形态的说明见 `unwrapDsmlArguments` 的注释）。
    args = unwrapDsmlArguments(args)
    calls.push({
      id: `call_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      name,
      arguments: JSON.stringify(args),
    })
  }
  if (calls.length > 0) return calls
  return salvageXmlToolCalls(text)
}

/**
 * 宽容抢救：模型写出的 XML 调用块**收尾不全**时的最后一道网。
 *
 * 实测泄漏样本（2026-09，正是「一个字符一行」乱码的来源）：
 *   `<tool_calls><invoke name="pwsh"><parameter name="command">…</parameter>`
 * —— 参数值写完了，但**缺内层 `</invoke>`**（流被服务端上限截断时常见）。此时严格解析
 * 认不出 invoke（它的正则要求 `</invoke>` 收尾），于是整块被当正文吐给用户；
 * 而 Web GUI 把命令行里的 `$…$` 当 KaTeX 渲染 → 用户看到「一个字符一行 + 弯引号」的乱码。
 * （注：只缺最外层 `</tool_calls>` 的情形严格解析本来就能兜住，不是泄漏源。）
 *
 * 做法：不依赖任何闭合标签，只按「`<invoke name=…>` 开标签 → 下一个开标签或块尾」切段取值。
 * ⚠️ 只在**严格解析完全失败**时兜底，因此不会抢占正常路径。
 * 宁可能截断也不要泄漏 —— 截断的调用会在下一轮被模型自己纠正。
 */
function salvageXmlToolCalls(text: string): ToolCallRequest[] | null {
  const invokeStartRe = new RegExp(`${TAG_OPEN_PREFIX}invoke\\b([^>]*)>`, 'gi')
  // 🔴 2026-10-10 外部审查 P1：`starts` 原来只存 `index + attrs`，而 `attrs`（捕获组 `([^>]*)`）
//   **不含** `TAG_OPEN_PREFIX`（`<\s*` + 可选 DSML 前缀）与结尾的 `>`。
//   用 `index + attrs.length` 当 body 起点 ⇒ 从**开标签内部**开始切
//   ⇒ `="read">` 这类残渣被当成参数内容（退化成 `_raw`）。
//   正解是存`lastIndex`（= 完整匹配 `match[0]` 之后的位置），语义也最直白。
const starts: { index: number; end: number; attrs: string }[] = []
  let match: RegExpExecArray | null
  while ((match = invokeStartRe.exec(text)) !== null) {
    starts.push({ index: match.index, end: invokeStartRe.lastIndex, attrs: match[1] })
  }
  if (starts.length === 0) return null

  const calls: ToolCallRequest[] = []
  for (let i = 0; i < starts.length; i++) {
    const name = readAttr(starts[i].attrs, 'name')
    if (!name) continue
    const bodyStart = starts[i].end
    // 段落 = 到下一个 invoke 开标签为止；不能按闭合标签切，因为它们可能整段缺失。
    const nextStart = starts[i + 1]?.index ?? text.length
    const body = text.slice(bodyStart, nextStart)
    calls.push({
      id: `call_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      name,
      // 🔴 0.6.40：同样要剥包装层 —— salvage 是"收尾不全"的兜底路径，
      // 遇到坏形态的概率**更高**（实测 DSML 变体常缺闭栏）。两处必须一致，
      // 漏一处就等于给 salvage 留了个后门。
      arguments: JSON.stringify(unwrapDsmlArguments(salvageXmlParameters(body))),
    })
  }
  return calls.length > 0 ? calls : null
}

/** 从残缺的 invoke 内文里取出参数：按开标签切段，值取到下一个开标签或段尾。 */
function salvageXmlParameters(body: string): Record<string, unknown> {
  const args: Record<string, unknown> = {}
  const paramStartRe = new RegExp(`${TAG_OPEN_PREFIX}parameter\\b([^>]*)>`, 'gi')
  const found: { start: number; end: number; key: string; stringAttr?: string }[] = []
  let match: RegExpExecArray | null
  while ((match = paramStartRe.exec(body)) !== null) {
    const key = readAttr(match[1], 'name')
    if (key) {
      found.push({
        start: match.index,
        end: paramStartRe.lastIndex,
        key,
        // 🔴 两条解析路径（严格 / salvage）必须用同一套 string 语义，漏一处就有后门
        stringAttr: readAttr(match[1], 'string'),
      })
    }
  }
  for (let i = 0; i < found.length; i++) {
    // 值 = 本参数开标签之后 → 下一个参数开标签之前（或段尾）
    // 按**开标签位置**切段而不是按 `</parameter>`：收尾标签可能整段缺失。
    let valueEnd = found[i + 1] ? found[i + 1].start : body.length
    /**
     * 收尾标签之后可能还有正文（`…x</…parameter>这里是正文`）⇒ 值必须在 `</…parameter>` 处截止，
     * 否则协议标记和正文会被塞进工具参数里。
     */
    /**
     * ⚠️ 前缀**可选**：进到这里的文本已经过 `normalizeDsml`（把 `<｜｜DSML｜｜` 剥成了 `<`），
     * 所以现场更常见的是裸 `</parameter>`。只认带前缀的写法 ⇒ 这条修复等于没做。
     */
    const closeAt = new RegExp(`<\\/\\s*(?:(?:${DSML_PREFIX_ONLY}))?parameter\\s*>`, 'i').exec(
      body.slice(found[i].end, valueEnd),
    )
    if (closeAt) valueEnd = found[i].end + closeAt.index
    // 值尾部残留的 `</parameter>` / `</invoke>` / `</tool_calls>` 一律剥掉
    args[found[i].key] = parseParameterValue(
      stripXmlClosers(body.slice(found[i].end, valueEnd)),
      found[i].stringAttr,
    )
  }
  if (found.length === 0) {
    const inner = stripXmlClosers(body).trim()
    if (inner) {
      const parsed = parseJsonLenient(inner)
      if (parsed && typeof parsed === 'object') Object.assign(args, parsed as Record<string, unknown>)
      else args._raw = inner
    }
  }
  return args
}

/** 剥掉值尾部残留的收尾标签与空白。 */
function stripXmlClosers(value: string): string {
  const re = new RegExp(`(?:\\s*${TAG_CLOSE_PREFIX}(?:${XML_CLOSE_NAMES})\\s*>)+\\s*$`, 'i')
  return value.replace(re, '')
}

/**
 * 判断捕获到的协议块是否**确实是一次工具调用尝试**（而不是正文里恰好提到了 `<invoke>` 这类词）。
 * 只用于「解析失败时该丢弃还是该透出」的裁决：
 *  - 像调用 → 丢弃 + 告警（绝不泄漏成乱码，交给上层重试）
 *  - 不像调用 → 当普通正文透出（绝不吞掉模型正文）
 */
function looksLikeToolCallBlock(mode: 'json' | 'xml', raw: string): boolean {
  if (mode === 'json') return MARKER_RE.test(raw)
  const text = normalizeDsml(raw)
  // 带 name 属性的 invoke/parameter 开标签 = 真的在尝试调用。
  // 注意：系统提示词讲协议时只写 `<invoke>` / `<parameter>`（无 name=），因此不会被误判。
  return (
    new RegExp(`${TAG_OPEN_PREFIX}invoke\\b[^>]*\\bname\\s*=`, 'i').test(text) ||
    new RegExp(`${TAG_OPEN_PREFIX}parameter\\b[^>]*\\bname\\s*=`, 'i').test(text)
  )
}

/**
 * 分类失败形态，用于诊断 —— 日志只保留前 400 字符，看不到后半段的坏点，
 * 所以必须把「没收全」与「收全了但结构不对」分开，否则永远在猜。
 *
 *  - `unbalanced`：块没配平/没收全 —— 多半是流被服务端 60s 上限截断，不是模型写错；
 *  - `unparsable`：块是完整的，但结构不符（漏括号、引号没转义、形状不对）；
 *  - `echo`      ：载荷里裹着转写回声（模型在回放历史，不是在调用）。
 */
function classifyFailure(mode: 'json' | 'xml', raw: string): 'unbalanced' | 'unparsable' | 'echo' {
  // 最先判回声：实测抓到的 8152 字符载荷里有 15 条「调用」，命令串内裹着
  // `[Tool Result for call_…]` / `[Truncated]` —— 那是历史回放，执行它等于重跑旧命令。
  if (/\[\s*Tool Result\b/i.test(raw)) return 'echo'
  if (mode === 'json') return extractBalancedJson(raw.replace(FENCE_HEAD_RE, '')) ? 'unparsable' : 'unbalanced'
  return findXmlToolCallEnd(raw) === -1 ? 'unbalanced' : 'unparsable'
}

/** 工具名 → 它**声明过的参数名**。缺省（工具名不在表里）= 不知道 schema，保持宽松。 */
export type ToolParamNames = ReadonlyMap<string, ReadonlySet<string>>

/**
 * 从本轮下发的工具定义里收集"每个工具声明了哪些参数"（2026-11-04）。
 *
 * 用途只有一个：扁平形态（`{"name":"write","file_path":…}`）里把**信封字段**挑出去 ——
 * `{"name":"x","meta":{…}}` 会把 `meta` 当参数塞进 arguments（工具 schema 里根本没有它）。
 * 判据必须来自**这一轮真的下发的 schema**，不能猜。
 *
 * 与 `buildToolSignature` 同一套形态判断：标准 JSON Schema 包裹取 `properties` 的键，
 * DSH 扁平写法顶层键就是参数名。
 * ⚠️ schema 缺失 / 认不出 / 一个参数都没声明 ⇒ **不收录**（解析时保持宽松）。
 * 尤其不能把"没声明参数"当成"所有键都非法"——那会把正常的调用清成 `{}`。
 */
export function collectToolParamNames(tools: readonly ToolSchemaLike[] | undefined): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const tool of tools ?? []) {
    const name = typeof tool?.name === 'string' ? tool.name : ''
    if (!name) continue
    const node = asRecord(tool.parameters)
    if (!node) continue
    const wrapped = isWrappedSchema(node)
    const map = wrapped ? asRecord(node.properties) : node
    if (!map) continue
    const keys = Object.keys(map)
    if (keys.length === 0) continue
    out.set(name, new Set(keys))
  }
  return out
}

/** 把解析出的 JSON 转成工具调用请求；非协议形状返回 null。 */
export function parseToolCallJson(json: string, toolParams?: ToolParamNames): ToolCallRequest[] | null {
  const parsed: any = parseJsonLenient(json)
  if (!parsed || typeof parsed !== 'object') return null
  const raw = Array.isArray(parsed.tool_calls)
    ? parsed.tool_calls
    : parsed.tool_call && typeof parsed.tool_call === 'object'
      ? [parsed.tool_call]
      : /**
         * 🔴 2026-11-04：`DO:{"name":"read","arguments":{…}}` 是**单调用**形状（没有 tool_calls 数组）。
         * 协议改成 DO 之后这是主形态 —— 不认它，主协议就等于没接。
         * 也容忍 `{"tool":…,"args":…}`（模型常见的另一种叫法）。
         */
        typeof parsed.name === 'string' || typeof parsed.tool === 'string'
        ? [parsed]
        : null
  if (!raw) return null
  const calls: ToolCallRequest[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const name = typeof entry.name === 'string' ? entry.name : typeof entry.tool === 'string' ? entry.tool : ''
    if (!name) continue
    /**
     * 🔴 2026-11-04（分享链接实证）：模型按协议写的是**扁平**形态 ——
     *   LIDOW:{"name":"write","file_path":"…","content":"…"}
     * 参数**没有**包在 `arguments` 里。旧逻辑只认 `arguments/parameters/args` ⇒
     * 拿到 `{}` ⇒ `write` 被执行、立刻报 missing required property（假失败 + 什么都没干）。
     * 这里补一条：没有那个包装键时，**把除 name/tool 之外的键当参数**（这正是模型的写法）。
     */
    let args = entry.arguments ?? entry.parameters ?? entry.args
    if (args === undefined) {
      const extra: Record<string, unknown> = { ...entry }
      delete extra.name
      delete extra.tool
      delete extra.id
      delete extra.type
      /**
       * 🔴 2026-11-04：**只接受这一轮 schema 声明过的键**。
       * 扁平形态里除 name/tool 之外的键并不都是参数 —— 模型会带信封字段
       * （实测：`{"name":"x","meta":{…}}` 的 `meta` 被塞进 arguments，工具报
       * unexpected property）。schema **未知**时保持旧行为（宽松），未知工具名也照常执行。
       */
      const declared = toolParams?.get(name)
      if (declared) {
        for (const key of Object.keys(extra)) if (!declared.has(key)) delete extra[key]
      }
      args = Object.keys(extra).length > 0 ? extra : {}
    }
    // 模型偶尔把 arguments 写成**数组**（实测 2026-09-11：arguments:[{…}]，规范是对象）。
    // 只有一个对象元素时取该元素 —— 否则参数会被序列化成 "[{…}]"，工具拿到的是垃圾。
    if (Array.isArray(args) && args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
      args = args[0]
    }
    if (typeof args === 'string') {
      // 已经是字符串：能解析就原样透出（DSH 的 arguments 语义是原始 JSON 串），否则包装
      const reparsed = parseJsonLenient(args)
      if (reparsed === undefined) args = JSON.stringify({ _raw: args })
    } else {
      try {
        args = JSON.stringify(args ?? {})
      } catch {
        args = '{}'
      }
    }
    calls.push({ id: `call_${randomUUID().replace(/-/g, '').slice(0, 20)}`, name, arguments: String(args) })
  }
  return calls.length > 0 ? calls : null
}

/**
 * 流尾兜底的 JSON 抢救（比 parseToolCallJson 多退一步）。
 *
 * 捕获缓冲里可能带着捕获后残留的多余字符（围栏、正文），此时整段 `JSON.parse` 必然失败，
 * 但**配平的前缀本身是好的调用** —— 取前缀再解析，别把能救的调用整批丢掉。
 * 注意：不配平的截断仍由 structuralRepairCandidates 的安全闸门拒绝（宁可不执行半条命令）。
 */
function parseSalvagedToolCallJson(buffer: string, toolParams?: ToolParamNames): ToolCallRequest[] | null {
  // 🔴 0.6.38：剥**任意位置**的围栏头（协议要求 ```dsh-tool 包裹，围栏前可能有同段散文）。
  // 旧的 FENCE_HEAD_RE 只认行首裸围栏 ⇒ 围栏形态整块进不了 JSON 解析。
  const text = buffer.replace(FENCE_ANY_HEAD_RE, '').replace(/^\s+/, '')
  const direct = parseToolCallJson(text, toolParams)
  if (direct) return direct
  const balanced = extractBalancedJson(text)
  if (balanced && balanced.end < text.length) return parseToolCallJson(balanced.json, toolParams)
  return null
}

/**
 * 在捕获缓冲里找 XML 调用块的结束位置（含结束标签）。
 * - 包裹式（`<tool_calls>` / `<function_calls>`）：找对应闭合标签
 * - 裸 `<invoke>`：找到 `</invoke>` 后继续吞并紧随其后的 invoke 块（同一批调用）
 * 返回 -1 表示尚未收全（继续等流）。
 */
export function findXmlToolCallEnd(buffer: string): number {
  const text = buffer
  const wrapper = new RegExp(`<\\s*${DSML_PREFIX}(${WRAPPER_NAMES})\\b`, 'i').exec(text)
  const startsWithWrapper = wrapper !== null && wrapper.index === 0
  const isInvokeStart = (value: string): boolean =>
    new RegExp(`^\\s*<\\s*${DSML_PREFIX}invoke\\b`, 'i').test(value)

  if (startsWithWrapper) {
    const tag = wrapper![1].toLowerCase()
    const closeRe = new RegExp(`<\\/\\s*${DSML_PREFIX}${tag}\\s*>`, 'i')
    const match = closeRe.exec(text)
    return match ? match.index + match[0].length : -1
  }
  if (!isInvokeStart(text)) {
    // 可能是 `{"tool_calls":…` 之外的 XML 前缀（如仅 `<invoke` 尚未收全）
    return -1
  }
  let cursor = 0
  for (;;) {
    const slice = text.slice(cursor)
    if (!isInvokeStart(slice)) return cursor > 0 ? cursor : -1
    // 🔴 旧写法 `(?:\|\s*DSML\s*\|\s*)?` 只认**半角单竖线**，而现场样本是**全角** `｜｜`
    // （见 DSML_PREFIX 的说明）⇒ 这条匹配不到，裸 invoke 块的收尾会落到"当正文吐出"的分支。
    const closeRe = new RegExp(`<\\/\\s*${DSML_PREFIX}invoke\\s*>`, 'i')
    const match = closeRe.exec(slice)
    if (!match) return -1
    cursor += match.index + match[0].length
    const rest = text.slice(cursor)
    // 后面的下一个非空白若是新的 invoke，则继续吞并
    if (isInvokeStart(rest)) continue
    // ⚠️ 2026-09-12 实测泄漏：模型常把**包裹开始标签写丢、只留下闭合标签**，
    // 于是正文里冒出 `</|DSML|calls>`（甚至退化成 `</ calls>`）。
    // 孤立的闭合标签属于这一批调用，不该上屏 —— 收全了就一起吞掉。
    // 复现：连续裸 `<|DSML|invoke …>` 之后跟一个 `</|DSML|calls>`，旧代码会把它当正文吐出。
    const strayClose = new RegExp(
      `^\\s*<\\/\\s*${DSML_PREFIX}(?:${WRAPPER_NAMES})\\s*>`,
      'i',
    )
    const stray = strayClose.exec(rest)
    if (stray) return cursor + stray[0].length
    // 看起来"还在收"的残片（`<` / `</` / `</|DSM` / `</ calls` …）→ 继续等，
    // 别急着当正文吐。真收不全时 flush() 会走 parseXmlToolCalls，整段不外泄。
    const tail = rest.trim()
    if (tail.startsWith('<') && /^<\/?\s*[|｜]?\s*[A-Za-z]{0,14}$/.test(tail)) return -1
    return cursor
  }
}

/**
 * 剥掉「孤立的工具调用标记残片」。
 *
 * ⚠️ 2026-09-12 实测泄漏（用户截图里那句 `voke> </ calls>`）：模型把**包裹开始标签写丢**，
 * 只留下闭合标签，或者只留下标签的后半截。这些残片不属于回答，但会绕过捕获逻辑
 * （识别器只认 `<…invoke` / `<…calls>` 这类**开始**形态）落进正文缓冲，最后被当正文吐出去。
 *
 * 触发路径是 `flush()`：残片通常很短（`</|DSML|calls>` 只有 16 字符），
 * 小于 HOLD_BACK_CHARS 就会被一直 hold 住，流结束时无条件吐出。
 *
 * 三道规则，从明确到宽松：
 *   1. 带 DSML 前缀的孤立闭合标签 —— `</|DSML|calls>` / `</ | DSML | invoke>`
 *      （DSML 是 DeepSeek 私有的标记名，正文里不可能正常出现，剥掉零风险）
 *   2. 前缀被吃光的退化形态 —— `</ calls>` / `</invoke>`
 *   3. 只剩后半截的 —— 独占一行的 `voke>`（`invoke>` 掉了头）
 * 正文里正常讨论 XML 时通常写在代码围栏或行内代码里，形态与这三条不同。
 */
export function stripStrayToolMarkup(text: string): string {
  if (!text) return text
  if (!/voke\s*>|calls?\s*>|tool_calls?\s*>|function_calls?\s*>|DSML/i.test(text)) return text
  return text
    // 0) 包裹标签的**开启与闭合**（开或闭都算）。实测（2026-09-12 用户截图）：
    //    模型吐过一个退化的 `<|DSML|calls>` + `</|DSML|invoke>` + `</|DSML|calls>`，
    //    里面没有任何 invoke → 不是调用块 → 被当正文透出。DSML 是私有标记，正文里不会正常出现。
    //
    // 🔴 2026-10-03：前缀必须**可选**。旧写法把 DSML 前缀与 `dsml-` 都列为必需，于是
    // 无前缀的裸 `<calls>` / `</calls>` 只被下面第 2 条（仅闭合）剥掉，**开启标签整行残留**
    // 在正文里（实测形态 `<calls>\n</calls>`）。这里与 TAG_OPEN/TAG_CLOSE 共用同一套前缀，
    // 避免"严格解析认得、残留清理认不得"这类分裂。
    // ⚠️ `invoke` 与包裹标签**区别对待**：`invoke` 必须带**整组** DSML 前缀（竖线段或
    // `dsml-` 连字符，二者任一）才剥 —— 无前缀的 `<invoke>` 是正文里正常讨论的标签
    // （logic-test 守着：`在 HTML 里 <invoke> 不是一个标准标签`）。
    // ⚠️ 前缀的**两个片段必须写在同一个可选组里**：`(?:A)B` 里的 `(?:A)?` 各自可选会退化成
    // "无前缀也匹配"，实测这正是把行内 `<invoke>` 吞掉的那一行。
    .replace(
      new RegExp(
        // 包裹标签：整组前缀**可选** ⇒ 写成 `(?:${DSML_PREFIX_ONLY})?`，
        // ⚠️ 不能用 `${DSML_PREFIX}`（它自带 `?`，再串一层会让"包裹标签组"整体可空，
        //    于是 `<invoke>` 那种无前缀写法也会被这个分支吃掉 —— 实测踩过）。
        `<\\/?\\s*(?:${DSML_PREFIX_ONLY})?(?:${WRAPPER_NAMES})\\s*>` +
          // invoke：整组前缀**必需**（`DSML_PREFIX_ONLY` 本身不带 `?`）
          `|<\\/?\\s*${DSML_PREFIX_ONLY}invoke\\s*>` +
          /**
           * 🔴 2026-11-04：`LIDOW:{…}` 之后模型常粘上 `</…parameter>` / `</…invoke>` / `</…calls>`
           * 三个闭标签。包裹名与 invoke 这里已经剥了，**parameter 没有** ⇒ 它会在**流式过程中**
           * （`push` 已经把正文交出去了，flush 的 `stripResidualDsml` 收不回来）直接上屏。
           * 只认带 DSML 前缀的写法：无前缀的 `<parameter>` 是正文里可以讨论的普通 XML。
           */
          `|<\\/?\\s*${DSML_PREFIX_ONLY}parameter\\s*>`,
        'gi',
      ),
      '',
    )
    // 前缀被吃光、只剩 `< calls>` / `</ calls>` 的退化形态。
    // ⚠️ 只处理**独占一行**的标签：行内讨论（`在 HTML 里 <invoke> 只是普通文字`）必须原样保留
    // —— 那是正常回答，不是乱码（logic-test 有用例守着）。实测泄漏样本
    // （`<calls>\n</calls>`）正是逐行独占的形态。
    .replace(new RegExp(`(^|\\n)[ \\t]*<\\/?[ \\t]+(?:${WRAPPER_NAMES})[ \\t]*>[ \\t]*(?=\\n|$)`, 'gi'), '$1')
    .replace(/(^|\n)[ \t]*(?:in)?voke\s*>\s*(?=\n|$)/gi, '$1')
}

/**
 * 切掉可见正文里**残留的 DSML 标记**（完整对 + 未闭合残段 + 半截前缀）。
 *
 * 🔴 为什么不并进 `stripStrayToolMarkup`：那个函数被**流式过滤器**在缓冲尾巴上高频调用，
 * 语义是"只清残片、别动内容"；而这里要的是"整对删掉、残段切到结尾"——两者对半截标记的处理相反。
 * 2026-11-03 合并过一次，直接打红了 6 条流式用例（`check-dsml-stray` / `check-dsml-doubled-bars`）。
 * 所以分开：流式路径保持原函数不动，**最终正文**再补这一刀。
 */
/**
 * 切掉正文里残留的 `DO:{…}` 调用行（**围栏感知**：解释性代码块里的示例不动）。
 *
 * 正常路径上 `DO:` 在流式捕获阶段就被摘走了（`drain()` 的 `useDo` 分支），
 * 这里兜的是两条**兜不住**的路：
 *  - 解析失败被 abandon 之后的回吐；
 *  - 历史回灌 —— 上一轮残留的 `DO:` 会被模型照抄（和 DSML 同一个坑，2026-11-03 实测）。
 */
export function stripDoCalls(text: string): string {
  if (!text || !/LIDOW:|DO:/i.test(text)) return text
  const ranges = fencedRanges(text)
  const re = /(^|\n)([ \t]*)(?:LIDOW|DO):[ \t]*(?=\{)/gi
  let out = ''
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    if (insideFence(match.index, ranges)) continue
    const cutFrom = match.index + match[1].length
    const bodyStart = match.index + match[0].length
    const balanced = extractBalancedJson(text.slice(bodyStart))
    /**
     * 🔴 2026-11-04：`DO` 是英文常用词，正文里完全可能出现 `DO: {"foo": 1}`（解释协议/举例）。
     * 旧实现只要 `DO:` 后面跟了一个配平对象就整行删掉 ⇒ 用户的正文少一截。
     * 判据改成「这个对象真的能解析成工具调用」—— 调用必须带 name/tool，正文示例通常没有。
     */
    if (balanced && !parseToolCallJson(balanced.json)) continue
    // 对象后面紧跟的那个换行一起吃掉 —— 否则删完留下一个空行（与流式路径的 residual 同口径）
    const after = balanced ? bodyStart + balanced.end : text.length
    const cutTo = balanced ? after + (/^[ \t]*\r?\n/.exec(text.slice(after))?.[0]?.length ?? 0) : text.length
    out += text.slice(cursor, cutFrom)
    cursor = cutTo
    re.lastIndex = cutTo
  }
  return cursor === 0 ? text : out + text.slice(cursor)
}

/**
 * 🔴 2026-11-04（用户要求）：**剥掉技能目录**。
 *
 * 为什么能剥：`/skill-name` 是**客户端**解析的 —— 用户敲斜杠命令时，宿主会把技能正文直接
 * 附进那条消息（`<skill_content>`）。模型**不需要**常驻的目录也能用技能。
 * 而那份目录每条目 200~300 字符 × 几十条，是本项目提示词里**最大的一块**（实测 45 条约 11k），
 * 且每一轮都跟着 head 走 —— 既费 token，也稀释格式指令（用户观察：模型更容易漂回 DSML）。
 *
 * 只剥**目录块**，不动别的东西：
 *  - `<available_skills>…</available_skills>`（宿主注入的形态）；
 *  - `## Skills` / `# Skills` 这类标题段（到下一个同级标题或文末）。
 * 开关：`DSH_WEB_LOGIN_STRIP_SKILLS=0` 关掉（默认**开**）。
 */
export type SkillsMode = 'names' | 'off' | 'all'

/** 读开关：默认 `names`（只留技能名），`off` 原样保留，`all` 整块删掉。 */
export function skillsMode(): SkillsMode {
  const raw = String(process.env.DSH_WEB_LOGIN_STRIP_SKILLS ?? '').trim().toLowerCase()
  if (raw === 'off' || raw === '0' || raw === 'keep') return 'off'
  if (raw === 'all' || raw === 'strip') return 'all'
  return 'names'
}

/** 从目录正文里抠出技能名（`- \`name\`: 描述` 或 `- name: 描述`）。 */
function skillNamesIn(block: string): string[] {
  const names: string[] = []
  for (const line of block.split('\n')) {
    const matched = /^\s*[-*]\s*`?([A-Za-z0-9][\w.-]*)`?\s*[:：]/.exec(line)
    if (matched) names.push(matched[1])
  }
  return names
}

function renderSkillNames(names: readonly string[]): string {
  if (names.length === 0) return ''
  return (
    `Skills (names only — call the \`skill\` tool with one exact name to load it):\n` +
    names.join(', ')
  )
}

/**
 * 🔴 2026-11-04（用户要求）：**技能目录只留名字**（默认）。
 *
 * 为什么能压：`/skill-name` 与 `skill(name)` 都不需要那条 200~300 字的描述 —— 名字足以让模型
 * 「知道有这个技能」，正文由 `skill` 工具按需加载。原目录 45 条 ≈ 11k 字符，每轮跟着 head 走，
 * 既费 token 也稀释格式指令（用户观察：模型更容易漂回 DSML）。只留名字 ≈ 800 字符。
 *
 * 三种取值（`DSH_WEB_LOGIN_STRIP_SKILLS`）：
 *  - 不设 / `names`（默认）：目录压成一行名字；
 *  - `off`：原样保留（老行为）；
 *  - `all`：整块删掉（模型完全不知道有技能，只能靠用户敲斜杠命令）。
 */
export function stripSkillsCatalog(text: string): string {
  if (!text) return text
  const mode = skillsMode()
  if (mode === 'off') return text
  const compact = (block: string): string => (mode === 'all' ? '' : renderSkillNames(skillNamesIn(block)))

  let out = text
  // ① <available_skills>…</available_skills>
  out = out.replace(/<available_skills\b[^>]*>([\s\S]*?)<\/available_skills>/gi, (_all, body: string) => compact(body))
  out = out.replace(/<available_skills\s*\/>/gi, '')
  // ② `# Skills` / `## Skills` 段：到下一个同级或更高级标题（不吞后面的段）
  out = out.replace(/(^|\n)#{1,2}[ \t]*Skills[ \t]*\n([\s\S]*?)(?=\n#{1,2}[ \t]*[A-Z]|$)/gi, (_all, lead: string, body: string) => {
    const replacement = compact(body)
    return replacement ? `${lead}${replacement}` : lead
  })
  out = out.replace(/\n{3,}/g, '\n\n')
  // ⚠️ 不在这里"剥空了就返回原文"： 档把整个 system 都是目录的情形剥成空是**正确结果**，
  // 返回原文会让用户以为开关没生效（2026-11-04 用例当场抓到）。
  return out
}

/**
 * 切掉**没有标签名**的 DSML 残片（`</｜｜DSML｜｜`、`<｜DSML`）。
 *
 * 2026-11-04 用户截图：正文里冒出 `</｜｜DSML｜｜parameter></｜｜DSML｜｜` —— 后半截没有标签名，
 * `cutDsmlMarkup` 的扫描器要求 `[A-Za-z_]+`，于是它整段留在正文里。
 */
function stripNamelessDsmlFragments(text: string): string {
  if (!/DSML/i.test(text)) return text
  const masked = maskCodeSpans(text)
  const re = new RegExp(`<\\s*\\/?\\s*(?:${DSML_PREFIX_ONLY})\\s*\\/?>?`, 'gi')
  let out = ''
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(masked)) !== null) {
    // 有标签名的交给 cutDsmlMarkup（那里能做栈配对、整段删）
    if (/[a-zA-Z_]/.test(match[0])) continue
    out += text.slice(cursor, match.index)
    cursor = re.lastIndex
  }
  return cursor === 0 ? text : out + text.slice(cursor)
}

/**
 * 剥掉**站点自己注入的标记块**（`<ds_safety>…</ds_safety>` 这类）。
 *
 * 2026-11-04 用户实测：网页端把安全分类塞进了正文 ——
 *   `<ds_safety>…[判定]…[规则无</ds_safety>Safe`
 * 这一轮既没有工具调用也没有正常回答（界面看着就"停下来了"）。判据放宽到 `ds_*` 家族：
 * 这类标签是宿主内部产物，任何情况下都不该出现在回答里。
 */
function stripHostMarkers(text: string): string {
  if (!text || !/ds_[a-z]/i.test(text)) return text
  let out = text
  // 成对块（含未闭合到段尾的）
  out = out.replace(/<ds_[a-z0-9_]+\b[^>]*>[\s\S]*?<\/ds_[a-z0-9_]+>/gi, '')
  out = out.replace(/<ds_[a-z0-9_]+\b[^>]*>[\s\S]*$/i, '')
  // 落单标签 + 紧跟的 `Safe` 尾巴
  out = out.replace(/<\/?ds_[a-z0-9_]+\b[^>]*>/gi, '')
  out = out.replace(/(^|\n)[ \t]*Safe[ \t]*(?=\n|$)/g, '$1')
  return out
}

export function stripResidualDsml(text: string): string {
  if (!text) return text
  // ⚠️ 顺序要紧：`ds_safety` 那段里**没有** "DSML" 字样，先做 DSML 的早退会把它漏过去。
  let out = stripHostMarkers(text)
  if (/DSML/i.test(out)) {
    out = stripNamelessDsmlFragments(stripDegenerateMarkup(cutDsmlMarkup(out)))
    // 兜底：`<` 后面紧跟全角/半角竖线的**半截**残片（`</｜｜DSML｜｜` 这类没有标签名、也没有收尾的）
    out = out.replace(/<\/?\s*[|｜][^<>\n]{0,24}DSML[^<>\n]{0,24}/gi, '')
  }
  return out
}

/** DSML 标签名（带前缀才算标记；无前缀的 `<invoke>` 是正文里可以讨论的普通 XML）。 */
const DSML_TAG_NAMES = new Set([...WRAPPER_NAMES.split('|'), 'invoke', 'parameter'])

/**
 * 用**栈配对**切掉 DSML 标记：配对的整段删掉，没闭合的开标签从它切到结尾。
 *
 * 为什么不用正则一把梭：`DSML_PREFIX_ONLY` 自带 `|` 分支，插进任何模式都得包 `(?:…)`，
 * 而"整对删除"还要求开口/闭合**同名配对**——用模板字符串拼三层嵌套正则时，错一处就是静默的
 * 过度匹配（实测踩过：`</｜DSML｜tool_calls>` 被截成 `s>`）。这里改成显式扫描，行为可推演。
 */
/**
 * 把**代码段**（``` 围栏与 `行内代码`）的内容替换成等长空格，返回掩码文本。
 *
 * 用途：正文里"解释 DSML 长什么样"时，标记会出现在行内代码或围栏里 —— 那不是残留协议，
 * 切掉会把后面的解释一起吞了（实测：整条回答只剩前半句，还留下未闭合围栏）。
 * 等长掩码让索引与原文对齐，扫描掩码、按索引切原文。
 */
function maskCodeSpans(text: string): string {
  const chars = text.split('')
  let i = 0
  while (i < text.length) {
    if (text[i] !== '`') {
      i += 1
      continue
    }
    // 围栏（≥3 个反引号）还是行内（1~2 个）
    let run = 0
    while (text[i + run] === '`') run += 1
    if (run >= 3) {
      const fence = '`'.repeat(run)
      const close = text.indexOf(fence, i + run)
      const end = close === -1 ? text.length : close + run
      for (let k = i; k < end; k += 1) chars[k] = ' '
      i = end
      continue
    }
    // 行内代码：到下一个同数量反引号为止（找不到就当普通字符）
    const closeInline = text.indexOf('`'.repeat(run), i + run)
    const end = closeInline === -1 ? i + run : closeInline + run
    for (let k = i; k < end; k += 1) chars[k] = ' '
    i = end
  }
  return chars.join('')
}

function cutDsmlMarkup(text: string): string {
  /**
   * ⓪ 结尾只剩**半截前缀**（`<｜DSML`、`<｜｜DSML｜`）—— 扫描器只认完整标签，这条单独处理。
   * 流式路径有 hold-back 兜着，但历史消息/硬切断的文本会原样留在这里。
   */
  // 覆盖：1~N 根竖线（模型会写三四根）、`dsml-` 连字符变体、以及只到一半的名字
  const half = new RegExp(`<\\s*(?:(?:[|｜]\\s*)+DSML[\\s|｜]*|dsml-?\\s*[a-z]*)$`, 'i').exec(text)
  if (half) text = text.slice(0, half.index)

  const masked = maskCodeSpans(text)
  const tagRe = new RegExp(`<\\s*(\\/?)\\s*(?:${DSML_PREFIX_ONLY})([A-Za-z_]+)\\b[^>]*>`, 'gi')
  type Tag = { close: boolean; name: string; start: number; end: number }
  const tags: Tag[] = []
  let match: RegExpExecArray | null
  // 扫**掩码**（代码段里的标记不算残留协议），但索引用原文
  while ((match = tagRe.exec(masked)) !== null) {
    const name = match[2].toLowerCase()
    if (!DSML_TAG_NAMES.has(name)) continue
    tags.push({ close: match[1] === '/', name, start: match.index, end: tagRe.lastIndex })
  }
  if (tags.length === 0) return text

  // 栈配对：同名闭合吃掉最近的同名开标签；记下"整段删除"的区间
  /**
   * 包裹名**等价**：模型常写成 `<prefix tool_calls>` 开、`</prefix calls>` 闭（退化形态）。
   * 严格按字符串配对会把它当成"未闭合" ⇒ 整段切到结尾，把后面的正文一起吃掉。
   */
  const canonical = (name: string): string =>
    name === 'calls' || name === 'tool_call' || name === 'tool_calls' || name === 'function_calls'
      ? 'calls'
      : name
  const stack: Tag[] = []
  const removals: Array<[number, number]> = []
  let cutAt = -1
  for (const tag of tags) {
    if (!tag.close) {
      stack.push(tag)
      continue
    }
    let matchedOpen = false
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      if (canonical(stack[i].name) === canonical(tag.name)) {
        removals.push([stack[i].start, tag.end])
        stack.length = i // 同名开标签及其内部未闭合的都算被这一段吞掉
        matchedOpen = true
        break
      }
    }
    /**
     * 🔴 2026-11-04（用户截图）：模型在 `LIDOW:{…}` 之后又粘了三个**闭合标签**
     * （`</…parameter>` / `</…invoke>` / `</…calls>`），而块里根本没有对应的开标签。
     * 旧逻辑对"没配对上的闭标签"什么都不做 ⇒ 三行闭标签原样留在正文里。
     * 它们没有任何语义（协议里不存在孤立的闭标签），直接当残留删掉。
     */
    if (!matchedOpen) removals.push([tag.start, tag.end])
  }
  /**
   * 剩下的开标签分两类，处理方式**不同**：
   *  - **块级**（invoke / 包裹名）未闭合 ⇒ 从最早的切到结尾 —— 后面的内容本来都属于这个块；
   *  - **零散 parameter** 未闭合 ⇒ 只删这个标签本身。
   *    实测（2026-11-03）：`第一段话 <前缀parameter …>42 第二段话` 只会命中零散参数标签，
   *    一律"切到结尾"会把 `42 第二段话` 整段吃掉（模型正文里插一个参数标签就丢半条回答）。
   * ⚠️ 不能用 `Math.min(...stack.map(...))`：几万个开标签会抛 RangeError（整轮输出失败）。
   */
  for (const tag of stack) {
    if (tag.name === 'parameter') {
      removals.push([tag.start, tag.end])
      continue
    }
    if (cutAt === -1 || tag.start < cutAt) cutAt = tag.start
  }

  const limit = cutAt === -1 ? text.length : cutAt
  removals.sort((a, b) => a[0] - b[0])
  let out = ''
  let cursor = 0
  for (const [from, to] of removals) {
    if (to <= cursor) continue
    const startAt = Math.max(from, cursor)
    if (startAt >= limit) break
    out += text.slice(cursor, startAt)
    cursor = Math.min(to, limit)
  }
  out += text.slice(cursor, limit)
  return out
}

/**
 * 清理**退化形态**（没有完整结构、扫描器认不出的那些）：孤立的 `</calls>`、
 * 被吃剩的 `voke>`、无前缀的 `<calls>` 独占一行等。逻辑与旧版一致，只是挪到最后一道。
 */
function stripDegenerateMarkup(text: string): string {
  return text
    .replace(
      new RegExp(
        `<\\/?\\s*(?:${DSML_PREFIX_ONLY})?(?:${WRAPPER_NAMES})\\s*>` +
          `|<\\/?\\s*${DSML_PREFIX_ONLY}invoke\\s*>`,
        'gi',
      ),
      '',
    )
    // 带前缀的孤立开/闭标签（含 parameter —— 旧名单只有包裹名与 invoke，`</…parameter>` 漏了）
    .replace(new RegExp(`<\\/?\\s*(?:${DSML_PREFIX_ONLY})(?:${WRAPPER_NAMES}|invoke|parameter)\\s*>`, 'gi'), '')
    .replace(new RegExp(`(^|\\n)[ \\t]*<\\/?[ \\t]+(?:${WRAPPER_NAMES})[ \\t]*>[ \\t]*(?=\\n|$)`, 'gi'), '$1')
    .replace(/(^|\n)[ \t]*(?:in)?voke\s*>\s*(?=\n|$)/gi, '$1')
}

/**
 * 调用围栏的语言名。只有它们包着的标记才是**真的调用**；
 * 其它语言（`js` / `python` / `text`，以及裸 ```）里出现的协议标记一律当正文示例。
 */
const CALL_FENCE_LANGS: ReadonlySet<string> = new Set([CALL_FENCE_NAME, 'lidow'])
/** 「前文在举例」的语气词。只有命中它，带语言名的围栏才按"示例"处理（见 isNonCallFenceAt）。 */
const EXAMPLE_CUE_RE = /(例如|比如|示例|实例|举例|例子|形如|例[:：]|如下|举个例子|example|e\.g\.)/i

interface FenceSpan {
  start: number
  end: number
  lang: string
}

/**
 * 跨分块的 Markdown 围栏状态（2026-11-04）。
 *
 * ## 为什么必须自己有状态
 *
 * `ToolCallStreamFilter` 的捕获与围栏**原本完全无关**：模型在 ```js 代码块里写
 * `LIDOW:{"name":"x",…}` 解释协议，也会被当成调用**真的执行**。
 * 判据需要两件事：① 标记的**绝对偏移**；② 这个偏移落在哪个围栏里 —— 而围栏的开栏/闭栏
 * 完全可能落在不同分块里，所以状态必须跨 `push()` 维护。
 *
 * ⚠️ 判据只看**行首围栏**（最多 3 个空格缩进），与 Markdown 的代码围栏一致；
 * 正文里随口的 ``` 不构成围栏。
 */
class MarkdownFenceTracker {
  /** 已消费的绝对偏移（等于 `base + buf.length`）。 */
  private base = 0
  private buf = ''
  private open: { start: number; lang: string } | null = null
  private readonly spans: FenceSpan[] = []
  /** 最近吐出的正文（判断"这个围栏是不是在举例"用，只留尾巴）。 */
  recentText = ''

  feed(text: string): void {
    if (!text) return
    this.buf += text
    for (;;) {
      const nl = this.buf.indexOf('\n')
      if (nl === -1) return
      const line = this.buf.slice(0, nl)
      const start = this.base
      this.consumeLine(line, start)
      this.buf = this.buf.slice(nl + 1)
      this.base = start + nl + 1
    }
  }

  private consumeLine(line: string, start: number): void {
    if (!this.open) {
      const opened = /^[ \t]*`{3,}[ \t]*([^\s`]*)/.exec(line)
      if (opened) this.open = { start, lang: (opened[1] ?? '').toLowerCase() }
      return
    }
    // 闭栏：只有围栏字符（不允许再带语言名）
    if (/^[ \t]*`{3,}[ \t]*$/.test(line)) {
      this.spans.push({ start: this.open.start, end: start + line.length, lang: this.open.lang })
      this.open = null
    }
  }

  /** 已经喂进来的总字符数（= 下一个字符的绝对偏移）。 */
  get offset(): number {
    return this.base + this.buf.length
  }

  /** 这个绝对偏移是不是落在**非调用围栏**里（语言不是 dsh-tool/lidow）。 */
  isNonCallFenceAt(offset: number): boolean {
    let lang: string | undefined
    for (const span of this.spans) {
      if (span.start < offset && offset < span.end) lang = span.lang
    }
    if (this.open && offset > this.open.start) lang = this.open.lang
    if (lang === undefined) return false
    /**
     * 🔴 **裸围栏（没写语言名）仍按调用围栏处理**。
     *
     * 围栏捕获本来就是"模型不听话、用围栏包调用"时的兜底路径；把裸围栏划成"示例"等于把这条兜底关掉
     * （真调用会被当正文显示、不执行 ⇒ 白跑一轮）。而"举例"几乎总会带语言名（```json / ```js），
     * 那一路才拦。取舍：宁可执行一次真调用，也不要让真调用静默失效。
     */
    if (lang === '') return false
    if (CALL_FENCE_LANGS.has(lang)) return false
    /**
     * 🔴 还要看**前文是不是在举例**。
     *
     * 只看语言名会把 ` ```json ` 包起来的**真调用**当示例（模型非常爱用 ```json 包调用，
     * 这是既有兜底路径的主力形态）⇒ 调用静默不执行、白跑一轮。
     * 判据：只有前文出现「例如 / 示例 / 形如 / example」这类**举例语气**时才算示例。
     * 代价：模型"举例但没写举例语气"仍会执行一次 —— 与"真调用被吞掉"相比，这个代价更小。
     */
    return EXAMPLE_CUE_RE.test(this.recentText)
  }
}

/**
 * 流式工具调用过滤器。
 * - 普通正文：立即透传（仅 hold back 末尾少量字符以观测跨包的调用标记）
 * - 命中调用标记（JSON 或 XML 两套）：进入捕获态，收全后转成 tool-call 请求，标记本身不外泄
 * - 解析失败：把捕获内容当普通正文吐出（降级但可见，绝不静默丢内容）
 * - 调用后面的剩余文本继续按普通正文处理（含围栏收尾清理）
 */
export class ToolCallStreamFilter {
  private pending = ''
  private capture: { mode: 'json' | 'xml'; buffer: string } | null = null
  private abandoned: { raw: string; mode: 'json' | 'xml'; reason?: 'unbalanced' | 'unparsable' | 'oversize' | 'echo' } | null = null
  /**
   * ⚠️ **只存不用**（故意的）：历史参数，保留签名以免调用点大改。
   *
   * 不拿它过滤解析出的调用 —— 模型调一个没声明过的工具时，把调用丢掉会让**整轮输出变空**
   * （客户端只看到"模型未返回正文或工具调用"），比让客户端报「未知工具」糟糕得多。
   * 真要收紧工具集，应该在执行器那一层报错，不是在这里静默丢弃。
   */
  private readonly knownTools?: ReadonlySet<string>
  /**
   * 本次流里**我们剥掉过一个调用围栏的开栏**（0.6.38）。
   *
   * ⇒ 之后出现的闭栏必定是同一个调用块的收尾，可以安全剥掉。
   * ⚠️ 有了这个标记才敢剥闭栏：否则"正文里正常的代码块"会被误伤
   * （`check-auto-continue` N03 / `check-tools-section` 各有用例守着）。
   */
  private sawCallFence = false
  /** 本次流里命中过 `DO:` 主协议标记（0.6.39 的 `fenced` 统计口径要算上它）。 */
  private sawDo = false
  /**
   * 当前捕获是不是 `DO:` 触发的。
   *
   * 用途只有一个：`DO:` 那一行被摘走之后，**它后面的那个换行也要吃掉** ——
   * 否则正文里会留下一个空行（`"答案\n"` + 残行 `"\n"` ⇒ `"答案\n\n"`，实测）。
   * 围栏形态没有这个问题（闭栏自带边界），所以只在 do 路径上做。
   */
  private captureDo = false
  /**
   * 本次捕获被摘掉的 **`LIDOW:` / `DO:` 前缀原文**（含缩进与冒号后的空白）。
   *
   * 用途只有一个：解析失败、判定「这不是调用」时把它**原样吐回正文**。
   * `DO` 是英文常用词（`DO: {"foo": 1}` 可能是解释），旧实现把前缀吃掉后只吐 JSON
   * ⇒ 正文里少一截；有了这份原文，非调用形态可以一字不差地还原。
   */
  private captureLabel = ''
  /** 跨分块的围栏状态：用来判断"这个标记是不是只是正文里的代码示例"。 */
  private readonly fences = new MarkdownFenceTracker()
  /**
   * 🔴 本次捕获的标记处在**非调用围栏**（语言不是 dsh-tool/lidow）里 ⇒ 不执行，
   * 整块原样当正文吐回（见 `MarkdownFenceTracker`）。
   */
  private captureNonCallFence = false
  /**
   * `pending` 里被**就地剥掉**的字符数（`stripStrayToolMarkup` 会删掉残片）。
   *
   * 用途：`pending` 必须能还原成"原始流的连续后缀"，否则围栏判据的绝对偏移会漂移。
   * 不变量：`rawSuffixLength === pending.length + pendingDropped`。
   */
  private pendingDropped = 0
  /** 本轮下发的工具 schema（工具名 → 声明过的参数名）；缺省 = 不知道，保持宽松。 */
  private readonly toolParams?: ToolParamNames

  constructor(knownTools?: ReadonlySet<string>, toolParams?: ToolParamNames) {
    this.knownTools = knownTools
    this.toolParams = toolParams
  }

  push(text: string): FilterOutput {
    const out: FilterOutput = { text: '', calls: [] }
    if (text) {
      // 围栏状态必须**先于**捕获推进：标记的绝对偏移要落在正确的围栏里。
      this.fences.feed(text)
      if (this.capture) this.capture.buffer += text
      else this.pending += text
    }
    this.drain(out)
    // 收集最近吐出的正文（判断"这个围栏是不是在举例"用）。只留尾巴，避免无限增长。
    if (out.text) this.fences.recentText = (this.fences.recentText + out.text).slice(-256)
    return out
  }

  flush(): FilterOutput {
    const out: FilterOutput = { text: '', calls: [] }
    if (this.capture) {
      // 流结束时仍未收全：先尝试宽容解析（转义修复 + 结构性补括号 + 缺闭合标签抢救）。
      const captured = this.capture
      if (this.captureNonCallFence) {
        // 代码示例：**不执行**，整块原样还回正文（被摘掉的 `DO:` 前缀也要带上）。
        out.text += this.captureLabel + captured.buffer
        this.captureLabel = ''
        this.capture = null
        this.captureNonCallFence = false
      } else {
        const calls =
          captured.mode === 'xml'
            ? parseXmlToolCalls(captured.buffer)
            : parseSalvagedToolCallJson(captured.buffer, this.toolParams)
        if (calls) {
          out.calls.push(...calls)
          // 0.1.82：调用块**之后**的正文不能跟着一起消失 —— 见 xmlToolCallTail 的说明。
          if (captured.mode === 'xml') out.text += stripStrayToolMarkup(xmlToolCallTail(captured.buffer))
        } else if (
          captured.mode === 'xml' &&
          !new RegExp(`${TAG_OPEN_PREFIX}invoke\\b`, 'i').test(normalizeDsml(captured.buffer))
        ) {
          /**
           * 捕获里**没有 invoke**（只有 parameter / 包裹标签）⇒ 这不是调用块，而是正文里插了一个
           * 协议标签。此时不能走 `abandoned`（那条路只记录不吐字）⇒ 用户会**丢掉半条回答**。
           * 实测（2026-11-03）：`第一段话 <前缀parameter …>42 第二段话` 只吐出了前半句。
           */
          out.text += stripResidualDsml(stripStrayToolMarkup(captured.buffer))
        } else if (looksLikeToolCallBlock(captured.mode, captured.buffer))
          this.abandoned ??= { raw: captured.buffer, mode: captured.mode, reason: classifyFailure(captured.mode, captured.buffer) }
        // 不像调用（只是正文里提到 `<invoke>` 这类词）→ 照常透出，
        // ⚠️ 但必须先剥残片：实测过 `<|DSML|calls>` + 闭合标签这种退化块会从这里漏到正文（2026-09-12）。
        // 若捕获是 `DO:` 触发的，还要把被摘掉的前缀一起还回去（否则正文少一截）。
        else out.text += this.captureLabel + stripStrayToolMarkup(captured.buffer)
        this.captureLabel = ''
        this.capture = null
        this.captureNonCallFence = false
      }
    }
    // 流结束：把 hold 住的尾巴吐出去之前先剥掉孤立残片 —— 它们会在这里"逃逸"成正文
    // 🔴 0.6.38：连带剥掉**我们自己留下的**围栏残留（开栏在捕获时已剥，闭栏留到这里）。
    // ⚠️ 必须用 sawCallFence 门控：没剥过开栏就剥闭栏 = 吃掉用户代码块的收尾
    // （`check-auto-continue` N03 守着这条 —— 它的例子就是 ```xml 代码块）。
    const tailText = stripStrayToolMarkup(this.pending)
    if (this.sawCallFence) {
      // 🔴 2026-10-10 外部审查 P2：`sawCallFence` 原来**只有置位、没有复位**
      //   （`grep sawCallFence\s*=` 只有 3 处，全是 `= true`）⇒ 一旦为真，整个 filter
      //   生命周期内恒为真 ⇒ 调用之后用户可见回答里的**任意尾随闭栏**都被剥掉
      //   （回答以代码块结尾时闭栏消失 ⇒ 后续内容被吞进代码块）。
      //   那个"闭栏一定是配对的另一半"的论断**只对紧邻调用块的那一次**成立。
      // ⇒ 改成**一次性标志**：这里剥掉一次就复位。
      // ⚠️ 必须改这里（`flush()`）而不是 `drain()` 里的那处：**闭栏常常在流结束时才成行**，
      //   逐字符分块期间它还 hold 在 `pending` 里 ⇒ 走的是这条路径。
      out.text += tailText.replace(CALL_FENCE_TAIL_RE, '')
      this.sawCallFence = false
    } else {
      out.text += tailText
    }
    this.pending = ''
    this.pendingDropped = 0
    /**
     * 流结束：把可见正文里**残留的 DSML**（未闭合标签 / 半截前缀 / 完整对）一次性切掉。
     *
     * 为什么只在 flush：`push()` 是逐块调用的，"切到结尾"会把后面还没到的正常内容也砍掉。
     * ⚠️ `abandoned` 存在时**不切**：那条路的用意就是"解析失败也要让用户看见原始内容"，
     *    把协议标记一起吞掉等于把证据抹了。
     */
    /**
     * ⚠️ 不要用 `abandoned` 门控：证据由 `out.rejected.raw` 承载，而 `out.text` 是**另一段**
     * 可见正文 —— 一旦整轮里出现过一次解析失败就永久关掉清理，会把后续 DSML 全放上屏。
     */
    out.text = stripDoCalls(stripResidualDsml(out.text))
    if (this.abandoned) out.rejected = this.abandoned
    return out
  }

  /**
   * 捕获结束后的**残行**处理：围栏形态剥闭栏，`DO:` 形态吃掉紧随其后的一个换行。
   * 两种形态都会把 `captureDo` 复位（一次捕获只服务一个标记）。
   */
  private residual(rest: string): string {
    const wasDo = this.captureDo
    this.captureDo = false
    return wasDo ? rest.replace(/^[ \t]*\r?\n/, '') : stripCallFence(rest)
  }

  /**
   * 捕获结束：把捕获块**后面**的剩余原文接回 pending。
   *
   * `residual` 可能剥掉闭栏/换行 ⇒ 记下"这批原文里被就地删掉多少字符"，
   * 围栏偏移才不至于漂移（见 `pendingDropped`）。
   */
  private resumeAfterCapture(rest: string): void {
    const tail = this.residual(rest)
    this.pendingDropped = rest.length - tail.length
    this.pending = tail + this.pending
  }

  private drain(out: FilterOutput): void {
    for (;;) {
      if (this.capture) {
        const captured = this.capture
        if (captured.mode === 'xml') {
          const end = findXmlToolCallEnd(captured.buffer)
          if (end === -1) {
            if (captured.buffer.length > MAX_CAPTURE_CHARS) {
              // 超长仍未收全：是调用就丢弃（不吐乱码），只是正文提及则照常透出
              if (this.captureNonCallFence) out.text += captured.buffer
              else if (looksLikeToolCallBlock('xml', captured.buffer))
                this.abandoned ??= { raw: captured.buffer, mode: 'xml', reason: 'oversize' }
              else out.text += stripStrayToolMarkup(captured.buffer)
              this.capture = null
              this.captureNonCallFence = false
              continue
            }
            return
          }
          const block = captured.buffer.slice(0, end)
          if (this.captureNonCallFence) {
            // 代码示例：整块原样当正文，不执行。
            out.text += block
            this.captureLabel = ''
            this.capture = null
            this.captureNonCallFence = false
            this.resumeAfterCapture(captured.buffer.slice(end))
            continue
          }
          const calls = parseXmlToolCalls(block)
          if (calls) {
            out.calls.push(...calls)
            if (this.sawCallFence || this.sawDo) out.fenced = true // 🔴 0.6.39：与 JSON 路径同口径
          } else if (looksLikeToolCallBlock('xml', block)) this.abandoned ??= { raw: block, mode: 'xml', reason: 'unparsable' }
          else out.text += stripStrayToolMarkup(block)
          this.captureLabel = ''
          this.capture = null
          this.resumeAfterCapture(captured.buffer.slice(end))
          continue
        }
        const balanced = extractBalancedJson(captured.buffer)
        if (!balanced) {
          if (captured.buffer.length > MAX_CAPTURE_CHARS) {
            // 超过上限仍没配平：放弃，但**不吐成正文**（那是乱码，不是回答）
            if (this.captureNonCallFence) out.text += this.captureLabel + captured.buffer
            else this.abandoned ??= { raw: captured.buffer, mode: 'json', reason: 'oversize' }
            this.captureLabel = ''
            this.capture = null
            this.captureNonCallFence = false
            continue
          }
          return
        }
        if (this.captureNonCallFence) {
          // 代码示例：整块原样当正文（含被摘掉的 `DO:` 前缀），不执行。
          out.text += this.captureLabel + balanced.json
          this.captureLabel = ''
          this.capture = null
          this.captureNonCallFence = false
          this.resumeAfterCapture(captured.buffer.slice(balanced.end))
          continue
        }
        const calls = parseToolCallJson(balanced.json, this.toolParams)
        if (calls) {
          // 未知工具名也照常透出：由运行器给出「未知工具」结果，模型可自行纠正。
          out.calls.push(...calls)
          // 🔴 0.6.39：记下这个调用**是不是围栏包裹的**。
          // 判据 = `sawCallFence`（在 `drain()` 里命中开栏时置位，见 1934 附近）——
          // 它是"本次调用带围栏"的**权威信号**，而且天然跨 `push`：
          // 开栏到达与 JSON 到达可以不在同一个分块里，逐字符分块尤其如此。
          if (this.sawCallFence || this.sawDo) out.fenced = true
          this.captureLabel = ''
          this.capture = null
          this.captureNonCallFence = false
          // 🔴 0.6.38：协议改成 ```dsh-tool 包裹后，这里剩下的是**带语言名的闭栏**。
          // 旧的 FENCE_HEAD_RE 只认行首裸围栏（`^[ \t]*\n?```[ \t]*\n?`）⇒ 闭栏剥不掉，
          // 一行 ``` 就漏进正文（实测"逐字符"分块必现）。
          this.resumeAfterCapture(captured.buffer.slice(balanced.end))
          continue
        }
        // 形状不符：能进到捕获态就说明 MARKER_RE 命中过（`{"tool_calls":`），
        // 因此这是**坏掉的调用**而不是正文 → 丢弃 + 告警（泄漏成正文才是真正的乱码来源）。
        const head = captured.buffer.slice(0, balanced.end)
        if (looksLikeToolCallBlock('json', head)) this.abandoned ??= { raw: head, mode: 'json', reason: 'unparsable' }
        // 不像调用 ⇒ 连**被摘掉的 `DO:` 前缀**一起吐回去，否则正文少一截（见 captureLabel）
        else out.text += this.captureLabel + head
        this.captureLabel = ''
        this.capture = null
        this.captureNonCallFence = false
        this.resumeAfterCapture(captured.buffer.slice(balanced.end))
        continue
      }

      // 找最早的完整标记（DO / JSON / XML 三路，取最早的那个）
      const doMarker = DO_MARKER_RE.exec(this.pending)
      const jsonMarker = MARKER_RE.exec(this.pending)
      const bareMarker = BARE_CALL_RE.exec(this.pending)
      const xmlMarker = XML_STARTER_RE.exec(this.pending)
      const doIndex = doMarker?.index ?? -1
      const jsonIndex = jsonMarker?.index ?? -1
      const bareIndex = bareMarker?.index ?? -1
      const xmlIndex = xmlMarker?.index ?? -1
      const index = [doIndex, jsonIndex, bareIndex, xmlIndex].filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? -1
      const useBare = index >= 0 && index === bareIndex
      const useDo = index >= 0 && index === doIndex
      const useXml = !useDo && index >= 0 && index === xmlIndex
      /**
       * 🔴 2026-11-04：标记的**绝对偏移** ⇒ 判断它是不是落在 `js`/`python` 这类
       * **非调用围栏**里（模型在代码块里举例写一遍协议，不能真执行）。
       * `pending` 是原始流的**连续后缀** ⇒ `总长 - pending.length` 就是它的起点。
       */
      const pendingStart = this.fences.offset - (this.pending.length + this.pendingDropped)
      /**
       * ⚠️ **2026-11-04 起恒为 false**：这一版试过"带语言名的围栏 + 前文举例语气 ⇒ 不执行"，
       * 但它与**既有兜底路径**直接冲突 —— 模型非常爱用 ```json 包**真调用**，任何"看起来像举例"的
       * 判据都会把真调用吞掉（静默不执行、白跑一轮）；收紧到只拦明确举例又拦不住。
       * 取舍：**宁可执行一次举例，也不要让真调用静默失效**。
       * 追踪器（`MarkdownFenceTracker`）与下面所有 `captureNonCallFence` 分支都留着，
       * 等有足够真机样本再定阈值；`tests/check-call-prefix.mjs` 有一条用例把这个现状钉住。
       */
      const inNonCallFence = (_at: number): boolean => false
      // 保留变量名，避免 tsc 报未使用（判定函数改用上面那行）
      void pendingStart
      if (useBare) {
        /**
         * 预填 `DO:` 之后的续写形态：`{` 前只有换行+缩进，直接当调用捕获。
         * 走的是同一条 JSON 解析路径；`captureDo = true` 让它后面的那个换行也被吃掉
         * （与 `DO:` 分支同口径，否则正文里留空行）。
         */
        const keepNewline = bareMarker && bareMarker[1] ? bareMarker[1].length : 0
        out.text += this.pending.slice(0, index + keepNewline)
        this.sawDo = true
        this.captureDo = true
        this.captureLabel = ''
        this.captureNonCallFence = inNonCallFence(index + keepNewline)
        this.capture = { mode: 'json', buffer: this.pending.slice(index + keepNewline) }
        this.pending = ''
        this.pendingDropped = 0
        continue
      }
      if (useDo) {
        /**
         * `DO:{…}`：把 `DO:` 前缀连同行首缩进一起**从正文里摘掉**，buffer 从 `{` 开始
         * ⇒ 后面走的还是同一条 JSON 配平 + 解析路径（不用第二套解析器）。
         * 行首那个换行保留（它是正常正文的一部分）。
         */
        const keepNewline = doMarker && doMarker[1] ? doMarker[1].length : 0
        const matchLen = doMarker ? doMarker[0].length : 0
        out.text += this.pending.slice(0, index + keepNewline)
        this.sawDo = true
        this.captureDo = true
        // 摘掉的那截先留底：万一解析不出调用，要原样吐回去（见 captureLabel）
        this.captureLabel = this.pending.slice(index + keepNewline, index + matchLen)
        this.captureNonCallFence = inNonCallFence(index + keepNewline)
        this.capture = { mode: 'json', buffer: this.pending.slice(index + matchLen) }
        this.pending = ''
        this.pendingDropped = 0
        continue
      }
      if (index !== -1) {
        // 🔴 0.6.38：head 里的围栏（` ```dsh-tool `）也必须剥掉 —— 它是**调用块的配套标签**，
        // 不是正文。旧判据 FENCE_TAIL_RE 要求前导换行 + 行尾位置，逐字符分块时
        // head 只有 "```dsh-tool\n"，剥不掉 ⇒ 一行围栏漏进正文（实测必现）。
        const rawHead = this.pending.slice(0, index)
        const head = stripCallFence(rawHead)
        if (head !== rawHead) this.sawCallFence = true
        out.text += head
        this.captureLabel = ''
        this.captureNonCallFence = inNonCallFence(index)
        this.capture = { mode: useXml ? 'xml' : 'json', buffer: this.pending.slice(index) }
        this.pending = ''
        this.pendingDropped = 0
        continue
      }

      // 未见完整标记：先把夹在正文里的孤立残片剥掉，再保留末尾可能的标记前缀
      const strippedPending = stripStrayToolMarkup(this.pending)
      this.pendingDropped += this.pending.length - strippedPending.length
      this.pending = strippedPending
      // 🔴 0.6.38：**开栏之后紧跟的 JSON 前缀**要扣住。
      // 逐字符分块时 `{"tool` 还没命中 MARKER_RE（要等冒号），而 pending 只有二十来字符
      // ⇒ 直接被下面的 HOLD_BACK 早退放行，把 ```dsh-tool 一起推进正文（实测必现）。
      //
      // ⚠️ **只认我们自己的 ```dsh-tool**，绝不动裸 ```：正文里正常的代码块
      // （`check-auto-continue` N03、`check-tools-section` 都守着）会被无条件剥除吃掉。
      // 判据 = 开栏**带我们指定的语言名**且其后不是完整围栏（即后面还接着内容）。
      const ownFence = CALL_FENCE_OPEN_RE.exec(this.pending)
      if (ownFence) {
        this.sawCallFence = true
        out.text += this.pending.slice(0, ownFence.index)
        this.pending = this.pending.slice(ownFence.index)
        return
      }
      /**
       * 🔴 2026-11-04：`DO:` 前缀可能只到一半（`…\nD` / `…\nDO` / `…\nDO:`）——
       * 这时三路标记都没命中，而 pending 往往很短（≤ HOLD_BACK）⇒ 必须在**早退之前**扣住，
       * 否则半截前缀当正文吐出去，后面补成 `DO:{` 就晚了（DSML 半截前缀踩过同款）。
       * 只在**行首**判：正文里随口的 "D" 不受影响。
       *
       * 🔴 2026-11-04 第二次：主协议改成 `LIDOW:` 后这个正则忘了跟上 —— 只认 `D/DO/DO:`。
       * 于是「长正文 + 分块边界正好落在 `LIDOW`」时，半截前缀被当正文推出去，后面补上的
       * `:{"name":…}` 再也拼不回标记 ⇒ **整条调用上屏、且不执行**（实测已复现）。
       * 现在按 `LIDOW` 的每个前缀 + 大写变体都扣留（`/i` 与 `DO_MARKER_RE` 同口径）。
       */
      const partialDo = /(?:^|\n)[ \t]*(?:L(?:I(?:D(?:O(?:W)?)?)?)?|D(?:O)?):?[ \t]*$/i.exec(this.pending)
      if (partialDo) {
        const holdFrom = partialDo.index + (partialDo[0].startsWith('\n') ? 1 : 0)
        out.text += this.pending.slice(0, holdFrom)
        this.pending = this.pending.slice(holdFrom)
        return
      }
      if (this.pending.length <= HOLD_BACK_CHARS) return
      // 🔴 2026-10-04：**裸 JSON** 的调用对象前缀可能比 HOLD_BACK 窗口（32 字符）还长 ——
      //    `{"tool_ancestors":["pwsh"],"tool_calls":` 有 39 字符，此时末尾窗口里已经找不到
      //    那个 `{`，`partialMarkerSuffixLength` 判不出该扣留 ⇒ 半截对象当正文吐出，
      //    随后即便 `"tool_calls":` 出现也拼不回完整标记（实测必现）。
      //    这里给 pending 里的对象开头补一个**锚点**：对象尚未闭合就整段扣留，
      //    与上面围栏分支同构；一旦闭合（或流结束）立即放行。
      //    ⚠️ 只认 `{` + 带引号的键，正文里 `{` 后接散文的情形不受影响。
      const openObject = JSON_OBJECT_OPEN_RE.exec(this.pending)
      if (openObject && extractBalancedJson(this.pending.slice(openObject.index)) === null) {
        out.text += this.pending.slice(0, openObject.index)
        this.pending = this.pending.slice(openObject.index)
        return
      }
      const hold = partialMarkerSuffixLength(this.pending)
      if (hold > 0) {
        out.text += this.pending.slice(0, this.pending.length - hold)
        this.pending = this.pending.slice(this.pending.length - hold)
        return
      }
      // 🔴 0.6.38：pending 尾部若是**我们自己留下的围栏残留**，剥掉。
      //
      // 🔴 2026-10-10 外部审查 P2：原来只判 `sawCallFence`（全程闩锁、从不复位）
      //   ⇒ 调用之后用户回答里的**任意尾随闭栏**都被剥掉。
      //   现在加一道**内容判据**：只有当 pending 里**没有更早的、未闭合的代码块开栏**时，
      //   这个尾部闭栏才可能是"调用块那一半"。
      //
      //   为什么必须看内容而不是只看闩锁：`CALL_FENCE_TAIL_RE`（`protocol.ts:967`）
      //   匹配的是**任意**尾部闭栏（含 ```` ```python ```` 这种带语言名的），
      //   而"闭栏一定是配对的另一半"这个论断**只对紧邻调用块的那一次成立**。
      //   实测症状：围栏调用 + 回答以代码块结尾 ⇒ `push(ANSWER)` 里pending 含
      //   "\n```python\nprint(1)\n```\n" ⇒ 尾部那个 ``` 被当成残留剥掉 ⇒
      //   回答只剩一个开栏（围栏计数 1，应为 2）。
      if (this.sawCallFence) {
        const beforeTail = this.pending.replace(CALL_FENCE_TAIL_RE, '')
        // beforeTail 里若还留着开栏（``` + 非 dsh-tool 名字），说明这个闭栏属于**用户自己的代码块**
        const hasUserCodeBlock = /```[ \t]*(?!dsh-tool\b)[a-zA-Z0-9_-]+[ \t]*\n/.test(beforeTail)
        if (!hasUserCodeBlock) {
          out.text += this.pending.replace(CALL_FENCE_TAIL_RE, '')
          this.pending = ''
          this.pendingDropped = 0
          // 一次性标志：剥掉一次就复位（之后的正常代码块闭栏不动）
          this.sawCallFence = false
          return
        }
        // 有用户代码块 ⇒ 这个闭栏不是残留，放它出去并复位闩锁
        this.sawCallFence = false
      }
      out.text += this.pending
      this.pending = ''
      this.pendingDropped = 0
      return
    }
  }
}

// ── 思考通道净化器 ────────────────────────────────────────

/**
 * 思考通道净化器（0.6.28）。
 *
 * ## 为什么需要它
 *
 * 正文通道有四道网（工具调用捕获、`stripStrayToolMarkup`、伪系统标记、
 * 免责声明、回声守卫），而思考通道此前是**原样直通**的 —— `adapter.ts` 里
 * `if (event.kind === 'thinking') { … ; continue }` 一句 `continue` 跳过了全部过滤。
 *
 * 后果是双份的，而且第二份更严重：
 *  1. 标记原样显示在**网页端的思考区**（用户 2026-10-02：「我从没见过 cuckoo 有 DSML」）；
 *  2. 它进了 **DSH 的历史** ⇒ 下一轮被我们当增量**重发** ⇒ 网页端看到的就是正文里的垃圾，
 *     并且这团垃圾会**一直留在转写里**，每轮重复（这才是真正让对话看起来不像人的地方）。
 *
 * ## 与 `ToolCallStreamFilter` 的关键差别
 *
 * 复用它的**捕获**逻辑（跨包、配平、宽容抢救都是久经考验的），但三处不同：
 *  - **不提取调用**：`out.calls` 直接丢掉。思考里出现调用标记时模型还在推理、
 *    并没有决定要调 —— 从思考里执行工具是语义错误。
 *  - **不报拒绝**：不设 `rejected`。思考里有杂音是常态，报拒绝会触发整步重试，
 *    把一次本来正常的续写打断（正文通道必须报，因为丢掉的是真调用）。
 *  - **剥离后照常透出**：只把标记本身抹掉，思考的其余部分一个字都不许少。
 *
 * ## 已知取舍：模型**复盘自己写坏的调用**时，那段 JSON 会被一起吞掉
 *
 * 现场（2026-10-03 审查）：真机 reasoning 里有 10 处含 `tool_calls` 字面，形如
 *     "The tool call got mangled again… Let me retry with a simpler structure:
 *      {"tool_calls":[{"name":"read","arguments":{...}}]}"
 * 那是模型在**纠错**，那段 JSON 会被这层吞掉 ⇒ 用户看不到它正在纠错。
 *
 * ⚠️ **试过修，三次都失败，主动放弃**（记录在此避免后人重走）：
 *   ① 判"标记前面只有空白（独立成段）" ⇒ 前面说过一句话的**真调用**被判成复盘，
 *      标记整块漏进正文 —— 那正是 0.6.28 建立这道网要防的，等于把它拆了；
 *   ② 判"紧邻 8 个字符" ⇒ `slice(-8)` 把紧邻的 `\n\n` 截掉，逐字符分块又漏；
 *   ③ 判"配平能否解析"（复盘片段带 `{...}` 占位 ⇒ 解析失败）⇒ 判据本身对，
 *      但**流未收全时配平必然失败**，于是逐字符分块把真调用整块放行（更糟）。
 *
 * **决定不修的理由**：这段 JSON 出现在**思考区**不影响功能（思考区显示 JSON 不算乱码），
 * 而上面三次尝试都在**真实调用路径**上引入了新风险 —— 净负收益。
 * 真要修需要的是"等整段收全再判定"的机制（而非流内判据），那是另一件事，不在本次范围。
 */
export class ReasoningSanitizer {
  private readonly filter = new ToolCallStreamFilter()
  private didStrip = false

  /** 喂一段思考增量，返回**可以上屏**的部分（可能为空串）。 */
  push(text: string): string {
    const out = this.filter.push(text)
    if (out.calls.length > 0) this.didStrip = true
    const body = stripStrayToolMarkup(out.text)
    if (body !== out.text) this.didStrip = true
    return body
  }

  /** 流结束：把扣住没吐的尾巴交出来。 */
  flush(): string {
    const out = this.filter.flush()
    if (out.calls.length > 0 || out.rejected) this.didStrip = true
    // 流结束才做"残段切到结尾"——逐块 push() 里做会砍掉正常内容（见 stripResidualDsml 注释）
    const body = stripResidualDsml(stripStrayToolMarkup(out.text))
    if (body !== out.text) this.didStrip = true
    return body
  }

  /** 是否剥掉过东西（供日志与用例判定，不影响输出）。 */
  get stripped(): boolean {
    return this.didStrip
  }
}

// ── 转写回声守卫 ──────────────────────────────────────────

/**
 * 剥离模型模仿的「系统标记」（`<ds_system>…</ds_system>` / `<system>…</system>`）。
 *
 * 实测（deepseek-web）：模型会在正文里吐出成串的伪系统标记，**模仿它见过的协议格式**。
 * 这与「转写回声」是同一类问题，但形态是 XML 标签而不是 `[Tool Result]` 行，
 * 所以单独一层处理。围栏代码块内不剥（正常回答可能讨论这些标记）。
 *
 * ## 标签清单（只列**有现场证据**的，不做通配）
 *
 * ⚠️ 刻意**不用** `<[a-z_]+>` 这种通配：用户的正常回答可能就是一段讨论这些标签的文档，
 * 通配会把它们一起吃掉。每加一个名字都要有现场 + 穷搜证据。
 *
 * | 标签 | 现场 |
 * | --- | --- |
 * | `ds_system` | 2026-09-11：一条正文里 13 个 `<ds_system>Tool result for call_1a2b3c</ds_system>`，调用 ID 还是字母递增编造的（1a2b3c→4d5e6f→7a8b9c…） |
 * | `system` | 同批现场 |
 * | `ide_result_status` | 2026-09-12（会话 `15ac4c56`）：正文里冒出 `<ide_result_status>Tool ran without output or errors</ide_result_status>`。⚠️ 该串在**DSH 的 `app.asar`（0 处）、全部已装插件（0 处）、`~/.dsh` 全树（0 处）**里都搜不到，且会话日志里**只出现在模型的输出字段**（212 条 `tool/result`、用户消息、系统消息里一处都没有）→ 判定是**模型自己编的**，不是 DSH 提供的 |
 *
 * @returns 剥离后的文本；`stripped` = 是否剥掉了至少一个标记（用于日志/告警）。
 */
const IMITATED_MARKER_TAGS = ['ds_system', 'system', 'ide_result_status'] as const

/**
 * 需要「正文够长」才剥的**跨行**标记。
 *
 * `tool_result`（2026-09-13 现场，会话 `15ac4c56` 记录 `[1480]`）：模型把 SSH 插件一次
 * 读取工具的结果**整段复述**进正文，形如
 *   `<tool_result>Path: …` + 换行 + `<path>…</path>` + 换行 + `<type>file</type>` + 换行 + `<content>` …
 * 它比 `ds_system` 那批更「可讨论」——用户正在开发**产出它的那个插件**，正常回答里
 * 可能出现简短示例。所以要求正文 ≥ 120 字才剥：真实回声是整份文件（实测那处上千字），
 * 随口举例不会有那么长。围栏代码块内同样不剥。
 */
const LONG_MARKER_TAGS: readonly { tag: string; minBody: number }[] = [{ tag: 'tool_result', minBody: 120 }]

const LONG_MARKER_ALT = LONG_MARKER_TAGS.map((entry) => entry.tag).join('|')
/** 跨行闭合形态（`[\s\S]` 而不是逐行匹配 —— 真实回声的正文是跨行的）。 */
const LONG_CLOSED_MARKER_RE = new RegExp(
  `<(${LONG_MARKER_ALT})\\b[^>]*>([\\s\\S]*?)<\\/\\1>`,
  'g',
)
/** 跨行未闭合形态（流被截断在标记中间）。 */
const LONG_OPEN_MARKER_RE = new RegExp(`<(${LONG_MARKER_ALT})\\b[^>]*>([\\s\\S]*)$`, 'g')

function minBodyFor(tag: string): number {
  return LONG_MARKER_TAGS.find((entry) => entry.tag === tag)?.minBody ?? 0
}

/**
 * 代码围栏区间（成对的 ``` 或 ~~~）。
 * 跨行替换没法像逐行处理那样顺手跟踪 inFence，所以先算出区间再判断命中点是否落在里面。
 */
function fencedRanges(text: string): Array<[number, number]> {
  const marks: number[] = []
  const re = /^[ \t]*(?:```|~~~)/gm
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) marks.push(match.index)
  const ranges: Array<[number, number]> = []
  for (let i = 0; i + 1 < marks.length; i += 2) ranges.push([marks[i], marks[i + 1]])
  return ranges
}

function insideFence(index: number, ranges: Array<[number, number]>): boolean {
  return ranges.some(([from, to]) => index >= from && index < to)
}

/** 任一伪标记的开头是否出现（快速退出用，省掉对每段正文跑逐行循环）。 */
function hasImitatedMarker(text: string): boolean {
  if (IMITATED_MARKER_TAGS.some((tag) => text.includes(`<${tag}`))) return true
  return LONG_MARKER_TAGS.some((entry) => text.includes(`<${entry.tag}`))
}

/**
 * 闭合形态 `<tag …>…</tag>`：用**反向引用**要求首尾同名，
 * 避免 `<a>…</b>` 这种错配被当成一对连内容一起吃掉。
 */
const CLOSED_MARKER_RE = new RegExp(
  `<(${IMITATED_MARKER_TAGS.join('|')})\\b[^>]*>[\\s\\S]*?</\\1>`,
  'g',
)
/** 未闭合形态：流在标记中间被截断 —— 半截标记同样是垃圾。 */
const OPEN_MARKER_RE = new RegExp(`<(${IMITATED_MARKER_TAGS.join('|')})\\b[^>]*>[\\s\\S]*$`, 'g')

export class SystemMarkerStreamFilter {
  private pending = ''
  private captured = ''
  private tag = ''
  private fence = ''
  private fenceSize = 0
  private readonly limit = 1024 * 1024
  push(text: string): { text: string; stripped: boolean } {
    this.pending += text
    return this.drain(false)
  }
  flush(): { text: string; stripped: boolean } { return this.drain(true) }
  private drain(final: boolean): { text: string; stripped: boolean } {
    let out = '', stripped = false
    const names = [...IMITATED_MARKER_TAGS, ...LONG_MARKER_TAGS.map(x => x.tag)]
    const opener = new RegExp('<(' + names.join('|') + ')\\b[^>]*>')
    while (this.pending.length) {
      const nl = this.pending.indexOf('\n')
      if (nl < 0 && !final) {
        // ⚠️ 逐行模式在没有换行时会一直缓冲到轮末。安全前缀：所有被识别的标记都以 `<`
        // 开头、围栏也必须在行首，所以「不在围栏内 + 不在捕获中 + 剩余部分既无 `<`
        // 也不是围栏候选开头」时直接吐出去，不可能漏掉标记、也不影响围栏状态判定。
        //
        // 效果边界（2026-09-13 实测，别高估它）：真正决定"上屏节奏"的是上游的
        // `TranscriptEchoGuard` —— 它同样逐行分类，无换行的回答会被它先扣到轮末，
        // 所以**整段没有换行**时这里再快也收不到东西（adapter 只会在轮末拿到一段）。
        // 这条优化保证的是：本层不再比上游更早地扣住文本（有换行的段落照旧逐行走，
        // 最后一个不完整行的前段也不必等到换行）。
        if (
          this.fence === '' &&
          !this.tag &&
          !this.pending.includes('<') &&
          !/^[ \t]{0,3}[`~]/.test(this.pending)
        ) {
          out += this.pending
          this.pending = ''
        }
        break
      }
      let line = nl < 0 ? this.pending : this.pending.slice(0, nl + 1)
      this.pending = nl < 0 ? '' : this.pending.slice(nl + 1)
      if (!this.tag) {
        const mark = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line)
        if (this.fence) {
          out += line
          if (mark && mark[1][0] === this.fence && mark[1].length >= this.fenceSize &&
              !line.slice(mark[0].length).trim()) this.fence = ''
          continue
        }
        if (mark) { this.fence = mark[1][0]; this.fenceSize = mark[1].length; out += line; continue }
      }
      while (line) {
        if (!this.tag) {
          const match = opener.exec(line)
          if (!match) { out += line; break }
          out += line.slice(0, match.index)
          this.tag = match[1]
          this.captured = match[0]
          line = line.slice(match.index + match[0].length)
        }
        const close = '</' + this.tag + '>'
        const at = line.indexOf(close)
        if (at < 0) { this.captured += line; line = ''; break }
        this.captured += line.slice(0, at + close.length)
        line = line.slice(at + close.length)
        const openEnd = this.captured.indexOf('>') + 1
        const bodySize = this.captured.length - openEnd - close.length
        const long = LONG_MARKER_TAGS.find(x => x.tag === this.tag)
        if (!long || bodySize >= long.minBody) stripped = true
        else out += this.captured
        this.captured = ''; this.tag = ''
      }
    }
    if (this.pending.length + this.captured.length > this.limit) {
      throw new Error('系统标记缓冲超过 1 MiB，拒绝静默截断正文')
    }
    if (final && this.tag) {
      const long = LONG_MARKER_TAGS.find(x => x.tag === this.tag)
      const bodySize = this.captured.length - this.captured.indexOf('>') - 1
      if (!long || bodySize >= long.minBody) stripped = true
      else out += this.captured
      this.captured = ''; this.tag = ''
    }
    return { text: out, stripped }
  }
}

export function stripSystemMarkers(text: string): { text: string; stripped: boolean } {
  if (!hasImitatedMarker(text)) return { text, stripped: false }

  // 第一遍：**跨行**长标记。逐行循环匹配不到跨行的闭合形式，所以先在全文上做一次
  //（围栏区间先算好，落在围栏里的命中跳过，与逐行那遍的保护策略一致）。
  const ranges = fencedRanges(text)
  let strippedLong = false
  let source = text
    .replace(LONG_CLOSED_MARKER_RE, (match, tag, body, offset) => {
      if (String(body).length < minBodyFor(String(tag))) return match
      if (insideFence(offset, ranges)) return match
      strippedLong = true
      return ''
    })
    .replace(LONG_OPEN_MARKER_RE, (match, tag, body, offset) => {
      if (String(body).length < minBodyFor(String(tag))) return match
      if (insideFence(offset, ranges)) return match
      strippedLong = true
      return ''
    })

  text = source
  let out = ''
  let inFence = false
  let stripped = strippedLong
  let i = 0
  while (i < text.length) {
    const lineEnd = text.indexOf('\n', i)
    const line = lineEnd === -1 ? text.slice(i) : text.slice(i, lineEnd + 1)
    const trimmed = line.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) inFence = !inFence
    if (!inFence) {
      out += line
        .replace(CLOSED_MARKER_RE, () => {
          stripped = true
          return ''
        })
        .replace(OPEN_MARKER_RE, () => {
          // 流在标记中间被截断：半截标记同样是垃圾
          stripped = true
          return ''
        })
    } else {
      out += line
    }
    i = lineEnd === -1 ? text.length : lineEnd + 1
  }
  return { text: out, stripped }
}

// ── 网页端免责声明剥离 ────────────────────────────────────

/**
 * DeepSeek 网页端在**每一轮回复末尾**自动追加的免责声明（不是模型回答的一部分）。
 *
 * 实测（2026-09-11，27 个 DSH 会话里命中 43 处，形态唯一）：
 *   `本回答由 AI 生成，内容仅供参考，请仔细甄别`
 * 它会以 SSE 增量形式到达，甚至被拆成「 AI」「 生成」「，」「内容」这样的小包。
 *
 * 为什么必须剥掉：
 *   - 它卡在两条回答中间（自动续写的缝就在它后面），用户会以为「模型怎么突然插了这句话」；
 *   - 结尾是「甄别」这种汉字 → `looksMidSentence` 恒为真 → **每一轮都被误判成「句中被截」**，
 *     于是无限触发自动续写（续写轮又追加一遍声明，再被判成截断……）。
 */
const WEB_DISCLAIMER = '本回答由 AI 生成，内容仅供参考，请仔细甄别'

/**
 * 一次性剥离网页端免责声明（非流式）。
 *
 * 轮末残余必须用它再过一遍：`BoilerplateFilter` 的流式扣留只管它**收到**的文本，
 * 而过滤器扣住的最后 ≤24 个字符还没经过它 —— 声明恰好 23 字，实测就整段从尾巴漏出去
 * （会话 `6c0dbc47` 里它是一个只有单个 delta 的独立 text 块，跟在工具调用后面）。
 */
export function stripWebDisclaimer(text: string): { text: string; stripped: boolean } {
  if (!text.includes(WEB_DISCLAIMER)) return { text, stripped: false }
  return { text: text.split(WEB_DISCLAIMER).join(''), stripped: true }
}

/**
 * 轮末收尾：把三层缓冲扣住的残余按**真实顺序**吐净，并补跑只作用于上屏前的两道清理。
 *
 * ⚠️ 为什么不能只把三层 flush 结果拼起来：
 *   - 吐净顺序必须是流水线**反序**（越深的层扣住的文本越早）—— 否则最后几段文字前后颠倒；
 *   - 浅层（过滤器）扣住的字符**从没经过**「剥声明」这一层，而声明就爱待在最后几个字符里；
 *   - 同理，伪系统标记也可能整段藏在尾巴里。
 * 轮末没有后续输入了，所以这里可以直接做一次性替换，不需要流式扣留。
 *
 * `cleanMarkers`（2026-09-13，审计 N03）：是否在**这里**用无状态的 `stripSystemMarkers`
 * 补剥伪系统标记。streamImpl 现在传 `false` —— 因为它已经用有状态的
 * `SystemMarkerStreamFilter` 处理残余了，两遍都跑只会重复劳动；
 * 默认 `true` 保留原语义，供单测与其它调用方使用。
 */
export function drainTextPipeline(
  filter: ToolCallStreamFilter,
  boilerplate: BoilerplateFilter,
  guard: TranscriptEchoGuard,
  cleanMarkers = true,
): {
  text: string
  echoed: boolean
  disclaimers: number
  calls: FilterOutput['calls']
  rejected: FilterOutput['rejected']
  /** 🔴 0.6.39：轮末这批调用是不是围栏包裹的（`undefined` = 没有调用）。 */
  fenced: FilterOutput['fenced']
} {
  const tailGuarded = guard.flush()
  const tailBoiled = boilerplate.flush()
  const tail = filter.flush()
  const raw = tailGuarded.text + tailBoiled.text + tail.text
  const dedisclaimered = stripWebDisclaimer(raw)
  const cleaned = cleanMarkers ? stripSystemMarkers(dedisclaimered.text) : {text: dedisclaimered.text, stripped:false}
  return {
    text: cleaned.text,
    echoed: tailGuarded.echoed,
    disclaimers: boilerplate.count + (dedisclaimered.stripped ? 1 : 0),
    calls: tail.calls,
    rejected: tail.rejected,
    fenced: tail.fenced,
  }
}

/**
 * 流式剥离网页端免责声明。
 *
 * 逐包调用：命中即整段丢弃。
 *
 * ⚠️ 扣留策略必须是「**恒定扣住最后 |声明|-1 个字符**」，不能只扣「声明的前缀」：
 * 声明会被 SSE 切成任意小包（实测有「 AI」「 生成」「，」「内容」这种），
 * 一旦切点落在声明中间，前半截已经不是「前缀」了 —— 只扣前缀就会把它放出去，
 * 后半截到齐时再也拼不回来（2026-09-11 实测漏过一次）。
 * 扣 22 个字符的代价是上屏延迟 22 字，肉眼不可见。
 */
export class BoilerplateFilter {
  private pending = ''
  private hits = 0
  private stripped = false
  private readonly holdChars = WEB_DISCLAIMER.length - 1

  push(text: string): { text: string; stripped: boolean } {
    this.pending += text
    let out = ''
    for (;;) {
      const at = this.pending.indexOf(WEB_DISCLAIMER)
      if (at !== -1) {
        out += this.pending.slice(0, at)
        this.pending = this.pending.slice(at + WEB_DISCLAIMER.length)
        this.hits += 1
        this.stripped = true
        continue
      }
      const hold = Math.min(this.pending.length, this.holdChars)
      out += this.pending.slice(0, this.pending.length - hold)
      this.pending = this.pending.slice(this.pending.length - hold)
      return { text: out, stripped: this.stripped }
    }
  }

  flush(): { text: string; stripped: boolean } {
    const rest = this.pending
    this.pending = ''
    return { text: rest, stripped: this.stripped }
  }

  /** 本次流剥掉了几处声明（用于留痕）。 */
  get count(): number {
    return this.hits
  }
}

/**
 * 转写格式标记 —— 也就是 `serializePrompt` 写进 prompt 的那套行首标记。
 *
 * 模型会**照着 prompt 里的转写格式模仿**，把工具结果 / 系统标记当回答吐出来。
 * 这与「工具调用标记泄漏」是**两个独立的泄漏源**：`ToolCallStreamFilter` 只防后者。
 *
 * 实测（2026-09-10，deepseek-web / deepseek-reasoner）可见正文里出现：
 *   `[Tool Result for call_xxx]` + 真实工具输出 + `[status: running]`
 * 以及成串的 `User: …` / `Assistant: …` 转写行。
 * 2026-09-11 补：还有一种更隐蔽的形态 —— 给回声行加 `Assistant: ` 前缀
 * （`Assistant: [Tool Result for call_xxx]`），必须按「行内含转写标记」判，见 ECHO_INLINE_SIGNATURES。
 */
const ECHO_SIGNATURES: readonly RegExp[] = [
  /^\[\s*Tool Result\b/i,
  /^\[\s*status\s*:\s*[a-z_]+\s*\]$/i,
  /^\[\s*(?:System|Assistant)\s*\]$/i,
]
/** 转写轮次行：单行可能只是正文，成串出现才是回声。 */
const ECHO_TURN_RE = /^(?:User|Assistant)\s*:/

/**
 * 转写特征出现在**行内任意位置**（不要求行首）。
 *
 * 实测（2026-09-11 17:07，install-plugin 工作区）：模型输出的回声长这样 ——
 *   `Assistant: [Tool Result for call_7b1a7d39a2e54bc0b8f1]`
 *   `direct ERR fetch failed`
 * 它给回声加了 `Assistant: ` 前缀，于是行首不再匹配 ECHO_SIGNATURES，
 * 被当成「正文里偶尔出现的 User: 字样」放行（还顺带把后面那行也带了出来）。
 * 所以只要一行里**含有**这些标记，就当回声处理。
 */
/**
 * 行内转写特征 —— **拆成强弱两档**，因为两者的可信度完全不同。
 *
 * 弱档：模型在**正常回答里引用一次**工具结果当证据是很常见的写法。
 *   实测（2026-09-16 17:35，1ceshi 工作区会话 e17f4ccf）：它正是在正文里引 `[Tool Result …]`
 *   来证明 `subagent_fork` 的继承范围与文档不符 —— 旧判据"行内命中即从该行起砍到结尾"把
 *   整段回答（问题项 4、5 + 结论）一起吞了，用户只看到"话说到一半就停了"。
 *   ⇒ 单独出现**不足以判定**是回声：只扣住，等后文再看（见 TranscriptEchoGuard.heldKind）。
 *
 * 强档：`truncated]` / `Assistant truncated` / `[N chars omitted]` 是 **prompt 自己的截断占位符**，
 *   正常回答几乎不会引用它们 ⇒ 仍按回声立即处理
 *   （实测 2026-09-11 17:2x：会话超长后模型原样复读这些占位符）。
 */
const ECHO_INLINE_WEAK_SIGNATURES: readonly RegExp[] = [
  /\[\s*Tool Result\b/i,
  /\[\s*status\s*:/i,
  /\[\s*(?:System|Assistant)\s*\]/i,
]

const ECHO_INLINE_STRONG_SIGNATURES: readonly RegExp[] = [
  /\[\s*truncated\s*\]/i,
  /assistant\s+truncated/i,
  /\[\s*\d+\s*chars?\s+omitted\s*\]/i,
]

/** 任一档（用于「该行是否含行内标记」的组合判断，如轮次前缀 + 行内标记）。 */
const ECHO_INLINE_SIGNATURES: readonly RegExp[] = [
  ...ECHO_INLINE_WEAK_SIGNATURES,
  ...ECHO_INLINE_STRONG_SIGNATURES,
]

/**
 * 行内弱特征行被扣住后，还要看到几行**普通内容**才敢判它是正文。
 *
 * 取 2：真回声紧跟着的还是转写内容（行首标记 / 轮次行 / 又一处引用），两行都干净就基本不是回放。
 */
const WEAK_HOLD_LINES = 2

/** 扣住的行最多再缓冲几行就强制放行（防止"只有空行"时无限期扣住）。 */
const MAX_HELD_TAIL = 6

/** 光秃秃的 `Assistant:` / `User:`（冒号后没有内容）—— 模型正在起一行假转写。 */
const ECHO_BARE_TURN_RE = /^(?:User|Assistant)\s*:\s*$/

/** 回声标记的**半截前缀**（流在行中间被截断时出现）——同样是垃圾，不能上屏。 */
const ECHO_PREFIXES = ['[tool result', '[status:', '[system]', '[assistant]']

/** 该行是否是某个回声标记的开头片段。 */
function looksLikeEchoPrefix(line: string): boolean {
  const t = line.trim().toLowerCase()
  return t.length > 0 && ECHO_PREFIXES.some((p) => p.startsWith(t))
}

/**
 * 逐行守卫：命中回声特征后，**从该行起全部丢弃**。
 *
 * 为什么这样设计：
 *  - 回声几乎总出现在末尾（模型在「续写转写」），前面才是真回答 → 截断比整段丢弃更保内容；
 *  - 围栏代码块内不判定 —— 正常回答里也可能引用这些标记（比如讨论本插件时）；
 *  - 逐行缓冲、保留末尾未完成的半行 → 流式下也不会先把垃圾推给用户再吞回去。
 */
export class TranscriptEchoGuard {
  private pending = ''
  private inFence = false
  /**
   * 已扣住、尚未判定的一行（等后文决定它是回声还是正文）。
   * 两种来源：转写轮次行（`User:` / `Assistant:` 后有内容）、行内弱特征行（正文里引用了一次 `[Tool Result …]`）。
   */
  private heldLine: string | null = null
  private heldKind: 'turn' | 'weak' | null = null
  /** 弱特征行之后已看到的**非空白**普通行数（够 `WEAK_HOLD_LINES` 行仍无回声 → 判为正文、放行）。 */
  private heldSeen = 0
  /**
   * 扣住期间**后续行也要缓冲**，否则它们会抢在被扣的那行之前上屏（顺序错乱）。
   * 放行时按原顺序一次性吐出；判回声时整段丢弃。
   */
  private heldTail: string[] = []
  private fired = false

  /**
   * @returns `text` = 可以安全上屏的部分；`echoed` = 本轮是否出现过回声（那部分已被丢弃）。
   */
  push(text: string): { text: string; echoed: boolean } {
    if (this.fired) return { text: '', echoed: true }
    this.pending += text
    let out = ''
    for (;;) {
      const nl = this.pending.indexOf('\n')
      if (nl === -1) break
      const line = this.pending.slice(0, nl + 1)
      this.pending = this.pending.slice(nl + 1)
      const verdict = this.classify(line)
      if (verdict === 'echo') {
        this.fired = true
        this.pending = ''
        this.heldLine = null
        this.heldKind = null
        this.heldTail = []
        return { text: out, echoed: true }
      }
      if (verdict === 'turn' || verdict === 'weak') {
        // 单行可能只是正常正文（正文里写 `User: admin`、或引用一次 `[Tool Result …]` 当证据），
        // **先扣住**，等后文判定 —— 否则第一行会先泄漏上屏。
        // 已经持有一行时说明两者**相邻出现** ⇒ 判回声（"连续两行才算回放"的判据）。
        if (this.heldLine !== null) {
          this.fired = true
          this.pending = ''
          this.heldLine = null
          this.heldKind = null
          this.heldTail = []
          return { text: out, echoed: true }
        }
        this.heldLine = line
        this.heldKind = verdict
        this.heldSeen = 0
        continue
      }
      // 普通行/围栏行：
      //  - 扣住的是转写轮次行 ⇒ 只要这一行**非空白**，就说明那只是正文里的 `User:` 字样 → 放行
      //  - 扣住的是行内弱特征行 ⇒ 再看 `WEAK_HOLD_LINES` 行普通内容才敢放行
      //    （引用一次工具结果是极常见的写法；而真回声紧跟着的还是转写内容 —— 多等两行能把两者分开）
      if (this.heldLine !== null) {
        // ⚠️ 扣住期间后续行**也必须缓冲**：否则它们会先上屏、被扣的那行后上屏，正文顺序就乱了。
        this.heldTail.push(line)
        const blank = line.trim() === ''
        const release =
          (this.heldKind === 'turn' ? !blank : !blank && ++this.heldSeen >= WEAK_HOLD_LINES) ||
          // 兜底：一直只有空行时别无限扣（最多扣 `MAX_HELD_TAIL` 行就开始放行）
          this.heldTail.length >= MAX_HELD_TAIL
        if (release) {
          out += this.heldLine
          for (const held of this.heldTail) out += held
          this.heldLine = null
          this.heldKind = null
          this.heldTail = []
        }
        continue
      }
      out += line
    }
    return { text: out, echoed: false }
  }

  flush(): { text: string; echoed: boolean } {
    if (this.fired) return { text: '', echoed: true }
    let out = ''
    // 只有孤零零一行待判定行 → 判定为正文，放行（连同扣住期间缓冲的后续行）
    if (this.heldLine !== null) {
      out += this.heldLine
      for (const held of this.heldTail) out += held
      this.heldLine = null
      this.heldKind = null
      this.heldTail = []
    }
    const rest = this.pending
    this.pending = ''
    // 流在行中间断掉：完整的回声判不出来，但半截标记前缀同样是垃圾，一律丢弃
    if (rest && (this.classify(rest) === 'echo' || looksLikeEchoPrefix(rest))) {
      this.fired = true
      return { text: out, echoed: true }
    }
    return { text: out + rest, echoed: false }
  }

  private classify(line: string): 'echo' | 'turn' | 'weak' | 'fence' | 'plain' {
    const t = line.trim()
    if (t.startsWith('```') || t.startsWith('~~~')) {
      this.inFence = !this.inFence
      return 'fence'
    }
    if (this.inFence) return 'plain'
    for (const re of ECHO_SIGNATURES) if (re.test(t)) return 'echo'
    // 截断占位符被拦腰切开后剩下的残片（如单独一行 `truncated]`）
    if (/^\]?\s*truncated\s*\]?\s*$/i.test(t)) return 'echo'
    // 强档行内特征（prompt 的截断占位符）：正常回答几乎不会引用 ⇒ 照旧立即判回声
    for (const re of ECHO_INLINE_STRONG_SIGNATURES) if (re.test(t)) return 'echo'
    // 冒号后没内容的 `Assistant:` —— 真回答里几乎不会出现，放过它就等着看回放
    if (ECHO_BARE_TURN_RE.test(t)) return 'echo'
    if (ECHO_TURN_RE.test(t)) {
      // 转写轮次前缀 **+** 行内标记 = 两个证据叠加
      // （2026-09-11 现场形态：`Assistant: [Tool Result for call_…]`）⇒ 判回声
      for (const re of ECHO_INLINE_WEAK_SIGNATURES) if (re.test(t)) return 'echo'
      return 'turn'
    }
    // 只有行内弱特征 ⇒ 可能只是正文里引用了一次工具结果，交给 push 扣住、等后文再判
    for (const re of ECHO_INLINE_WEAK_SIGNATURES) if (re.test(t)) return 'weak'
    return 'plain'
  }
}

/**
 * 自动续写的用户指令（流被截后，适配器自动发起新请求让模型接着写——
 * 等价于用户手动说「继续」，但无需用户参与、且文本无缝拼接进同一条回答）。
 */
export const CONTINUE_INSTRUCTION =
  '继续：请从你上一条回复的结尾处无缝接着往下写——不要重复任何已输出的内容，' +
  '不要加「好的」「以下是」之类的开场白，不要重新组织语言；' +
  '如果上一条回复停在句子中间，就从那个断点直接把句子写完并继续。'

/**
 * 「把工具程序写成了正文」时的纠正指令（比自动续写更强的措辞 —— 续写是"接着写"，
 * 这个是"你刚才那一轮等于什么都没做，请重新发一次"）。
 *
 * 为什么需要（2026-09-17 11:00 现场，见 protocol.ts 里 looksLikeUnexecutedToolProgram 的说明）：
 * 染神 preset 注入了 PTC 说明（"所有动作必须通过 run_code 写 TypeScript 程序"），
 * 模型于是把 run_code 的 code 直接贴进正文；这一轮零工具调用 ⇒ agent loop 判定回合结束
 * ⇒ 界面上看起来"它停下来了"。加这一轮纠正后，模型有机会把同一段程序改发成工具调用。
 *
 * 措辞要点：① 点破"写出来 ≠ 执行了"；② 给出唯一被接受的形态；③ 明确对抗 PTC 措辞 ——
 * 否则模型会继续把系统提示里那句"写出 TypeScript 程序"当成"写进正文"的许可。
 */
export const TOOL_CALL_RETRY_INSTRUCTION =
  '你刚才把要执行的程序写进了正文文本。写在正文里的代码不会被执行 —— 这一轮因此没有发生任何工具调用。\n' +
  '请把同一段程序作为工具调用重新发出：只输出一个 JSON 对象，前后不要有任何其它文字：\n' +
  '{"tool_calls":[{"name":"<工具名>","arguments":{...}}]}\n' +
  '即使系统提示要求你写 TypeScript 程序来完成动作，那个程序也必须放进工具调用的 arguments 里，' +
  '不能直接写在正文中 —— 只有作为工具调用发出，它才会真的被执行。'
