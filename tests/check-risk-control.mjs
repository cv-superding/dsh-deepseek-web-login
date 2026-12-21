/**
 * 服务端限制错误分类与请求边界回归。
 *
 * 守住 HTTP 401/403 的授权分类、禁言/封禁字段解析、账号目录隔离和页面令牌同步；
 * 设备限制响应不得触发浏览器身份重置或自动重试。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-risk-'))
// 离线用例：绝不允许真去启动系统浏览器（见 check-test-isolation）。
process.env.DSH_NO_BROWSER_TRANSPORT = '1'

const {
  classifyHttpFailure,
  createChatSession,
  createPowHeader,
  isBannedError,
  isMutedError,
  isRiskDeviceError,
  setFetchImpl,
  streamWebCompletion,
  validateAuth,
} = await import('../src/webapi.ts')
const { buildFreshHifScript, transportProfileDir } = await import('../src/browser-transport.ts')
const { RETRY_POLICY } = await import('../src/adapter.ts')

let passed = 0
const failures = []
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failures.push(`${name}: ${error.message}`)
    console.log(`  ✗ ${name}\n      ${error.message}`)
  }
}

// ── ① 错误码分级 ──────────────────────────────────────────────

await test('biz_code=10 判为封禁类账号限制', () => {
  assert.equal(isBannedError({ code: 10, msg: 'USER_IS_BANNED' }), true)
})

await test('biz_code=5（临时禁言）不算永久封禁', () => {
  assert.equal(isBannedError({ code: 5, msg: 'user is muted' }), false)
  assert.equal(isMutedError({ code: 5, msg: 'user is muted' }), true)
})

await test('biz_code=11 判为设备风控，且不算封禁/禁言', () => {
  assert.equal(isRiskDeviceError({ code: 11, msg: 'RISK_DEVICE_DETECTED' }), true)
  assert.equal(isBannedError({ code: 11 }), false)
  assert.equal(isMutedError({ code: 11 }), false)
})

await test('文案兜底：中文「账户已被临时停用」判为封禁', () => {
  // 现场原文（2026-11）：站点在 HTTP 200 上回这句，且不一定是 biz_code=10。
  assert.equal(isBannedError({ msg: '由于违规次数过多，你的账户已被临时停用' }), true)
})

await test('文案兜底：英文 violation of user policies 判为封禁', () => {
  assert.equal(
    isBannedError({
      msg: 'Due to violation of user policies, your account has been suspended until October 18, 2026 00:21.',
    }),
    true,
  )
})

await test('普通错误不会被误判成封禁/设备风控', () => {
  for (const msg of ['invalid chat session id', 'too many requests, please try again later', '']) {
    assert.equal(isBannedError({ code: 1, msg }), false, `误判封禁：${msg}`)
    assert.equal(isRiskDeviceError({ code: 1, msg }), false, `误判设备风控：${msg}`)
  }
})

await test('HTTP 403 的设备风险信号优先归为 DEVICE_RISK，且不重试', () => {
  const body = JSON.stringify({ code: 0, data: { biz_code: 11, biz_msg: 'RISK_DEVICE_DETECTED' } })
  assert.equal(classifyHttpFailure(403, body).code, 'DEVICE_RISK')
  assert.equal(classifyHttpFailure(403, 'device-risk restriction').code, 'DEVICE_RISK')
  assert.ok(!RETRY_POLICY.retryableCodes.includes('DEVICE_RISK'))
})

await test('HTTP 403 单独不再映射成 AUTH；HTTP 401 仍是 AUTH', () => {
  assert.equal(classifyHttpFailure(401, 'Unauthorized').code, 'AUTH')
  assert.equal(classifyHttpFailure(403, 'Forbidden').code, 'PROVIDER_ERROR')
})

await test('HTTP 403 只有明确凭证错误文案时才映射成 AUTH', () => {
  assert.equal(classifyHttpFailure(403, 'Authorization Failed (invalid token)').code, 'AUTH')
})

await test('HTTP 403 的禁言业务信封归为不可重试的账号限制并保留解除时间', () => {
  const muteUntil = 1_800_000_123
  const body = JSON.stringify({
    code: 0,
    data: { biz_code: 5, biz_msg: 'user is muted', biz_data: { mute_until: muteUntil } },
  })
  assert.deepEqual(classifyHttpFailure(403, body), {
    code: 'ACCOUNT_RESTRICTED',
    mutedUntilMs: muteUntil * 1000,
  })
  assert.ok(!RETRY_POLICY.retryableCodes.includes('ACCOUNT_RESTRICTED'))
})

await test('HTTP 403 的封禁类响应归为不可重试限制，并记录本地观察期限', () => {
  const body = JSON.stringify({ code: 0, data: { biz_code: 10, biz_msg: 'USER_IS_BANNED' } })
  const failure = classifyHttpFailure(403, body)
  assert.equal(failure.code, 'ACCOUNT_RESTRICTED')
  assert.ok(failure.mutedUntilMs > Date.now(), '无服务端解除时间时也要保留本地限制状态')
})

const TEST_AUTH = {
  token: 't-risk-control',
  cookie: '',
  hifDliq: '',
  hifLeim: '',
  wasmUrl: '',
  userAgent: 'risk-test-agent',
  capturedAt: '2026-12-21T00:00:00.000Z',
}

async function expectThrown(run) {
  try {
    await run()
  } catch (error) {
    return error
  }
  assert.fail('expected an error')
}

function assertErrorRedacted(error, secret) {
  assert.ok(!String(error?.message ?? error).includes(secret), 'AdapterLlmError message leaked response content')
  assert.ok(!String(error?.cause?.message ?? error?.cause ?? '').includes(secret), 'AdapterLlmError cause leaked response content')
  assert.ok(!String(error?.failure?.message ?? '').includes(secret), 'structured failure leaked response content')
}

await test('HTTP 403 风控会在 completion 运行时停止，且不 failover 或删除 session', async () => {
  const secret = 'RISK_BODY_SECRET_403'
  let fetchCalls = 0
  let sessionCreates = 0
  let failoverCalls = 0
  const deleted = []
  setFetchImpl(async () => {
    fetchCalls += 1
    return new Response(JSON.stringify({ code: 0, data: { biz_code: 11, biz_msg: `RISK_DEVICE_DETECTED ${secret}` } }), {
      status: 403,
      headers: { 'retry-after': '1' },
    })
  })
  try {
    const error = await expectThrown(async () => {
      for await (const _event of streamWebCompletion(
        TEST_AUTH,
        {
          prompt: 'hello',
          promptParts: { head: '', entries: ['user: hello'] },
          thinkingEnabled: false,
          modelType: 'default',
          dshSessionId: 'risk-http-runtime',
          sessionReuseTurns: 2,
          canFailover: () => { failoverCalls += 1; return true },
          onDeleteSession: (id) => deleted.push(id),
        },
        {
          createSession: async () => { sessionCreates += 1; return 'risk-session-403' },
          powHeader: async () => 'test-pow',
        },
      )) { /* no response events expected */ }
    })
    assert.equal(error.code, 'DEVICE_RISK')
    assert.equal(fetchCalls, 1, 'device risk must stop rather than retry')
    assert.equal(sessionCreates, 1, 'device risk must not rotate to another session')
    assert.equal(failoverCalls, 0, 'device risk must not ask the host to switch accounts')
    assert.deepEqual(deleted, [], 'device risk must keep the current session rather than retire/delete it')
    assertErrorRedacted(error, secret)
  } finally {
    setFetchImpl()
  }
})

