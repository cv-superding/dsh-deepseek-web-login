/**
 * 邮箱密码凭证库（自动重登用）—— 存储、与账号记录的匹配、以及"哪些号该重登"的判据。
 *
 * ## 为什么要这个
 *
 * 实测（2026-09-30）网页端凭证的寿命只有 **≈2 小时**（三个号分别活 88 / 119 / 120 分钟），
 * 到期后服务端回 `40003 invalid token`，面板显示"需要重新登录"——**账号本身没问题**。
 * 而官方桌面端里插件是纯 Node 子进程（拿不到 Electron / 浏览器分区），
 * 「从已登录窗口恢复」那条路直接返回"当前环境不是 Electron 桌面端"。
 *
 * 于是唯一可行的免人工路径是：**驱动本机真实浏览器**跑一次登录（见 `browser-login.ts`），
 * 那需要邮箱 + 密码 —— 就是这个文件存的东西。
 *
 * ## 存放位置与安全边界（都是刻意的）
 *
 * - 单独文件 `~/.dsh/web-login/credentials.json`，**不写进账号记录** ⇒
 *   账号导出/导入（`exportAccounts` / `importAccounts`）不会把密码带出去。
 * - **明文**存放。没有做任何"看起来安全"的加密：密钥就在同一台机器上，那种加密只是障眼法。
 *   本模块只保证：不写日志、不打除 `chat.deepseek.com` 以外的任何地方。
 * - 匹配用服务端的**脱敏规则**（见 `maskLocalPart`）而不是猜，匹配不上就明说匹配不上。
 */

import { join } from 'node:path'

import {
  clearCredential as clearSavedCredential,
  hasVerifiedCredentialBinding,
  listSavedCredentials,
  loadVerifiedCredential,
  saveCredential as saveSavedCredential,
  saveVerifiedCredential,
} from './credentials.ts'
import { webLoginDir } from './paths.ts'

export interface CredentialEntry {
  /** 完整邮箱（服务端只给我们脱敏串，这里是我们自己存的原文）。 */
  email: string
  password: string
}

export interface CredentialAccountLike {
  id: string
  serverId?: string
  user?: { display?: string } | null
}

/** 凭证文件的绝对路径。 */
export function credentialsPath(): string {
  return join(webLoginDir(), 'credentials.json')
}

/**
 * 按服务端的规则把邮箱本地部分脱敏，用来跟 `user.display` 对齐。
 *
 * 实测规则（2026-09-30，两条真实样本）：
 *   `davidciwu33+w4` → `davi*******+w4`   （首 4 + 7 星 + 末 3）
 *   `zanaphiwu69+w68` → `zana********w68` （首 4 + 8 星 + 末 3）
 * 两端固定留 4 / 3，中间一律星号 ⇒ 中间长度 = len - 7。
 * 短于 8 个字符的本地部分服务端另有一套规则，我们**不猜**：返回 undefined，调用方按"匹配不上"处理。
 */
export function maskLocalPart(email: string): string | undefined {
  const at = email.lastIndexOf('@')
  if (at <= 0) return undefined
  const local = email.slice(0, at)
  const domain = email.slice(at)
  if (local.length < 8) return undefined
  return `${local.slice(0, 4)}${'*'.repeat(local.length - 7)}${local.slice(-3)}${domain}`
}

/** 统一读取 credentials.ts 管理的凭据；旧版 entries 格式由该模块兼容迁移。 */
export function readCredentialEntries(): CredentialEntry[] {
  // Verified account-id secrets must never be demoted to masked-email fallback candidates.
  return listSavedCredentials()
    .filter((entry) => !entry.verifiedUserId)
    .map(({ email, password }) => ({ email, password }))
}

/** 写入共享凭据库。note 仅为兼容旧调用方保留，不持久化到密码文件。 */
export function writeCredentialEntries(entries: readonly CredentialEntry[], _note?: string): void {
  const incoming = new Set(entries.map((entry) => entry.email.trim().toLowerCase()).filter(Boolean))
  for (const existing of readCredentialEntries()) {
    if (!incoming.has(existing.email.toLowerCase())) clearSavedCredential(existing.email)
  }
  for (const entry of entries) {
    const email = entry.email.trim()
    if (email && entry.password) saveSavedCredential(email, { email, password: entry.password })
  }
}

/** 新增/更新一条（按邮箱大小写不敏感去重）。 */
export function saveCredential(email: string, password: string): CredentialEntry[] {
  const normalizedEmail = email.trim()
  if (!normalizedEmail || !password) return readCredentialEntries()
  saveSavedCredential(normalizedEmail, { email: normalizedEmail, password })
  return readCredentialEntries()
}

/** 删除一条。返回是否真的删掉了。 */
export function removeCredential(email: string): boolean {
  return clearSavedCredential(email)
}

/**
 * 用账号记录里的脱敏 display 找对应的凭证。
 * 只按"脱敏后完全相等"匹配（含域名），匹配不上就 undefined —— 不猜前缀、不猜后缀。
 */
