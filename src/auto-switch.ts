/**
 * 自动切换账号 —— **纯逻辑**（不碰 fs、不碰网络，便于单测）。
 *
 * 可选的定时轮换默认关闭；服务端限流、禁言、封禁或设备限制都不能触发换号。
 * 当前账号处于限制观察期或近期被限流时，定时轮换也暂停，避免把限制当成继续请求其他账号的信号。
 *
 * 真正的执行在宿主（`index.ts` 的切号钩子）：它才有探活与 `setActiveAccount`。
 * 本模块只回答两个问题：**是否到定时切换点**、**切给谁**。
 */

/** 最近被限流的账号不作为自动轮换目标的时间窗口。 */
export const THROTTLE_SWITCH_WINDOW_MS = 3 * 60_000

/**
 * 本模块只描述它关心的字段 —— 刻意**不 import `accounts.ts`**。
 *
 * 理由：那边依赖 `node:fs`，而本项目有过"浏览器产物被 node 模块带崩"的前科
 * （见账号分组那段的注释）。用最小结构类型（鸭子类型）既避开这个坑，
 * 也让本模块在单测里可以纯粹用字面量构造输入。
 */
export interface SwitchableAccount {
  id: string
  /** 登录态失效标记（探活失败留下的）。有值 ⇒ 切过去必然失败，不选它。 */
  lastVerifyError?: { at: string; message: string }
  /** 观测到的账号级限制。`untilMs > now` 表示还在受限窗口里。 */
  limit?: { untilMs: number; observedAt: string }
}

/** 这个账号**现在**能用吗（未失效、未受限）。 */
export function isUsable(account: SwitchableAccount, now: number): boolean {
  if (account.lastVerifyError) return false
  const until = Number(account.limit?.untilMs)
  if (Number.isFinite(until) && until > now) return false
  return true
}

/**
 * 到点了吗。
 *
 * `lastSwitchAt` 由调用方负责给一个有意义的起点（插件启动时刻、或用户上次手动切号的时刻），
 * 并**每次成功切换后刷新** —— 否则用户刚手动切完，1 分钟后又被自动切走。
 * 没有起点（≤ 0）时**不切**：宁可不动，也不要在不知道"已经用了多久"的情况下贸然换号。
 */
export function isSwitchDue(minutes: number, lastSwitchAt: number, now: number): boolean {
  if (!Number.isFinite(minutes) || minutes <= 0) return false
  if (!Number.isFinite(lastSwitchAt) || lastSwitchAt <= 0) return false
  return now - lastSwitchAt >= minutes * 60_000
}

/** 从「各账号被限流的时刻」里筛出还在窗口内的 id，作为轮换目标的排除项。 */
export function freshThrottledIds(
  throttledAt: ReadonlyMap<string, number> | undefined,
  now: number,
  windowMs = THROTTLE_SWITCH_WINDOW_MS,
): Set<string> {
  const fresh = new Set<string>()
  if (!throttledAt) return fresh
  for (const [id, at] of throttledAt) {
    if (Number.isFinite(at) && at > 0 && now - at <= windowMs) fresh.add(id)
  }
  return fresh
}

/**
 * 挑下一个可切换的账号。
 *
 * 规则：先滤掉不可用的，再取**当前账号之后的第一个**（走到末尾绕回开头）。
 *
 * 为什么是"当前账号的下一个"而不是"每次都取第一个可用的"：
 *   后者会让列表里的第二个账号成为唯一被切到的目标，其余永远不动 —— 那还是集中，不是分散。
 *
 * 边界：
 *   - 一个可用的都没有 ⇒ undefined（不切）
 *   - 当前账号自己因 AUTH 失效不可用 ⇒ 取第一个可用的（服务端限制不走这条路径）
 *   - 可用的只有当前这一个 ⇒ undefined（切了还是它，没意义）
 *
 * `excludeIds`：本轮不该切过去的账号（例如最近被限流的账号）。
 */
