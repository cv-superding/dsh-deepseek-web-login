<div align="center">

<img src="docs/assets/banner-dsh-deepseek-web-login.jpg" alt="dsh-deepseek-web-login — 用 chat.deepseek.com 网页版登录态驱动 DSH agent" width="900">

[**中文**](README.md) · [English](README.en.md)

<!-- badges -->
[![License](https://img.shields.io/badge/license-Apache--2.0-263146?style=flat-square&labelColor=0b1220)](LICENSE)
[![DSH Plugin](https://img.shields.io/badge/DSH-plugin-4f46e5?style=flat-square&labelColor=0b1220)](https://github.com/deepseek-ai/deepseek-harness)
[![Provider](https://img.shields.io/badge/provider-deepseek--web-06b6d4?style=flat-square&labelColor=0b1220)](#模型档位)
[![Tests](https://img.shields.io/badge/tests-80%20test%20files-10b981?style=flat-square&labelColor=0b1220)](#测试与验证)
[![CI](https://github.com/cv-superding/dsh-deepseek-web-login/actions/workflows/ci.yml/badge.svg)](https://github.com/cv-superding/dsh-deepseek-web-login/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/cv-superding/dsh-deepseek-web-login?style=flat-square&labelColor=0b1220&color=f59e0b)](https://github.com/cv-superding/dsh-deepseek-web-login/releases)
[![Status](https://img.shields.io/badge/status-unofficial%20%C2%B7%20use%20at%20your%20own%20risk-ef4444?style=flat-square&labelColor=0b1220)](#免责声明)
[![PRs](https://img.shields.io/badge/PRs-welcome-brightgreen?style=flat-square&labelColor=0b1220)](#贡献)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-339933?style=flat-square&labelColor=0b1220&logo=node.js&logoColor=white)](#开发)

**把 chat.deepseek.com 网页版接进 DSH：用浏览器登录态（不是 API Key）驱动 agent 的工具调用、思考流与图片理解。**

</div>

---

## 这是什么

DSH（DeepSeek Harness）通过 `ctx.llm` 的 **provider 适配器**接入模型。本项目实现了 `deepseek-web`
这个 provider —— 它不调用官方 API，而是复用你**已登录的网页版**：PoW 挑战、会话、SSE 流式、
文件上传，全部走网页端私有接口。

于是：**在模型选择器里选 `DeepSeek 网页 · 快速模式`，就能用网页版免费额度跑 DSH 的 agent**。

```text
DSH agent loop ──▶ ctx.llm ──▶ [deepseek-web 适配器] ──▶ chat.deepseek.com
                                     │  ├─ PoW（SHA3 WASM，**在浏览器页面里**求解）
                                     │  ├─ chat_session（**按 DSH 会话复用，跨重启续上**）
                                     │  ├─ chat/completion（SSE patch 流，链式只发增量）
                                     │  └─ file/upload_file（图片输入）
                                     └─ 提示词工具协议 ⇄ tool-call 块
```

> **⚠️ 0.7.0 起：必须能启动 Edge / Chrome。**
> 浏览器登录需要系统浏览器及其独立 profile；找不到可用浏览器时会明确失败。
> 此兼容路径不代表请求更像普通用户，也不保证免于服务端限制。

<img src="docs/assets/architecture.svg" alt="架构与数据流" width="1000">

## 它是怎么工作的（以及为什么不是「反代」）

被问得最多的两个问题：**你们是操作 DOM，还是截获页面的请求？是不是个反代？**
答案都是**不是** —— 它自己构造请求、直接发给网页端私有接口。准确的说法是
「**网页端私有接口的非官方客户端**」。逐步拆开：

| 阶段 | 做什么 | 用什么 |
| --- | --- | --- |
| **① 登录捕获**（只做一次） | 在**独立 profile** 的系统浏览器中登录，读取网页登录态所需的授权信息与 cookie；凭证保存在本机 | CDP 或 Electron 登录窗口 API（取决于 DSH 宿主环境） |
| **② 请求构造**（每次调用） | 按网页私有接口协议组装请求并处理 PoW / SSE | 插件自己的请求代码 |
| **③ 发送** | 默认使用系统浏览器网络能力；也可切换到 Node fetch。传输差异不代表更安全或不会被限制 | 见下方「传输层」 |
| **④ 解析与对接** | 自己解 `response/fragments` 的 SSE 帧、分思考与正文通道；工具调用走**提示词协议**（网页端没有原生 function calling；主形态是行首 `DO:{...}`） | 自研解析器 |

**只有第 ① 步会读取登录窗口发出的必要授权信息**，并保存到本机账号库。它不操作你日常浏览器的流量，
也不充当请求转发层。登录窗口关闭后插件仍会直接调用网页端私有接口；这仍有前文说明的服务条款与账号风险。

### 为什么不是「反代」

反代（反向代理）的关键是**中间人**：客户端以为自己在跟原服务器说话，实际请求被转发了一层。
这里没有中间人 —— **插件自己就是那个客户端**，以网页端的身份直连 DeepSeek。
中间没有转发层，也不需要额外跑一个本地服务。

### 和另外两条常见路线的区别

| | DOM 自动化（如 cuckoo-code） | 请求 hook（浏览器扩展，如 deepseek-pp） | 本插件 |
| --- | --- | --- | --- |
| **请求由谁发出** | **页面** | **页面** | **插件自己** |
| 登录态来源 | 人在窗口里手动登 | 你日常浏览器里的登录态 | 开窗捕获一次、存在本机 |
| 网页改版会怎样 | 选择器一改就坏 | 只依赖接口路径 | 只依赖接口，完全不碰 DOM |
| 浏览器要一直开着吗 | 是 | 是 | **否** |

前两条路线的共同点是「**请求是浏览器发的**」，只有本插件是发送方。代价是接口变了要跟着改；
换来的是不依赖 DOM、可以后台无人值守地跑。

## 使用边界与账号风险

本插件通过 chat.deepseek.com 的**未公开网页接口**工作，不是 DeepSeek 官方 API；接口行为、服务条款和账号处置规则都可能变化。限流、临时停用或封禁均可能发生，**浏览器登录、请求间隔、会话复用或传输方式都不能保证规避处置**。不要用多账号轮换、并发窗口或伪装客户端来绕过服务限制；账号被限流时应停止重试并遵循服务方提示。

如果账号安全与稳定性优先，请使用 DSH 支持的官方 API provider 或本地模型。DSH 上游已有官方 DeepSeek provider，但截至目前仍处于 `0.3.0-rc.4` 预发布阶段，并要求 Node `^24.22.3 || >=26.13.1`；请先核对自己安装的 DSH 版本、Node 要求和上游文档，不要把它当作旧版 DSH 的即插即用替换。

本项目保留网页登录 provider 仅为兼容现有用户；离线测试不能验证服务端接受状态，也不能证明账号不会被限制。报告问题时请提供插件/DSH 版本、时间和已脱敏的错误码；**不要发送 token、cookie、密码或完整请求头**。

## 界面预览

设置页按用途分成 **7 个标签**（一次只显示一页）—— **账号**（登录状态 / 当前账号 / **账号库** / 手动 Token）·
**模型**（可用模型 / 连通性测试）· **Token 统计**（用量与台账扫读）·
**请求控制**（请求节流 / 会话清理及其三个区间 / **调用台账**）·
**传输层**（连通性诊断）· **上下文**（每轮全量 / 链式投喂）· **关于**（版本与更新 / 数据位置 / 风险说明）。
操作反馈条常驻在标签栏之上，切到哪一页都看得见。

设置页（**真实截图**，拍于拆页之前）：当前账号 / 登录状态（适配器注册、凭证来源、PoW WASM、服务端校验）/ 三种登录方式（Microsoft Edge · 我的默认浏览器 · 从已登录窗口恢复）/ 手动粘贴 token。

<img src="docs/assets/screenshot-settings.png" alt="DSH 设置面板 · DeepSeek 网页登录（真实截图）" width="820">

DSH「使用统计」里看到的调用量 —— 免费网页通道，当日 1042.8 万 tokens / 164 次调用：

<img src="docs/assets/screenshot-usage-stats.png" alt="DSH 使用统计 · deepseek-web 免费通道调用量" width="820">

设置页**示意图**（标注各区块用途）：登录状态 / **当前账号（退出当前账号 · 退出并登录其它账号）** / 浏览器窗口登录 / 从已登录窗口恢复 / 手动 token / 连通性测试 / 模型列表。

<img src="docs/assets/panel-preview.svg" alt="DSH 设置面板 · DeepSeek 网页登录" width="820">

## 核心能力

| 能力 | 说明 |
|---|---|
| 🔐 **非官方网页登录 provider** | 在隔离的本机浏览器 profile 登录并捕获网页会话所需凭证；不使用官方 API key，也不代表官方支持 |
| 🧩 **网页协议兼容** | 按当前网页接口处理请求、挑战与响应；服务端改动可能随时导致功能失效 |
| 🌊 **流式** | 同时兼容 `response/fragments`（THINK/RESPONSE 片段）与直连 `thinking_content`/`content` 两套 SSE 格式，含 `{o:"APPEND"}` 与裸 `{v}` 续段；按逻辑流去重，快照重放不重复吐字 |
| 🛠 **工具调用** | 网页端没有原生 function calling → 提示词 JSON 协议 + 流式过滤器（跨包标记、围栏、多调用、假阳性回退）→ 合成 `tool-call` 块并给出 `finish: tool-calls`；工具定义按 5.6 万字符预算整段下发，超预算时**列出被省略的工具名**并要求模型别猜参数 |
| 🛡 **格式漂移双保险** | ① 指令层显式禁止 XML/DSML 标记并说明后果（实测模型会主动拒绝该格式）；② 解析层同时容忍 JSON 与 XML/DSML 两族（`\|DSML\|` 前缀、`dsml-` 连字符、裸 `<invoke>`、CDATA） |
| 🩹 **非法 JSON 宽容修复** | 模型常把 Windows 路径写成单反斜杠：`\A` 是非法转义，而 `\r` **合法**却会把 `\resources` 静默变成回车。多候选修复链逐字还原路径，解析不出才降级为正文（**绝不静默丢内容**） |
| 🖼 **图片输入** | 走网页端文件上传通道（`/api/v0/file/upload_file` → `ref_file_ids`），同一张图在多处出现时自动去重（服务端拒绝重复 id）。实测：上传自造的「左红右蓝」PNG，模型答出「左=红色，右=蓝色」 |
| 🧹 **会话清理** | 按设置排队清理插件创建的临时网页会话；这是资源管理，不保证服务端不做限制或保留记录 |
| 🎛 **设置面板** | 状态展示、**退出当前账号 / 退出并登录其它账号**（连带清除浏览器分区登录态）、浏览器登录、从已登录窗口恢复、手动粘贴 token、连通性测试（host HTTP API：`/deepseek-web-login/api/*`） |
| 💓 **传输层保活心跳** | 盯"那个页面还活着吗、还登着吗"，坏了就修（只做本地探测，**不给站点发定时 ping**）；传输层浏览器 **10 分钟没人用自动退场**（`transport.json` 可调） |

<img src="docs/assets/tool-bridge.svg" alt="工具调用协议桥" width="1000">

<details>
<summary><b>登录与凭证捕获流程（点击展开）</b></summary>

<img src="docs/assets/login-flow.svg" alt="登录与凭证捕获流程" width="1000">

</details>

## 快速开始

### 1. 安装

```bash
# 方式 A：从 Release 的 tgz 装配（推荐，免构建；版本号以最新 Release 为准）
dsh plugin --profile desktop add ./dsh-deepseek-web-login-2.4.1.tgz

# 方式 B：git 装配（本机需可访问 github.com）
dsh plugin --profile desktop add github:cv-superding/dsh-deepseek-web-login

# 方式 C：从 npm 装（免 git、免构建，国内镜像也会同步）
#   先确认已发布：npm view dsh-deepseek-web-login version   ← 查不到就先用方式 A/B
dsh plugin --profile desktop add dsh-deepseek-web-login
```

> ⚠️ **在插件市场里点「更新」失败时**（报 `update failed and restoration of the previous build could
> not be verified`，括号里写着"当前宿主无法安装更新前的精确 GitHub 提交"）—— 那句括号只是
> **"失败后无法自动回滚"** 的说明，不是失败原因。若当前安装来源是 Git，市场会从 GitHub 拉取更新；
> 失败时宿主也可能无法恢复原提交。可改用下面任一种方式固定或重新安装：

```bash
# 1) 固定到当前版本（示例；升级时换成 Releases 页显示的最新 tag）
dsh plugin --profile desktop add github:cv-superding/dsh-deepseek-web-login#v2.4.1

# 2) 用 Release 的 tgz（完全不走 git；先从 Releases 页下载对应版本）
dsh plugin --profile desktop add ./dsh-deepseek-web-login-2.4.1.tgz

# 3) 从 npm 装（免 git、免构建；先 `npm view dsh-deepseek-web-login version` 确认已发布）
dsh plugin --profile desktop add dsh-deepseek-web-login
```

> npm 安装是否可用，以 `npm view dsh-deepseek-web-login version` 能否查到版本为准；查不到时用方式 A 或 B。
> 插件市场的安装信息可能有缓存延迟，着急使用时可直接按 Releases 页下载的版本安装。

### 2. 登录一次

> `--profile desktop` 是 DSH Desktop（Electron 应用）使用的 profile；若你跑的是 web profile，换成 `--profile web`。
> 重启 DSH 后生效（本插件是 bundle 装配，重启即自动加载）。

**设置 → DeepSeek 网页登录 → 浏览器窗口登录**，在弹出的窗口里正常登录（手机号 / 邮箱 / 验证码均可）。
登录窗口报的是**干净 Chrome UA**（不含 Electron 字样，UA-CH 品牌也清过）—— 否则网页端会判定
「使用环境异常」直接拒绝服务；若仍被拦，用同一行的 **用我的默认浏览器登录**，按提示用 F12 取 token 粘贴。
捕获成功后窗口自动关闭，面板显示**已登录**。

> 💡 **这个按钮每次都会先清掉上次的登录状态** —— 登录用的是独立 profile
> （`~/.dsh/web-login/browser-profile`，**不碰你日常 Edge 的 cookie 与历史**），
> 所以窗口一打开就是干净的登录页，不会带着上一个账号。
> 想省一次输入（凭证明明还有效、只是要重新捕获）就用账号行上的「**重登**」——
> 那条路**默认不清**，浏览器里若还留着登录态会立刻复用、一个密码都不用敲。
> ⚠️ 但**如果这条账号已经被标记失效**（红标「需要重新登录」），它就会先清掉再让你重新登录 ——
> 因为此时浏览器里那份登录态**也已经不可用**，复用只会把同一个坏凭证再抓一遍（会陷入点多少遍都失败的死循环）。

- 网页登录态的 token / cookie 只保存在本机账号库：`~/.dsh/web-login/accounts/acc_*.json`；`accounts.json` 保存账号索引，均**不在仓库里**。旧版单账号文件 `deepseek-auth.json` 仅用于迁移，不是当前主存储；「退出当前账号」会删除对应账号凭证并清理浏览器分区。
- 可选的「记住密码」会把邮箱和密码以**明文**另存到 `~/.dsh/web-login/credentials.json`（POSIX 权限 0600），不包含在账号备份中。当前版本暂时没有面板清除按钮；如需清除，请先退出 DSH，再从本机删除这一个文件。
- 凭证丢了或校验不通过：点 **从已登录窗口恢复**（复用上次登录的持久化分区，无需重新登录）
- 非 Electron 环境（纯 web profile）：用面板里的**手动粘贴 Token**通道

### 3. 选模型开跑

模型选择器 → provider **`DeepSeek 网页版（免费）`** → `DeepSeek 网页 · 快速模式`，
然后照常用 agent（工具调用、思考流、贴图都可用）。

> ⚠️ **同一个账号不要并发开多个聊天窗口**：已有用户报告并发可能导致临时限制。需要额外窗口时，请改用 DSH 中其他受支持的 provider；不要通过切换账号来绕过限制。详见[已知限制](#已知限制)。

## 模型档位

权威依据：`GET /api/v0/client/settings?scope=model` 的 `model_configs`（按账号返回，实测 configVersion 81）

| model_type | 名称 | enabled | switchable |
|---|---|---|---|
| `default` | 快速模式 | ✅ | ✅ |
| `expert` | 专家模式 | ❌ 已停用 | ❌ |
| `vision` | 识图模式 | ❌ 已停用 | ❌ |

即**专家 / 识图已被服务端停用并合并进「快速模式」**。因此本插件只暴露两条 —— 它们
**不是两个模型**，而是同一个「快速模式」的 `thinking_enabled` 开关两档预设：

| 模型 id | thinking | 适合 |
|---|---|---|
| `deepseek-chat` | 关 | 工具调用、改写、检索：直接作答，最快、最省额度 |
| `deepseek-reasoner` | 开 | 数学、多步调试、规划：先推理再作答（推理流作为思考块回传） |

同一档位内也可用**推理强度**（Off/High）切换；历史里的 `deepseek-pro` / `deepseek-expert` / `deepseek-vision`
会按别名回退到快速模式，不报错。

**容量**（2026-09-11 逐字段核对 `GET /api/v0/client/settings?scope=model`，configVersion 81）：

- 单请求输入**硬上限**：`input_character_limit = 2621440` 字符（≈2.5 MiB 字符）
- 附件（file_feature）token 预算：`token_limit = 890880`（开不开思考都一样）
  —— ⚠️ 这个数字**不是上下文窗口**。曾经把它当上下文窗口写进代码与文档（还写成「1M 扣输出预留」），
  而 890880 = 870×1024，面板一按 ÷1024 显示就成了「870K」，看起来像「说好的 1M 缩水成 870K」。
- 上下文窗口：服务端没有这个字段，按 DeepSeek 标称的 **1M** 取 `1048576`（服务端自己的数字都是 1024 的整数倍）

本插件 contextWindow 声明 1048576，
prompt 字符上限默认 400,000（可配），用于限制单次请求体量，见「配置」一节的说明。

## 配置

插件 entry config（`cordis.patch.yml` / profile bundles 装配时的 `config`）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `maxPromptChars` | `400000` | 送出 prompt 的字符上限（超出走中段截断：保系统提示+工具协议与最近回合）。较大值会增加单次请求体量；可调区间 `[120000, 1500000]`，默认值保留资源余量 |
| `maxRefImages` | `24` | 一次请求最多带多少张历史图片（`ref_file_ids` 的长度）。网页端对这一批有上限（实测 40~52），超了整轮都会被拒、且**该会话此后每轮都失败**，所以按时间只带最近的 N 张；被略过的图在 prompt 里标成 `[earlier image omitted]`。`0` = 不限制（**不推荐**）。⚠️ 这里说的「张」其实是**图片内容条目**：模型每 `read_image` 读一次、或同一张图被重新渲染/裁剪出新内容，都会多算一条 —— 所以它往往远多于你亲手贴的张数。0.1.79 起提示语改说「份图片内容」；0.1.81 起提示按**阶梯**上屏 —— 首次必说明，之后要「被略过的份数翻倍、且至少再多 10 份」才再说一次（此前每轮都刷，实测 19 分钟 52 次；0.1.79 的「同一规模只提示一次」没修干净：那个签名里含「总条数」，而它每轮都在涨） |
| `idleTimeoutMs` | `120000` | SSE 空闲超时 |
| `deleteWebSessions` | `true` | 调用后删除临时网页端会话 |
| `autoContinue` | `true` | 回答在句中被截时自动发起新请求续写（无缝拼进同一条回答）；截断提示从此不出现。另外，**模型把工具程序写进正文**（没有作为工具调用发出）时，也由它管那一轮纠正请求 |
| `maxContinuations` | `2` | 自动续写的最大轮数（每轮是一次新的网页端请求，调高消耗更多免费额度） |
| `minRequestIntervalMs` | **`2000`** | 请求间隔**区间下限**（毫秒），从上次调用**结束**时刻算起 |
| `maxRequestIntervalMs` | **`4000`** | 间隔**区间上限**；实际等待在 `[下限, 上限]` 内**随机**取值（上下限相等＝固定间隔） |
| `allowConcurrent` | **`false`** | 是否允许同一账号并发请求。默认串行，多个调用排队（FIFO） |
| `sessionCleanup` | **`deferred`** | 临时会话清理：`immediate`＝结束后 1.5s 删 / `deferred`＝攒批集中清理（默认）/ `keep`＝不删 |
| `sessionCleanupDelayMs` | `90000` | deferred：从第一个会话入队起最多等多久就清理（区间未设时的兜底标量） |
| `sessionCleanupBatchSize` | `8` | deferred：攒够多少个立即清理（区间未设时的兜底标量） |
| `cleanupBatch` | `6~10` | deferred：排队清理的批次大小范围 |
| `cleanupDelayMs` | `60000~120000` | deferred：开始清理前的最长等待范围 |
| `cleanupGapMs` | `800~2500` | 单条清理请求之间可配置的间隔范围 |
| `transport` | **`chromium`** | 传输层：`chromium`＝系统浏览器网络能力（CDP）/ `node`＝Node fetch；均不保证账号免于限制 |
| `contextMode` | **`full`** | 上下文投喂：`full`＝每轮重发全量 prompt / `chained`＝只发增量 + 把上一条回答当父消息（见下节） |
| `probeIntervalMs` | `1800000` | 登录态主动探活间隔（毫秒），`0`＝关闭。只读 `users/current`，零额度 |

`maxPromptChars` 用于限制插件在单次请求中发送的转写长度。较大的值会增加单次请求体量和 token 使用量；这个本地上限不决定也不覆盖服务端限制，调整后也不保证请求会被接受。

### 上下文投喂：每轮全量 vs 链式增量

默认 **全量** 模式会将当前转写作为 `prompt` 发送，并以 `parent_message_id: null` 创建根消息。
设置页「上下文」可以切换到 **链式** 模式：后续请求仅发送新增部分，并将 `parent_message_id` 指向上一条回答。
链式模式依赖服务端保留历史；链不存在、过期或超出本地预算时，插件会退回全量发送。
这只是协议与请求体大小的选择，不是规避内容审核或服务限制的方式。

所以默认仍是 `full`（与 0.1.61 及以前完全一致），而 `chained` 采用「能省则省、一有不确定就退回全量」
的策略 —— 出现下面任何一条就重新起链（发全量 + `parent=null`，只是多花点 token，不会错位）：

| 退回全量的情形 | 为什么 |
| --- | --- |
| 本轮是新会话 / 会话轮换 / 切号 | 链属于某个具体会话，换了就不能续 |
| 固定头（系统提示 + 工具目录）变了 | 链首那份已经过期，续上去模型会照旧定义干活 |
| 历史不是**严格追加**（被压缩、改写、回退） | 增量算不出来 |
| 本轮新增内容为空 / 增量本身超预算 | 没有值得省的东西，或风险大于收益 |
| 上一轮流失败、被取消、或没拿到 `message_id` | 父消息可能不存在或已作废 |

判定逻辑是纯函数（`src/context-feed.ts`），测试在 `tests/check-context-feed.mjs`（判据）
与 `tests/check-context-chain.mjs`（接线与生命周期，假 transport + 假 SSE）。

### 请求控制

插件默认将 DSH 发起的模型调用串行化，并设置最小调用间隔，减少宿主内部无意的重叠请求。设置页可调整间隔、并发和本地请求上限；这些值只控制插件发出的请求，**不能改变服务端规则，也不能保证账号安全**。

请保持默认设置。若遇到拒绝或限制，不要加大并发、轮换账号或借助节流设置继续试探；停止请求并按服务方提示处理。

### 会话清理

一次模型调用会创建短期网页会话，结束后由插件按设置排队清理；服务端不支持批量清理时会退回逐条处理。`deferred`（默认）会稍后清理，`keep` 则保留网页端会话；两种模式各有本地状态与远端记录的取舍。

设置中的清理批量、等待时间和请求间隔属于**资源管理与本地请求控制**，不是“模拟真人”或绕过服务限制的保证。遇到拒绝、限流或账号限制时，不应通过多账号轮换、并发窗口或调整这些参数来继续绕过限制。

批量删除和逐条删除都串行执行，避免清理任务彼此重叠。

> 间隔按「上一次调用**结束**」起算，所以长回答（几十秒）之后不会额外白等 —— 它只在
> 「结束 → 下一个开始」这段真正密集的空隙里起作用。
> **两种改法**：① 设置页的「请求控制」页里直接调 —— 并发开关 + 间隔滑块 + 三个快捷档位 +
> 会话清理模式与三个清理区间滑块，改完**即时生效**并自动落盘；② 写在插件 entry config 里（改完需重启 DSH）。
> 优先级：**设置页保存的值 > entry config > 内置默认**（设置页是显式操作，不会被配置文件里的旧值盖回去），
> 落盘位置 `${DSH_HOME:-~/.dsh}/web-login/gate.json`。「登录状态」卡里也会显示当前生效值。

### 传输层与连通性诊断

默认使用系统 Edge / Chrome 的网络能力（CDP 驱动），因为部分 DSH 宿主运行环境无法直接调用 Electron 的 `net.fetch`；设置页也可切换到 Node fetch。两种方式是兼容性选择，不代表更接近普通浏览器，也不能保证账号不会被限制。

设置页的诊断可以帮助区分网络配置与登录状态问题；涉及实际生成的探针可能消耗额度，运行前请查看面板提示。

⚠️ Chromium 路径会跟随系统代理；如果系统代理指向未运行的 `127.0.0.1:7897`，请求会失败。

### 隔离 profile 中的登录态

网页端读取 `localStorage.userToken`。登录捕获后，插件会在独立 profile 中同步所需的登录态，
再读取并核对；这个步骤只用于本机浏览器 profile 的状态一致性，不承诺规避服务端风控或限制。

- 只写**有来源**的键（`userToken` ← 请求头、`hif_leim_cached` ← `x-hif-leim`），**不编造**形态；
- 换号后签名变了会重装（否则会出现「页面是 A、请求带 B」）；
- 装成功才记账 ⇒ **偶发失败下次会重试**（页面没停在站点 origin 时 `localStorage` 是 opaque origin，
  写不进去；这条路径只 warn，不影响请求本身）。

### 账号库：多账号并存与一键切换

**凭证失效时不用自己找路**：探活失败的账号会直接标成「**需要重新登录**」，那一行上就有
「重新登录这个账号」按钮。它与「登录新账号」的区别只有一点 —— **不清浏览器登录态**：
「登录新账号」必须先清干净（否则新窗口还是旧账号，抓回来还是它），而修同一个号正相反，
留着才可能一打开就复用上，一个密码都不用敲。修完**原地更新**那条记录，不改变当前正在用的账号。

**已经判定失效的账号，请求不会再发出去。** 探活失败时会往账号记录里写下原因，0.1.80 起
**发起请求前会先看一眼**：如果那份失败是**授权类**的（`Authorization Failed` / `invalid token` /
`HTTP 401` / 明确带授权失败文案的 `HTTP 403` / 中文「登录态已失效」），就直接返回一句「这个账号的登录态已失效（…），本次请求
没有发出」，不再白跑一整轮。
在此之前探活的判定只用于**展示**（红标 + 日志）—— 22:42 就判死的 token，22:50 还能被拿去
逐个重试 14 张图的上传。现在这两条路用的是同一个判据。
⚠️ **断网、超时、5xx、429 不拦** —— 那些情况下凭证是好的，拦下来会把健康账号锁住。
所以如果你确定某个被拦的账号其实还能用，点一次「校验全部」（只读探活、零额度）就能把它解锁。

**cookie 的过期构成会记下来**：捕获时顺手存下每个 cookie 是会话级还是持久级、最晚什么时候到期，
界面上写成 `5 项 · 1 会话级 · 4 持久级 · smidV2 还剩 399 天`。
⚠️ 它**不是登录态寿命** —— 实测真正鉴权用的是 `token`（只发 token 不带 cookie 能通过，
只发 cookie 不带 token 直接被拒 `40002 Missing Token`），所以这只是**浏览器侧的上界**。
老记录 / 手动粘 token 的账号没有这份信息，界面会写「未记录（重新登录后会补上）」。

保存过的账号都在本机 `~/.dsh/web-login/accounts/`，设置页「账号」标签里可以一键切换、
改**备注**、移除、导出/导入备份（导出由宿主写文件并回显路径，导入弹系统对话框选文件）。以前换号的代价是「退出 → 清浏览器分区 → 重新登录 → 等捕获」，
现在切换即时生效（**下一次请求**就用新账号）。

**账号多了可以分组**：工具条上有「新建分组」，每行一个下拉把账号归到某个组，组标题可点开/收起
（折叠状态只记在本地）。列表按组分区显示，**当前账号所在的组自动置顶** —— 正在用的号不会沉下去；
组内仍是捕获时间倒序。「未分组」是兜底区，不给改名/删除。

**删组不会删账号**：组定义存在 `~/.dsh/web-login/groups.json`，账号记录里只有一个指针；
组没了，那些账号就落回「未分组」，一个都不会从列表里消失。**分组只影响显示** ——
切号、会话复用、清理策略都不看它。

**「校验全部」** 会对库里每个账号跑一次只读探活（`users/current`，**零额度**，串行执行），
用来刷新登录态、补上账号名、清掉已经恢复的失败标记。它和「刷新状态」（刷当前账号那张卡）不是一回事。

对话记录保存在 DSH 本地。换账号不会删除这份本地转写，但后续请求会使用新的账号凭证，模型输出和服务端状态可能因此不同；请不要为了绕过账号限制而切换账号。

> ⚠️ **自动换号功能存在且默认关闭**（设置页「请求控制」中的间隔设为 `0` 即关闭）。启用后会按设置切换账号，并可能在授权错误时切换到其他可用账号。
>
> 不要把它用于绕过限流、禁言、封禁或其他服务限制；账号切换不能解除服务端对账号、设备或网络的处置，且服务方可能关联账号。遇到限制时应关闭自动切换并停止请求，不要用另一账号继续重试。
>
> 自动换号设置保存在 `~/.dsh/web-login/gate.json`，不会随账号备份迁移；新环境默认关闭。账号备份包含可完整登录的凭证，等同于账号本身，请勿分享或提交到仓库。
>
**「登录新账号」和「退出」的区别**（很容易搞混，但后果完全不同）：

- **登录新账号（添加）** —— 只清掉浏览器里的登录态，然后把新账号**加入账号库但不切换**。
  你正在用的号不受影响；加完在列表里点「切换」才会用它。（多账号并存靠它。）
- **退出** —— 等于把该账号**从账号库移除**：本地凭证与浏览器登录态一起清掉，不是"只登出"。
  想留住它就先「导出备份」。

另外「**账号**」页分成两个子页（**登录状态** / **账号库**），一次只看一半，不用滚很久。

> ℹ️ **账号显示名用的是"网页端返回的屏蔽值"**：接口只给 `192******27`、
> `lidi*********+mn1@gmail.com` 这种形式，**原始邮箱/手机号插件拿不到**，
> 所以做不到"显示全"。0.1.69 起不再对这个值做**二次屏蔽** —— 之前两个 Gmail 账号
> 都会被显示成 `lid***@gmail.com`，看上去像同一个号。

**导出与导入使用不同的文件流程**：导出由宿主写入本机 `~/.dsh/web-login/exports/`，面板只显示文件路径与账号数量，不提供「另存为」对话框；导入使用系统「打开」对话框，并把选中的路径交给宿主读取。备份包含可完整登录的凭证，请妥善保管、勿分享。

### 调用台账：证明节流真的在起作用

「请求控制」标签底部有一张台账卡，按天记录每次调用的结果（只留近 7 天、只记元信息，
**不含任何对话内容与凭证**），看两个数：

- **相邻对话间隔**（中位 / p90 / 最短）：用于排查本机请求节奏与意外重叠，只统计 `purpose === 'chat'`；
  会话标题生成是 DSH 自己发的旁路请求，不计入。该统计不代表服务端判定依据，也不能用来推导安全间隔。
- **失败分类**：限流 / 账号被限制 / 登录态问题 / 网络，各占多少。只看"失败了"没用，
  要知道是哪一类才谈得上对策。

### 登录态探活与受限倒计时

- **探活**：启动后 20 秒 + 之后每 30 分钟（`probeIntervalMs`）用只读的 `users/current` 确认登录态
  还有效，目的是**在任务跑到一半之前**发现过期。零额度、可关、失败只提示不阻断。
- **受限倒计时**：账号被临时限制时，设置页可显示剩余时间。状态可从生成请求的拒绝响应或
  `users/current` 返回的 `chat.is_muted / mute_until` 得知；如果响应没有 `chat` 字段，探活不会猜测或覆盖已有状态。

## 已知限制

- **避免同一网页账号并发生成**：已有用户报告并发可能导致临时服务端限制。遇到拒绝时应停止请求并等待服务方提示；额外并发任务请使用 DSH 支持的其他 provider，不要切换网页账号绕过限制。
- **原生 tools 不存在**：工具调用靠提示词协议；模型偶发格式漂移已被解析器与指令双重兜住，但本质是模型行为，无法 100% 保证
- **工具目录有预算上限**：DSH 下发的工具定义会尽量全部写进 prompt（0.1.33 前只有 2.4 万字符预算，实测 61 个工具时静默砍掉了 26 个）。工具特别多或描述特别长时仍可能装不下，此时会把**没描述到的工具名列出来**，让模型向用户确认参数，而不是默默砍掉
- **单次请求 60s 上限**（`completion_request_timeout_ms`）：网页端靠 `sse_auto_resume` 续接，**本插件不实现续接**；流在没有 `FINISHED` 标记的情况下结束时报 `max-tokens`，而不是假装正常完成
- **思考模式的推理过程不进上下文**：历史序列化只回放正文与工具调用/结果，以省 token
- **图片**：走上传通道（`/api/v0/file/upload_file` → `ref_file_ids`）。上传失败时降级为 `[image attached]` 文本标记，**并在回答开头明确告知**「有 N 张图片没能传给模型（原因）」 —— 图丢了不会再无声无息（0.1.66 前只写日志，界面上看不出来）。同一张图在历史里出现多次（用户消息 + `read_image` 工具结果内嵌）时 `ref_file_ids` **自动去重**：服务端不接受重复 id（`biz_code 9 / invalid ref file id`），被拒后整条会话后续每轮都会失败。**上传时文件名必须带受支持的图片后缀**（png / jpg / jpeg / webp / gif）：服务端是按**文件名后缀**判类型的，multipart 里的 `content-type` 说了不算 —— 而宿主给 `read_image` 这类工具结果的 `name` 是**纯 sha256、没有后缀**。0.1.68 起由 `imageUploadName()` 统一归一回 `image.<ext>`（0.1.67 及以前：凡是经工具返回的图，一律传不上去）。**0.1.83 起链式投喂的后续轮不再重复引用历史图片**：服务端按 `parentMessageId` 链回溯时，历史消息的附件本来就在它的上下文里（真机实测：两张不同布局的图、第二轮都不带 `ref_file_ids`，仍都答对四个角），所以旧行为「每轮把最近 24 张重挂一遍」纯属冗余 —— 那会让网页端每条新消息下都挂一批同样的图、会话内的图片引用越积越多。现在只有**全量重发**（新会话 / 换号 / 系统提示变了）或**这一轮确实新贴了图**时才发送引用
- **DSH 渲染层把单个 `$` 当行内公式（不是本插件的行为）**：DSH 前端的 markdown 默认开 `singleDollarTextMath`，所以含 `$` 的文本会被渲染成公式 —— 现象是 **`$` 消失、`-` 变成 `−`(U+2212)、`|` 变成 `∣`(U+2223)，字母被逐个拆行而数字串（如 `256`）仍连在一起**。PowerShell / bash 命令首当其冲，看起来极像「模型输出了乱码」。判据：**原文能完整复原 ⇒ 不是模型退化**（退化会丢信息，编码/渲染错只是把信息换了个样子）。规避：讨论命令时套围栏代码块或行内反引号 —— 代码构造里不跑数学扩展。
- `temperature` / `stop` / `max_tokens` 网页端无对应字段，会被忽略；usage 为**估算值**（网页端不返回 token 计数）
- 免费额度有频控；`429` 会带上 `providerRetryAfterMs` 交给 DSH 的重试策略
- `describe_image` 是 DSH 侧另一个独立工具（调用外部视觉模型），与本插件无关；本插件的图片能力不依赖它
- **需要可启动的 Edge / Chrome**：部分 DSH 宿主运行环境没有 Electron 网络 API，因此默认经 CDP 使用系统浏览器网络能力；找不到浏览器时会明确失败。
- Chromium 路径会跟随**系统代理**；如果代理指向未运行的 `127.0.0.1:7897`，请求会失败。可在设置页选择 Node fetch 排查本地连接问题；这不会改变服务端账号限制。

## 测试与验证

```bash
node tests/logic-test.mjs            # 81 项逻辑检查（序列化 / 工具过滤 JSON+XML / JSON 修复 / SSE / token 解包 / 掩码）
node tests/probe-live.mjs            # 线上直连探针：原始 SSE 事件流 + 时长（--big=N 验证长 prompt）
node tests/probe-xml-live.mjs        # 线上验证 XML 标记场景（指令劝阻 + 解析兜底）
node tests/probe-vision.mjs          # 线上验证图片通道（自造左红右蓝 PNG → 上传 → 提问）
node tests/probe-batch-live.mjs     # 线上复现事故 #4 的触发条件（深度思考 + 批量 3 条带 $env:/Windows 路径的命令）
node tools/changelog-section.mjs    # 从 CHANGELOG 取某版本段落（发布流程复用）
node tests/check-bundle.mjs          # 产物核对（关键修复是否都进了 lib）
node tests/check-injector-guards.mjs # 复核注入器注入前校验的正则
node tests/check-fetch-injection.mjs  # 传输层注入必须"每次现取"（防单测静默打到线上）
node tests/check-net-diagnostics.mjs  # net.fetch 诊断通道（标记文件生命周期 + 流式探针正反向）
node tests/check-transport.mjs       # 传输层选择（降级判定 + 注入层真的跟着变）
node tests/check-context-feed.mjs    # 上下文投喂判据（增量/回退的五种情形）
node tests/check-context-chain.mjs   # 链式投喂接线与生命周期（假 transport + 假 SSE）
node tests/check-image-refs.mjs       # 图片引用组装（同一张图去重 + 图丢了要写进回答）
node tests/check-image-ref-reject.mjs # 图片引用被拒（code 9）→ 识别 + 两级降级重试；授权失败则中止剩余上传
node tests/check-image-chain-send.mjs # 链式投喂只发「服务端还没见过的」图（新贴的图不能丢）
node tests/check-bugfix-0182.mjs      # 全库审查确认的缺陷（图片上限落盘 / 重登保元数据 / 重登意图等）
node tests/check-stale-auth.mjs       # 已知授权失效的账号不许发请求（含行为侧：请求到底发没发）
node tests/check-login-token.mjs       # 手动粘贴 token：包装 JSON 解出空 ⇒ fail-closed（不把 JSON 当 token）
node tests/check-auth-recheck.mjs      # F1 探活带回限流状态 + F2 AUTH 先复核再标记（apply 级行为）       # 手动粘贴 token：包装 JSON 解出空 ⇒ fail-closed（不把 JSON 当 token）
node tests/count-session-images.mjs # 某个会话里累积了多少「图片内容条目」（回答"我没发这么多图"的质疑）
node tests/probe-upload-name.mjs      # 真机 A/B：文件名后缀如何影响上传（需要已登录凭证）
node tests/check-account-sync.mjs    # 账号库自动同步（重读节拍 + 内容签名：变了才重建列表）
node tests/check-account-groups.mjs   # 账号库分组（读盘容错 / 建改删重名 / 分区排序含当前组置顶）
node tests/check-accounts-view.mjs    # /accounts 的 sections 必须是「可直接渲染的视图」（标题不能退化成 id）
node tests/check-login-fresh.mjs      # 登录前按需清理登录态（清 profile + 清分区，幂等语义）
node tests/check-unexecuted-program.mjs  # 判「模型把要执行的程序写进了正文」（正反两侧都钉）
node tests/check-relogin-integrity.mjs   # 重登不能损坏记录（保住显示名 / 失效账号先清登录态）
node tests/check-accounts.mjs        # 账号库（去重/切换/移除/导入导出/旧文件迁移）
node tests/check-smoke.mjs           # 新模块能否被独立加载（循环依赖 / 版本号漂移）
```

CI（`.github/workflows/ci.yml`）在每次推送到 `main` 与每个 PR 上跑上面两条命令；
打 `v*` tag 由 `.github/workflows/release.yml` 自动创建 Release 并附上 tgz（用仓库自带的 token，维护者无需持有个人令牌）。

多条断言直接固化自**真实事故现场**：

- 工具调用里含未转义 Windows 路径，曾导致解析失败、标记泄漏成正文 → 现在必须解析成功且**路径逐字还原**
- SSE 去重模型错误，曾把完整回答丢成「，」「不上」「了一圈」这类 1~3 字碎片（并触发 EMPTY_RESPONSE 重试）
  → 现在「缩水快照」与「分歧快照」都必须被忽略，回答**一字不丢**（见 CHANGELOG.md 0.1.1）
- 跨包工具调用标记的 hold-back 判断失效，曾让**合法 JSON** 泄漏成正文（分块把 `{"tool` 与 `_calls":…` 切开时）
  → 现在用**真实会话日志的分块序列**回归（见 `CHANGELOG.md` 0.1.2）
- 模型漏写调用对象的闭合括号（批量调用时每个少一个 `}`），曾让整段调用 JSON 泄漏成正文
  → 现在结构性补括号（**仅当数组已闭合**，被截断的流绝不补）+ 解析失败不再吐成正文（见 `CHANGELOG.md` 0.1.3）
- 会话被自己提前删除（建会话后立刻排定 1.5s 后删除 → PoW+建连超时就删掉了正在用的会话）
  → 现在删除只发生在流结束之后；会话失效还会换新会话透明重试（见 `CHANGELOG.md` 0.1.4）
- `envelopeError` 只看外层 `code`，把 `data.biz_code` 里的真实错误吞掉（`invalid chat session id` / `user is muted` 都被降级成看不懂的「非流式响应」）
  → 现在识别 `biz_code`，并区分「可恢复」「需等待」「重试没用」三类（见 `CHANGELOG.md` 0.1.4）

## 故障排查

| 现象 | 处理 |
|---|---|
| 面板「未登录」但登录窗口里已登录 | 点「从已登录窗口恢复」；或看 `loginProgress.lastError` |
| `AUTH` / `40003 Authorization Failed` | 明确授权错误可能表示凭证失效；按提示重新登录或用 DSH 支持的其他 provider。普通 HTTP 403 不应单独当成凭证失效。不要为了继续请求而切换账号 |
| 自动换号设置 | 可选功能默认关闭。不要用它来绕过限流、临时限制或封禁；遇到这些情况应停止请求，不要自动切换到另一账号 |
| `MISSING_CREDENTIAL` | 凭证文件不存在（`~/.dsh/web-login/`） |
| `EMPTY_RESPONSE` | 可能触发频控或长上下文截断，属于默认可重试码 |
| `RATE_LIMIT` | 免费额度频控，稍后重试 |
| 报错里带「临时限制」/ `user is muted` | 服务端临时限制了账号。按服务方提示等待解除或改用 DSH 支持的官方 API / 本地模型；不要使用另一个网页账号绕过限制 |
| 「浏览器窗口登录」点了没反应，host 日志有 `fromPartition` 报错 | DSH 把插件宿主挪到了 **utility 进程**（没有窗口 API）→ 0.1.7 起改用**真实 Edge/Chrome + CDP** 登录：面板会显示「宿主进程」，按钮变成「用 Microsoft Edge 登录」。升级插件 + 重启 DSH 即可 |
| 手动 token 登录不通过 | 手动模式可能没有浏览器会话附带的可选信息；浏览器登录可捕获其他会话信息，但两种方式都不保证服务端接受请求 |
| 报错 `A message is being generated, please try again later.` | 这个账号当前已有生成请求。等待当前请求结束；不要打开其他网页窗口或切换账号来绕过限制。若需要并发工作，请使用 DSH 支持的其他 provider |
| 正文里出现 `<ds_system>…</ds_system>` / `<system>…</system>` / `<ide_result_status>…</ide_result_status>` | 模型在**模仿**系统消息格式（与转写回声同类）。这些标签 **DSH 从来不产生**（`app.asar`、已装插件、`~/.dsh` 原始字节搜索 0 处；会话日志里只出现在模型的输出字段），所以一律当垃圾剥离、不上屏。清单**只收有现场证据的名字**，不做通配 —— 否则会吃掉正常回答里讨论这些标签的段落 |
| 回复在句中截断但没报错 | 服务端在句中截断、却仍然发了 FINISHED（实测 12s 内即断，不是 60s 上限）。这类截断**没有可靠信号**，只能靠启发式判断尾部字符：以「，」「、」「；」「：」（中英文逗号/顿号/分号/冒号）收尾 = 明显未写完 → 自动续写；以「。」「！」「？」「）」「」」等句末标点收尾 = 认为正常结束（`…` 也按正常结束处理，因为省略号也可能是有意的收束语气）。判定为未完时会自动发起新请求接着写并拼进同一条回答，**不再出现「可能被截断」提示**。真被切断（没有 FINISHED）时走另一条判据，不受上面的尾部规则影响 |
| 回复里出现 `{"tool_calls":…}` 或 `<tool_calls>` 标记 | 模型格式漂移。解析器已两族兼容 + 修复兜底；若仍出现请把原文贴进 issue（解析不出时不再把 JSON 吐进正文：本轮无其他正文则自动重试，已有正文则给一句提示） |
| 报错 `DeepSeek 网页端错误（code 10）：too many ref file` | 这一次请求要引用的图片太多了。图片是**请求级**的（一次请求用 `ref_file_ids` 带一批），网页端对这一批有数量上限（实测 40 张通过 / 52 张被拒）。**0.1.77 起默认只带最近的 24 张**，被略过的会在 prompt 里标成 `[earlier image omitted]` 并给一句说明，所以正常情况下不会再撞上。⚠️ 如果是在**旧版本**上撞到的：那几轮会连续失败，且**该会话此后每一轮都失败**（图还留在历史里，每轮重发都超标）—— 但**升级到 0.1.77 之后同一个会话就能继续用**：新请求只带最近的 24 张，历史里那些旧图不再被引用。在升级之前，唯一出路是新建会话。⚠️ 0.1.79 起改说「份图片内容」而不是「张图片」—— 那个数字是**内容条目**（含模型读图产生的局部片段），不是你自己贴的张数；0.1.81 起这句提示按**阶梯**上屏，只在「首次」与「被略过的份数翻倍（且至少再多 10 份）」时出现，不会每轮刷 |
| 报 `code 9 / invalid ref file id`，而且此后**每一轮**都失败 | 请求带的图片引用被服务端拒了。0.1.78 起会**自动两级降级**（先清掉那几张的缓存重传、再不带图重发），正常情况下你不会再看到这个错误；若仍出现，说明两级都用尽了，换个会话继续即可 |
| 模型把要执行的程序写进正文、该轮什么也没做就结束了 | 冷启动的新会话 + 第三方预设可能触发：有些预设会在系统提示里写「你在 Programmatic Tool Calling 模式，所有动作都要靠 `run_code` 写 TypeScript 程序完成」，模型于是把**程序的代码**当正文贴出来、而不作为工具调用发出 —— 这一轮零工具调用，agent loop 就判定回合结束。0.1.74 起会自动识别这种形态（围栏代码块内含 `tools.<名字>(…)`）并**追加一轮纠正请求**，只纠正一次；关掉 `autoContinue` 可一并关掉 |
| 发消息一直失败，日志里一串「N 张图片没能传给模型（`Authorization Failed (invalid token)`）」 | 这个账号的登录态**早就失效了**（探活已经写进账号记录），而旧版本在发请求前不看这块牌子 —— 于是白跑一整轮：每张图都要先求一次 POW、再发一次上传。**0.1.80 起请求发出前就会拦下来**，直接给你一句「这个账号的登录态已失效（…），本次请求没有发出」并指出两条出路。⚠️ 判定只认**授权类**失败，断网 / 超时 / 5xx / 429 一律放行 —— 一次网络抖动不会锁住健康账号。0.1.80 同时让**授权失败时不再逐张重试剩下的图**（同一 token 上传剩下的一定也会被拒），并在告知语里写清「剩余 N 张未再尝试」 |
| 加完账号，账号库列表里没出现 | 面板**每 3 秒**会自动重读一次账号库（登录流程进行中），捕获一落地就会自己出现 —— 不用关掉设置页再打开（0.1.67 前必须重开）。空闲时是 **30 秒**一次，用来让探活补上的账号名 / 限制状态 / 失败标记自己更新。列表内容没变时不会重建 DOM，所以不会打断你正在点的按钮 |
| 回答看起来「说了一半就停了」（末尾有 `[deepseek-web] 本轮有一部分「历史回放格式」的内容被过滤…`） | 模型在正文里**开始复读历史**（`[Tool Result for …]` / `User:` / `Assistant:` 这类转写格式），守卫**从命中行起砍到结尾**，所以后半段被丢掉了。0.1.70 起：① **只是在正文里引用一次**工具结果不再触发（正常写作会保留 —— 之前会把整段回答一起吞掉）；② 真被砍掉时会追加那行告知，不再静默。**局限**：单独写在**行首**的引用与真回声在字节层面无法区分，仍会被砍 —— 但你会看到提示。想彻底避免：提问时说一句「不要贴工具返回原文」 |
| 模型停住不动，只能手动敲「继续」 | 两种成因，0.1.70 起都不再静默：① **整轮只有思考**（正文与工具调用都没有）—— 以前被当成「正常完成」直接结束回合，现在报可重试的 `EMPTY_RESPONSE`，DSH 会自动重发；② 回答**被回声守卫砍掉后半段** —— 会在末尾追加一行告知（见上一条）。若重发仍失败，你会看到明确的失败提示 |
| 工具调用不触发 | 换说法或换 `deepseek-reasoner`；也可用面板「发送测试」确认链路 |

### 诊断工具：`tools/inspect-session.mjs`

怀疑「回复不对」时，不用猜 —— 直接读 DSH 的会话日志，看**每一轮的原始事实**：
用了哪个模型、内容块的真实长度与首尾、结束原因、以及流式分块的类型与字节数。

```bash
node tools/inspect-session.mjs                  # 列出会话（时间 / 大小 / 事件数 / 标题）
node tools/inspect-session.mjs <会话ID前缀>      # 诊断该会话的每一轮
node tools/inspect-session.mjs --search "关键词" # 按关键词找会话
```

它只读本机会话日志（不联网、不上传）。典型输出：

```text
[14:04:01] 模型: deepseek-web/deepseek-chat  ctx=1048576
[14:04:01] 分块原文(文本): ["I'll check what plugins exist"," for this in the DSH ecosystem",
                           ", and also look at the current"," GUI's capabilities.\n\n{\"tool",
                           "_calls\":[{\"name\":\"find_dsh", ...]
[14:04:03] 助手消息（1 块）: text(len=257) head="..." tail="...\"lang\":\"zh\"}}]}"
```

三条经验判据：

- 文本长度 **远小于** 分块字节数 → 解析层丢字
- 文本里出现 `{"tool_calls":…}` / `<tool_calls>` → 工具调用没被接住（格式漂移或 hold-back 失效）
- 同一 step 出现 **多次** `usage` / `finish` → 触发了重试（通常是空响应）

> **报 bug 时请附这段输出**（它不含凭证；如有敏感内容请先自行删减）。
> 上面三个真实事故（工具调用 JSON 泄漏、回答丢成碎片、合法 JSON 泄漏）都是靠它定位的。

### 诊断与连通性检查

设置页提供传输和登录状态诊断，可帮助区分本地网络配置与凭证问题。诊断不保证账号不会被限制；涉及模型生成的探针可能消耗额度，运行前请查看面板提示。不要通过更换传输方式或调节请求选项来绕过服务限制。


## 开发

```bash
npm ci                                 # 安装开发依赖（首次 / 换版本后）
node scripts/build.mjs                 # 构建 host(lib/index.js) + client(lib/client.js)
node scripts/test-offline.mjs          # 全量离线用例
node tests/check-bundle.mjs            # 产物核对
node scripts/make-dev-copy.mjs <后缀>   # 生成开发副本（见下）
```

构建走**本地已安装的** tsdown（不再 npx 联网下载、不再要求 Bash，Windows 直接可用）；
缺依赖时会明确报错并提示执行 `npm ci`。

**迭代注意（实测坑）**：当前 DSH 版本移除了热重载所依赖的 loader API，而 Node ESM 模块缓存以
「解析后的文件路径」为键 —— 同一路径重新注入仍会命中旧模块实例。改代码后需**换包名/换路径**注入：
`node scripts/make-dev-copy.mjs a1` 生成副本，配合 `DSW_PLUGIN_ID` 同步改 client 模块 id。

**装配要点**：包内 `cordis.patch.yml` 会自注册 entry，**不要再手动 insert**（会撞 `duplicate loader entry id`）；
DSH Desktop 用的是 `desktop` profile，而注入器的 junction 默认建在 `profiles/web/`，必要时手动补 junction。

## 文档索引

| 文档 | 内容 |
|---|---|
| [README.en.md](README.en.md) | English README |
| [LICENSE](LICENSE) · [NOTICE](NOTICE) | Apache-2.0 全文 · 版权与第三方声明 |
| [docs/assets/](docs/assets) | 本文所有示意图（SVG 源文件，可自行改） |
| `src/protocol.ts` | 工具协议与流式过滤器（含每条修复策略的注释与实测案例） |
| `src/webapi.ts` | PoW / 会话 / SSE / 文件上传（含协议字段与端点注释） |
| `src/login.ts` | Electron 登录窗口与凭证捕获（含 AppKit token 解包等踩坑注释） |

## 贡献

欢迎 Issue / PR。提交前请先跑一遍上面的测试命令。**请注意**：

- 不要在 issue、日志或截图里附带 **token / cookie** 等凭证
- 报告工具调用格式问题时，请贴**模型原始输出**（含标点与反斜杠），那是最有价值的线索

## 致谢（协议情报来源）

本插件实现为**原创代码**，但网页端私有接口的行为（PoW 与 WASM 求解约定、SSE patch 流结构、
文件上传与 `ref_file_ids`、DSML/XML 工具标记变体）参考了以下公开项目的文档与实现，并逐项实测验证。
**这些项目的源码未包含在本仓库中**：

- [LLM-Red-Team/deepseek-free-api](https://github.com/LLM-Red-Team/deepseek-free-api) —— 最早的网页端逆向 API 实现
- [Fly143/deepseek-free-api](https://github.com/Fly143/deepseek-free-api) —— PoW 求解器、DSML 工具标记、SSE 格式注释
- [ForgetMeAI/FreeDeepseekAPI](https://github.com/ForgetMeAI/FreeDeepseekAPI) —— 浏览器登录捕获、PoW WASM 调用约定

同时感谢 DeepSeek Harness 生态与 [dsh-super-injector](https://github.com/yjh051108/dsh-super-injector)（运行时注入 / 侧挂开发链路）。

## 账号安全与使用风险

本插件使用 chat.deepseek.com 的**未公开网页接口**，不是官方 API。服务端接口、服务条款和账号处置规则可能变化；账号可能遇到限流、临时限制或封禁。浏览器登录、请求间隔、会话复用或特定传输方式都**不能保证规避处置**。不要用多账号轮换、并发窗口或客户端伪装来绕过服务限制；服务端拒绝请求时应停止重试并遵循服务方提示。

若账号安全与稳定性优先，请使用 DSH 支持的官方 API provider 或本地模型。DSH 上游已有官方 DeepSeek provider，但目前核对到的 `0.3.0-rc.4` 仍是预发布版，并要求 Node `^24.22.3 || >=26.13.1`。请先核对本机 DSH 版本、Node 要求和上游文档；这不是旧版 DSH 的即插即用替换。

本项目暂时保留网页登录 provider 以兼容既有用户。离线测试不能验证服务端是否接受请求，也不能证明账号不会被限制。反馈问题时请提供插件/DSH 版本、发生时间和已脱敏错误码；**不要发送 token、cookie、密码或完整请求头**。


## 免责声明

> ⚠️ **非官方项目**：与 DeepSeek 无任何关联，未获其授权、认可或赞助。"DeepSeek" 为其权利人商标。
>
> ⚠️ **使用风险自负**：本插件调用 chat.deepseek.com 的**网页端私有接口**（非官方 API），
> 可能违反其服务条款，并可能导致账号被限流或封禁。请自行评估、遵守其条款，仅供学习研究与个人使用。
>
> ⚠️ **凭证安全**：本仓库不含任何凭证；登录态由你在本机登录后捕获，存放于 `~/.dsh/web-login/`。
>
> ⚠️ **按现状提供**：接口随时可能变更导致失效，作者不提供任何担保（见 Apache-2.0 §7）。

## 许可证

[Apache License 2.0](LICENSE) —— 含专利授权与专利报复条款；**不授予**商标权（§6）。版权与第三方说明见 [NOTICE](NOTICE)。

## 交流群

用法讨论、蹲更新，或者踩到坑想吐槽，欢迎加 QQ 群：

<p align="center">
  <img src="docs/assets/qq-group.jpg" alt="QQ 群二维码" width="300">
  <br>
  <sub>QQ 群号：<strong>1124773537</strong></sub>
</p>

<div align="center">
<sub>unofficial plugin · not affiliated with DeepSeek · use at your own risk</sub>
</div>