export function credentialForDisplay(
  display: string | undefined,
  entries: readonly CredentialEntry[] = readCredentialEntries(),
  accounts?: readonly CredentialAccountLike[],
): CredentialEntry | undefined {
  const needle = (display ?? '').trim().toLowerCase()
  if (!needle) return undefined
  if (accounts) {
    const identityMatches = accounts.filter((account) => account.user?.display?.trim().toLowerCase() === needle)
    // A missing or colliding account roster cannot establish that this masked display is unique.
    if (identityMatches.length !== 1) return undefined
  }
  const matches = entries.filter((entry) => maskLocalPart(entry.email)?.toLowerCase() === needle)
  // Masked identities can collide; choosing the first email would risk logging into another account.
  return matches.length === 1 ? matches[0] : undefined
}

/** Prefer the exact local-account / verified-server-user binding; use masked display only as a unique fallback. */
export function credentialForAccount(
  accountId: string,
  verifiedUserId: string | undefined,
  display: string | undefined,
  entries: readonly CredentialEntry[] = readCredentialEntries(),
  accounts?: readonly CredentialAccountLike[],
): CredentialEntry | undefined {
  if (!verifiedUserId) return undefined
  const bound = loadVerifiedCredential(accountId, verifiedUserId)
  if (bound) return { email: bound.email, password: bound.password }
  // A binding under this local account id that points at another verified user is
  // evidence of an identity mismatch; never fall back to a legacy masked email.
  if (hasVerifiedCredentialBinding(accountId)) return undefined
  if (!accounts) return undefined
  const owner = accounts.filter((account) => account.id === accountId && account.serverId === verifiedUserId)
  if (owner.length !== 1) return undefined
  return credentialForDisplay(display, entries, accounts)
}

/** Store a remembered password only after successful validation returned a server user id. */
export function rememberCredential(
  credentials: CredentialEntry,
  validation: { ok?: boolean; user?: { id?: string; display?: string } },
  accountId: string | undefined,
): boolean {
  const verifiedUserId = validation?.user?.id?.trim()
  if (validation?.ok !== true || !verifiedUserId || !accountId?.trim()) return false
  saveVerifiedCredential(accountId, verifiedUserId, credentials)
  return true
}

/** 账号侧需要的最小信息（只取判据用得到的字段，方便单测构造）。 */
export interface ReloginAccountLike extends CredentialAccountLike {
  capturedAt?: string
  lastVerifyError?: { at?: string } | null
}

export interface ReloginTarget {
  accountId: string
  email: string
  display: string
  /** 为什么挑中它：`expired` = 已经失效；`expiring` = 快到期（按捕获时间估）；`manual` = 手动一键全刷。 */
  reason: 'expired' | 'expiring' | 'manual'
}

/** 凭证寿命 ≈2 小时（实测 88~120 分钟）；提前 20 分钟就算"快到期"。 */
export const TOKEN_TTL_MS = 120 * 60 * 1000
export const TOKEN_RENEW_AFTER_MS = 100 * 60 * 1000

/**
 * 挑出该重登的账号。
 *
 * `onlyStale = true`（自动续期）只挑**已失效**或**捕获超过 100 分钟**的；
 * `onlyStale = false`（手动「一键重登」）把所有能匹配到凭证的号都挑出来 ——
 * 用户按的是"全刷一遍"，这时候"还没到期"不是跳过它的理由。
 *
 * 挑不出凭证的账号**不会**出现在结果里（调用方据此回一句"没有可用的密码凭证"，
 * 而不是静默什么都不做）。
 */
export function selectReloginTargets(input: {
  accounts: readonly ReloginAccountLike[]
  entries: readonly CredentialEntry[]
  now?: number
  onlyStale?: boolean
}): ReloginTarget[] {
  const now = input.now ?? Date.now()
  const out: ReloginTarget[] = []
  for (const account of input.accounts) {
    const entry = credentialForAccount(
      account.id,
      account.serverId,
      account.user?.display,
      input.entries,
      input.accounts,
    )
    if (!entry) continue
    const expired = Boolean(account.lastVerifyError)
    const born = account.capturedAt ? Date.parse(account.capturedAt) : Number.NaN
    const age = Number.isFinite(born) ? now - born : Number.NaN
    const expiring = Number.isFinite(age) && age >= TOKEN_RENEW_AFTER_MS
    if (input.onlyStale && !expired && !expiring) continue
    out.push({
      accountId: account.id,
      email: entry.email,
      display: account.user?.display ?? entry.email,
      reason: expired ? 'expired' : expiring ? 'expiring' : 'manual',
    })
  }
  return out
}

/**
 * 这次重登是"接着用原来那条记录"还是"要新增一条"。
 *
 * 有 accountId ⇒ 重登（写回同一条，`commitCapturedAuth` 会按 id 落库）；
 * 没有 ⇒ 这是一组新凭证（日志里常见的场景：用户直接粘一批密码给我），
 * 登录成功后按服务端返回的 account id 找记录、找不到才新增。
 */
export function reloginMode(target: { accountId?: string }): 'relogin' | 'discover' {
  return target.accountId ? 'relogin' : 'discover'
}