export function pickNextAccount(
  accounts: readonly SwitchableAccount[],
  currentId: string | undefined,
  now: number,
  excludeIds?: ReadonlySet<string>,
): string | undefined {
  const usable = accounts.filter((account) => isUsable(account, now) && !excludeIds?.has(account.id))
  if (usable.length === 0) return undefined
  const index = usable.findIndex((account) => account.id === currentId)
  if (index < 0) return usable[0]?.id
  if (usable.length === 1) return undefined
  return usable[(index + 1) % usable.length]?.id
}

/**
 * 「AUTH 失败能不能靠换个号接着干」—— `canFailover` 的纯判据。
 *
 * 抽出来是为了能单测：`canFailover` 本身是 `apply()` 里的闭包，拿不到；而这条判据正是
 * 「自动换号没生效」类故障最该被守住的地方（0.6.8 的实测现场：凭证被服务端作废，
 * 报 AUTH 之后一直不换号）。
 *
 * 三条边界都实测踩过：
 *  - 自动换号关着（`minutes <= 0`）⇒ **不是**能换号（默认关闭的语义就是"别偷偷把我换到别的号上"）。
 *  - 正在切换 ⇒ 不是（别叠加）。
 *  - 候选里没有**别的**可用账号 ⇒ 不是（切了还是自己，白等一轮）。
 */
export function hasFailoverCandidate(params: {
  minutes: number
  switching: boolean
  accounts: readonly SwitchableAccount[]
  currentId: string | undefined
  now: number
  excludeIds?: ReadonlySet<string>
}): boolean {
  if (!Number.isFinite(params.minutes) || params.minutes <= 0) return false
  if (params.switching) return false
  return pickNextAccount(params.accounts, params.currentId, params.now, params.excludeIds) !== undefined
}

/** 决策结果 —— 带 reason 是为了让日志能说清"这次为什么没切/为什么切"。 */
export type AutoSwitchDecision =
  | {
      action: 'switch'
      nextId: string
      reason: 'due' | 'current-unusable'
    }
  | {
      action: 'skip'
      reason: 'off' | 'not-due' | 'no-candidate' | 'no-other-account' | 'account-restricted' | 'recently-throttled'
    }

/**
 * 把定时轮换判断合成一次决策。
 *
 * 明确账号限制未解除或当前账号近期被限流时暂停轮换；已确认的 AUTH 失效仍可按既有
 * 可选 failover 逻辑切走。限流记录只会暂停或排除候选，不会授权切换。
 */
export function decideAutoSwitch(params: {
  minutes: number
  lastSwitchAt: number
  now: number
  accounts: readonly SwitchableAccount[]
  currentId: string | undefined
  /** 各账号最近一次被限流的时刻，用于排除候选账号。 */
  throttledAt?: ReadonlyMap<string, number>
  throttleWindowMs?: number
}): AutoSwitchDecision {
  const { minutes, lastSwitchAt, now, accounts, currentId } = params
  if (!Number.isFinite(minutes) || minutes <= 0) return { action: 'skip', reason: 'off' }

  const fresh = freshThrottledIds(params.throttledAt, now, params.throttleWindowMs)
  const current = accounts.find((account) => account.id === currentId)
  const restrictionUntil = Number(current?.limit?.untilMs)
  if (Number.isFinite(restrictionUntil) && restrictionUntil > now) {
    return { action: 'skip', reason: 'account-restricted' }
  }
  const currentUnusable = current !== undefined && !isUsable(current, now)
  if (!currentUnusable && currentId !== undefined && fresh.has(currentId)) {
    return { action: 'skip', reason: 'recently-throttled' }
  }
  // Service restriction responses are not a reason to rotate accounts. Keep the current
  // account selected until its recorded restriction window expires or the user changes it.
  if (!currentUnusable && !isSwitchDue(minutes, lastSwitchAt, now)) {
    return { action: 'skip', reason: 'not-due' }
  }

  const nextId = pickNextAccount(accounts, currentId, now, fresh)
  if (!nextId) {
    const anyUsable = accounts.some((account) => isUsable(account, now) && !fresh.has(account.id))
    return { action: 'skip', reason: anyUsable ? 'no-other-account' : 'no-candidate' }
  }
  return {
    action: 'switch',
    nextId,
    reason: currentUnusable ? 'current-unusable' : 'due',
  }
}
