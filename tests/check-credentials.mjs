/**
 * 本机凭据存储（`~/.dsh/web-login/credentials.json`，一键重登用）。
 *
 * 为什么值得单独守：**这里存的是密码**。三个点必须钉住：
 *  ① 文件权限 0600（Windows 上无效，但 Linux/macOS 必须）；
 *  ② 删除要真删（账号、邮箱两条都清）；
 *  ③ 账号 id 变了还能靠邮箱找回（重建账号后仍能一键重登）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-cred-'))

const {
  anyCredential,
  clearAllCredentials,
  clearCredential,
  hasSavedCredential,
  hasVerifiedCredentialBinding,
  listSavedCredentials,
  loadCredential,
  loadVerifiedCredential,
  saveCredential,
  saveVerifiedCredential,
} =
  await import('../src/credentials.ts')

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

const file = () => join(process.env.DSH_HOME, 'web-login', 'credentials.json')

await test('账号 id 查询要求已验证邮箱；邮箱 key 可直接匹配', () => {
  saveCredential('acc_1', { email: 'a@b.com', password: 'p@ss' })
  assert.equal(loadCredential('acc_1'), undefined, '没有账号身份时不能盲信旧 id 别名')
  assert.equal(loadCredential('acc_1', 'a@b.com')?.password, 'p@ss')
  assert.equal(loadCredential('acc_1', 'wrong@example.com'), undefined, 'id 别名邮箱不符时必须拒绝')
  assert.equal(loadCredential('a@b.com')?.password, 'p@ss', '按邮箱也要能查到')
  assert.equal(hasSavedCredential('acc_1'), false, '未知身份的 id 不应启用一键重登')
  assert.equal(hasSavedCredential('acc_1', 'a@b.com'), true, '邮箱确认后可启用匹配的重登')
  assert.equal(hasSavedCredential('acc_2'), false, '其它账号的密码不能启用当前账号的"一键重登"')
})

await test('空邮箱/空密码不写（防把半截表单存成"记住的密码"）', () => {
  saveCredential('acc_bad', { email: '', password: 'x' })
  saveCredential('acc_bad2', { email: 'x@y.com', password: '' })
  assert.equal(loadCredential('acc_bad'), undefined)
  assert.equal(loadCredential('acc_bad2'), undefined)
})

await test('已验证的账号凭据按本地账号 id 与服务端用户 id 绑定', () => {
  clearAllCredentials()
  saveVerifiedCredential('acc_verified', 'server-user-1', { email: 'verified@example.com', password: 'secret' })
  assert.equal(loadVerifiedCredential('acc_verified', 'server-user-1')?.password, 'secret')
  assert.equal(loadVerifiedCredential('acc_verified', 'server-user-2'), undefined)
  assert.equal(loadVerifiedCredential('another-account', 'server-user-1'), undefined)
  assert.equal(hasVerifiedCredentialBinding('acc_verified'), true)
})

await test('文件权限 0600（POSIX 上必须是，Windows 上跳过）', () => {
  if (process.platform === 'win32') return
  const mode = statSync(file()).mode & 0o777
  assert.equal(mode, 0o600, `权限是 ${mode.toString(8)}`)
})

await test('账号 id 变化后，只有通过已验证邮箱才能找回旧密码', () => {
  clearAllCredentials()
  saveCredential('acc_old', { email: 'c@d.com', password: 'pw2' })
  assert.equal(loadCredential('acc_brand_new'), undefined, '新 id 不得继承任意旧密码')
  assert.equal(loadCredential('acc_brand_new', 'c@d.com')?.password, 'pw2')
  assert.equal(loadCredential('acc_brand_new', 'someone-else@example.com'), undefined)
})

await test('清除：账号 key 与邮箱两条一起删', () => {
  saveCredential('acc_2', { email: 'e@f.com', password: 'pw3' })
  assert.equal(clearCredential('acc_2'), true)
  assert.equal(loadCredential('acc_2'), undefined)
  assert.equal(loadCredential('e@f.com'), undefined, '邮箱那条也得删，否则等于没删')
})

await test('"清除所有已保存密码"把文件删掉', () => {
  saveCredential('acc_3', { email: 'g@h.com', password: 'pw4' })
  assert.equal(existsSync(file()), true)
  assert.equal(clearAllCredentials(), true)
  assert.equal(existsSync(file()), false, '文件还在 ⇒ 用户以为清干净了却没清')
})

await test('文件内容里不含账号记录的其它字段（只存邮箱与密码）', () => {
  saveCredential('acc_4', { email: 'i@j.com', password: 'pw5' })
  const raw = JSON.parse(readFileSync(file(), 'utf8'))
  const entry = Object.values(raw)[0]
  assert.deepEqual(Object.keys(entry).sort(), ['email', 'password', 'savedAt'])
})

await test('旧版 entries 文件能读、能清除，读取不自动改写文件', () => {
  const legacy = JSON.stringify({ version: 1, entries: [{ email: 'Legacy@Example.com', password: 'old-pw' }] })
  writeFileSync(file(), legacy)
  assert.equal(loadCredential('legacy@example.com')?.password, 'old-pw')
  assert.equal(anyCredential()?.email, 'Legacy@Example.com')
  assert.equal(readFileSync(file(), 'utf8'), legacy, '只读检查不应擅自迁移文件')
  assert.equal(clearCredential('LEGACY@example.com'), true)
  assert.equal(anyCredential(), undefined)
})

await test('两个入口交替保存不丢账号绑定、不复活旧密码', async () => {
  clearAllCredentials()
  const legacy = await import('../src/relogin.ts')
  legacy.saveCredential('First@Example.com', 'first-old')
  saveCredential('acc_first', { email: 'first@example.com', password: 'first-new' })
  legacy.saveCredential('second@example.com', 'second')
  assert.equal(loadCredential('acc_first', 'first@example.com')?.password, 'first-new')
  assert.equal(loadCredential('FIRST@EXAMPLE.COM')?.password, 'first-new')
  assert.equal(listSavedCredentials().length, 2)
  legacy.saveCredential('first@example.com', 'first-latest')
  assert.equal(loadCredential('acc_first', 'first@example.com')?.password, 'first-latest')
  assert.equal(clearCredential('FIRST@example.com'), true)
  assert.equal(loadCredential('acc_first', 'first@example.com'), undefined, '邮箱清除时所有账号别名都要清掉')
  assert.equal(legacy.readCredentialEntries().length, 1)
  assert.equal(legacy.removeCredential('SECOND@example.com'), true)
  assert.equal(anyCredential(), undefined)
})

await test('多账号时不能把任意账号密码当作当前账号的回退凭据', () => {
  clearAllCredentials()
  saveCredential('acc_first', { email: 'first@example.com', password: 'first' })
  saveCredential('acc_second', { email: 'second@example.com', password: 'second' })
  assert.equal(anyCredential(), undefined, '多条凭证时必须按账号匹配，不能随便选第一条')
})

await test('坏文件和无效记录不被当作可用密码', () => {
  for (const payload of ['{', 'null', '[]', '{"version":1,"entries":[null,{"email":"a@b.com","password":""}]}']) {
    writeFileSync(file(), payload)
    assert.deepEqual(listSavedCredentials(), [])
    assert.equal(anyCredential(), undefined)
  }
})

if (failures.length) {
  console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项 ❌`)
  for (const failure of failures) console.log(' -', failure)
  process.exit(1)
}
console.log(`\n通过 ${passed} 项，全部通过 ✅`)