await test('PoW and account-validation HTTP errors do not surface response bodies', async () => {
  const secret = 'RISK_BODY_SECRET_ACCOUNT'
  setFetchImpl(async () => new Response(`RISK_DEVICE_DETECTED ${secret}`, { status: 403 }))
  try {
    const powError = await expectThrown(() => createPowHeader(TEST_AUTH, '/api/v0/chat/completion'))
    assert.equal(powError.code, 'DEVICE_RISK')
    assertErrorRedacted(powError, secret)

    const validation = await validateAuth(TEST_AUTH)
    assert.equal(validation.ok, false)
    assert.equal(validation.errorCode, 'DEVICE_RISK')
    assert.ok(!validation.error.includes(secret), 'account validation leaked response content')
  } finally {
    setFetchImpl()
  }
})

await test('users/current 200 业务错误也会剔除原始 body', async () => {
  const secret = 'AUTHORIZATION=SECRET_ACCOUNT_BODY'
  setFetchImpl(async () => new Response(JSON.stringify({ code: 0, data: { biz_code: 40003, biz_msg: secret } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }))
  try {
    const validation = await validateAuth(TEST_AUTH)
    assert.equal(validation.ok, false)
    assert.ok(!validation.error.includes(secret), 'account validation leaked business response body')
  } finally {
    setFetchImpl()
  }
})

await test('session-create HTTP errors only report status and safe classification', async () => {
  const secret = 'SESSION_CREATE_SECRET_BODY'
  setFetchImpl(async () => new Response(`Authorization Failed ${secret}`, { status: 403 }))
  try {
    const error = await expectThrown(() => createChatSession(TEST_AUTH))
    assert.equal(error.code, 'AUTH')
    assertErrorRedacted(error, secret)
  } finally {
    setFetchImpl()
  }
})

await test('session-create business errors use safe allowlisted wording', async () => {
  const secret = 'SESSION_CREATE_BUSINESS_SECRET'
  setFetchImpl(async () => new Response(JSON.stringify({ code: 0, data: { biz_code: 40303, biz_msg: secret } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }))
  try {
    const error = await expectThrown(() => createChatSession(TEST_AUTH))
    assertErrorRedacted(error, secret)
    assert.match(error.message, /服务方提供的验证指引/)
  } finally {
    setFetchImpl()
  }
})

await test('40303 验证提示不建议换账号或等待后重试，业务响应原文不外泄', async () => {
  const secret = 'authorization=SECRET_CHALLENGE_BODY'
  setFetchImpl(async () => new Response(JSON.stringify({
    code: 0,
    data: { biz_code: 40303, biz_msg: `CHALLENGE_REQUIRED ${secret}` },
  }), { status: 200, headers: { 'content-type': 'application/json' } }))
  try {
    const error = await expectThrown(async () => {
      for await (const _event of streamWebCompletion(
        TEST_AUTH,
        {
          prompt: 'hello',
          promptParts: { head: '', entries: ['user: hello'] },
          thinkingEnabled: false,
          modelType: 'default',
          dshSessionId: 'challenge-guidance-runtime',
          sessionReuseTurns: 2,
        },
        {
          createSession: async () => 'challenge-session',
          powHeader: async () => 'test-pow',
        },
      )) { /* no response events expected */ }
    })
    assertErrorRedacted(error, secret)
    assert.match(error.message, /验证指引/)
    assert.match(error.message, /验证被拒绝，请停止请求/)
    assert.doesNotMatch(error.message, /换一个号|换账号|10~30 分钟|稍后.*重试|重新尝试/)
  } finally {
    setFetchImpl()
  }
})

await test('上传与 session-create 的错误文案不直接内嵌响应 body', () => {
  const source = readFileSync(new URL('../src/webapi.ts', import.meta.url), 'utf8')
  assert.ok(!source.includes('text.slice('), 'HTTP body preview must not be embedded in AdapterLlmError')
  assert.ok(!source.includes('cause: new Error(text)'), 'raw HTTP body must not be attached as an error cause')
  assert.ok(!source.includes('DeepSeek 图片上传被拒（code ${biz.code}）：${biz.msg}'))
  assert.ok(!source.includes('DeepSeek 网页端错误（code ${code}）：${msg}'))
  assert.ok(source.includes("httpFailureMessage('DeepSeek 图片上传', resp.status, failure.code)"))
  assert.ok(!source.includes('return fail(bizError.msg)'))
})

// ── ② profile 按账号分 ────────────────────────────────────────

await test('profile 目录按账号分，隔离会话与 cookie 状态', () => {
  const a = transportProfileDir('alice@example.com')
  const b = transportProfileDir('bob@example.com')
  assert.notEqual(a, b, '两个账号必须落在不同 profile，避免会话或 cookie 串用')
  // 用 dirname 而不是切 '/'：Windows 上是反斜杠（这条用例最初就是这么错的）。
  assert.equal(dirname(a), dirname(b), '应在同一个根目录下')
})

await test('profile 目录名被 sanitize（邮箱的 @ 不能把目录写到别处）', () => {
  const dir = transportProfileDir('../../etc/passwd')
  assert.equal(dir.includes('..'), false, '不能出现 ..')
  assert.equal(/[\\/]etc[\\/]passwd$/.test(dir), false, '不能真的落到 /etc/passwd')
  assert.equal(dir.includes('@'), false, '不能带 @')
})

await test('拿不到账号 id 时落到一个稳定的兜底目录（而不是随机）', () => {
  const a = transportProfileDir(undefined)
  const b = transportProfileDir('')
  assert.equal(a, b)
  assert.equal(a.endsWith('_anonymous'), true)
})

// ── ③ 页面脚本：真求值 ────────────────────────────────────────

/** 用 `new Function` 把产物跑起来 —— 断言的是**行为**，不是字符串形状。 */
function runScript(headers, storageValue) {
  const hdr = { ...headers }
  const localStorage = {
    getItem(key) {
      return key === 'hif_leim_cached' ? storageValue : null
    },
  }
  const run = new Function('hdr', 'localStorage', `${buildFreshHifScript('hdr')};return hdr;`)
  return run(hdr, localStorage)
}

await test('页面里的新令牌会覆盖登录快照（JSON 串形态）', () => {
  const out = runScript({ 'x-hif-leim': 'STALE_SNAPSHOT' }, JSON.stringify('FRESH_FROM_PAGE'))
  assert.equal(out['x-hif-leim'], 'FRESH_FROM_PAGE')
})

await test('页面里的新令牌会覆盖登录快照（裸串形态）', () => {
  const out = runScript({ 'x-hif-leim': 'STALE_SNAPSHOT' }, 'FRESH_RAW')
  assert.equal(out['x-hif-leim'], 'FRESH_RAW')
})

await test('头名大小写不同也改得到（真实链路键大小写不保证）', () => {
  const out = runScript({ 'X-Hif-Leim': 'STALE' }, JSON.stringify('FRESH'))
  assert.equal(out['X-Hif-Leim'], 'FRESH')
})

await test('原请求里没有这个头时也能补上', () => {
  const out = runScript({ accept: '*/*' }, JSON.stringify('FRESH'))
  assert.equal(out['x-hif-leim'], 'FRESH')
})

await test('页面里读不到 ⇒ 一个字节都不改（沿用快照）', () => {
  for (const empty of [null, undefined, '', '""']) {
    const out = runScript({ 'x-hif-leim': 'STALE' }, empty)
    assert.equal(out['x-hif-leim'], 'STALE', `readable=${JSON.stringify(empty)} 时不该改动`)
  }
})

await test('JSON 解析失败 ⇒ 不改、也不抛（这段脚本不许让请求失败）', () => {
  const out = runScript({ 'x-hif-leim': 'STALE' }, '"broken json')
  assert.equal(out['x-hif-leim'], 'STALE')
})

await test('产物里没有反引号（它会被嵌进模板字符串）', () => {
  assert.equal(buildFreshHifScript('hdr').includes('`'), false)
})

// ── ④ 设备限制后的停止边界 ──────────────────────────────────

await test('RISK_DEVICE_DETECTED 不触发身份重置或自动重试', () => {
  const webapi = readFileSync(new URL('../src/webapi.ts', import.meta.url), 'utf8')
  const browserTransport = readFileSync(new URL('../src/browser-transport.ts', import.meta.url), 'utf8')
  assert.ok(!webapi.includes('requestTransportProfileReset'), '服务端拒绝不能安排新的浏览器身份')
  assert.ok(!webapi.includes('RISK_DEVICE_RETRY_MS'), '设备限制后不得安排自动重试')
  assert.ok(!browserTransport.includes('requestTransportProfileReset'), '不保留服务拒绝触发的身份重置入口')
})

if (failures.length) {
  console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项 ❌`)
  for (const failure of failures) console.log(' -', failure)
  process.exit(1)
}
console.log(`\n通过 ${passed} 项，全部通过 ✅`)
