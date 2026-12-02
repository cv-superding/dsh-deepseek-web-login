/** 登录状态判据：无 Node/宿主依赖，供主机和设置页共用。 */
function hasRestrictionReason(text: string): boolean {
  return /(?:user|account)[_\s]+is[_\s]+(?:muted|banned)|risk[_\s]+device|violation\s+of\s+user\s+polic|禁言|(?:账户|账号|访问).{0,8}(?:受限|停用|封禁)/i.test(text)
}

/** 403 是访问被拒，不等于 token 失效；只有明确的凭证失效原因才建议重登。 */
export function isAuthFailureMessage(message: unknown): boolean {
  let text = String(message ?? '')
  if (/HTTP\s*401\b/i.test(text)) return true
  if (!text || hasRestrictionReason(text)) return false
  // 旧版本给每条 HTTP 403 自动追加的重登提示不是服务端证据。
  if (/HTTP\s*403\b/i.test(text)) text = text.split(' —— ')[0]
  if (/authorization failed|invalid token|unauthori[sz]ed/i.test(text)) return true
  if (/授权失败|凭证(?:已)?(?:失效|无效|过期)/.test(text)) return true
  if (/登录(态|状态)?[^。；;]{0,8}(过期|失效|无效)/.test(text)) return true
  return /HTTP\s*401\b/i.test(text)
}

export function isAccessRestrictedMessage(message: unknown): boolean {
  const text = String(message ?? '')
  return hasRestrictionReason(text) || (/HTTP\s*403\b/i.test(text) && !isAuthFailureMessage(text))
}

/** 已知访问限制期间不自动重登；无解除时间时，等一次明确成功的只读复查。 */
export function hasKnownRestriction(record: {
  limit?: { untilMs: number }
  lastCheckError?: { at: string; message: string }
  lastVerifiedAt?: string
} | undefined, now = Date.now()): boolean {
  if (record?.limit && record.limit.untilMs > now) return true
  const failure = record?.lastCheckError
  return !!failure && failure.at >= (record?.lastVerifiedAt ?? '') && isAccessRestrictedMessage(failure.message)
}

/** 身份校验成功不代表限制解除；缺少限制字段时保留已知限制，只在明确解除后清除。 */
export function restrictionCheckError(
  previous: { at: string; message: string } | undefined,
  limit: { muted: boolean } | undefined,
  at: string,
): { at: string; message: string } | undefined {
  if (limit?.muted) return { at, message: '账号访问受限，请等待服务限制解除后复查' }
  if (!limit && previous && isAccessRestrictedMessage(previous.message)) return { ...previous, at }
  return undefined
}

export function checkErrorKind(message: unknown): 'auth' | 'restricted' | 'transport' {
  return isAuthFailureMessage(message) ? 'auth' : isAccessRestrictedMessage(message) ? 'restricted' : 'transport'
}
