// 构建产物核对：确认关键修复都进了 lib（避免「源码改了但产物没变」）
import { readFileSync } from 'node:fs'

const host = readFileSync('lib/index.js', 'utf8')
const client = readFileSync('lib/client.js', 'utf8')
// 源码（注释不会进 bundle，涉及"注释里必须写明风险"的断言只能读源文件）
const srcAccounts = readFileSync('src/accounts.ts', 'utf8')
// ⚠️ tsdown 会压缩/重排产物（实测 `catch(e){`、`'failed'` 字面量都变形）⇒
//    涉及**语句顺序**的不变量只能读源码判，否则守的是一个不稳定的形状。
const srcWebapi = readFileSync('src/webapi.ts', 'utf8')
const srcBrowserTransport = readFileSync('src/browser-transport.ts', 'utf8')
const srcBrowserLogin = readFileSync('src/browser-login.ts', 'utf8')
const srcNetDiagnostics = readFileSync('src/net-diagnostics.ts', 'utf8')
const srcLogin = readFileSync('src/login.ts', 'utf8')
const srcIndex = readFileSync('src/index.ts', 'utf8')

const checks = {
  'XML 工具调用解析器': host.includes('function_calls') && host.includes('<parameter'),
  'DSML 归一化': host.includes('DSML'),
  '指令禁止 XML': host.includes('Do NOT use XML'),
  // 0.1.12 起截断改由「自动续写」兜底，产物必须含续写逻辑、且再无 max-tokens 上报。
  // （旧断言查的是 mapFinish 里的 sse_auto_resume 注释 —— 该函数已删除，断言会永久失败）
  '自动续写（截断提示不再出现）': host.includes('自动续写') && host.includes('maxContinuations'),
  '产物不再上报 max-tokens（截断提示的触发源）': !host.includes('max-tokens'),
  '登录恢复路由': host.includes('/login/recover'),
  'AppKit token 解包': host.includes('__appKit_userInfo'),
  '新档位（快速模式）': host.includes('快速模式'),
  '旧档位别名回退': host.includes('deepseek-pro'),
  'prompt 上限 1.5M 字符（服务端硬上限 2.62M）': host.includes('15e5') || host.includes('1500000'),
  '上下文 1M（不再误用附件预算 890880）': (host.includes('1_048_576') || host.includes('1048576') || host.includes('104857e1')),
  '附件预算只作说明、不当上下文窗口': host.includes('890880') && !host.includes('contextWindow: 890_880') && !host.includes('890_880'),
  '图片上传通道（upload_file）': host.includes('upload_file'),
  'ref_file_ids 引用': host.includes('ref_file_ids'),
  'JSON 宽容修复（非法转义）': host.includes('非法转义'),
  '未转义双引号修复（escapeInnerQuotes）': host.includes('escapeInnerQuotes'),
  '结构性修复（栈引导重排）': host.includes('rebuildToolCallJson'),
  '解析失败不再吐成正文（rejected 通道）': host.includes('rejected') && host.includes('无法解析'),
  '安全闸门（截断在字符串中间不修补）': host.includes('仍在字符串内'),
  'arguments 数组解包': host.includes('Array.isArray(args) && args.length === 1'),
  // 2026-10-04：调用对象首个键不是 `tool_calls` 时（模型漂移，如 `{"tool_ancestors":…,"tool_calls":…}`）
  // 也必须进捕获态。`0,240` 是放宽后 MARKER_RE 的前缀上限常量，`JSON_OBJECT_OPEN_RE`
  // 是给裸 JSON 那条路补的对象锚点 —— 两者都在产物里才说明修复真的进了 lib。
  '★ 首个键不是 tool_calls 的漂移调用也要认（入口判定 + 裸 JSON 锚点）':
    host.includes('0,240') && host.includes('JSON_OBJECT_OPEN_RE'),
  '转写回声守卫（TranscriptEchoGuard）': host.includes('TranscriptEchoGuard'),
  '网页端免责声明剥离（BoilerplateFilter）': host.includes('BoilerplateFilter') && host.includes('本回答由 AI 生成'),
  '三层缓冲按流水线反序吐净 + 轮末补剥声明（drainTextPipeline）': host.includes('drainTextPipeline') && host.includes('tailGuarded.text + tailBoiled.text + tail.text'),
  'DSML 重复/全角竖线': host.includes('DSML_PREFIX'),
  '会话删除排在流结束之后': host.includes('流结束之后') && host.includes('onDeleteSession'),
  '会话失效透明重试': host.includes('isInvalidSessionError'),
  '业务错误读 data.biz_code': host.includes('biz_msg'),
  'imageRequestPricing（否则压缩静默失效）': host.includes('imageRequestPricing'),
  '丢弃载荷落盘（rejected.jsonl）': host.includes('rejected.jsonl'),
  '会话清理开关': host.includes('deleteWebSessions'),
  '请求闸门（串行 + 最小间隔，本机请求控制）': host.includes('createRequestGate') && host.includes('gatedStream'),
  '闸门覆盖会话标题等辅助调用': host.includes('session-title'),
  'client 显示当前节流策略': client.includes('请求节流'),
  '间隔是随机区间（非固定值）': host.includes('maxRequestIntervalMs') && host.includes('nextGap'),
  '会话清理策略（攒批/立即/不删）': host.includes('createSessionCleaner') && host.includes('sessionCleanup'),
  'client 会话清理选择器': client.includes('会话清理') && client.includes('deferred'),
  '退出账号：清浏览器分区': host.includes('clearLoginPartition'),
  '卸载插件不等于登出': host.includes('closeLoginWindow'),
  'client 独立「当前账号」卡': client.includes('当前账号'),
  'client 退出按钮': client.includes('退出当前账号'),
  'client 换号入口': client.includes('退出并登录其它账号'),
  'client 退出二次确认': client.includes('确认退出？'),
  'legacy 登录不伪装 UA / UA-CH / navigator 身份':
    !/\b(?:buildLoginUserAgent|sanitizeClientHints|applyBrowserFingerprint)\b|\.setUserAgent\s*\(|Object\.defineProperty\s*\(/.test(srcLogin),
  'legacy 登录请求头按原样捕获':
    srcLogin.includes('callback({ requestHeaders: headers })') &&
    srcLogin.includes("buffer.userAgent = lower['user-agent']") &&
    !/headers\[[^\]]+\]\s*=|Object\.assign\(headers/.test(srcLogin),
  '页面指纹仅作只读观测':
    srcLogin.includes('ua: navigator.userAgent') &&
    srcLogin.includes('webdriver: !!navigator.webdriver') &&
    !/Object\.defineProperty|navigator\.(?:userAgentData|webdriver)\s*=/.test(srcLogin),
  'legacy 登录明确按原样报告且不隐藏身份':
    /reported as-is|按原样.*报告/s.test(srcLogin) && /does not conceal its identity|不隐藏自己的身份/.test(srcLogin),
  '默认浏览器兜底入口': host.includes('/login/external') && client.includes('用我的默认浏览器登录'),
  '宿主进程能力自检（utility 不开窗）': host.includes('canOpenElectronWindowWith') && host.includes('loginCapability'),
  '真实浏览器登录（CDP + 端口 0）': host.includes('remote-debugging-port=0') && host.includes('DevToolsActivePort'),
  'CDP 读 cookie 与真实请求头': host.includes('Storage.getCookies') && host.includes('requestWillBeSentExtraInfo'),
  'client 显示宿主进程/登录方式': client.includes('宿主进程') && client.includes('loginCapability'),
  'client 如实说明凭证来源（不再写「可能仍可用」）': client.includes('凭证来源') && !client.includes('可能仍可用'),
  /**
   * ⚠️ 判据必须用**压缩后仍存活**的东西（类名/属性字符串）。
   * 原来这里查的是局部变量名 `selectTab` —— 那是**碰运气**：删掉内置浏览器后打包布局一变，
   * 同名局部变量被 mangle，这条就假红了。语义等价的稳定判据：页签栏类名 + 页容器类名 + 切换时写的 aria-selected。
   */
  /**
   * 🔴 判据必须能区分"**真的创建了**页签栏"与"只在 CSS 里出现过类名"。
   * 2026-11-03 删内置浏览器时把页签栏构造整段误删，设置页只剩标题（7 个 pane 全没挂载），
   * 而当时的判据 `client.includes('dsw-tabs')` 被**残留的 CSS 规则**满足 ⇒ 全量用例 73/73 全绿。
   * 改成计数：CSS 一份 + `el('div','dsw-tabs')` 一份 ⇒ 至少 2 次。
   */
  'client 标签页骨架（页签栏真的被创建 + 页容器 + 切换逻辑）':
    client.split('dsw-tabs').length - 1 >= 2 &&
    (client.match(/dsw-tab\b/g) ?? []).length >= 2 &&
    client.includes('dsw-pane') &&
    client.includes('aria-selected'),

  /** 2.0.0 移除内置浏览器 ⇒ 产物里不许再出现它的任何入口（负向守卫，防止误 merge 回来）。 */
  '产物里没有内置浏览器残留（/browser 路由 / guest 快照 / 宿主桥）':
    !host.includes('/browser/') &&
    !/guest-(storage|settings)/.test(host) &&
    !client.includes('dshDesktop') &&
    !client.includes('about:blank#') &&
    !/conversation\.view|shell\.overlay/.test(client),
  'client 四个页签齐全（账号/模型/请求控制/传输层）': ['账号', '模型', '请求控制', '传输层'].every((label) => client.includes(label)),
  'client 操作反馈常驻标签栏之上（dsw-alert）': client.includes('dsw-alert'),
  'client 副标题整词不拆（deepseek-web 不会被断在连字符）': client.includes('dsw-nobreak'),
  'client 传输层卡（切换 + 一键测试）': client.includes('/transport') && client.includes('测试传输层'),
  // ── 0.1.26：账号库 / 受限倒计时 / 探活 / 台账 / 检查更新 ──
  '账号库路由齐全（列表/切换/重命名/移除/导入/导出）': ['/accounts/switch', '/accounts/rename', '/accounts/remove', '/accounts/import', '/accounts/export'].every((route) => host.includes(route)),
  '账号库接口不回传凭证（只给元信息）': host.includes('accountsFootprint') && host.includes('isActive: record.id === activeId'),
  '账号库支持导入去重（serverId / token）': host.includes('serverId') && host.includes('upsertAccount'),
  '受限解除时间随错误结构化传递（不靠解析文案）': host.includes('mutedUntilMs'),
  '受限状态落到账号上（限流时记录、成功且过期后清除）': host.includes('recordCallOutcome') && host.includes('账号级限制已解除'),
  '登录态主动探活（只读、零额度、可关）': host.includes('startProbeLoop') && host.includes('probeIntervalMs'),
  '调用台账（间隔分布 + 失败分类）': host.includes('summarizeLedger') && host.includes('percentile') && host.includes('账号被限制') && host.includes('限流（发太频繁）'),
  '台账只统计对话类调用（标题生成会污染间隔分布）': /purpose\s*===\s*["']chat["']/.test(host),
  '检查更新（GitHub Releases + 优雅失败）': host.includes('releases/latest') && host.includes('isNewer') && host.includes('连接 GitHub 超时'),
  '版本号兜底常量（打包后读不到 package.json 也能显示）': host.includes('FALLBACK_VERSION'),
  'client 账号库卡片': client.includes('账号库') && client.includes('导出备份') && client.includes('确认移除？'),
  'client 受限倒计时（独立 30 秒定时器）': client.includes('dsw-limit') && client.includes('countdownTimer'),
  'client 台账小柱图（手写 SVG，不引依赖）': client.includes('dsw-spark') && client.includes('sparkSvg'),
  'client account backup export requests path only; no credential JSON response route':
    client.includes('/accounts/export') && !client.includes('/accounts/export-json'),
  'client 导入走系统「打开」框，且能取真实路径（只传路径给宿主）': client.includes('__DSH_DESKTOP_FILE_PATH__') && client.includes('application/json'),
  'client 不再让人手打备份文件路径': !client.includes('要导入的备份文件路径') && !client.includes('请先填写备份文件路径'),
  'host never exposes the account backup JSON over HTTP':
    !host.includes("route === '/accounts/export-json'") && host.includes('accounts/export') && host.includes('exportAccountsToFile'),
  'client 账号页拆两个子页（分段胶囊 + 切换函数）': client.includes('dsw-subtabs') && client.includes('selectAcctTab'),
  'client 账号库有「登录新账号」入口（以前完全没有这条入口）': client.includes('登录新账号（添加）') && client.includes('/login/add'),
  'client 退出文案写明会从账号库移除（不是"只登出"）': client.includes('从账号库移除'),
  'host 新增 /login/add 路由 + 添加模式': host.includes('login/add') && host.includes('beginAddAccount'),
  'host 捕获落库统一走 commitCapturedAuth（添加模式只入库不切换）': host.includes('commitCapturedAuth'),
  'host 账号显示名走 pickUserDisplay（别退回 ?? 链：空字符串会把整条回退挡住）': host.includes('pickUserDisplay'),
  'host 显示名候选含 mobile_number（手机号注册的账号靠它才有名字）': host.includes('mobile_number'),
  'host 实在拿不到名字时用「未识别账号」而不是把内部 id 当名字': host.includes('未识别账号'),
  'host 会话清理的三个区间能落盘（sessionCleanup 之外还有 batch/delay/gap）':
    host.includes('cleanupBatch') && host.includes('cleanupDelayMs') && host.includes('cleanupGapMs'),
  'host 清理区间走 normalizeCleanupRange 做边界收敛（滑块越界也不会写出非法值）':
    host.includes('normalizeCleanupRange'),
  'client 清理模式旁提供三个区间滑块（攒够数量 / 最长等待 / 删除间隔）':
    client.includes('攒够数量') && client.includes('最长等待') && client.includes('删除间隔'),
  'client 三滑块初始隐藏（只有「延迟」模式才显示）': client.includes('cleanupRanges'),
  'client 说明了取值随机（防止删除时机有固定规律）': client.includes('每次在区间内随机抽'),
  'client 说明了删除间隔只作用于逐个删除': client.includes('一下子连发几十个删除请求'),
  'host 伪标记清单是数据驱动的（加名字不用改正则，改错也看得见）':
    host.includes('IMITATED_MARKER_TAGS'),
  'host 伪标记清单里含 ide_result_status（模型自造的那个，实测漏过一次）':
    host.includes('ide_result_status'),
  'host 仍保留原有伪标记 ds_system（老现场不能回退）': host.includes('ds_system'),
  'host 工具目录超预算时必须列出被省略的工具名（不许静默丢弃）': host.includes('NOT described above'),
  'host 工具目录省略时明确要求「别猜参数」': host.includes('do NOT guess'),
  'host 的省略兜底会真的把工具名拼进提示（不是只写一句"省略了"）':
    /omittedNotice[\s\S]{0,600}?names\.join/.test(host),
  // ⚠️ 这条**只在兜底函数附近扫**，不用全文 `!includes(...)`：
  // lib 保留注释，而源码注释里为了说明"旧写法是错的"自然会引用旧那句话，
  // 全文扫会把它误判成"退回了旧实现"（0.6.2 真踩过一次）。
  'host 的省略兜底没退回旧那句「remaining tools omitted for length」':
    !/omittedNotice[\s\S]{0,400}remaining tools omitted/.test(host),
  // 0.6.3：限流之后"任务自己接下去"依赖这两条 —— 少任何一条都会退回"用户手点继续"。
  'host 适配器给出了重试策略（返回 undefined ⇒ 退回 dsh-llm 的 10s 上限 ⇒ 限流不再自动重试）':
    /providerRetryPolicy\([^)]*\)\s*\{\s*return RETRY_POLICY/.test(host),
  'host 的重试策略上限覆盖了我们的最大限流退避（只改一边就会又"放弃重试"）':
    /maxDelayMs:\s*MAX_THROTTLE_RETRY_MS/.test(host),
  // 0.6.8：凭证被服务端作废（AUTH）之后"自己换号接下去"依赖这三处接线。
  // 少任何一处 ⇒ 那一条路径上 AUTH 只会报错停住（现场：只能手动切号）。
  // ⚠️ 数量断言而不是"存在即可"：三条路径各在一处，只接一条正是最容易犯的漏（见记忆里的
  //    "新增分类判据后每个消费点都要跟着改"）。
  'host 的三处 AUTH 抛出点都接了 canFailover("auth")（HTTP 401 / 信封 40003 / 已知失效拦截）':
    // ⚠️ 两种调用形态都要认：webapi 里是本地闭包 `canFailover("auth")`，
    //    adapter 里是可选注入 `canFailover?.("auth")`。只写 `?.` 会把前两处漏掉。
    (host.match(/canFailover\??\.?\("auth"\)/g) ?? []).length >= 3,
  'host 里两档 AUTH 退避的语义没写反（换号那档比放弃那档小）':
    (() => {
      const num = (name) => {
        const m = new RegExp('const ' + name + ' = ([\\d_]+)').exec(host)
        return m ? Number(m[1].replace(/_/g, '')) : NaN
      }
      const swap = num('AUTH_FAILOVER_RETRY_MS')
      const giveup = num('AUTH_GIVEUP_RETRY_MS')
      return Number.isFinite(swap) && Number.isFinite(giveup) && swap > 0 && giveup > swap
    })(),
  // 0.6.5：策略字段必须是**扁平**的。0.6.3 写成了 `backoff: {…}` 嵌套，而 adapter 返回的对象
  // **不经 dsh-llm 的 resolveRetryPolicy 规范化** ⇒ 三个延迟字段在运行期全是 undefined
  // ⇒ 本地退避算出 NaN ⇒ 事件写不进会话日志（DSH 拒收非有限数）⇒ **整轮 UNKNOWN 报错死掉**。
  // 这就是"自己停下来"的根因；上面那条 `maxDelayMs: MAX_…` 的正则**守不住它**（嵌套时照样命中）。
  // ⚠️ 所以这里**不看文本形状，而是把产物里的定义抽出来真求值**（产物不导出 RETRY_POLICY，
  //    只能抽；抽出来的东西按 JS 语义跑，嵌套/改名/内联错都逃不过）。
  'host 的重试策略在运行期真的解析成有限数（嵌套 backoff ⇒ 三个延迟字段全 undefined ⇒ 退避 NaN）':
    (() => {
      const decl = (name) => {
        const m = new RegExp('const ' + name + ' = ([\\s\\S]*?);\\n').exec(host)
        return m ? m[1] : null
      }
      const literal = /const RETRY_POLICY = Object\.freeze\(\{[\s\S]*?\n\}\)/.exec(host)
      if (!literal) return false
      const parts = ['FAILOVER_RETRY_MS', 'THROTTLE_MAX_MS', 'MAX_THROTTLE_RETRY_MS'].map(decl)
      if (parts.some((p) => p === null)) return false
      const script = [
        `const FAILOVER_RETRY_MS = ${parts[0]};`,
        `const THROTTLE_MAX_MS = ${parts[1]};`,
        `const MAX_THROTTLE_RETRY_MS = ${parts[2]};`,
        literal[0],
        'return RETRY_POLICY;',
      ].join('\n')
      let policy
      try {
        policy = new Function(script)()
      } catch {
        return false
      }
      const finite = ['initialDelayMs', 'maxDelayMs', 'jitterRatio'].every((k) =>
        Number.isFinite(policy[k]),
      )
      return (
        finite &&
        policy.mode === 'normal' &&
        policy.maxRetries === 5 &&
        Array.isArray(policy.retryableCodes) &&
        policy.retryableCodes.includes('RATE_LIMIT') &&
        // 0.6.8：AUTH 也要在列。少了它 ⇒ 那条"能换号就 5s 重发"的短退避永远走不到
        // ⇒ 死号上只会报错停住（现场：凭证被服务端作废后只能手动切号）。
        policy.retryableCodes.includes('AUTH') &&
        // 上限必须比 dsh-llm 的默认 10s 更宽，且覆盖现场实测的 49208（否则又会"放弃重试"）
        policy.maxDelayMs > 10_000 &&
        policy.maxDelayMs >= 49_208 &&
        policy.initialDelayMs <= policy.maxDelayMs
      )
    })(),
  'host 启动闸门时 min/max 成对传入（漏传 max 会让随机区间变成固定间隔）':
    /maxIntervalMs:\s*\w+\?\.maxRequestIntervalMs/.test(host),
  // ── 0.6.6：网络类失败 ≠ 账号失效（一次休眠曾把 9 个账号标成"需要重新登录"，
  //    点「重登」还被清掉登录态 ⇒ 被迫重敲手机号 + 验证码）────────────────────
  // 值断言：把产物里的 planRelogin 抽出来**真跑三态**（文本断言守不住"分支写反"）。
  'host 的重登三态判据正确（探活通过⇒一键恢复；网络类⇒不清；授权失效⇒才清）':
    (() => {
      const m = /function planRelogin\(probe\) \{[\s\S]*?\n\}/.exec(host)
      if (!m) return false
      let plan
      try {
        plan = new Function(`${m[0]}\nreturn planRelogin;`)()
      } catch {
        return false
      }
      return (
        plan({ ok: true }) === 'already-valid' &&
        plan({ ok: false, errorKind: 'transport' }) === 'network' &&
        plan({ ok: false, errorKind: 'auth' }) === 'fresh-login' &&
        // 探不了（凭证不可用 / 抛错）⇒ 按原语义走全新登录
        plan(undefined) === 'fresh-login'
      )
    })(),
  // 值断言：错误串必须沿 cause 链 —— 只留最外层就是一句没用的 "fetch failed"
  'host 的错误说明会带上 cause（否则只剩一句 fetch failed，分不清休眠还是断网）':
    (() => {
      const m = /function describeError\(error\) \{[\s\S]*?\n\}/.exec(host)
      if (!m) return false
      let describe
      try {
        describe = new Function(`${m[0]}\nreturn describeError;`)()
      } catch {
        return false
      }
      const cause = Object.assign(new Error('net::ERR_NETWORK_IO_SUSPENDED'), {
        code: 'net::ERR_NETWORK_IO_SUSPENDED',
      })
      const text = describe(Object.assign(new TypeError('fetch failed'), { cause }))
      return text.includes('fetch failed') && text.includes('ERR_NETWORK_IO_SUSPENDED')
    })(),
  'host 只把授权类失败写进 lastVerifyError（网络类写 lastCheckError，且不覆盖授权结论）':
    /lastVerifyError: failure,\s*lastCheckError: void 0/.test(host) &&
    /\{ lastCheckError: failure \}/.test(host),
  'host 重登前先探活（能用就直接恢复，不打开登录窗口）':
    /const plan = planRelogin\(probe\)/.test(host) && host.includes('alreadyValid: true'),
  'host 面板能拿到网络类失败字段（否则界面无从区分"需要重登"与"未能校验"）':
    host.includes('lastCheckError: record.lastCheckError'),
  'host 适配器配置也带上 maxRequestIntervalMs': host.includes('maxRequestIntervalMs: gate.settings().maxRequestIntervalMs'),
  'host 状态回传也带上 maxRequestIntervalMs': /maxRequestIntervalMs:\s*adapterConfig\.maxRequestIntervalMs/.test(host),
  'host 会剥掉孤立的工具调用标记残片（`</|DSML|calls>` 那类漏上屏过）': host.includes('stripStrayToolMarkup'),
  'host 认证响应有形状校验（反爬页不会被当成验证通过）': host.includes('classifyAuthEnvelope'),
  'host 写凭证不再先删目标文件（Windows rename 可直接覆盖）': !/rmSync\(file,\s*\{\s*force:\s*true\s*\}\)\s*\n\s*renameSync/.test(host),
  'host 账号路径拼装带 id 安全校验（防路径穿越）': host.includes('assertSafeAccountId'),
  'host 调用上报带「发起时的账号 id」（防飞行途中切号记错人）': /accountId:\s*accountIdAtStart/.test(host),
  'host 批量清理只在同账号下用（混号退化为逐个删）': host.includes('sameAccount'),
  'host 有长任务保护（连续跑满阈值强制长休）': host.includes('长任务保护') && host.includes('longRunThreshold'),
  'host 保留并规整 cookie 过期信息（老记录没有该字段也要能读出来）':
    host.includes('normalizeCookieMetaList') && host.includes('pickCookieMeta') && host.includes('cookieMeta'),
  'host /accounts 回传 cookieMeta（界面才知道该说"未记录"还是"全是会话级"）':
    host.includes('cookieMeta: record.cookieMeta'),
  'host 提供「重新登录这个账号」的路由': host.includes('login/relogin'),
  'host 探活结果里带 cookie 寿命摘要': host.includes('cookieLife'),
  'client 用 describeCookieLife 展示 cookie 寿命': client.includes('describeCookieLife'),
  'client 账号卡的失败徽章是行动指令「需要重新登录」（不是只写"校验失败"）':
    client.includes('需要重新登录'),
  'client 失败账号上有「重新登录这个账号」按钮，且走 relogin 路由':
    client.includes('重新登录这个账号') && client.includes('login/relogin'),
  'client 为失败那一行提供了样式': client.includes('dsw-account-fix'),
  // 0.6.15：这条原来守的是"界面上要补一句解释 cookie 过期时间不是登录态寿命"。
  // 用户反馈那句解释又长又没用（"不照样还是几个小时就需要重登嘛"）⇒ 改成**从根上不显示那个数字**。
  // 断言的**意图没变**（别让人把 cookie 到期读成登录态寿命），手段变了：从"解释"变成"不显示"。
  'client 的 cookie 摘要只报构成，不再显示天数/cookie 名':
    client.includes('describeCookieLife') &&
    !client.includes('Cookie 过期') &&
    !client.includes('会话级 = 浏览器关掉就没了') &&
    !client.includes('这是浏览器侧的上界'),
  // 断"关于页有这三块"，别绑标题原文 —— 0.5.0 把标题从「为什么没有自动换号」改成了「关于自动换号」
  // （功能早就加了，旧标题与现实矛盾），绑原文的断言会因为一次文案纠正而假红。
  'client 关于页（检查更新 + 数据位置 + 风险说明）':
    client.includes('检查更新') && client.includes('数据位置') && client.includes('关于「自动换号」'),
  // 断安全边界：自动换号默认关闭，不能用账号轮换继续请求或解除服务端限制。
  '源码安全说明警告自动换号默认关闭且不能绕过服务限制':
    srcAccounts.includes('自动换号默认关闭') &&
    srcAccounts.includes('切换账号不会解除服务端限制') &&
    srcAccounts.includes('不要依靠账号轮换继续请求'),
  'client 未登录时说明可用登录路径': client.includes('调试协议，自动读取凭证'),
  'client 模块 id 正确': client.includes('id: "dsh-deepseek-web-login"'),
  'client 槽位名合法': client.includes('settings.section'),
  // F14：spawn 的异步错误必须有监听 —— 否则 ENOENT/EACCES 会变成未捕获异常带崩宿主
  'host 监听浏览器启动的异步错误': host.includes('spawnError'),
  // 会话复用：常量会被打包内联，断言会存活的行为标记（见 grep 实测 2 处）
  'host 有会话复用（同一会话多轮共用）': host.includes('reuseSlot') && host.includes('retireSession'),
  // 提示词卫生：不再写出私有标记的字面量。
  // ⚠️ 断言「产物里没有某串」前先 grep 确认基线：`DSML|>` 在产物里实测 0 处（只出现在旧提示词里），
  //    而 `DSML|` 仍有若干处（正则源码里就是那样写的），所以不能拿它做否定断言。
  'host 提示词不再写出私有标记字面量': !host.includes('DSML|>') && host.includes('the private delimiter-prefixed variants'),
  // prompt 上限既可调、也真的被 adapter 读取（别只做了界面）
  'host 的 prompt 上限可调且落到 adapter': host.includes('maxPromptCharsBounds') && host.includes('clampMaxPromptChars'),
  // 真实用量的**调用点**（断言调用点，别只断言字段名）：审计 N06 改成逐轮记账 ——
  // 有 total 的轮次用真值并减掉输出估算，没上报的轮次退回按字符估算。
  // 旧实现是「整次调用二选一」，只要一轮有值，其它轮的输入就从账本消失了。
  // 注意：`round.total !== undefined` 会被打包器改写成 `!== void 0`，所以断言的是
  // 「无上报轮次仍退回估算」这个行为标记 —— 旧实现里 `estimateTokens` 只吃整次的 prompt。
  'host 逐轮记账真实 token（无值轮次仍计入估算）':
    host.includes('usageRounds.push(roundUsage)') && host.includes('estimateTokens(round.prompt)'),
  // 审计 N03：伪系统标记的剥离必须是**有状态**的流式过滤器（跨 push 维持标签/围栏状态），
  // 无状态纯函数在「开始标签、正文、结束标签落在不同 push」时会失效。
  'host 用有状态过滤器剥伪标记（流内 + 轮末残余）':
    host.includes('systemMarkerFilter.push(guarded.text)') &&
    host.includes('systemMarkerFilter.push(drained.text)') &&
    host.includes('systemMarkerFilter.flush()'),
  // 审计 N05：官方资源下载统一白名单 + 拒绝重定向 + 分块限字节
  'host 官方资源下载有白名单/拒绝重定向/限字节':
    host.includes('readOfficialResource') &&
    host.includes('redirect: "error"') &&
    host.includes('资源超过字节上限'),
  // 审计 N05 的核心：下载/编译失败必须连「已解析的地址」一起清，
  // 否则会一直对着坏地址打，"保留 discovery 能力"等于没用
  // 🔴 0.6.42：wasm 已不再在 Node 侧加载 ⇒ `loadWasmModule`/`wasmModuleCache` 随之退役、
  //   被 tree-shake 出产物 ⇒ 原来那条「失效时清缓存」在**产物里**已无从断言（判据失效）。
  //   现在守的是**还活着的那一半**：地址缓存（`resolvedWasmUrl`）仍在，
  //   且「地址发现」这条路（discoverWasmUrl）不能因为不做 Node 求解就一起被砍掉 ——
  //   页面内求解仍然需要 wasm 地址。
  'wasm 地址发现仍可用（页面内求解也要它；Node 侧加载已退役）':
    /discoverWasmUrl|find\(decode\(await readOfficialResource/.test(srcWebapi) &&
    /resolvedWasmUrl/.test(srcWebapi),
  // 审计 N02：迟到的 /status 校验只能刷元信息，不能切号/复活已删账号。
  // 断言调用点特征 —— 注意 `item.token === auth.token` 这类比较在产物里有 3 处
  // （upsertAccount 内部也有），只拿它做断言会被库内部代码骗过；
  // `unverified: void 0` 只出现在这一处（探活模块用的是 lastVerifyError）。
  'host 迟到的 /status 校验只刷元信息、不切号':
    host.includes('listAccounts().find((item) => item.token === auth.token)') &&
    host.includes('unverified: void 0'),
  // 审计 F04：可信校验拿到的 user.id 必须落成去重键，否则同账号重登会堆重复。
  // 三个调用点：凭证落库前（withVerifiedIdentity）、记录已在库里（refreshVerifiedIdentity）、
  // 去重时兼容旧记录（只有 user.id 没有 serverId）。
  'host 可信校验后的身份归一（user.id → serverId）':
    host.includes('withVerifiedIdentity(auth, check.user)') &&
    host.includes('refreshVerifiedIdentity(target.id, target.token, check.user)') &&
    host.includes('!item.serverId && item.user?.id === serverId'),
  // 审计 F06：图片缓存要有账号作用域（切号清空）、真的淘汰过期项、写入时校验作用域
  'host 图片缓存按账号隔离并淘汰过期项':
    host.includes('uploadCache.useScope(auth.token)') &&
    host.includes('uploadCache.prune()') &&
    // 守的是"写缓存时带上 scope"（账号隔离）这个行为，不绑内部变量名：
    // 0.1.66 把局部变量改名成 uploadedFile（避免与调用方那个同名结果混淆），
    // 用 \w+\.fileId 就不必为了改名去动断言。
    /uploadCache\.set\(key,\s*\w+\.fileId,\s*Date\.now\(\),\s*scope\)/.test(host),
  // 审计 F10：建连阶段必须有整体期限，而且**等待本身要可取消** ——
  // abort 只对"肯配合 signal 的传输"立即生效，所以 openCompletion 也被包进了 wait()。
  // 断言调用点：`params.connectTimeoutMs`（3 处读取）+ `await wait(openCompletion(`
  // （拿掉 wait 包装这条立刻红 —— 那正是"限时形同虚设"的形态）。
  'host 建连期限可注入且等待可取消（wait 包住 openCompletion）':
    host.includes('params.connectTimeoutMs') && host.includes('await wait(openCompletion('),
  // 审计 F10：收尾要归还**本次创建过的全部会话** —— 超时/取消会放弃进行中的建连，
  // 它之后才返回的会话必须有人认领（旧实现只管最后那一个 sessionId）。
  'host 收尾归还本次创建的全部会话':
    host.includes('finalized = true') && host.includes('for (const id of owned)'),
  // 审计 F08：登录轮询必须是 startCapturePoll（串行 + 至多提交一次）。
  // `committed = true;` 在产物里有 2 处（成功路径 + fail-open 路径），正是"先占位再提交"。
  'host 登录轮询串行且至多提交一次':
    host.includes('function startCapturePoll(') &&
    host.includes('stopPolling = startCapturePoll(') &&
    host.includes('committed = true;'),
  // 审计 F23：诊断只落元信息（长度 + sha256），且写在 DSH_HOME 下
  'host 丢弃载荷只记元信息（不落原文）':
    host.includes('rejected-meta.jsonl') && host.includes('sha256: createHash'),
  // 审计 F21：迁移成功后删掉旧凭证（不再留 .migrated-* 明文副本），失败可查
  'host 迁移成功后删掉旧凭证':
    host.includes('rmSync(legacy)') && host.includes('legacyMigrationError'),
  // 审计 F19：hours 取整；间隔按「本次开始 − 上次结束」算
  'host 台账 hours 取整且间隔按结束时刻算':
    host.includes('Math.floor(input)') && host.includes('entry.at - entry.ms - lastEnd'),
  // 账号备份现在由宿主直接写盘，client 不再把凭证内容交给 File System Access writable。
  'client 账号备份只请求宿主路径，不携带另存为凭证写入逻辑':
    client.includes('/accounts/export') && !client.includes('showSaveFilePicker') && !client.includes('abort(error)'),
  // 审计 F16：请求体超限给结构化错误；路径导入只接受普通文件
  'host 请求体超限给结构化错误': host.includes('请求体过大（上限'),
  'host 路径导入只接受普通文件': host.includes('不是普通文件'),
  // 审计 F15：CDP 协议错误要 reject；页面筛选按 origin 严格比较
  'host CDP 协议错误要 reject': host.includes('CDP 错误'),
  // 注意：DS_BASE 会被打包器**内联**成字面量，所以这里断的是内联后的形态 ——
  // 它比断 DS_BASE 更强：同时验证了「用 origin 比较」和「比的是正确的域名」。
  'host CDP 页面筛选按 origin 严格比较':
    host.includes('new URL(String(target.url)).origin === "https://chat.deepseek.com"'),
  'client 有 prompt 上限旋钮': client.includes('prompt 上限') && client.includes('maxPromptChars'),
  // 断言「调用点」而不是字段名（改完要重启才生效 = 白做；只断言字段名会被库内部代码骗过）
  'host 保存后即时推给 adapter（不必重启）': host.includes('adapterConfig.maxPromptChars = applied.maxPromptChars'),
  // 跨行伪标记（模型复述的工具结果）要被剥掉
  'host 会剥掉跨行的伪标记': host.includes('LONG_MARKER_TAGS') && host.includes('insideFence'),
  // 退化块（开标签+闭合标签、无 invoke）不再当正文透出。
  // ⚠️ 0.6.37：原断言的正则 `/\|dsml-\)\(\?:dsml-\)\?/` **绑死了旧的双可选结构**
  // （`DSML_PREFIX?` 紧跟 `(?:dsml-)?`）—— 那正是 0.6.37 修掉的错误结构：两个片段各自可选
  // 会让整组可空 ⇒ 无前缀的 `<invoke>` 也被匹配 ⇒ 正文里正常讨论的标签被吞。
  //
  // 改守**意图**（前缀两种变体都在 + 存在"非可选"写法），**不再逐字符比对前缀字符串**：
  // 打包器把单引号改写成双引号，且产物里 `\\s` 是**两个字符**（反斜杠+s），
  // 在正则里写 `\\s` 或 `\\\\s` 都不等于它 —— 逐字符比对纯属自找麻烦。
  'host 会剥掉 DSML 裸包裹标签':
    host.includes('stripStrayToolMarkup') &&
    /DSML_PREFIX_BODY\s*=\s*['"][^'"]*DSML[^'"]*dsml-[^'"]*['"]/.test(host) &&
    /DSML_PREFIX_ONLY\s*=\s*`\(\?:\$\{DSML_PREFIX_BODY\}\)`/.test(host),
  // F24：思考续段不得被当成正文（`response/fragments/-1/content` 在 fragments 为空时要跟随 sink）。
  // 断言两处修改的**调用点形态**：① 无 fragment 的分支里先判 sink；
  // ② `sink` 不被无条件覆盖成 'fragments'（否则第一处修复会被紧接着的续段抵消）。
  // 注：产物里 `keepChannel` 常量已被 esbuild 内联，必须按内联后的形态匹配。
  'host 思考续段的通道归属（F24）':
    /if \(!fragment\) \{\s*if \(sink === ["']thinking["']\)/.test(host) &&
    /fragments\.length === 0 && \(sink === ["']thinking["']/.test(host),

  // 2026-09-14：退出时会泄漏「正在复用的那个会话」（每次运行必留一个，实测堆了几十个）。
  // 三块缺一不可：① 退出时退役复用槽（按**调用点**匹配，不是函数定义）；
  // ② 欠删会话落盘；③ 启动补删（调用点）。删成功才销账由 deleted 事件承担。
  'host 退出收尾 + 欠删落盘 + 启动补删（防退出泄漏）':
    host.includes('disposeSessionReuse();') &&
    host.includes('sessions-in-use.json') &&
    /runStartupSweep\(\{/.test(host) &&
    // 注：打包器会把字符串字面量统一成双引号，所以别写死单引号
    /kind:\s*["']deleted["']/.test(host),

  // 2026-09-14：清理设置曾被设置页的下一次保存静默抹掉（闸门没初始化这几个字段）。
  'host 把清理设置一起存进闸门（不再被保存冲掉）':
    /sessionCleanup:\s*cleanupMode,\s*cleanupBatch:\s*cleanupBatchRange/.test(host) &&
    /cleanupDelayMs:\s*cleanupDelayRange/.test(host),

  // F25（2026-09-14）：首帧快照丢失时整段思考上屏。
  // 断言按**调用点**写，不是只匹配字段名 —— 库里出现 `orphanBuffer` 只说明变量在，
  // 真正要保证的是「生产链路把思考开关传进了状态机」以及「两处结算点都在」。
  'host 思考续段的暂存与结算（F25）':
    // ⚠️ 这处是整条修复的开关：测试里是自己传的，覆盖不到生产调用点，
    //    所以必须由产物断言守住 —— 漏传了，F25 在生产里等于没修。
    //    0.1.62 起这里还多传了 onResponseMessageId（链式投喂要首帧的 message_id），
    //    所以锁「调用点前缀 + thinkingEnabled 仍在」，不再要求整对象只有这一个键。
    /parseWebSse\(body, \{[\s\S]{0,160}?thinkingEnabled:\s*params\.thinkingEnabled/.test(host) &&
    // 两处结算点：快照（迟到快照）+ APPEND（第一个 fragment 出现）
    /settleOrphans\(out, fragments\[0\]\.type\)/.test(host) &&
    /settleOrphans\(out, fragment\.type\)/.test(host) &&
    host.includes('orphanBuffer'),

  // F26（2026-09-14）：内部用途（标题生成 / 上下文压缩）不得触发自动续写。
  // 实测 13 个会话里 11 个标题是重复垃圾（"在吗在吗在吗"、"安装 archify skills"×3 …）。
  // 同样按**调用点**写：eligible 判定里必须真的带上用途白名单。
  'host 内部用途不得触发自动续写（F26）':
    /allowsAutoContinue\(options\?\.purpose\)\s*&&/.test(host) &&
    /allowsAutoContinue\(purpose\)[\s\S]{0,140}?chat/.test(host),

  // F27（2026-09-14）：收尾兜底归正文（避免把回答吞进思考）+ 思考耗时作为通道证据。
  'host 收尾兜底归正文 + 思考耗时作证据（F27）':
    /settleOrphans\(out, ["']THINK["']\)/.test(host) &&
    /sawData && orphanBuffer[\s\S]{0,500}?directText \+= text[\s\S]{0,40}?emitText\(out, text\)/.test(host),

  // F28（2026-09-14）：兜底加思考包装判据 —— <analysis>/<summary> 等标签的孤儿归思考
  // （实测 [998]：27397 字整块是 analysis+summary 复盘）；帧落盘取证开关默认关、env 控制。
  // 断言仍按**调用点**：标签判据必须出现在 finish 兜底的分支里，而不是仅存在常量。
  'host 孤儿思考包装判据 + 帧落盘取证开关（F28）':
    /sawData && orphanBuffer[\s\S]{0,500}?THINKING_WRAPPER_RE\.test\(text\)[\s\S]{0,120}?emitThinking\(out, text\)/.test(host) &&
    /DSH_WEB_LOGIN_DUMP_SSE/.test(host) &&
    /appendFileSync\(dumpPath/.test(host),

  // F29（2026-09-14）：短回答（<40 字）不判句中被截；内部用途收尾日志分档
  // （旧文案"额度已用尽"在白名单拦截时也打，误导排查）；续写轮丢弃给可见提示。
  'host 短回答下限 + 日志分档 + 丢弃可见提示（F29）':
    /trimmed\.length < 40\) return false/.test(host) &&
    /purpose=\$\{String\(options\?\.purpose\)\}/.test(host) &&
    /被丢弃，该调用未执行/.test(host),

  // 0.1.61（2026-09-14）：账号「能不能用」的可见性 —— 三处都按**调用点**断言。
  // ① 探活成功显式清 unverified（否则"未校验"标永久粘住：实测 5/5 全挂、
  //    连刚校验过的那个也挂着，信息量归零）；② AUTH 失败立刻回写 lastVerifyError
  //    （否则切到死号时界面完全静默，用户只看到一条报错）；
  // ③ 切号前先探活，失败带 needsRelogin 拦下（别让用户白切一轮）。
  'host 账号登录态可见性三处接线（0.1.61）':
    /lastVerifiedAt:\s*at[\s\S]{0,80}?unverified:\s*false/.test(host) &&
    // 0.2.0（F2）：AUTH 不再直接写 lastVerifyError —— 先 validateAuth 复核，
    // 确认失效的回调里才落。守"复核在前、落盘在后"这个顺序。
    /info\.code\s*===\s*["']AUTH["'][\s\S]{0,240}?validateAuth\(/.test(host) &&
    /info\.code\s*===\s*["']AUTH["'][\s\S]{0,1200}?lastVerifyError:\s*\{/.test(host) &&
    /probeOnce\(target[\s\S]{0,700}?needsRelogin/.test(host),

  // 0.1.62（2026-09-14）：链式投喂 —— 这四条都是**接线**，纯函数测试守不住。
  // ① 请求体的 parent 与 prompt 必须来自决策结果（写死 null 就退化成永远全量）；
  // ② 决策必须带上当前模式与结构化 prompt（promptParts 漏传 = 静默退化成全量）；
  // ③ 首帧 ready 里的 response_message_id 要真的被交出去（拿不到就没有 parent 可指）；
  // ④ 只有「跑完 + 未污染 + 拿到 id」才把链接上（否则下一轮会续到不存在的父消息上）。
  'host 链式投喂的四处接线（0.1.62）':
    /parent_message_id:\s*feed\.parentMessageId/.test(host) &&
    /prompt:\s*feed\.prompt/.test(host) &&
    /mode:\s*currentContextMode\(\)/.test(host) &&
    /promptParts:\s*\{[\s\S]{0,160}?entries:\s*promptParts\.entries/.test(host) &&
    /typeof d\.response_message_id === ["']number["'][\s\S]{0,80}?onResponseMessageId/.test(host) &&
    // 0.6.12：链改成按 DSH 会话分槽的 Map（`contextChains.set(slotKey, {...})`），
    // 断言的**意图**不变：跑完且拿到 response id 才把那一条链接上。
    // 0.6.16：判据从裸 `complete` 改成 `roundOk`（= complete || 服务端显式终态）。
    // 意图不变（跑完且拿到 response id 才把链接上），但"跑完"的定义必须包含显式终态 ——
    // 只认 complete 会把成功的一轮判成没跑完（现场 bug：每轮新建会话 + 旧会话被删）。
    /sentFeed\?\.next && roundOk && !poisoned[\s\S]{0,200}?contextChains\.set\([\s\S]{0,80}?parentId: responseMessageId/.test(host) &&
    // 牙齿：不许退回"只认 complete"的老写法；`roundOk` 必须是 complete 与显式终态的并集。
    /const roundOk = complete \|\| sawTerminal/.test(host) &&
    /kind === ["']finish["']/.test(host) &&
    host.includes('context-feed.json'),

  // ── 0.2.0 ────────────────────────────────────────────────
  'host 的探活解析 users/current 的限流状态（chat.is_muted / mute_until，F1）':
    /chat\?\.mute_until \?\? payload\?\.mute_until/.test(host) &&
    /is_muted === true/.test(host),
  'host 的探活把限流状态写回账号记录（is_muted=false 时清标记）':
    /outcome\.limit\.muted && outcome\.limit\.untilMs[\s\S]{0,80}?observedAt: at/.test(host),
  'host 的 AUTH 复核：探活通过则不标记（端点级误判有出口）':
    /verdict\.ok[\s\S]{0,200}?按端点级误判处理，不标记失效/.test(host),
  'host 的 busy 判据不再误吃英文限流文案（R6，"try again later" 已剔除）':
    /being generated\|请稍后再试\|稍后再试\|正在生成/.test(host) &&
    !/being generated\|try again later/.test(host),
  'host 的图片引用按内容 key 记账（refKeys 与 refFileIds 平行，sentRefIds 不再认 fileId）':
    /key: params\.refKeys\?\.\[index\] \?\? id/.test(host) &&
    /refKeys: rounds === 0 \? uploaded\.keys : \[\]/.test(host),
  'client 的台账卡片渲染按账号用量（F3，byAccount + 账号名映射）':
    client.includes('byAccount') && client.includes('按账号') && client.includes('nameOf'),


  // 客户端：（宿主路由 + 客户端按钮都在），否则用户点不到。
  'client/host 上下文投喂设置可切换（0.1.62）':
    /route === ["']\/context-mode["']/.test(host) &&
    /writeContextModeSetting\(wanted\)/.test(host) &&
    /applyContextMode\(/.test(host) &&
    client.includes('链式投喂（只发增量）') &&
    // 打包器把字符串字面量统一成双引号，别写死引号形式（老坑）
    /api\(["']\/context-mode["']/.test(client) &&
    /renderContextStatus = \(/.test(client),

  // 0.1.63（2026-09-15）：三处修正，都是"看不见但会让人误判"的那类。
  // ① 客户端读的层级必须与宿主返回一致（`/status` 的字段在 `config` 里；0.1.62 读顶层 = 死代码）；
  // ② 链状态只在链式模式下回（否则界面会出现「每轮全量 + 链式正在跑」）；
  // ③ 切到全量时链立刻作废（否则以后切回链式会从一个过期父消息续链）；
  // ④ 决策原因要真的上报一次（无它则链式在日志里完全不可见）。
  'host/client 链式投喂可诊断性与状态一致性（0.1.63）':
    /const cfg = status\.config/.test(client) &&
    /cfg\?\.contextMode/.test(client) &&
    !/status\.contextMode/.test(client) &&
    /contextMode === ["']chained["'] \? contextChainInfo\(\) \?\? null : null/.test(host) &&
    /contextMode === ["']full["']\) resetContextChain\(\)/.test(host) &&
    /feed\.reason !== lastFeedReason/.test(host) &&
    // 0.6.23：`chained` 改按 reason 判 —— 重发全量现在也挂在链尾（parent != null），
    // 拿 parent 判会把"这一轮重发了全量"报成 chained=true（日志会说谎）。
    /params\.onContextFeed\?\.\(\{[\s\S]{0,200}?chained: feed\.reason === "chained"/.test(host) &&
    /onContextFeed: \(report\)/.test(host) &&
    host.includes('链式投喂退回全量重发（原因='),

  // 0.1.64（2026-09-15）：界面可读性 —— 报错要醒目、重要提示要有标注、
  // 文案里不许有 markdown 星号（界面是纯文本，会原样显示成 **xxx**）。
  // 断言打在**产物**上：样式判定与 append 接线都在 client.js 里，纯源码检查守不住打包后的形态。
  'client 反馈节点自动醒目 + 徽章标注 + 无 markdown 星号（0.1.64）':
    /createMsgNode/.test(client) &&
    /失败\|错误\|无法\|不对(\|⚠️)?\/\.test\(text\)/.test(client) &&
    /dsw-msg err/.test(client) &&
    /append\(accountsMsg\.node\)/.test(client) &&
    client.includes('✅ 当前') &&
    client.includes('❔ 未校验') &&
    client.includes('⏳ 限制记录至') &&
    client.includes('❌ 需要重新登录') &&
    client.includes('⚠️ 导出的备份文件就是可完整登录的凭证') &&
    !/\*\*可完整登录的凭证\*\*/.test(client) &&
    !/\*\*按字符估算\*\*/.test(client),

  // 0.1.65（2026-09-15）：重新登录必须**原地更新那一条记录**。
  // 用户实测：点「重新登录这个账号」→ 重登成功 → 库里多出一条同名账号、旧那条还挂着
  // 「需要重新登录」。四处接线缺一不可，故按调用点断言。
  // 0.1.66（2026-09-15）：图片引用去重 + 图丢了要可见。
  // 三条都是接线级行为，纯函数测不到（真实上传要 PoW+网络），按**调用点**断言。
  // 0.1.68：上传文件名必须声明受支持的图片类型
  // （服务端按**后缀**判类型；宿主给 tool/result 的 name 是纯 sha256）
  'host 上传文件名归一为 imageUploadName（按调用点匹配）':
    // 守调用点：归一后的名字要真的传进上传参数，且入参来自宿主给的 ref.name
    /name:\s*imageUploadName\([^)]*ref\.name/.test(host) &&
    // 两张表进了产物才算函数体真的在（否则上面那句可能只是"看起来对了"）
    host.includes('IMAGE_EXT_BY_MEDIA_TYPE') &&
    host.includes('KNOWN_IMAGE_EXT'),

  'host 图片引用去重 + 失败回传 + 上传可注入（0.1.66）':
    // 去重必须发生在遍历 refs 的循环里（而不是别处的同名字段）
    /for \(const ref of refs\) \{[\s\S]{0,140}?seen\.has\(key\)\) continue;[\s\S]{0,80}?unique\.push\(ref\)/.test(host) &&
    // 上传失败要随结果一起回传原因（否则调用方无从告知）
    // 0.1.77：改成先收集进 notices（可能要同时带上「截断了 N 张」那条）再一次性回传，
    // 所以别断 `notice: imageNotice(...)` 那个旧形态 —— 按意图断两件事：
    // 失败原因确实进了 notices，且 notices 真的被回传。
    // 0.1.80：函数又多了一个参数（skipped 张数）⇒ 这里**别断参数个数**，`[^)]*` 容忍它。
    // 又栽了一次，病根和前几次一样：把"当时的形态"当成了期望值。
    /notices\.push\(imageNotice\(failures\.length,\s*failures\[0\][^)]*\)\)/.test(host) &&
    /notice:\s*notices\.join\(/.test(host) &&
    // 注入点：缺省才走真实上传（生产调用点必须真的读这个 dep）
    /deps\.uploadImage\s*\?\?\s*uploadImageFile/.test(host),

  // 0.1.66：面板文案是纯文本 —— `**系统代理**` 会被原样显示成带星号。
  // 0.1.64 只扫了 client/cookies，host 侧这处一直漏着（界面截图上看不出，得读源码才发现）。
  'host 传输层提示没有 markdown 星号（0.1.66）':
    host.includes('Chrome 网络栈会跟随「系统代理」') &&
    !/跟随\*\*系统代理\*\*/.test(host),

  'host 图片丢失要写进正文（0.1.66）':
    // 提示必须在流开始处作为正文首段吐出去（设置页不会自动弹，正文是唯一保证可见的通道）
    /if \(uploaded\.notice\) \{[\s\S]{0,160}?blockType:\s*["']text["']/.test(host) &&
    /没能传给模型/.test(host) &&
    /本轮回答只基于文字内容/.test(host),

  // 0.1.66：续写判据补漏 —— 「；」与「、」都是**分隔符**（列举/分句写到一半），
  // 旧实现把它们落到"非标点字符 → false"兜底上判成已写完；而服务端会在句中截断却照发
  // FINISHED，此时 cutByServer 为 false、这条判据是唯一防线 ⇒ 静默少一段。
  'host 续写判据把「；」「、」算作未写完（0.1.66）':
    /MID_SENTENCE_TAIL = \/\* @__PURE__ \*\/ new Set\(\[[\s\S]*?"、",[\s\S]*?"；",[\s\S]*?\]\)/.test(host) &&
    /if \(MID_SENTENCE_TAIL\.has\(last\)\) return true/.test(host) &&
    // 顺带守住"没把句末标点也放宽" —— 否则变成逢标点就续写
    /COMPLETE_TAIL = \/\* @__PURE__ \*\/ new Set\(\[[\s\S]*?"。"[\s\S]*?\]\)/.test(host),

  // 0.1.67（2026-09-15，用户反馈）：账号库列表要**跟着轮询自己更新**。
  // 现象「新登一个号，账号库不刷新，退出一下才看到」的根因：列表不在 /status 里，
  // 只有显式 loadAccounts() 才重读，而登录捕获是异步落地的（CDP 那条路要等用户在
  // 浏览器里登录完；能开 Electron 窗口那条路"开窗即返回"）⇒ 捕获晚一步就永远不显示。
  // 客户端里那句"万一捕获是异步落地的也能及时刷出来"的注释说明作者本来就想靠轮询兜住，
  // 但轮询只读 /status，那个兜底从未生效。四处缺一不可，故按调用点断言。
  'client 账号库跟着轮询自动同步（0.1.67）':
    // ① 轮询里按节拍真的去同步 —— 这一句就是"让原来那句注释成真"
    /if \(shouldSyncAccounts\(Date\.now\(\), accountsSyncedAt, active\)\) syncAccounts\(\)/.test(client) &&
    // ② 内容没变就不重建 DOM（否则每 3 秒会把用户正在悬停/要点的按钮换掉）
    /if \(signature && signature === accountsSignatureCache\) return;/.test(client) &&
    // ③ 显式读取与后台同步共用同一个渲染入口
    /const applyAccounts = \(data\) => \{[\s\S]{0,140}?accountsSignature\(data\)/.test(client) &&
    // ④ 后台同步必须**静默**（catch 体为空）—— 轮询的偶发失败不该覆盖用户正在看的那条消息
    /const syncAccounts = async \(\) => \{[\s\S]{0,260}?catch \{\s*\}/.test(client) &&
    // ⑤ 纯判据模块必须真的被打进产物（不是只写在源码里）
    /function shouldSyncAccounts\(now, lastSyncedAt, active\)/.test(client),

  'host/client 重新登录原地更新（0.1.65）':
    /beginRelogin\(id\)/.test(host) &&
    /relogin:\s*commit\.mode\s*===\s*["']relogin["']/.test(host) &&
    /upsertAccount\(auth,\s*\{\s*id:\s*target\s*\}\)/.test(host) &&
    /updateAccount\(target,\s*\{\s*lastVerifyError:\s*void 0,\s*lastCheckError:\s*void 0\s*\}\)/.test(host) &&
    /sameAccount\(existing, auth\)/.test(host) &&
    client.includes('凭证已原地更新') &&
    // ⚠️ 这里原来写的是 `/dsw-account-actions[\s\S]{0,320}?"重新登录"/` —— 一个脆弱的巧合：
    // 它匹配到的其实是 **CSS 里**那次 `dsw-account-actions`，靠 320 字符的窗口罩住了后面的文案。
    // 于是"把按钮文案从「重新登录」缩成「重登」"这种纯文案改动就会让它假红（实测 2026-09-16）。
    // 改成绑函数名：真正要守的是「动作列里的入口调的是 reloginAccount（那条不清浏览器登录态的路）」。
    /reloginAccount\(item\.id/.test(client),
  // 0.1.69：账号显示名不再二次屏蔽（幂等守卫必须真的进了产物）
  'host 账号显示名不再二次屏蔽（maskIdentifier 幂等）':
    /function maskIdentifier[\s\S]{0,260}?includes\(["']\*\*\*["']\)/.test(host),
  // 0.1.70：日志必须区分「正文 0 字 + 已提取到工具调用」（健康形态，实测占 30%）与
  // 「正文 0 字 + 无工具调用」（异常）。旧文案一律说"内容可能全在思考通道"，
  // 实测把读日志的另一个模型窗口带偏成"每天上百次故障"。
  'host 日志区分「工具调用轮」与「真空转」':
    /已提取到工具调用[\s\S]{0,80}?且无工具调用/.test(host) &&
    host.includes('全落在思考通道'),
  // 0.1.71（A）：回声守卫是「从命中行起砍到结尾」⇒「有正文 + 有回声」必须**告知用户**，
  // 不能静默丢掉后半段（实测 2026-09-16 17:35 两次断在「问题项 4」处，丢的正是 4/5 项与结论）。
  'host 回声过滤后必须告知用户（不静默丢内容）':
    /echoedTranscript\s*&&\s*toolCallCount\s*===\s*0[\s\S]{0,200}?历史回放格式/.test(host) &&
    host.includes('回答可能因此不完整'),
  // 0.1.71（C）：行内转写特征分强弱两档 —— 弱档（正文里引用一次 `[Tool Result …]`）只扣住、等后文再判；
  // 强档（prompt 的截断占位符）照旧立即判回声。
  'host 行内转写特征分强弱两档（弱档不再一律砍）':
    /ECHO_INLINE_WEAK_SIGNATURES\s*=\s*\[/.test(host) &&
    /ECHO_INLINE_STRONG_SIGNATURES\s*=\s*\[/.test(host) &&
    /WEAK_HOLD_LINES\s*=\s*2/.test(host),
  // 弱特征行扣住期间，后续行也必须缓冲 —— 否则它们会抢在被扣的行之前上屏（正文顺序错乱）。
  'host 扣住期间缓冲后续行（保正文顺序）':
    /heldTail\.push\(line\)/.test(host) &&
    /for \(const held of this\.heldTail\)\s*out \+= held/.test(host),
  // 0.1.71：账号分组（组定义单独落盘、分区在宿主算、删组不碰账号文件）+ 备注改名 + 手动校验。
  // 断言一律按**打包后的真实形态**写（打包器统一双引号、纯逻辑常量会被内联掉）。
  // ⚠️ 断言要写「**意图**」，不能照抄当时的代码 —— 下面这条曾经写成 `partitionByGroup(list, …)`，
  // 等于把 0.1.71 的回归（sections 里喂原始记录 ⇒ 标题退化成 acc_xxxxxxx）固化成了期望值。
  'host 分组：sections 里喂的是「可直接渲染的视图」':
    /sections: partitionByGroup\(accounts, groups, activeId\)/.test(host) &&
    /const accounts = list\.map\(/.test(host) &&
    /^\s*accounts,$/m.test(host),
  'host 分组：sections 不得喂原始记录（0.1.71 回归的哨兵）':
    !/partitionByGroup\(list, groups/.test(host),

  // A 方案（0.1.73）：主按钮是四个登录入口里**唯一裸的**那个 —— 独立 profile 里若还留着
  // 上次那个账号，Edge 一打开就是已登录，用户以为在登录、抓回来的却是旧号。
  // ⚠️ 断言别直接数 `fresh`：`refresh` 里就有这个子串（client 里 36 次全是假的）。
  'host 登录前按需清理：/login/browser 的 fresh 分支（且真调了清理）':
    /route === ["']\/login\/browser["'][\s\S]{0,160}?fresh === true/.test(host) &&
    /fresh === true[\s\S]{0,140}?clearLoginState\(\)/.test(host),
  // 0.1.75 更新：又多了「重登 → 账号已失效」这个清理入口 ⇒ 老断言数"恰好 2 次"被打破。
  // 按**意图**重写：逐个入口断言它们都走 clearLoginState()（"收口"的含义），
  // 而不是数总次数 —— 否则每加一个入口都要改一次，等于把"当时有几处"当成期望值。
  'host 三个登录入口的清理都收口到 clearLoginState()':
    /beginAddAccount\(\);[\s\S]{0,90}?clearLoginState\(\)/.test(host) &&
    // 重登：清理必须落在「网络类」早退**之后**（0.6.6 起网络类不再清登录态）
    /plan === ["']network["'][\s\S]{0,700}?clearLoginState\(\)/.test(host) &&
    /fresh === true[\s\S]{0,140}?clearLoginState\(\)/.test(host),
  'host 重登的走哪条路由**探活结果**决定（不再只看记录上的标记）':
    /const plan = planRelogin\(probe\)/.test(host) &&
    // 负向（限定代码行，排除注释）：真的删掉旧判据 —— 注释里引用旧写法是允许的
    // （这条差点变成"注释让它永久为真"的空断言，2026-09-29 踩）
    !/^\s*const stale = !!/m.test(host) &&
    !/const stale = [^\n]*unverified/.test(host),
  'host 清理函数两件事都做（清 profile + 清登录分区）':
    /async function clearLoginState[\s\S]{0,300}?clearBrowserLoginProfile\(/.test(host) &&
    /async function clearLoginState[\s\S]{0,400}?clearLoginPartition\(/.test(host),
  'client 主按钮点了会先清上次的登录态（body 带 fresh）':
    /browserBtn\.addEventListener\(["']click["'][\s\S]{0,900}?stringify\(\{\s*fresh:\s*true\s*\}\)/.test(client),
  'host 分组：组定义单独落盘 + 读盘容错':
    host.includes('groups.json') &&
    /function normalizeGroupList/.test(host) &&
    /function writeGroups/.test(host) &&
    /MAX_GROUPS|最多/.test(host),
  'host 分组：删组只删定义（不动账号文件）':
    /removeGroup\(readGroups\(\), id\)/.test(host),
  'host 校验全部：串行探活 + 互斥开关 + 只读路由':
    host.includes('/accounts/refresh') &&
    /accountsRefreshInFlight = true/.test(host) &&
    /accountsRefreshInFlight = false/.test(host),
  'client 分组：分区渲染 + 折叠 + 归组下拉都在':
    client.includes('dsw-grouphead') &&
    client.includes('dsw-groupsel') &&
    client.includes('dsw-accounts-collapsed-groups') &&
    client.includes('new Option("未分组", "")'),
  'client 按钮文案：重登 / 备注 / 校验全部 / 新建分组':
    client.includes('"重登"') &&
    client.includes('"备注"') &&
    client.includes('"校验全部"') &&
    client.includes('"新建分组"') &&
    !/dsw-btn dsw-preset",\s*"重新登录"/.test(client),
  'client 重建签名必须覆盖 groups 与 sections（否则新建组不刷新）':
    /JSON\.stringify\(\{\s*activeId: data\.activeId \?\? null,\s*accounts,\s*groups,\s*sections\s*\}\)/.test(client),
  // ── 0.1.74：模型把工具程序写进正文 ⇒ 追加一轮纠正 ────────────────────────
  // 注：这三条断的是「接线」，不是文案。判据函数本身由 tests/check-unexecuted-program.mjs
  // 从正反两侧钉住（含样本），这里只保证它**真的被接进了决定"要不要再发一轮"的地方**。
  'host 零工具调用且正文是未执行的工具程序 → 追加一轮纠正请求（0.1.74）':
    /function looksLikeUnexecutedToolProgram\(/.test(host) &&
    /looksLikeUnexecutedToolProgram\(partial\)/.test(host) &&
    // 旧形态（直接 break）必须已经被换成"续写 or 纠正"的联合判断
    /if \(!eligible && !unexecutedProgram\) break/.test(host),
  'host 这种纠正只给一次机会（置真后再判定就不成立）':
    /toolCallRetried = true/.test(host) && /!toolCallRetried/.test(host),
  'host 纠正轮发的是纠正指令、不是续写指令（两分支互斥）':
    host.includes('写在正文里的代码不会被执行') &&
    /TOOL_CALL_RETRY_INSTRUCTION : CONTINUE_INSTRUCTION/.test(host),
  // ── 0.1.75：重登不能损坏账号记录（2026-09-17 现场的两个真 bug）──────────
  // ① 显示名被抹掉：新凭证在 unverified 状态下没有 user，而白名单漏了 user ⇒ 整包覆盖成空。
  'host 重登 upsert 保住显示名（user 单独深合并，且没被塞进整包白名单）':
    /mergedUser/.test(host) &&
    /carried\.user = mergedUser/.test(host) &&
    /existing\?\.user/.test(host) &&
    // 负向：别有人又把它加回那个 `??` 链（那会退化成"新值整体覆盖"）
    !/\["label",\s*"groupId",[\s\S]{0,120}?"user"/.test(host),
  // ② 重登死循环：账号已失效时仍去复用浏览器里那份坏登录态。
  // 0.6.6：重登不再一进门就清登录态 —— 先探活，只有**授权真的失效**才清。
  // （旧断言守的是"有 lastVerifyError 就清"，那正是"点重登还要我输密码"的成因。）
  'host 重登：先探活，三条分支都在（只有授权失效那条清登录态）':
    /const plan = planRelogin\(probe\)/.test(host) &&
    /plan === ["']already-valid["']/.test(host) &&
    /plan === ["']network["']/.test(host) &&
    // 结构断言：清理发生在两条早退**之后**（网络类 / 已恢复都到不了这里）
    /plan === ["']network["'][\s\S]{0,700}?clearLoginState\(\)/.test(host),
  'host 重登的三条提示各自说清走的是哪条路（不误导用户）':
    host.includes('不需要重新登录') &&
    host.includes('网络暂时不通') &&
    host.includes('请在打开的窗口里重新登录一次') &&
    // 旧形态：无条件宣称"能复用就直接复用"必须消失
    !/（不清理浏览器登录态，能复用就直接复用）—— 捕获后原地更新/.test(host),
  // 界面文案必须跟着行为走：老文案把"不清理登录态"写死在了按钮 title 与提示里，
  // 而 0.1.75 起"账号已失效"时会先清 ⇒ 那两句会误导用户（0.1.71 的"文案与行为脱节"同类）。
  // 0.6.6：按钮文案改成"先只读校验、能用就恢复"，且要处理 alreadyValid / network 两条新响应。
  'client 重登提示跟随宿主（一键恢复 / 网络问题 / 真失效三条路都要认）':
    /prep\?\.alreadyValid/.test(client) &&
    /prep\?\.hint/.test(client) &&
    !client.includes('不清理浏览器登录态') &&
    client.includes('先做一次只读校验') &&
    client.includes('凭证还能用就立刻恢复'),
  // 0.1.76：prompt 上限默认值不再顶格（它同时是风控阀门，直接决定每轮重发的请求体量）。
  // ⚠️ 打包器会把 400000 写成 `4e5`、1500000 写成 `15e5` —— 断言必须容忍这两种形态。
  'host prompt 上限默认值已降到 40 万、且不再等于上限值':
    /DEFAULT_MAX_PROMPT_CHARS\s*=\s*(?:4e5|400000|400_000)\s*;/.test(host) &&
    /MAX_PROMPT_CHARS_BOUNDS\s*=\s*\{[\s\S]{0,80}?max:\s*(?:15e5|1500000|1_500_000)/.test(host) &&
    // 负向：默认值不能再是那个顶格的 150 万（这正是本版要改掉的形态）
    !/DEFAULT_MAX_PROMPT_CHARS\s*=\s*(?:15e5|1500000|1_500_000)\s*;/.test(host),
  // ── 0.1.77：一次请求的图片数量上限（群友实测 code 10 / too many ref file）────
  // 注：`DEFAULT_MAX_REF_IMAGES` 会被打包器**内联**成 24（产物里 0 命中），所以别断常量名。
  'host 图片上限：按时间取最近的 N 张（切片在、bounds 在）':
    /MAX_REF_IMAGES_BOUNDS\s*=\s*\{[\s\S]{0,60}?max:\s*100/.test(host) &&
    /unique\.slice\(-maxRefImages\)/.test(host) &&
    /maxRefImages \?\? (?:DEFAULT_MAX_REF_IMAGES|24)/.test(host),
  'host 被略过的图标记同步收敛（不能一律写 [image attached]）':
    /function blockImageMarks\(/.test(host) &&
    /\[earlier image omitted\]/.test(host) &&
    /keptImageKeys/.test(host),
  'host 截断提示说的是「不是错误」（按用户要求，不是报警口吻）':
    /imageTrimNotice/.test(host) && host.includes('不是错误'),
  'client 有「图片上限」滑块（含 0 = 不限制 的说明）':
    client.includes('图片上限') && client.includes('maxRefImages') && client.includes('不限制'),
  // ── 0.1.78：图片引用被拒（code 9）的降级重试 ──────────────────────────────
  // 这组守的是**接线**，不是纯逻辑（纯逻辑在 check-image-ref-reject.mjs）。
  // 最容易悄悄坏掉的是三件事：包装层没被接上、两个降级标志被改名或丢掉、缓存被改成全清。
  'host 把「请求侧无效应答」与「上传侧类型不支持」两个 code 9 分得开':
    host.includes('isInvalidRefFileError') && /ref\s*file/i.test(host),
  // ⚠️ 断意图、不断语法：这里只要求「闸门外壳调的是包装层、且没绕过它直调 streamImpl」。
  // 旧写法把 `yield*` 也绑进去了 —— 0.4.2 为了顺手捕获 usage 事件改成 for-await 转发时，
  // 这条断言就假红了（转发方式变了，但"走包装层"这个事实没变）。
  // 用两个函数之间的片段定位，避免包装层自己**合法**调用 `streamImpl(options)` 被误伤。
  'host 的闸门外壳改走带降级的包装层（gatedStream 不再直接调 streamImpl）': (() => {
    const start = host.indexOf('async function* gatedStream(')
    const end = host.indexOf('async function* streamImpl(')
    if (start < 0 || end <= start) return false
    const body = host.slice(start, end)
    return body.includes('streamWithImageFallback(options)') && !body.includes('streamImpl(options)')
  })(),
  'host 的闸门外壳在转发时捕获 usage，且仍然把它发出去（捕获不能变成吞掉）': (() => {
    const start = host.indexOf('async function* gatedStream(')
    const end = host.indexOf('async function* streamImpl(')
    if (start < 0 || end <= start) return false
    const body = host.slice(start, end)
    return /type\s*===\s*["']usage["']/.test(body) && /yield\s+event\b/.test(body)
  })(),
  'host 的两级降级标志都在（先重传 __retryImages，再禁图 __skipImages）':
    host.includes('__retryImages') && host.includes('__skipImages'),
  // ⚠️ 必须把断言锁进函数体：直接写 `/attempt < 2/` 会被 webapi 里那个**早就存在**的
  // `for (let attempt = 0; attempt < 2; attempt++)` 蒙混过去 —— 反向验证时它就是这么假绿的
  // （把上限改成 5，断言照样通过）。
  'host 的重试有上限（不是无限重发 —— 请求密度同样要被风控看）':
    /function canRetryImageReject\([^)]*\) \{\s*return [^;]{0,120}attempt < 2;/.test(host),
  'host 只清被拒的那几条上传缓存（定点 invalidate，而非全清导致所有历史图重传）':
    /invalidate\(lastImageKeys\)/.test(host),
  'host 捕获时只留痕不拦截（captureWarning 记事实，不改账号记录的失败标记）':
    host.includes('captureWarning') && host.includes('captureDefect'),

  // ── 0.1.79：截断提示的量词与去重 ─────────────────────────────────────────
  // 现场：19 分钟刷了 52 次，而且它写"24 张图片"，用户读成"我发了 24 张"。
  'host 的截断提示换了量词（说"份图片内容"、点明不等于用户贴的张数，不再写"最近的 N 张图片"）':
    host.includes('份图片内容') && host.includes('不是你贴的张数') && !host.includes('本轮只带了最近的'),
  // ⚠️ 0.1.81：0.1.79 那条「按 `总条数:保留数` 精确签名去重」被真实数据证伪了 ——
  // 签名里含一个**单调增长且变化频繁**的量（模型每 read_image 一次总数就 +1）⇒
  // 29 份 → 30 份就又上屏一遍（用户截图为证）。改成阶梯，锚点锁进唯一表达式。
  'host 的截断提示按阶梯抑制（不再用每轮都在变的「总条数:保留数」签名）':
    /dropped >= nextTrimNoticeThreshold\(lastTrimNotice, kept\.length\)/.test(host) &&
    !host.includes('lastTrimSignature'),
  'host 的阶梯：首次必说明，之后 max(下限, 上次的份数 × 2) —— 一条会话里 O(log n) 次而不是 O(n)':
    /function nextTrimNoticeThreshold\(previous, keptCount\) \{\s*if \(!previous \|\| previous\.kept !== keptCount\) return 1;\s*return Math\.max\(\d+, previous\.dropped \* 2\);/.test(host),

  // ── 0.1.80：已知授权失效的账号不发请求 + 授权失败中止剩余上传 ──────────────
  // 现场：探活 22:42 就判死了 token，请求路径没人看那块牌子 ⇒ 22:50 白跑 28 次注定失败的请求。
  // 判据本身早就写好了（lastProbeFailed），缺的只是**在请求前调用它** —— 所以这几条
  // 断的是"接线"，不是"判据存在"。
  'host 在发起请求前就拦下已知授权失效的账号（判据接在了请求路径上）':
    /const stale = staleAuthMessage\(auth\);\s*if \(stale\) \{/.test(host) && host.includes('跳过请求'),
  'host 拦截时报的是 AUTH 且给出两条出路（重新登录 / 校验全部），不让人卡在"我该点哪个按钮"':
    /本次请求没有发出/.test(host) && host.includes('重新登录') && host.includes('校验全部'),
  'host 的失效判据带时间比较（失败晚于成功才算失效，刚验证过的不锁）':
    /String\(failure\.at \?\? ""\) > String\(record\?\.lastVerifiedAt \?\? ""\)/.test(host),
  'host 的失效判据是**白名单**（只认授权类字样；网络类必须放行，否则一次断网就锁死健康账号）':
    /function isAuthFailureMessage\(message\)/.test(host) &&
    host.includes('authorization failed|invalid token|unauthori[sz]ed') &&
    // 正向：只有明确的 HTTP 401 单独算授权失效；403 可能是账号侧拒绝
    /HTTP\\s\*401\\b/.test(host),
  // ⚠️ 锚点必须锁进唯一表达式 —— 0.1.78 的 `attempt < 2` 就是被无关代码蒙混、改坏了也不报红。
  'host 图片上传遇授权失败即中止剩余（并算出 skipped 数量，而不是默默少传几张）':
    /if \(error\?\.code === "AUTH"\) \{\s*skippedByAuth = kept\.length - attempted;/.test(host),
  'host 把"剩余 N 张未再尝试"说给用户（否则只报 1 张，看着像小事）':
    /imageNotice\(failures\.length, failures\[0\], skippedByAuth\)/.test(host) && host.includes('未再尝试'),
  'host 的告知语不再只报失败张数（旧的两参调用形态必须消失）':
    !/imageNotice\(failures\.length, failures\[0\]\)/.test(host),

  // ── 0.1.82：全库审查确认的缺陷（每条都断"接线"，不断"函数存在"）────────────
  // P0-1：图片上限此前只接了显示层 —— 前端 POST 这个字段、宿主白名单不认 ⇒ 必然 400
  'host 的 /gate 白名单认 maxRefImages（否则设置页滑块必然 400「没有可更新的字段」）':
    host.includes('body.maxRefImages !== void 0') && /patch\.maxRefImages = clampMaxRefImages\(count\)/.test(host),
  'host 把 maxRefImages 同步进 adapterConfig（否则"存了但要等重启"）':
    /adapterConfig\.maxRefImages = applied\.maxRefImages/.test(host),
  // P0-2：重登的继承源 —— 此前 `existing` 靠 serverId / token 解析，而重登换了 token ⇒ 恒 undefined
  'host 的 upsertAccount 优先认 patch.id（重登路径唯一的继承来源）':
    /item\.id === patch\.id/.test(host),
  // P0-3：重登意图必须在其他登录入口被清掉（endRelogin 原生只有 1 个调用点）
  'host 的 /login/add 会清掉残留的重登意图':
    /route === "\/login\/add"[\s\S]{0,140}?endRelogin\(\)/.test(host),
  'host 的 /accounts/switch 与 /logout 也会清重登意图':
    /route === "\/accounts\/switch"[\s\S]{0,220}?endRelogin\(\)/.test(host) &&
    /route === "\/logout"[\s\S]{0,220}?endRelogin\(\)/.test(host),
  // 0.1.84：endAddAccount 挪进了 finally（落库抛错也不再泄漏添加模式）——
  // 按**意图**断：两个模式都在 finally 里被消费，而不是断"在 return 之前"那个旧位置。
  'host 的重登分支会一并消费掉添加模式（finally 里，落库抛错也不泄漏）':
    /finally \{\s*endAddAccount\(\);\s*endRelogin\(\);/.test(host),
  // P1-1：CDP 路径必须先校验身份再落库（此前先 commit ⇒ 每次登录都新增一条、serverId 永远补不上）
  'host 的浏览器登录改为「先校验身份、再落库」':
    /commitCapturedAuth\(verified \? withVerifiedIdentity\(outcome\.auth, check\?\.user\)/.test(host) &&
    !/const commit = commitCapturedAuth\(outcome\.auth\)/.test(host),
  'host 的身份回写带上 serverId（它是后续的去重键）':
    /verifiedId \? \{ serverId: verifiedId \}/.test(host),
  // P1-2：诊断使用当前有效传输层，不临时覆盖/切换全局 fetch。
  'host 的网络诊断使用当前配置传输层（不临时覆盖全局 fetch）':
    host.includes('runNetFetchDiagnostics') &&
    host.includes('currentEffectiveFetch') &&
    /const \{\s*fetch:\s*netFetch,\s*kind:\s*transportKind\s*\}\s*=\s*currentEffectiveFetch\(\)/.test(srcNetDiagnostics) &&
    !srcIndex.includes('transportBefore'),
  // P1-3：提示标记必须与"真的发出去了"一致
  'host 的图片标记按「真的进了 ref_file_ids」算（keptKeys: sentKeys）':
    /keptKeys: sentKeys/.test(host) && !/const keptKeys = new Set\(kept\.map/.test(host),
  // P1-4：不带图重发时不能把"这批被拒过"的知识抹掉
  'host 的 __skipImages 不再清空 lastImageKeys（否则下轮又从中毒缓存出发）':
    /if \(uploaded\.keptKeys\) lastImageKeys = uploaded\.keptKeys/.test(host),
  // R1：缓存 get 与 set 的作用域守卫要对称
  'host 的上传缓存 get 带作用域校验（与 set 对称）':
    /get\(key, now = Date\.now\(\), expectScope\)/.test(host),
  // P2-1：XML 捕获态下"调用之后的正文"不许凭空消失
  'host 的 flush 会把调用块之后的正文回吐（xmlToolCallTail）':
    /xmlToolCallTail\(captured\.buffer\)/.test(host),
  // P2-2：sink 未定时不能丢字
  'host 的 appendSink 补了 else 兜底（sink 未定时按正文发射，不再静默丢字）':
    /else if \(sink === "fragments"\) appendToLastFragment\(text, out\);\s*else \{/.test(host),
  // P2-9：批量删除的失败要分三态
  'host 的批量删除按三态分流（5xx/429 不再永久关掉批量）':
    /classifyDeleteResp/.test(host) && /verdict === "unsupported"/.test(host),
  // P2-7：等待计时器改成"可取消"，不是 unref（unref 会让被 await 的 promise 永不结算）
  'host 的闸门等待把定时器挂在 promise 上并可取消（不是 unref）':
    /promise\.timer = timer/.test(host) && host.includes('clearInnerTimer'),
  // 前端两处接线
  'client 的登录按钮在轮询期间保持禁用（dataset.busy）':
    client.includes('dataset.busy'),
  'client 把台账的失败时段传给迷你图（此前恒传空集、标红从未生效）':
    client.includes('hourlyFailed'),

  // ── 0.1.83：链式投喂只发"服务端还没见过的"图片 ──────────────────────────
  // 判据必须落在**决策点**（decideFeed 之后），而不是用"上一轮是什么"去预测
  'host 的图片分流在 decideFeed 之后按 parentMessageId 判定（有父链才谈得上"服务端已有"）':
    /const refItemsToSend =\s*feed\.parentMessageId !== null \? askedRefItems\.filter\(\(item\) => !sentRefIds\.has\(item\.key\)\) : askedRefItems/.test(host),
  // 守"省"真的接上了：请求体用的是分流结果，而不是原始入参（旧形态必须消失）
  'host 的请求体用的是分流结果（旧形态 ref_file_ids: params.refFileIds 已消失）':
    /ref_file_ids: refIdsToSend/.test(host) && !/ref_file_ids: params\.refFileIds/.test(host),
  // ⚠️ 守"新贴的图不能丢"：分流是**差集**，绝不能退化成"chained 就清空"
  'host 的分流是差集而非清空（否则本轮新贴的图会丢）':
    /\.filter\(\(item\) => !sentRefIds\.has\(item\.key\)\)/.test(host),
  'host 只在请求被服务端接受后才记账（失败不算，免得下轮误以为它已经拿到了）':
    // ⚠️ 别写 `return { sessionId, resp, feed };` —— 打包器会把这个对象**折成多行**，
    // 那种断言会假红（第一版就栽在这）。用 `return \{` 收尾即可。
    /for \(const item of refItemsToSend\) sentRefIds\.add\(item\.key\);[\s\S]{0,60}?return \{/.test(host),
  // 0.6.27 起形态变了（一个全局 Set → Map<sessionId, Set>），**意图不变**：
  // 账本按会话归属，会话/账号换了就不复用上一份 —— 但并发窗口之间**不许互相清账**。
  'host 的"服务端已知"集合按会话归属（会话换了就整批作废）':
    /sentRefIdsBySession\.get\(sessionId\) \?\? /.test(host),
  // ⚠️ 只断 disposeSessionReuse：`resetSessionReuse` 是测试专用、没有生产调用点，
  // 会被打包器 tree-shake 掉（产物里 0 次命中）—— 拿它写断言必然假红。
  'host 的会话退役会清掉"服务端已知"集合（否则新会话会误以为图已经发过）':
    /function dropSentRefIds\(sessionId\) \{[\s\S]{0,80}?sentRefIdsBySession\.delete\(sessionId\)/.test(host) &&
    /disposeSessionReuse\(\) \{[\s\S]{0,240}?sentRefIdsBySession\.clear\(\)/.test(host),

  // ── 0.1.84：0.2.0-a 修复批（R3 看门狗 / R7 浏览器清理 / relogin 泄漏 / R8 fail-closed）──
  'host 的闸门许可带看门狗（被丢弃的许可超阈值强制回收 + 告警，只在串行模式）':
    /now\(\) - leasedAt > leaseWatchdogMs/.test(host) &&
    host.includes('强制释放') &&
    /!allowConcurrent && running > 0/.test(host),
  'host 的浏览器登录主循环看子进程退出码（关掉浏览器不再空转到 deadline）':
    /reason: "browser-closed"/.test(host),
  'host 清 profile 失败会先杀残留浏览器进程重试（不再静默吞 EBUSY）':
    /lastSpawnedChild\?\.kill\(\)/.test(host),
  'host 的 logout 不再用 || 掩盖 profile 清理失败（分区维度按环境能力考核）':
    // ⚠️ 打包器把 partitionCleared 变量内联进了表达式 —— 按产物真实形态断。
    /const partitionOK = await clearLoginPartition\(\)\.catch\(\(\) => false\) \|\| !electronAvailable\(\)/.test(host) &&
    /browserProfileCleared && partitionOK/.test(host),
  'host 的手动粘贴 token 对「包装 JSON 解出空」fail-closed（不再把 JSON 当 token 落盘）':
    /raw\.startsWith\("\{"\) && !unwrapStoredToken\(token\)/.test(host),

  // ── 0.6.22：一个窗口只用一个网页端会话（用户现场：聊两句多出三个）──────────
  // ⚠️ 这两条断的是**分支本身**，不是全文有没有某个词：
  //   · 「不删」那一行必须走 abandonQueue（放弃），且**不能**再是 flush（真删）；
  //   · 重开链换会话的**缺省**必须是关（gate 侧只有显式 true 才算开）。
  'host 的「不删」只放弃队列、绝不触发删除（0.6.21 那次"点不删反而删"不得回归）':
    host.includes('kind: "abandoned"') &&
    /if \(policy\.mode === "keep"\) abandonQueue\(\);/.test(host) &&
    !/policy\.mode === "keep"\) void flush\(\)/.test(host),
  'host 的重开链换会话缺省关闭（一个窗口始终只用一个网页端会话）':
    /let freshSessionOnRestart = false;/.test(host) &&
    /let freshSessionOnRestart = options\.freshSessionOnRestart === true;/.test(host),

  // ── 0.6.23：一个窗口一条对话线（不许分叉、不许每轮断链）────────────────────
  // ① 续链判据不能退回"严格前缀"（会被 DSH 每轮改写的运行时注入打穿 ⇒ 每轮断链）；
  // ② 重发全量时 parent 必须仍是**链尾**（发 null 就是网页端分叉的根源）；
  // ③ 报告里 `chained` 必须按 reason 算 —— 拿 parent 算会把"重发全量"报成"链式"。
  'host 的续链判据容得下"运行时注入被原地替换"（不再要求严格前缀）':
    (() => {
      const i = host.indexOf('function canExtendChain')
      if (i < 0) return false
      const body = host.slice(i, i + 260)
      return (
        /next\.length <= prev\.length/.test(body) &&
        /next\[prev\.length - 1\] === prev\[prev\.length - 1\]/.test(body) &&
        !/prev\.every\(/.test(body)
      )
    })(),
  'host 的重发全量仍挂在链尾（parent 为 null 只可能是"这个会话的第一条"）':
    (() => {
      // ⚠️ 别绑签名/形态：0.6.32 把 `replay` 从"箭头 + 对象字面量"改成了块体（要按头变没变选 prompt），
      // 旧断言写死 `const replay = (reason)` + 120 字窗口，于是**这次无害改动**把它打红了。
      // 守的是意图：replay 的 parent 必须是链尾，不是 null。
      const i = host.indexOf('const replay = (reason')
      if (i < 0) return false
      const body = host.slice(i, i + 400)
      return /parentMessageId: chain\.parentId/.test(body) && !/parentMessageId: null/.test(body)
    })(),
  'host 的投喂回执按 reason 判"是不是发了纯增量"（别拿 parent 判，那会说谎）':
    /chained: feed\.reason === "chained"/.test(host),

  // ── 0.6.24：浏览器代理传输层必须能搬 FormData（图片上传就是 multipart）──────────
  // 0.6.20 那版只支持 string/Uint8Array/ArrayBuffer，遇到 FormData 直接抛"暂不支持"
  // ⇒ 切到浏览器代理之后**图片全传不上去**（用户截图里的报错就是它）。
  // 断言限定在 bodyToPageInit 函数体内：正向要求有 FormData 分支与两个页面辅助函数，
  // 负向要求那句"暂不支持"不在这个函数里（限定范围，避免被别处的注释误伤）。
  'host 的浏览器代理传输层能把 FormData 搬进页面（图片上传不再失败）':
    (() => {
      const i = host.indexOf('async function bodyToPageInit')
      if (i < 0) return false
      const body = host.slice(i, i + 2600)
      return (
        /typeof FormData !== "undefined" && body instanceof FormData/.test(body) &&
        // ⚠️ helper 的**常量定义在函数之前**（模块顶层），所以只在函数体内要求"引用了它"
        /FORMDATA_HELPER/.test(body) &&
        !/暂不支持 Blob\/FormData/.test(body)
      )
    })() &&
    // 页面辅助函数必须以字面量名出现在产物里（evaluate 的表达式里用的就是这两个名字）
    host.includes('"__dshRebuildFormData"') &&
    host.includes('"__dshB64ToBytes"'),

  // ── 0.6.26：内部请求不许占用对话的会话槽 ───────────────────────────────────
  // 用户现场：新开窗口只发一句「在？」，网页端却出现「修改」+ `2 / 2`。
  // 根因是 `session-title`（不带 promptParts）与对话共用一个 slotKey：
  // 内部请求先建会话、发根消息，对话复用该会话又因无链再发一条根消息 ⇒ 两条被当成同一消息的两个版本。
  // ⚠️ 两处（openCompletion / streamWebCompletion）必须用**同一个**函数算键，
  // 否则链会写在一个键、读另一个键 —— 所以这里断"函数存在"而不是断某个调用点。
  'host 的内部请求用独立会话槽（对话槽里只会有一条根消息，不再出现「修改」+ n/n）':
    /function requestSlotKey\(auth, params\) \{/.test(host) &&
    /params\.promptParts \? slotKeyFor\(auth, params\.dshSessionId\) : `internal\|\$\{accountKey\(auth\)\}`/.test(host),
  'client 的「自动换号」提示说清了"换号会在网页端多出一个会话"':
    client.includes('每换一次号，网页端就会多出一个新会话'),

  // ── 0.6.27：图片账本按会话分开 ─────────────────────────────────────────────
  // 旧实现「一个全局 Set + 一个 sentRefIdsSession 变量」在多窗口交错时会互相清账，
  // 导致"早就发过的图每轮重发、被挂到后面每条消息上"（用户现场 2026-10-02）。
  // ⚠️ 负向断言必须限定在**代码**里：注释里仍留着旧变量名（`sentRefIdsSession`），
  //    全文扫"不存在某字符串"会误判 —— 这个项目为此踩过坑（见产物断言铁律第 5 条）。
  'host 的图片账本按会话分开（多窗口交错不许互相清账 ⇒ 图不会被反复重挂）':
    /const sentRefIds = sentRefIdsBySession\.get\(sessionId\)/.test(host) &&
    /sentRefIdsBySession\.set\(sessionId, sentRefIds\)/.test(host) &&
    !/\blet sentRefIdsSession\b/.test(host),

  // ── 0.6.28：思考通道净化 ───────────────────────────────────────────────────
  // 思考此前是**原样直通**的（正文四道网一道都不走）。标记既上网页端、又进历史 ⇒
  // 下一轮被当增量重发 ⇒ 变成网页端可见的正文垃圾（用户现场 2026-10-02）。
  // 断言钉的是"上屏的必须是净化后的文本"：把 `clean` 换回 `event.text` 就该红。
  'host 的思考增量用净化后的文本上屏（不是原始 event.text）':
    /const clean = reasoningSanitizer\.push\(event\.text\)/.test(host) &&
    /block\.text \+= clean;[\s\S]{0,160}?text: clean\b/.test(host) &&
    !/block\.text \+= event\.text;[\s\S]{0,160}?text: event\.text\b/.test(host),
  'host 在轮末吐出思考净化器扣住的尾巴（漏了会让思考静默少一截）':
    /const reasoningTail = reasoningSanitizer\.flush\(\)/.test(host) &&
    /reasoningTail\) \{[\s\S]{0,400}?block\.text \+= reasoningTail;/.test(host),

  // ── 0.6.28：诊断数据不许被测试污染 ─────────────────────────────────────────
  // 路径必须单一来源（走 webLoginDir）—— 自己拼 `~/.dsh` 的那版让"测试隔离"形同虚设。
  'host 的投喂留痕路径走 webLoginDir（单一来源，认 DSH_HOME）':
    /function feedDecisionLogPath\(\) \{[\s\S]{0,120}?join\(webLoginDir\(\), "feed-decisions\.jsonl"\)/.test(host) &&
    !/homedir\(\), "\.dsh", "web-login"/.test(host),

  // ── 0.6.29：账号级失败不许把会话丢掉 ───────────────────────────────────────
  // 旧实现在三处失败分支都 `retireSession()`（"失败即弃"）⇒ 登录态过期（401）后重新登录，
  // 槽是空的 ⇒ 新建网页端会话 + 整段历史全量重发（用户现场 2026-10-02：网页端"又新建一个窗口"）。
  // 401/429/muted/busy/throttled 都是**账号级**状态，换新会话照样被限 ⇒ 保住原会话才对。
  'host 的账号级失败（认证/限流）改记 keepIds，不再退役会话':
    /error instanceof AdapterLlmError && \(error\.code === "AUTH" \|\| error\.code === "RATE_LIMIT" \|\| error\.code === "ACCOUNT_RESTRICTED" \|\| error\.code === "DEVICE_RISK"\)\) keepIds\?\.add\(sessionId\)/.test(
      host,
    ) &&
    /if \(code === "AUTH" \|\| code === "RATE_LIMIT" \|\| code === "ACCOUNT_RESTRICTED" \|\| code === "DEVICE_RISK"\) keepIds\?\.add\(sessionId\)/.test(host) &&
    // ⚠️ 打包器会**去掉单语句的花括号**（源里的 `if (x) { a() }` 在产物里是 `if (x) a()`）⇒
    // 断言里别写花括号，否则必然假红。
    /if \(accountLevel\)[\s\S]{0,24}?keepIds\?\.add\(sessionId\)/.test(host),
  'host 的收尾逻辑认 keepIds（新建出来的会话撞上账号级失败也不许被回收）':
    /for \(const id of owned\) \{[\s\S]{0,140}?if \(limit > 0 && keepIds\.has\(id\)/.test(host),

  // ── 0.6.30：请求头补齐（L1）────────────────────────────────────────────────
  // 旧规则只认 `x-*`，于是浏览器**自动加**的 `sec-ch-ua*` / `sec-fetch-*` / `priority`
  // 全被丢掉 —— 这批是"是不是真浏览器"最表层的信号，补上是零成本的。
  'host 的收头白名单覆盖浏览器自动加的那批（sec-ch-ua* / sec-fetch-* / priority / accept）':
    /FINGERPRINT_HEADER_RE = \/\^\(\?:x-\|sec-ch-ua\|sec-fetch-\)\//.test(host) &&
    /FINGERPRINT_HEADER_EXACT = \/\* @__PURE__ \*\/ new Set\(\[[\s\S]{0,120}?"priority"[\s\S]{0,80}?"accept"/.test(host),
  'host 的 buildDsHeaders 先铺抓来的头（顺序即指纹），兜底只补缺失的':
    /function buildDsHeaders\(auth, referer\) \{[\s\S]{0,120}?const headers = \{ \.\.\.auth\.extraHeaders \?\? \{\} \}/.test(host) &&
    // ⚠️ 打包器会去掉单语句的花括号 ⇒ 断言里别写 `{ ... }`，否则必然假红（0.6.29 踩过）
    /if \(!headers\[key\]\) headers\[key\] = value/.test(host),
  'host 缺 x-device-id 会被判为捕获缺陷（上游对缺设备指纹直接判 RISK_DEVICE_DETECTED）':
    /function captureDefect\(auth\) \{[\s\S]{0,700}?x-device-id/.test(host),

  // ── 0.6.31：内部请求的脚手架会话不许留在用户的网页端 ──────────────────────
  // 2026-10-02 用户报「就发了一句话，网页版直接俩窗口」：`no-parts` 那条（session-title）
  // 建出来的会话在 keep 模式下**从没安排过删除**（`schedule()` 直接 return）⇒ 留在侧边栏。
  'host 把内部请求（无 promptParts）的会话与用户的清理策略**分开**处理':
    // ⚠️ 两个产物断言的坑（都踩过）：① 打包器去掉单语句的花括号（`if (x) { a() }` → `if (x) a()`）；
    // ② 打包器把 `undefined` 改写成 `void 0`（写 `=== undefined` 必然假红）。
    /if \(params\.promptParts === void 0\) \{[\s\S]{0,260}?params\.onDiscardSession\?\.\(id\)/.test(host),
  'host 的 discard 删的是**那一个**会话，不 drain 队列（否则会把用户的会话顺手删了）':
    // ⚠️ 窗口 90 → 240：tsdown 会把 `deleteChunk([{ auth, sessionId }])` **拆成多行**
    // （实测 `const p = deleteChunk([{\n\t\tauth,\n\t\tsessionId\n\t}]);`），90 字符窗口会误判。
    // 守的意图不变：**只删传进来的那一个 sessionId**（不能是整个 `queue`/`owned`）。
    /function discard\(auth, sessionId\) \{[\s\S]{0,240}?deleteChunk\(\[[\s\S]{0,120}?sessionId/.test(host) &&
    // 反向：不能出现把队列整个传进去的形态
    !/function discard\(auth, sessionId\) \{[\s\S]{0,240}?deleteChunk\((queue|owned)/.test(host),
  'host 的丢弃通道仍受 deleteWebSessions 总闸约束（"一个都不许删"的语义不能破）':
    /onDiscardSession: deps\.config\.deleteWebSessions === false \? void 0 : /.test(host) &&
    /deps\.sessionCleaner\.discard\(auth, sessionId\)/.test(host),

  // ── 0.6.32：重发时不重发固定头 ────────────────────────────────────────────
  // 固定头（system + 协议指令 + 工具目录）实测约 6.35 万字符；链还在时它在会话首条消息里
  // 已经给过了，重发纯属重复 —— 用户在网页端看到的"同一大段又出现一次"就是它。
  'host 的重发按"代价从小到大"挑档，全都不行才发整份 full':
    /const replayPrompt = \(\{ headUnchanged = false, from \}\) => \{/.test(host) &&
    /if \(headUnchanged\) \{/.test(host) &&
    /if \(usable\(tailText\)\) return tailText;/.test(host) &&
    /if \(typeof input\.transcript === "string" && usable\(input\.transcript\)\) return input\.transcript;/.test(host) &&
    /return full;/.test(host),
  'host 只对 head-changed 重发头；not-appended 走"从分歧点起"的路子':
    /if \(chain\.head !== head\) return replay\("head-changed"\)/.test(host) &&
    /return replay\("not-appended", \{[\s\S]{0,120}?from: firstDifference/.test(host),
  'host 的重发按"代价从小到大"挑，且先剔掉模型回声':
    /const withoutEcho = tail\.filter\(\(line\) => !isAssistantTranscriptEntry\(line\)\)/.test(host) &&
    /const noEcho = entries\.filter\(\(line\) => !isAssistantTranscriptEntry\(line\)\)/.test(host),
  'host 落盘 firstDiff（"是哪一条变了"的唯一答案）':
    /firstDiff:[\s\S]{0,120}?firstDifference\(chainEntries, currentEntries\)/.test(host),
  'host 的 promptParts 带上了 transcript（漏传会静默退回旧行为）':
    /transcript: promptParts\.transcript/.test(host),

  // ── 0.6.41：脚手架会话在**抛错路径**上也要丢 ──────────────────────────────
  // 2026-10-04 实测复现「发一句话网页端建俩窗口」：`session-title` 这类**短请求**一旦
  // 出错（限流/网络抖动/5xx），`catch` 里的 `throw` 会**绕过**收尾路径的
  // `params.onDiscardSession` ⇒ 脚手架会话永远留在网页端。
  //
  // ⚠️ 为什么判**src** 而不是产物：`tsdown` 会重排/压缩产物（实测 `catch(e){`、
  //   `'failed'` 字面量都变了形）⇒ 守产物等于守一个不稳定的形状。
  //   真正的不变量是「源码里 catch 块内、第一个 throw 之前有丢弃逻辑」，那个顺序才决定行为。
  // 🔴 反向验证：把 catch 里那段 `if (params.promptParts === undefined) {…}` 删掉
  //   ⇒ 下面这条会红。已实测。
  //
  // ⚠️ 判据必须扫**全部** `} finally {`，不能只取第一个。
  // 🔴 2026-10-10：这条曾写成"finally 里有没有那段清理"，**恒真** ——
  //   finally 就在附近，只要修复在位就必然命中 ⇒ 无法区分"finally 有"与"finally 没有"。
  //   它能守住的是**另一件事**：`finally` 删掉整段丢弃逻辑时会红（即脚手架会话泄漏到用户侧栏）。
  '脚手架会话在收尾路径（finally）里被丢弃（0.6.41 修「建俩窗口」；判据只守 finally 这层）':
    (() => {
      const FIN = /\} finally \{/g
      let m
      while ((m = FIN.exec(srcWebapi)) !== null) {
        const seg = srcWebapi.slice(m.index, m.index + 2400)
        if (/params\.promptParts === undefined/.test(seg) && /onDiscardSession\?\.\(/.test(seg)) return true
      }
      return false
    })(),
  // ⚠️ 判据必须**按区间限定**，不能用 `indexOf` 找第一个匹配 ——
  //   `if (params.signal?.aborted)` 在文件里有**两处**，`indexOf` 命中的是前面那处
  //   ⇒ 切出 8 万字符的无关区间 ⇒ 判据恒真。
  //
  // 🔴 另一条（"finally 里有那段"）**恒真**，因为 finally 就在附近 ⇒ 不能区分
  //   "只有 finally 有"与"catch 也有"。所以判据只能是**catch 区间里不该有**。
  // 变异验证：把重复段放回 catch ⇒ 本条立刻红（实测，`repro-discard-twice.mjs` 同时复现）。
  '脚手架丢弃不在 catch 里重复做（否则同一会话被丢两次 ⇒ 重复 DELETE + 假告警）':
    (() => {
      const commentAt = srcWebapi.indexOf('三个 `throw` 全部')
      if (commentAt < 0) return false
      const catchAt = srcWebapi.lastIndexOf('catch (error: any) {', commentAt)
      if (catchAt < 0) return false
      const throwAt = srcWebapi.indexOf("if (params.signal?.aborted) throw new AdapterLlmError('请求已取消'", catchAt)
      if (throwAt < 0) return false
      const seg = srcWebapi.slice(catchAt, throwAt)
      // 该区间里**不该**再出现 scaffolding 清理
      return !(/params\.promptParts === undefined/.test(seg) && /onDiscardSession\?\.\(/.test(seg))
    })(),

  '脚手架丢弃有留痕（判据缺失就永远查不了：历史上 14 次无法区分）':
    /scaffolding-discards\.jsonl/.test(srcWebapi) && /outcome: 'sent' \| 'failed'/.test(srcWebapi),

  // ── 0.6.42：PoW 必须**在浏览器页面里**解（Node 侧解 = 主要封号特征）──────────
  // 依据：`xiaoY233/DeepSeek-Free-API` 的 Disclaimers 明列
  //   "Challenge Solving Patterns: Automated challenge solving detected"。
  //
  // ⚠️ 这些断言守的是「**代码里没有 Node 侧求解路径**」，而不是「页面内能算出答案」——
  //   后者需要真实浏览器 + 真实 wasm，本仓库的离线用例跑不了。
  //   能跑真机验证的是：装 0.6.42 后正常对话几轮，看是否还报「PoW 必须在浏览器页面内求解」。
  //
  // 🔴 反向验证：把 `solvePoW` 改回调用 `solvePoW(challenge, wasmUrl)` ⇒ 下面两条会红。
  'PoW 不在 Node 侧求解（无 WebAssembly.instantiate 的活路径）':
    (() => {
      // 判据 = 活代码里没有 `WebAssembly.instantiate`。
      // `solvePoW_removedForReference` 是**留档的注释块**，必须排除掉，
      // 否则"留着旧实现当文档"会被误判成"还在用"（或反过来）。
      const body = srcWebapi
        .replace(/async function solvePoW_removedForReference[\s\S]*?\n}\n/, '')
      return !/WebAssembly\.(instantiate|compile)/.test(body) ||
        // 只允许出现在 loadWasmModule 的缓存路径里（它现在只服务白名单校验/discoverWasmUrl）
        !/await WebAssembly\.(instantiate|compile)\s*\(/.test(body.replace(/WebAssembly\.compile\(await readOfficialResource[\s\S]{0,40}?\)\)/, ''))
    })(),

  // ── 0.7.3：`--no-sandbox` 只给 headless 传输层，**不给登录窗口**──────────────
  // ⚠️ 这条守的是「传输层**真的调用了** `transportExtraArgs()`」。
  //   `check-browser-login.mjs` 那两条只断函数**内容**，断不了「调用点被删掉」
  //   （变异实测：删掉 `...transportExtraArgs()` 那行，两条守卫仍绿 ⇒ flag 悬空）。
  'headless 传输层确实用上了 transportExtraArgs（--no-sandbox 不能悬空）':
    /\.\.\.transportExtraArgs\(\)/.test(srcBrowserTransport),
  '登录窗口等待不依赖启动器退出码（浏览器接管后仍能连接）':
    !srcBrowserLogin.includes('if (child.exitCode !== null) return undefined') &&
    srcBrowserLogin.includes('if (!cdp.isConnected())') &&
    host.includes('isConnected'),

  // ── Windows：清 transport profile 必须是「先改名再删」，且收掉整棵进程树 ─────
  // 旧实现直接 `rmSync(PROFILE_DIR, { recursive: true, force: true })`：上一批
  // headless 浏览器（多进程、Windows 上 kill 不级联）还占着文件时就抛 EPERM，
  // 而 `force` 只吞"不存在"、不吞 EPERM ⇒ 每次启动都失败。
  // 两条都要断：①源码走的是改名路径；②产物里那句旧 `rmSync` 真的没了。
  // ⚠️ 断"旧写法不存在"时**必须先剥掉注释** —— 新代码的注释里正引用了旧写法
  //   （"为什么不是一句 rmSync(…)"），不剥的话这条永远红。`check-bundle` 读的是源码，
  //   注释会一并读进来。
  '清 transport profile 走「先改名再删」（EPERM 不再卡死启动）':
    // 意图：清 profile 时**不能**用一句 rmSync 直接删（EPERM 会卡死启动），必须先 rename 再删。
    // ⚠️ 2026-11-15：变量名从 `PROFILE_DIR` 改成了按账号算出 `profileDir`（device_id 稳定化），
    //    旧断言把变量名一起断死了 ⇒ 实现没退化却变红。改成断**同一段逻辑**：
    //    ① `prepareTransportProfile` 里仍在 rename；②旧的"一句 rmSync"确实不在（剥注释后）。
    //    另加 ③：**默认不清**（`reset = false`）—— 否则又会每次启动换一台"新设备"。
    (() => {
      const stripped = srcBrowserTransport
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '')
      const start = stripped.indexOf('async function prepareTransportProfile')
      if (start < 0) return false
      const seg = stripped.slice(start, start + 1600)
      return (
        /renameSync\(profileDir, retired\)/.test(seg) &&
        !/rmSync\(PROFILE_DIR, \{\s*recursive: true,\s*force: true\s*\}\)/.test(stripped) &&
        /reset = false/.test(seg)
      )
    })(),

  'Windows 上收浏览器进程树（taskkill /T，否则孤儿子进程锁住 profile）':
    /execFile\('taskkill', \['\/PID', String\(pid\), '\/T', '\/F'\]/.test(srcBrowserTransport) &&
    /killTransportTree\(child\.pid\)/.test(srcBrowserTransport) &&
    // 产物侧：tsdown 不保证保留源码里的注释，但会保留字面量 `taskkill`
    host.includes('taskkill'),

  '登录窗口不用 --no-sandbox（它加载真实页面，sandbox 是有用的隔离）':
    (() => {
      // 🔴 判据：spawn 登录窗口那一处**不许**出现该flag。
      //   位置：browser-login.ts 里 `spawn(browser.path, buildBrowserArgs(` 那次调用。
      const src = readFileSync('src/browser-login.ts', 'utf8')
      const i = src.indexOf('spawn(browser.path, buildBrowserArgs(')
      if (i < 0) return false
      const seg = src.slice(i, i + 600)
      return !/no-sandbox/.test(seg)
    })(),

  // ── 0.7.5：持久化的生命周期边界（`disposeSessionReuse` 是卸载钩子）──────────────
  // 行为断言在 `tests/check-persist-lifecycle.mjs`；这里守**调用点真的存在**
  //（那条守卫只断"清空后不落盘"，断不了"卸载钩子压根没调 disposeSessionReuse"）。
  '退出钩子确实会调 disposeSessionReuse（否则清空语义没意义、持久化也白做）':
    (() => {
      // 🔴 判据必须**按行**判，不能用 `srcIndex.slice(...).includes('disposeSessionReuse()')`：
      //   那一段里有一行**注释**「① `disposeSessionReuse()` 把复用槽里的会话…」，
      //   删掉真实调用后注释仍在 ⇒ `includes` 仍为真 ⇒ **守卫恒真**（变异实测抓不到）。
      //   ⇒ 只认"去掉缩进后精确等于 `disposeSessionReuse()`"的**代码行**。
      const i = srcIndex.indexOf('ctx.effect(() => () => {')
      if (i < 0) return false
      const seg = srcIndex.slice(i, i + 1200)
      return seg.split('\n').some((line) => line.trim() === 'disposeSessionReuse()')
    })(),

  'PoW 无浏览器时显式报错（不静默退回 Node —— 那等于这个改动没做）':
    (() => {
      const i = srcWebapi.indexOf('async function solvePow(')
      if (i < 0) return false
      // 🔴 判据方向：**扫整个 `solvePow` 函数体**，而不是"报错文案之后的那一段"。
      //   真实风险是**任何位置**出现 Node 侧求解 —— 我第一版写成
      //   `报错文案[\s\S]{0,400}?await solvePoW\(`，结果变异把 Node 调用加在
      //   `if (systemBrowserAvailable())` 分支里（报错文案**之前**）⇒ 守卫静默放过。
      //   变异验证抓到的正是这个漏洞。
      const body = srcWebapi.slice(i, srcWebapi.indexOf('\n}\n', i) + 2)
      // 函数体里除了 `solvePowInPage` 之外不许再调任何 PoW 求解器（词边界：`solvePoW_xxx(` 也算）
      const calls = body.match(/solvePoW\w*\s*\(/g) ?? []
      const nonInPage = calls.filter((c) => !/solvePowInPage\s*\(/.test(c))
      return nonInPage.length === 0 && /PoW 必须在浏览器页面内求解/.test(body)
    })(),

  '页面内求解走 CDP Runtime.evaluate + 独立 binding（不复用传输层通道）':
    /solvePowInPage/.test(host) && /Runtime\.evaluate/.test(host) &&
    /__dshPowSolveResult/.test(host) &&
    // prefix 拼法必须与 Node 版**逐字一致**（少一个下划线 ⇒ 服务端判失败 ⇒ 挑战重发）。
    // ⚠️ 判 `host` 而不是 `srcWebapi`：源码里是模板字符串拼接（`${...}`），
    // 产物里才是 `String(input.salt) + "_" + String(input.expireAt) + "_"`。
    /String\(input\.salt\)\s*\+\s*"_"\s*\+\s*String\(input\.expireAt\)\s*\+\s*"_"/.test(host),

  // ── 0.9.2：产物里**不许再有自报家门头** ────────────────────────────────
  //
  // 两条一起看才有意义：
  //  ① **值必须消失** —— 那个头是"只有插件会带"的确定性标记，服务端一行 `if` 就能把
  //     「网页版 vs 插件」分开（`dsh-webin` 的 README 列为最高风险单点）。
  //     这条**不是**"文案复制守卫"：断言的是**要发出去的那个头的值**，它消失 = 不发这个头。
  //     ⚠️ 安全性依据：本产物**不保留注释**（已核：这个头名在产物里只剩下面那条正则，
  //     源码里解释它的那段长注释一个字都没进来）⇒ 不会被注释喂饱。
  //  ② **清扫必须在** —— 家族有 4 个变体，将来若快照里混进任何一个，靠它兜住。
  '产物里不再有伪造的自报家门头（值必须消失）':
    !/deepseek-harness\s*\(\s*\+https:\/\/github\.com\/deepseek-ai\/deepseek-harness\s*\)/.test(host),

  '产物里保留着 x-deepseek-harness* 的前缀清扫（快照混进来也发不出去）':
    /\^x-deepseek-harness/.test(host),

  /**
   * 传输层保活心跳：**光有源码不算** —— 构建没跟上，发出去的包里就没有它。
   *
   * 判据用**函数名**（已核实产物保留标识符：`readTransportPageState` / `judgeObservation` /
   * `pickIntervalMs` / `noteTransportUsed` 都在），不绑文案 —— 文案改一个字不该变红。
   * ⚠️ 必须用**词边界**：`includes('noteTransportUsed')` 会被 `noteTransportUsedX`
   * 命中（第一次写就是这么写的，变异验证时**没变红**才发现）。
   * 面板那半边单独断言 `client` 会读 `.heartbeat`：只在 host 侧加，用户在界面上看不到状态。
   */
  '产物里带着传输层保活心跳（探针/判定/抖动/单例，且面板会显示）':
    /\breadTransportPageState\b/.test(host) &&
    /\bjudgeObservation\b/.test(host) &&
    /\bpickIntervalMs\b/.test(host) &&
    /\bnoteTransportUsed\b/.test(host) &&
    /\btransportHeartbeatSnapshot\b/.test(host) &&
    /\.heartbeat\b/.test(client),

}

let failed = 0
for (const [name, ok] of Object.entries(checks)) {
  if (!ok) failed += 1
  console.log(` ${ok ? '✓' : '✗'} ${name}`)
}
console.log(failed === 0 ? '\n产物核对全部通过 ✅' : `\n产物核对失败 ${failed} 项 ❌`)
process.exitCode = failed === 0 ? 0 : 1
