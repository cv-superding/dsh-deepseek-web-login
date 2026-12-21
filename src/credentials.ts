/**
 * 本机保存的登录凭据（**仅用于一键重登**）。
 *
 * 为什么需要：网页版的会话 cookie 里有三项是**会话级**的 —— 浏览器进程一退出就没了，
 * 而站点刷新令牌/换登录都会让插件手里那份失效。于是"重登"成了高频动作，每敲一次手机号+密码
 * 都很烦（用户 2026-11-04 明确要求）。
 *
 * 🔴 安全边界（必须让用户知道，不玩"伪加密"）：
 *  - 文件是 **明文** `~/.dsh/web-login/credentials.json`，权限 `0600`；
 *  - 只在本机、只在用户**显式勾选"记住密码"**时写入；
 *  - 不写进账号记录（那是会被导出/备份的），单独一个文件，删它一个就清干净；
 *  - 登录仍在**页面上下文**里做（`browserLogin({credentials})`），不在 Node 侧发密码 ——
 *    直连会被判 `RISK_DEVICE_DETECTED`。
 */
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from './accounts.ts'
import { webLoginDir } from './paths.ts'

export interface SavedCredentials {
  email: string
  password: string
  /** 服务端用户 id，仅由成功校验后的账号 id 别名携带。 */
  verifiedUserId?: string
  /** 最后一次使用/保存的时间（ISO）。仅展示用。 */
  savedAt?: string
}

type Store = Record<string, SavedCredentials>

function filePath(): string {
  return join(webLoginDir(), 'credentials.json')
}

function readStore(): Store {
  try {
    const raw = readFileSync(filePath(), 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}

    const source = parsed as Record<string, unknown>
    const store: Store = {}
    const add = (key: string, value: any) => {
      if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') return
      if (typeof value?.email !== 'string' || typeof value.password !== 'string') return
      const email = value.email.trim()
      if (!email || !value.password) return
      store[key] = {
        email,
        password: value.password,
        ...(typeof value.verifiedUserId === 'string' && value.verifiedUserId.trim()
          ? { verifiedUserId: value.verifiedUserId.trim() }
          : {}),
        ...(typeof value.savedAt === 'string' ? { savedAt: value.savedAt } : {}),
      }
    }

    // 0.6.14 wrote { entries: [...] }; migrate it in memory and persist only on an explicit save.
    if (Array.isArray(source.entries)) {
      for (const entry of source.entries) {
        if (entry && typeof entry === 'object' && typeof (entry as any).email === 'string') {
          const email = (entry as any).email.trim()
          add(email, entry)
        }
      }
      return store
    }

    for (const [key, value] of Object.entries(source)) add(key, value)
    return store
  } catch {
    return {}
  }
}

function writeStore(store: Store): void {
  writeJsonAtomic(filePath(), store)
}

/**
 * 读凭据。邮箱 key 可直接查；账号 id key 必须同时给出该账号的已验证邮箱，避免旧错绑记录被复用。
 */
export function loadCredential(key: string | undefined, expectedEmail?: string): SavedCredentials | undefined {
  if (!key) return undefined
  const store = readStore()
  const normalizedKey = key.trim().toLowerCase()
  const emailKey = normalizedKey.includes('@')
  const expected = expectedEmail?.trim().toLowerCase()
  const hit = store[key]
  if (hit && typeof hit.email === 'string' && typeof hit.password === 'string') {
    if (emailKey && hit.email.toLowerCase() === normalizedKey) return hit
    if (!emailKey && expected && hit.email.toLowerCase() === expected) return hit
  }
  if (!emailKey && !expected) return undefined
  const email = emailKey ? normalizedKey : expected
  return listSavedCredentials().find((item) => item.email.toLowerCase() === email)
}

/** 只读由已验证服务端身份绑定的账号 id 凭据；不通过邮箱别名回退。 */
export function loadVerifiedCredential(
  accountId: string | undefined,
  verifiedUserId: string | undefined,
): SavedCredentials | undefined {
  const key = accountId?.trim()
  const userId = verifiedUserId?.trim()
  if (!key || !userId) return undefined
  const hit = readStore()[key]
  return hit?.verifiedUserId === userId ? hit : undefined
}

