/**
 * Safe net.fetch diagnostics: local streaming/abort validation plus an optional
 * status-only authenticated connectivity check. No third-party fingerprint requests,
 * authenticated response-body reads, or completion requests are performed.
 * The legacy `stream` mode remains accepted but is quota-safe and behaves like `probe`.
 *
 * The local stream probe checks incremental reads and AbortSignal behavior against a
 * loopback server. When auth is available, connectivity validation returns status only.
 *
 * Legacy mode `stream` is accepted for API compatibility, but never starts generation.
 *
 * 触发方式（两种共用同一份实现）：
 *  - 接口：`POST /deepseek-web-login/api/diagnostics/net-fetch`，body `{"mode":"probe"|"stream"}`
 *  - 启动时：往 `<DSH_HOME>/web-login/probe-request.json` 写 `{"mode":"probe"}` 后重启 DSH
 *    （宿主进程的 HTTP 端点只有 DSH 自己的同源页面打得通，从外部 curl 会撞同源守卫；
 *    读完会把文件改名为 `*.done-<时间>`，不删文件）
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { resolveDshHome, type WebAuth } from './auth.ts'
import { buildDsHeaders } from './webapi.ts'
import { currentEffectiveFetch } from './transport.ts'

export type NetFetchMode = 'probe' | 'stream'

/**
 * 用一次本地分块响应，验证指定 fetch 能否**增量读流**并支持 AbortSignal。
 * 导出是为了单测 —— 这条判据本身必须可被正/反向验证（见 tests/check-net-diagnostics.mjs）。
 *
 * 为什么不直接打远程：这一步只关心传输实现的流式能力，本地服务是确定性的 ——
 * 不受外网抖动/代理影响，也不会产生任何真实请求。服务器写满 50 个分片才算完，
 * 我们读到 3 个就 abort，同时观察服务端是否看到连接被断开。
 */
export async function probeStreamingSupport(fetchImpl: typeof fetch) {
  const evidence: any = { chunks: 0, abortedEarly: false }
  let server: ReturnType<typeof createServer> | undefined
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let aborted = false

  try {
    server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      let n = 0
      timer = setInterval(() => {
        n += 1
        res.write(`data: chunk-${n}\n\n`)
        if (n >= 50) {
          if (timer) clearInterval(timer)
          res.end()
        }
      }, 20)
      req.on('close', () => {
        aborted = true
        if (timer) clearInterval(timer)
      })
    })
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject)
      server!.listen(0, '127.0.0.1', () => resolve())
    })
    // 别让这个探测用的监听端口把宿主进程吊住
    server.unref()

    const port = (server.address() as any)?.port
    evidence.url = `http://127.0.0.1:${port}/`
    const controller = new AbortController()
    const response = await fetchImpl(evidence.url, { signal: controller.signal })
    evidence.status = response.status
    evidence.hasBody = !!response.body
    if (!response.body) {
      evidence.ok = false
      evidence.error = 'response.body 为空 —— 无法读 SSE，改造路线不成立'
      return evidence
    }

    reader = response.body.getReader()
    const decoder = new TextDecoder()
    let text = ''
    while (evidence.chunks < 3) {
      const { value, done } = await reader.read()
      if (done) break
      evidence.chunks += 1
      text += decoder.decode(value, { stream: true })
    }
    evidence.sample = text.slice(0, 60)

    // 验证 AbortSignal：abort 之后服务端应当看到连接断开
    controller.abort()
    await new Promise((resolve) => setTimeout(resolve, 150))
    evidence.abortedEarly = aborted

    evidence.ok = evidence.chunks >= 3 && evidence.abortedEarly
    if (evidence.chunks < 3) evidence.error = `只读到 ${evidence.chunks} 个分片，疑似被整体缓冲`
    else if (!evidence.abortedEarly) evidence.error = 'abort 之后服务端仍认为连接开着，AbortSignal 可能未生效'
    return evidence
  } catch (error: any) {
    evidence.ok = false
    evidence.error = error?.message ?? String(error)
    return evidence
  } finally {
    try {
      await reader?.cancel()
    } catch {}
    if (timer) clearInterval(timer)
    try {
      ;(server as any)?.closeAllConnections?.()
      server?.close()
    } catch {}
  }
}

/**
 * Run diagnostics without third-party requests, response-body exposure, or generation.
 * The legacy `stream` mode is accepted but deliberately has the same safe semantics
 * as `probe`: no completion request and no quota consumption.
 */
export async function runNetFetchDiagnostics(auth: WebAuth | undefined, mode: NetFetchMode = 'probe') {
  const { fetch: netFetch, kind: transportKind } = currentEffectiveFetch()
  if (transportKind === 'node') {
    return { ok: false, mode, transportKind, error: 'Current transport is Node fetch; Chromium network stack is not enabled' } as const
  }

  const transportLabel = transportKind === 'browser' ? 'browser proxy' : 'electron.net.fetch'
  const results: any[] = []

  // Local-only streaming capability check; this never contacts a remote service.
  results.push({
    step: `${transportLabel} local streaming (response.body + AbortSignal)`,
    ...(await probeStreamingSupport(netFetch)),
  })

  // A read-only connectivity check; inspect status only and never consume the body.
  results.push(await checkAuthenticatedConnectivity(netFetch, auth, transportLabel))

  return { ok: true, mode, transportKind, results } as const
}

/** Status-only users/current request. Never reads or returns authenticated content. */
export async function checkAuthenticatedConnectivity(
  netFetch: typeof fetch,
  auth: WebAuth | undefined,
  transportLabel = 'transport',
) {
  const step = `${transportLabel} authenticated connectivity`
  if (!auth) return { step, ok: false, error: 'Not logged in' } as const

  let response: Response | undefined
  try {
    const started = Date.now()
    response = await netFetch('https://chat.deepseek.com/api/v0/users/current', {
      headers: buildDsHeaders(auth),
      signal: AbortSignal.timeout(20_000),
    })
    return { step, ok: response.ok, status: response.status, ms: Date.now() - started } as const
  } catch (error: any) {
    return { step, ok: false, error: error?.message ?? String(error) } as const
  } finally {
    // Cancel rather than drain a response that may contain account information.
    try {
      await response?.body?.cancel()
    } catch {}
  }
}

/** 启动探测的标记文件路径（与 gate.json 同目录，沿用 DSH_HOME 约定）。 */
export function probeRequestPath(): string {
  return join(resolveDshHome(), 'web-login', 'probe-request.json')
}

/** 写一个启动探测请求（写完后重启 DSH 即会执行）。 */
export function writeProbeRequest(mode: NetFetchMode = 'probe'): string {
  const file = probeRequestPath()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ mode, requestedAt: new Date().toISOString() }, null, 2), 'utf8')
  return file
}

/**
 * 读并"消费"启动探测请求。读到就返回 mode，并把文件改名为 `*.done-<时间戳>`
 * （本机禁止删除文件，用改名表示已执行；也留作历史记录）。
 */
export function consumeProbeRequest(): NetFetchMode | undefined {
  const file = probeRequestPath()
  try {
    if (!existsSync(file)) return undefined
    let mode: NetFetchMode = 'probe'
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      if (raw?.mode === 'stream') mode = 'stream'
    } catch {
      // 内容损坏也照跑一次 probe —— 比静默跳过有用（多半是手写这个文件时格式写错）
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    renameSync(file, `${file}.done-${stamp}`)
    return mode
  } catch {
    return undefined
  }
}
