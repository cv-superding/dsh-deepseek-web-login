/**
 * Regression: the legacy Electron login path reports its browser environment as-is.
 * It must not rewrite request headers, override User-Agent, or alter navigator values.
 *
 * Usage: node tests/check-login-fingerprint.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/login.ts', import.meta.url), 'utf8')

let passed = 0
const failures = []
function test(name, fn) {
  try {
    fn()
    passed += 1
  } catch (error) {
    failures.push(`x ${name}: ${error?.message ?? error}`)
  }
}

test('legacy login contains no UA or client-hint spoofing helpers', () => {
  assert.doesNotMatch(source, /\b(?:buildLoginUserAgent|sanitizeClientHints|applyBrowserFingerprint)\b/)
  assert.doesNotMatch(source, /\.setUserAgent\s*\(/)
})

test('captured request headers are passed through without rewriting', () => {
  const hook = source.match(/function hookHeaders[\s\S]*?\n}\n/)?.[0]
  assert.ok(hook, 'hookHeaders should exist')
  assert.match(hook, /const headers = \{ \.\.\.\(details\?\.requestHeaders \?\? \{\}\) \}/)
  assert.match(hook, /callback\(\{ requestHeaders: headers \}\)/)
  assert.match(hook, /buffer\.userAgent = lower\['user-agent'\]/)
  assert.doesNotMatch(hook, /headers\[[^\]]+\]\s*=|delete\s+headers\[|Object\.assign\(headers/)
})

test('page fingerprint observability only reads navigator values', () => {
  const observer = source.match(/function observePageFingerprint[\s\S]*?\n}\n/)?.[0]
  assert.ok(observer, 'observePageFingerprint should exist')
  assert.match(observer, /ua:\s*navigator\.userAgent/)
  assert.match(observer, /navigator\.userAgentData/)
  assert.match(observer, /webdriver:\s*!!navigator\.webdriver/)
  assert.doesNotMatch(observer, /Object\.defineProperty|navigator\.(?:userAgentData|webdriver)\s*=/)
  assert.doesNotMatch(observer, /authorization|cookie|token/i)
})

test('source explicitly documents as-is reporting and identity disclosure', () => {
  assert.match(source, /reported as-is|按原样.*报告/s)
  assert.match(source, /does not conceal its identity|不隐藏自己的身份/)
})

console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : '，全部通过 OK'}`)
for (const failure of failures) console.log('  ' + failure)
if (failures.length) process.exitCode = 1
