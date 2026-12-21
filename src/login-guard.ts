/**
 * 登录熔断：连续失败后在本机暂停新的登录尝试。
 *
 * 本地失败次数不能证明服务端限制的原因、范围或解除时间。这个 guard 只减少本机
 * 重复点击造成的额外登录请求；它不能清除或绕过任何服务端限制。
 *
 * 策略（简单、可解释）：
 *  - 连续失败 3 次 ⇒ 冷却 **30 分钟**；
 *  - 连续失败 5 次 ⇒ 冷却 **6 小时**（基本就是"这台机器今天别试了"）；
 *  - 成功一次 ⇒ 计数清零。
 * 状态落盘在 `~/.dsh/web-login/login-guard.json`（重启也记得住，否则重启即"解锁"）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { webLoginDir } from './paths.ts'

interface GuardState {
  /** 连续失败次数 */
  failures: number
  /** 冷却截止时间（ms since epoch，0 = 未冷却） */
  blockedUntil: number
  /** 上一次失败时间 */
  lastFailureAt: number
  /** 上次记录的原因（展示用） */
  lastReason?: string
}

const COOLDOWN_STEPS: ReadonlyArray<{ failures: number; ms: number; hint: string }> = [
  { failures: 5, ms: 6 * 60 * 60 * 1000, hint: '连续失败太多，冷却 6 小时' },
  { failures: 3, ms: 30 * 60 * 1000, hint: '连续失败，冷却 30 分钟' },
]

function filePath(): string {
  return join(webLoginDir(), 'login-guard.json')
}

function read(): GuardState {
  try {
    const parsed = JSON.parse(readFileSync(filePath(), 'utf8'))
    return {
      failures: Number(parsed?.failures) || 0,
      blockedUntil: Number(parsed?.blockedUntil) || 0,
      lastFailureAt: Number(parsed?.lastFailureAt) || 0,
      lastReason: typeof parsed?.lastReason === 'string' ? parsed.lastReason : undefined,
    }
  } catch {
    return { failures: 0, blockedUntil: 0, lastFailureAt: 0 }
  }
}

function write(state: GuardState): void {
  try {
    const dir = webLoginDir()
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
    const path = filePath()
    const tmp = `${path}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, path)
  } catch {
    // 落盘失败不影响本次判断（只是重启后忘了冷却）
  }
}

export interface LoginGuardDecision {
  allowed: boolean
  /** 还要等多久（分钟，向上取整） */
  waitMinutes?: number
  message?: string
}

/** 现在能不能发起登录。 */
export function canAttemptLogin(now = Date.now()): LoginGuardDecision {
  const state = read()
  if (state.blockedUntil > now) {
    const waitMinutes = Math.max(1, Math.ceil((state.blockedUntil - now) / 60_000))
    return {
      allowed: false,
      waitMinutes,
      message:
        `插件本机登录冷却中（还需 ${waitMinutes} 分钟）。此冷却只暂停本机登录尝试，不代表服务端限制已解除。` +
        `如果服务端拒绝请求，请停止重试并遵循服务方提示；不要通过更换网络或账号继续尝试。`,
    }
  }
  return { allowed: true }
}

/** 记一次失败；到阈值就进入冷却。 */
export function recordLoginFailure(reason?: string, now = Date.now()): LoginGuardDecision {
  const state = read()
  state.failures += 1
  state.lastFailureAt = now
  state.lastReason = reason
  const step = COOLDOWN_STEPS.find((item) => state.failures >= item.failures)
  if (step) {
    state.blockedUntil = now + step.ms
    write(state)
    return canAttemptLogin(now)
  }
  write(state)
  return { allowed: true }
}

/** 记一次成功：清零。 */
export function recordLoginSuccess(): void {
  write({ failures: 0, blockedUntil: 0, lastFailureAt: 0 })
}

/** 面板展示用（不改状态）。 */
export function loginGuardStatus(now = Date.now()): GuardState & { cooling: boolean } {
  const state = read()
  return { ...state, cooling: state.blockedUntil > now }
}
