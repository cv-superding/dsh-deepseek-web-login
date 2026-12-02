/** 403 / 限制状态 / 单账号只读复查：真实 apply + handler，所有上游请求均为本地替身。 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

const home = mkdtempSync(join(tmpdir(), 'dswl-restrictions-'))
process.env.DSH_HOME = home
process.env.DSH_NO_BROWSER_TRANSPORT = '1'
const nativeFetch = globalThis.fetch
globalThis.fetch = async () => { throw new Error('测试禁止真实网络请求') }
const { httpErrorCode, writeAuth } = await import('../src/auth.ts')
const { hasKnownRestriction, restrictionCheckError, isAuthFailureMessage } = await import('../src/auth-status.ts')
const { readAccount, listAccounts, updateAccount, removeAccount, activeAccountId } = await import('../src/accounts.ts')
const { probeOnce } = await import('../src/probe.ts')
const { setFetchImpl } = await import('../src/webapi.ts')
const { apply } = await import('../src/index.ts')
let passed = 0
const failures = []
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`) }
  catch (error) { failures.push(`${name}: ${error.message}`); console.log(`  ✗ ${name}\n    ${error.stack}`) }
}
const envelope = (chat) => ({ code: 0, data: { biz_data: { id: 'offline-user', ...(chat ? { chat } : {}) } } })
const response = (chat) => new Response(JSON.stringify(envelope(chat)), { status: 200 })
const authA = { token: 'offline-restriction-A', cookie: 'offline=A' }
const authB = { token: 'offline-restriction-B', cookie: 'offline=B' }
writeAuth(authA)
const idA = activeAccountId()
writeAuth(authB)
const idB = activeAccountId()
assert.ok(idA && idB && idA !== idB)
let handler
apply({ effect: (fn) => fn(), llm: { registerAdapter() {}, listProviders: () => [] },
  webServer: { register: (options) => { handler = options.handler } }, get: () => undefined }, { probeIntervalMs: 0 })
assert.equal(typeof handler, 'function')
async function post(route, body, raw = false) {
  const req = Readable.from([raw ? body : JSON.stringify(body)])
  req.method = 'POST'
  req.url = `/deepseek-web-login/api${route}`
  const res = { statusCode: 0, body: '', writeHead(code) { this.statusCode = code }, end(text) { this.body = text ?? '' } }
  await handler(req, res)
  assert.notEqual(res.statusCode, 0, 'handler 必须实际响应')
  return { code: res.statusCode, data: JSON.parse(res.body) }
}
const calls = []
function mockCurrent(makeResponse) {
  calls.length = 0
  setFetchImpl(async (input, init) => {
    assert.ok(String(input).includes('/api/v0/users/current'), `只允许只读身份校验，实际 ${input}`)
    const method = init?.method ?? 'GET'
    assert.equal(method, 'GET')
    const authorization = new Headers(init?.headers).get('authorization')
    calls.push(authorization)
    return makeResponse()
  })
}
try {
  await test('403 默认拒绝访问；只有明确凭证失效才 AUTH；401/429 不变', () => {
    for (const body of ['', 'Forbidden', 'user is muted', 'invalid token: account is banned']) assert.equal(httpErrorCode(403, body), 'ACCESS_DENIED')
    assert.equal(httpErrorCode(403, 'invalid token'), 'AUTH')
    assert.equal(httpErrorCode(401, ''), 'AUTH')
    assert.equal(httpErrorCode(429, ''), 'RATE_LIMIT')
    assert.equal(isAuthFailureMessage('users/current HTTP 403 —— 登录态可能已过期，建议重新登录'), false)
  })
  await test('限制 marker 无截止时间仍生效；缺字段不清除；明确 false 才解除', () => {
    const at = '2026-12-02T10:00:00.000Z'
    const later = '2026-12-02T10:01:00.000Z'
    const old = restrictionCheckError(undefined, { muted: true }, at)
    const kept = restrictionCheckError(old, undefined, later)
    assert.ok(hasKnownRestriction({ lastCheckError: kept, lastVerifiedAt: later }))
    assert.equal(restrictionCheckError(kept, { muted: false }, later), undefined)
    assert.equal(restrictionCheckError({ at, message: 'HTTP 500' }, undefined, later), undefined)
    assert.ok(hasKnownRestriction({ limit: { untilMs: Date.now() + 60000 } }))
  })
  await test('指定 id 仅复查一个账号；身份有效但 muted 仍计入受限', async () => {
    const before = readAccount(idB)
    mockCurrent(() => response({ is_muted: true }))
    const { code, data } = await post('/accounts/refresh', { id: idA })
    assert.equal(code, 200)
    assert.deepEqual([data.checked, data.passed, data.failed, data.restricted], [1, 1, 0, 1])
    assert.equal(calls.length, 1)
    assert.ok(calls[0]?.endsWith(authA.token))
    assert.deepEqual(readAccount(idB), before, '其他账号必须不变')
    assert.ok(hasKnownRestriction(readAccount(idA)))
  })
  await test('缺少 chat 的成功复查仍保留已知限制；网络失败也不能当成解除', async () => {
    mockCurrent(() => response())
    let result = await post('/accounts/refresh', { id: idA })
    assert.equal(result.data.restricted, 1)
    assert.ok(hasKnownRestriction(readAccount(idA)))
    mockCurrent(() => new Response('offline failure', { status: 500 }))
    result = await post('/accounts/refresh', { id: idA })
    assert.equal(result.data.transportFailed, 1)
    assert.ok(hasKnownRestriction(readAccount(idA)), '网络失败不能抹掉上次的受限结论')
  })
  await test('明确 is_muted=false 清理限制 marker 和倒计时', async () => {
    updateAccount(idA, { limit: { untilMs: Date.now() + 60000, observedAt: new Date().toISOString() } })
    mockCurrent(() => response({ is_muted: false }))
    const { data } = await post('/accounts/refresh', { id: idA })
    assert.equal(data.restricted, 0)
    assert.equal(hasKnownRestriction(readAccount(idA)), false)
    assert.equal(readAccount(idA).limit, undefined)
    assert.equal(readAccount(idA).lastCheckError, undefined)
  })
  await test('不存在/空白/非字符串 id 和非法 JSON 不得扩大为全库复查', async () => {
    mockCurrent(() => response({ is_muted: false }))
    for (const [body, code] of [[{ id: 'missing-offline' }, 404], [{ id: '' }, 400], [{ id: ' ' }, 400], [{ id: null }, 400], [{ id: 1 }, 400]]) {
      assert.equal((await post('/accounts/refresh', body)).code, code)
    }
    assert.equal((await post('/accounts/refresh', '{bad', true)).code, 400)
    assert.equal(calls.length, 0)
  })
  await test('不带 id 仍兼容全库串行复查', async () => {
    mockCurrent(() => response({ is_muted: false }))
    const { data } = await post('/accounts/refresh', {})
    assert.equal(data.checked, 2)
    assert.equal(calls.length, 2)
    assert.equal(new Set(calls).size, 2)
  })
  await test('受限重登只复查，不清凭证、不进入登录流程；缺限制字段仍保持受限反馈', async () => {
    for (const make of [() => new Response('Forbidden', { status: 403 }), () => response({ is_muted: true }), () => response()]) {
      mockCurrent(make)
      const before = readAccount(idA)
      const activeBefore = activeAccountId()
      const { data } = await post('/login/relogin', { id: idA })
      assert.equal(data.ok, false)
      assert.equal(data.restricted, true)
      assert.ok(/未清理登录态、未打开登录窗口/.test(data.error))
      assert.equal(readAccount(idA).token, before.token)
      assert.equal(readAccount(idA).cookie, before.cookie)
      assert.equal(activeAccountId(), activeBefore)
      assert.equal(calls.length, 1)
    }
  })
  await test('探活迟到结果不得污染新 token', async () => {
    let resolve
    mockCurrent(() => new Promise((done) => { resolve = done }))
    const pending = probeOnce(readAccount(idA))
    assert.equal(typeof resolve, 'function', '确认请求已挂起')
    const replacement = updateAccount(idA, { token: 'offline-replacement', lastCheckError: undefined })
    resolve(new Response('unauthorized', { status: 401 }))
    await pending
    assert.deepEqual(readAccount(idA), replacement)
  })
  await test('探活期间删除账号，迟到结果不得复活它', async () => {
    let resolve
    mockCurrent(() => new Promise((done) => { resolve = done }))
    const pending = probeOnce(readAccount(idB))
    assert.equal(typeof resolve, 'function')
    assert.equal(removeAccount(idB), true)
    resolve(response({ is_muted: true }))
    await pending
    assert.equal(readAccount(idB), undefined)
    assert.equal(listAccounts().length, 1)
  })
} finally {
  setFetchImpl(undefined)
  globalThis.fetch = nativeFetch
  rmSync(home, { recursive: true, force: true })
}
console.log(failures.length ? `通过 ${passed} 项，失败 ${failures.length} 项 ❌` : `通过 ${passed} 项，全部通过 ✅`)
if (failures.length) process.exitCode = 1
