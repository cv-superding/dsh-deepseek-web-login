/**
 * 自动重登的判据与凭证库回归（0.6.14）。
 *
 * 背景：网页端凭证实测寿命 **≈2 小时**（三个号分别活 88 / 119 / 120 分钟），到期后回
 * `40003 invalid token`；而官方桌面端里插件拿不到 Electron / 浏览器分区
 * （`/login/recover` 直接回"当前环境不是 Electron 桌面端"）。
 * 唯一可行路径是"用存的邮箱密码 + 真实浏览器登录"，于是**密码从哪来、匹配给谁、
 * 什么时候该重登**就成了必须钉死的判据 —— 错了不是崩溃，而是"悄悄不再重登"或
 * "把 A 的密码用到 B 上"，都很难发现。
 *
 * 用法: node tests/check-relogin.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 先钉住 DSH_HOME，别碰真实 ~/.dsh
const HOME = mkdtempSync(join(tmpdir(), 'dswl-relogin-'))
process.env.DSH_HOME = HOME

const {
  TOKEN_RENEW_AFTER_MS,
  credentialForAccount,
  credentialForDisplay,
  credentialsPath,
  maskLocalPart,
  readCredentialEntries,
  rememberCredential,
  removeCredential,
  saveCredential,
  selectReloginTargets,
} = await import('../src/relogin.ts')
const { clearAllCredentials, saveCredential: saveUiCredential } = await import('../src/credentials.ts')
const { buildAutoLoginExpression } = await import('../src/browser-login.ts')
const { readFileSync } = await import('node:fs')

let passed = 0
const failures = []
function test(name, fn) {
  try {
    fn()
    passed += 1
    console.log(` ✓ ${name}`)
  } catch (error) {
    failures.push(`${name}: ${error?.message ?? error}`)
    console.log(` ✗ ${name}\n   ${error?.message ?? error}`)
  }
}

// ── 脱敏匹配：必须与服务端规则一致，否则"匹配不上"会被误判成"没有密码" ─────────
// 样本取自真实账号（两条都是实测 display 原文）。
test('脱敏规则与服务端一致（真实样本）', () => {
  assert.equal(maskLocalPart('davidciwu33+w4@gmail.com'), 'davi*******+w4@gmail.com')
  assert.equal(maskLocalPart('zanaphiwu69+w68@gmail.com'), 'zana********w68@gmail.com')
})
test('本地部分太短 ⇒ 不猜（返回 undefined）', () => {
  assert.equal(maskLocalPart('abc@x.com'), undefined)
  assert.equal(maskLocalPart('ab@gmail.com'), undefined)
  assert.equal(maskLocalPart('没有@的串'), undefined)
})
test('按脱敏名唯一匹配；对不上或发生凭证碰撞时 fail-closed', () => {
  const entries = [{ email: 'davidciwu33+w6@gmail.com', password: 'p' }]
  assert.equal(credentialForDisplay('davi*******+w6@gmail.com', entries)?.password, 'p')
  assert.equal(credentialForDisplay('DAVI*******+W6@GMAIL.COM', entries)?.password, 'p')
  // 同前缀不同尾号 —— 绝不能拿 +w5 的密码去登 +w6。
  assert.equal(credentialForDisplay('davi*******+w5@gmail.com', entries), undefined)
  assert.equal(credentialForDisplay('davi*******+w6@other.com', entries), undefined)
  assert.equal(credentialForDisplay(undefined, entries), undefined)
  const collision = [
    { email: 'davidciwu33+w6@gmail.com', password: 'one' },
    { email: 'davidciwu34+w6@gmail.com', password: 'two' },
  ]
  assert.equal(credentialForDisplay('davi*******+w6@gmail.com', collision), undefined)
})

test('另一个没有保存密码的账号也会让脱敏显示匹配失效', () => {
  clearAllCredentials()
  const display = 'davi*******+w6@gmail.com'
  const entries = [{ email: 'davidciwu33+w6@gmail.com', password: 'saved-password' }]
  const accounts = [
    { id: 'acc_saved', user: { display } },
    { id: 'acc_unsaved', user: { display } },
  ]
  assert.equal(credentialForDisplay(display, entries, accounts), undefined)
  assert.equal(credentialForAccount('acc_saved', undefined, display, entries, accounts), undefined)
  assert.deepEqual(
    selectReloginTargets({ accounts, entries }),
    [],
    'one saved email cannot be assigned to either colliding account by its masked display',
  )
})

test('旧版脱敏凭据没有已验证 serverId 时不允许自动重登', () => {
  clearAllCredentials()
  saveCredential('legacy-account', 'davidciwu33+w6@gmail.com', 'legacy-password')
  const entries = readCredentialEntries()
  const account = { id: 'legacy-account', user: { display: 'davi*******+w6@gmail.com' } }
  assert.equal(credentialForAccount(account.id, undefined, account.user.display, entries, [account]), undefined)
  assert.deepEqual(selectReloginTargets({ accounts: [account], entries }), [])
})

test('已有账号绑定与当前 serverId 不一致时不回退到旧版脱敏凭据', () => {
  clearAllCredentials()
  assert.equal(
    rememberCredential(
      { email: 'davidciwu33+w6@gmail.com', password: 'bound-password' },
      { ok: true, user: { id: 'server-user-a', display: 'davi*******+w6@gmail.com' } },
      'acc-bound',
    ),
    true,
  )
  saveCredential('legacy-account', 'davidciwu34+w6@gmail.com', 'legacy-password')
  const entries = readCredentialEntries()
  const account = { id: 'acc-bound', serverId: 'server-user-b', user: { display: 'davi*******+w6@gmail.com' } }
  assert.equal(credentialForAccount(account.id, account.serverId, account.user.display, entries, [account]), undefined)
})

test('remember=true 的凭据只在校验成功并返回身份后保存', () => {
  clearAllCredentials()
  const credentials = { email: 'davidciwu33+w6@gmail.com', password: 'remember-me' }
  assert.equal(rememberCredential(credentials, { ok: false, user: { id: 'server-user' } }, 'acc_1'), false)
  assert.equal(readCredentialEntries().length, 0, '校验失败时不可回退到邮箱 key')
  assert.equal(rememberCredential(credentials, { ok: true }, 'acc_1'), false)
  assert.equal(readCredentialEntries().length, 0, 'ok 但没有返回用户身份时也不可保存')

  assert.equal(
    rememberCredential(credentials, { ok: true, user: { id: 'server-user-1', display: 'davi*******+w6@gmail.com' } }, 'acc_1'),
    true,
  )
  const entries = readCredentialEntries()
  const accounts = [{ id: 'acc_1', serverId: 'server-user-1', user: { display: 'davi*******+w6@gmail.com' } }]
  assert.deepEqual(entries, [], 'verified account-id secrets must not become masked-email fallback candidates')
  assert.equal(credentialForAccount('acc_1', 'server-user-1', accounts[0].user.display, entries, accounts)?.password, 'remember-me')
  assert.equal(credentialForAccount('acc_1', 'different-server-user', accounts[0].user.display, entries, accounts), undefined)
  assert.equal(credentialForAccount('acc_1', 'server-user-1', accounts[0].user.display, entries)?.password, 'remember-me')
})

// ── 凭证读写（原子、大小写不敏感去重、坏文件不崩） ──────────────────────────
test('写入 / 读取 / 去重 / 删除', () => {
  clearAllCredentials()
  saveCredential('a@x.com', 'p1')
  saveCredential('b@x.com', 'p2')
  saveCredential('A@X.com', 'p3') // 大小写不同 = 同一条，覆盖
  const entries = readCredentialEntries()
  assert.equal(entries.length, 2, `去重失败：${JSON.stringify(entries)}`)
  assert.equal(entries.find((e) => e.email.toLowerCase() === 'a@x.com')?.password, 'p3', '应被覆盖为新密码')
  assert.equal(removeCredential('a@x.com'), true)
  assert.equal(removeCredential('a@x.com'), false, '删过了再删应返回 false')
  assert.equal(readCredentialEntries().length, 1)
  assert.ok(credentialsPath().includes('web-login'), '凭证应落在 web-login 目录下')
})
test('设置页保存的密码可以被自动重登模块读取', () => {
  clearAllCredentials()
  saveUiCredential('acc_1', { email: 'davidciwu33+w4@gmail.com', password: 'ui-pw' })
  const entries = readCredentialEntries()
  assert.equal(entries.length, 1, '设置页保存的凭证不能被另一种格式吞掉')
  assert.equal(credentialForDisplay('davi*******+w4@gmail.com', entries)?.password, 'ui-pw')
})

// ── 挑"该重登"的账号 ──────────────────────────────────────────────────────
const creds = [
  { email: 'davidciwu33+w4@gmail.com', password: 'p' },
  { email: 'zanaphiwu69+w68@gmail.com', password: 'p' },
]
const now = Date.parse('2026-09-30T22:00:00Z')
const minutesAgo = (n) => new Date(now - n * 60_000).toISOString()

test('只挑"已失效 / 快到期"的（自动续期用 onlyStale）', () => {
  const targets = selectReloginTargets({
    accounts: [
      // 已失效
      { id: 'a', serverId: 'server-a', capturedAt: minutesAgo(130), lastVerifyError: { at: minutesAgo(5) }, user: { display: 'davi*******+w4@gmail.com' } },
      // 快到期（>100 分钟）
      { id: 'b', serverId: 'server-b', capturedAt: minutesAgo(110), user: { display: 'zana********w68@gmail.com' } },
    ],
    entries: creds,
    now,
    onlyStale: true,
  })
  assert.equal(targets.length, 2)
  assert.equal(targets.find((t) => t.accountId === 'a')?.reason, 'expired')
  assert.equal(targets.find((t) => t.accountId === 'b')?.reason, 'expiring')
})
test('还新鲜的号不挑（自动续期不该白跑浏览器）', () => {
  const targets = selectReloginTargets({
    accounts: [{ id: 'c', serverId: 'server-c', capturedAt: minutesAgo(10), user: { display: 'davi*******+w4@gmail.com' } }],
    entries: creds,
    now,
    onlyStale: true,
  })
  assert.equal(targets.length, 0)
})
test('手动「一键重登」= 全刷（不看到期没到期）', () => {
  const targets = selectReloginTargets({
    accounts: [{ id: 'c', serverId: 'server-c', capturedAt: minutesAgo(10), user: { display: 'davi*******+w4@gmail.com' } }],
    entries: creds,
    now,
  })
  assert.equal(targets.length, 1)
  assert.equal(targets[0]?.reason, 'manual')
})
test('没有凭证 / 匹配不上的账号不会被挑（避免拿错密码）', () => {
  const targets = selectReloginTargets({
    accounts: [
      { id: 'x', capturedAt: minutesAgo(200), user: { display: 'nobody*****@gmail.com' } },
      { id: 'y', capturedAt: minutesAgo(200) },
    ],
    entries: creds,
    now,
  })
  assert.equal(targets.length, 0)
})
test('阈值就是实测寿命的量级（2 小时 / 提前 20 分钟）', () => {
  assert.equal(TOKEN_RENEW_AFTER_MS, 100 * 60_000)
})

// ── 页面内登录脚本：这几条是整条链路的支点，必须守 ──────────────────────────
test('页面登录脚本：打到正确接口 + 用数美 device_id + 回写 localStorage', () => {
  const expr = buildAutoLoginExpression('a@x.com', 'pw')
  assert.ok(expr.includes('/api/v0/users/login'), '必须打密码登录接口')
  assert.ok(expr.includes('SMSdk'), '必须取自数美 SDK 的 device_id（否则风控判 RISK_DEVICE_DETECTED）')
  assert.ok(expr.includes('device_id'), '请求体必须带 device_id')
  assert.ok(expr.includes("localStorage.setItem('userToken'"), '必须把 token 回写 localStorage，主流程才能照旧捕获')
  assert.ok(expr.includes('"a@x.com"'), '邮箱要作为字面量注入')
})
test('页面登录脚本：网址/密码里的特殊字符不会破坏脚本', () => {
  // 密码里带引号与反斜杠 —— 拼错就是"页面里报错"，而且只在特定密码下才复现
  const expr = buildAutoLoginExpression('a"b@x.com', 'p"w\\1')
  assert.ok(expr.includes('\\"'), '引号必须被转义')
  // 自证：整段能被 JavaScript 解析（语法错会在这里直接抛）
  assert.doesNotThrow(() => new Function(`return ${expr}`))
})

// ── 接线守卫：判据写好了必须真的被调用 ────────────────────────────────────
test('清除当前账号密码时，也能精确删除旧版按脱敏邮箱存储的凭据', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  const start = src.indexOf("route === '/credentials/clear'")
  const end = src.indexOf("route === '/status'", start)
  assert.ok(start >= 0 && end > start, '凭据清除路由应保持可定位')
  const route = src.slice(start, end)
  assert.ok(route.includes('readAccount(activeId)'), '清除旧格式凭据需要读取当前账号标识')
  assert.ok(route.includes('credentialForAccount('), '只按经账号身份绑定的凭据定位，不许清除任意账号密码')
})
test('index.ts 真的接上了：自动重登 + 一键重登 + 定时检查读开关', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  assert.ok(src.includes('autoReloginOne('), '必须定义/调用 autoReloginOne')
  assert.ok(src.includes("route === '/login/relogin-all'"), '必须有一键重登路由')
  assert.ok(/credentialForAccount\(target\.id, target\.serverId, target\.user\?\.display/.test(src), '单条重登要优先按 verified account id 找凭证')
  assert.ok(
    /setInterval\([\s\S]{0,1200}?readGateSettings\(\)\?\.autoRelogin !== true/.test(src),
    '定时检查必须每轮重读设置（否则开关要重启才生效）',
  )
})
test('切换账号后刷新当前账号的已保存密码按钮状态', () => {
  const src = readFileSync(new URL('../src/client/index.ts', import.meta.url), 'utf8')
  const start = src.indexOf('const switchToAccount = async')
  const end = src.indexOf('const removeAccountById = async', start)
  const switcher = src.slice(start, end)
  assert.ok(start >= 0 && end > start, '账号切换处理函数应可定位')
  assert.match(switcher, /await loadAccounts\(\)[\s\S]{0,120}?await refresh\(false\)[\s\S]{0,120}?await syncSavedState\(\)/)
})
test('浏览器登录记住密码按捕获完成后的账号 id 保存，不覆盖之前活动账号', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  const start = src.indexOf("route === '/login/browser'")
  const end = src.indexOf("route === '/login/external'", start)
  assert.ok(start >= 0 && end > start, '浏览器登录路由应保持可定位')
  const route = src.slice(start, end)
  const commitAt = route.indexOf('const commit = commitCapturedAuth(commitAuth)')
  const saveAt = route.indexOf('rememberCredential(')
  assert.ok(commitAt >= 0 && saveAt > commitAt, '必须先提交并识别本次捕获账号，再尝试保存密码')
  assert.match(route.slice(saveAt, saveAt + 100), /check\s*\?\?\s*\{\}/, '保存函数必须接收校验结果，且不能在缺少校验时降级')
  assert.match(route.slice(saveAt, saveAt + 100), /commit\.recordId/, '密码别名必须绑定本次提交的账号 id')
})
test('一键重登按当前账号的已验证显示身份匹配密码，不使用账号 id 别名兜底', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  const start = src.indexOf("route === '/login/browser'")
  const end = src.indexOf("route === '/login/external'", start)
  const route = src.slice(start, end)
  assert.match(route, /freshBody\?\.useSaved === true && activeRecord[\s\S]{0,220}?credentialForAccount\(/)
  assert.ok(!route.includes('loadCredential(activeAccountId()'), '账号 id 不能单独作为密码归属证明')
  assert.ok(!route.includes('anyCredential()'), '不能在活动账号无匹配密码时猜用其它账号')
})
test('browser-login 的自动登录失败不会掐死手动路径', () => {
  const src = readFileSync(new URL('../src/browser-login.ts', import.meta.url), 'utf8')
  assert.ok(src.includes('if (options.credentials)'), '要给 browserLogin 加 credentials 入口')
  assert.ok(/autoLoginError = auto\.error/.test(src), '失败要记下原因再继续等手动登录')
  assert.ok(src.includes('autoLoginError ? { autoLoginError }'), '原因要带进结果里')
})

console.log(`\n通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项 ❌` : '，全部通过 ✅'}`)
for (const f of failures) console.log('  - ' + f)
if (failures.length) process.exitCode = 1
rmSync(HOME, { recursive: true, force: true })