/** 是否存在与某条账号 id 绑定的已验证凭据。 */
export function hasVerifiedCredentialBinding(accountId: string | undefined): boolean {
  const key = accountId?.trim()
  if (!key) return false
  const hit = readStore()[key]
  return Boolean(hit?.verifiedUserId && hit.password)
}

/** 保存到账号 id 专属别名；不写邮箱别名，避免绕过 verified-user 绑定。 */
export function saveVerifiedCredential(
  accountId: string,
  verifiedUserId: string,
  credentials: { email: string; password: string },
): void {
  const key = accountId.trim()
  const userId = verifiedUserId.trim()
  const email = String(credentials.email ?? '').trim()
  const password = String(credentials.password ?? '')
  if (!key || !userId || !email || !password) return
  const store = readStore()
  store[key] = { email, password, verifiedUserId: userId, savedAt: new Date().toISOString() }
  writeStore(store)
}

/** 任意一条可用凭据；调用方必须先确保它与目标账号匹配。 */
export function anyCredential(): SavedCredentials | undefined {
  const entries = listSavedCredentials()
  return entries.length === 1 ? entries[0] : undefined
}

/** 列出按邮箱去重的凭据，供自动重登按账号标识精确匹配。 */
export function listSavedCredentials(): SavedCredentials[] {
  const byEmail = new Map<string, SavedCredentials>()
  for (const item of Object.values(readStore())) {
    if (typeof item?.email !== 'string' || typeof item.password !== 'string') continue
    const email = item.email.trim()
    const key = email.toLowerCase()
    if (!key || !item.password) continue
    const previous = byEmail.get(key)
    const currentAt = Date.parse(item.savedAt ?? '') || 0
    const previousAt = Date.parse(previous?.savedAt ?? '') || 0
    if (!previous || currentAt >= previousAt) byEmail.set(key, { ...item, email })
  }
  return [...byEmail.values()]
}

/** 保存/更新。key 建议用账号 id；同时按邮箱存一份，便于换 key 后仍能找回。 */
export function saveCredential(key: string, credentials: { email: string; password: string }): void {
  const email = String(credentials.email ?? '').trim()
  const password = String(credentials.password ?? '')
  if (!email || !password) return
  const store = readStore()
  const entry: SavedCredentials = { email, password, savedAt: new Date().toISOString() }
  for (const [storedKey, stored] of Object.entries(store)) {
    if (stored.email.toLowerCase() === email.toLowerCase()) store[storedKey] = entry
  }
  if (key) store[key] = entry
  store[email] = entry
  writeStore(store)
}

/** 删除（key 与对应邮箱两条都删）。 */
export function clearCredential(key: string | undefined): boolean {
  if (!key) return false
  const store = readStore()
  const normalizedKey = key.trim().toLowerCase()
  const matched = Object.entries(store).find(
    ([entryKey, item]) => entryKey.toLowerCase() === normalizedKey || item.email.toLowerCase() === normalizedKey,
  )
  if (!matched) return false

  const email = matched[1].email.toLowerCase()
  let removed = false
  for (const [entryKey, item] of Object.entries(store)) {
    if (entryKey.toLowerCase() === normalizedKey || item.email.toLowerCase() === email) {
      delete store[entryKey]
      removed = true
    }
  }
  if (removed) writeStore(store)
  return removed
}

/** 有没有保存过（只报布尔，不吐密码）。账号 id 查询必须附带已验证邮箱。 */
export function hasSavedCredential(key: string | undefined, expectedEmail?: string): boolean {
  return Boolean(loadCredential(key, expectedEmail))
}

/** 彻底删掉整个文件（"清除所有已保存密码"）。 */
export function clearAllCredentials(): boolean {
  try {
    if (!existsSync(filePath())) return false
    rmSync(filePath(), { force: true })
    return true
  } catch {
    return false
  }
}
