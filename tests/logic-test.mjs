/**
 * 纯逻辑自测（不依赖 DSH 运行时）：node tests/logic-test.mjs
 * 覆盖：prompt 序列化、工具调用流式过滤器（跨包/围栏/假阳性/多调用）、SSE 状态机。
 */
import assert from 'node:assert/strict'
import { serializePrompt, ToolCallStreamFilter, TOOL_PROTOCOL_INSTRUCTIONS, parseToolCallJson, parseXmlToolCalls, extractBalancedJson, findXmlToolCallEnd, parseJsonLenient, collectImageRefs } from '../src/protocol.ts'
import { createSseState } from '../src/webapi.ts'
import { unwrapStoredToken } from '../src/login.ts'
import { maskIdentifier } from '../src/auth.ts'

let passed = 0
const failures = []
function test(name, fn) {
  try {
    fn()
    passed += 1
  } catch (error) {
    failures.push(`✗ ${name}: ${error?.message ?? error}`)
  }
}

// ── 序列化 ────────────────────────────────────────────────
test('serializePrompt: system + 工具协议 + 转写', () => {
  const prompt = serializePrompt({
    system: 'SYS-MARKER',
    tools: [{ name: 'bash', description: 'run shell', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' }] },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: 'a.txt' }] }] },
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
    ],
  })
  assert.ok(prompt.includes('SYS-MARKER'))
  assert.ok(prompt.includes('Tool Calling Protocol'))
  assert.ok(prompt.includes('### bash'))
  assert.ok(prompt.includes('User: hello'))
  assert.ok(prompt.includes('Assistant: ok'))
  assert.ok(prompt.includes('Assistant: {"tool_calls":[{"name":"bash","arguments":{"cmd":"ls"}}]}'))
  assert.ok(prompt.includes('[Tool Result for c1]'))
  assert.ok(prompt.includes('User: 继续'))
})

test('serializePrompt: 超长时中段截断且保留协议头', () => {
  const messages = []
  for (let i = 0; i < 400; i++) messages.push({ role: 'user', content: [{ type: 'text', text: `消息 ${i} `.repeat(20) }] })
  const prompt = serializePrompt({ system: 'SYS', messages, tools: [{ name: 't', description: 'd', parameters: {} }], maxChars: 5000 })
  assert.ok(prompt.length <= 5000, `长度 ${prompt.length}`)
  assert.ok(prompt.includes('SYS'))
  assert.ok(prompt.includes('Tool Calling Protocol'))
  assert.ok(prompt.includes('chars omitted'))
})

// ── 工具调用过滤 ──────────────────────────────────────────
test('filter: 纯正文透传（含 flush 尾部）', () => {
  const filter = new ToolCallStreamFilter(new Set(['bash']))
  let text = ''
  for (const piece of ['你好', '，这是', '一段普通回答。']) {
    text += filter.push(piece).text
  }
  text += filter.flush().text
  assert.equal(text, '你好，这是一段普通回答。')
})

test('filter: 调用 JSON 跨包 + flush', () => {
  const filter = new ToolCallStreamFilter(new Set(['bash']))
  const chunks = ['我先看一', '下目录。\n{"tool_ca', 'lls":[{"name":"bash","argu', 'ments":{"cmd":"ls -la"}}]}']
  let text = ''
  const calls = []
  for (const chunk of chunks) {
    const out = filter.push(chunk)
    text += out.text
    calls.push(...out.calls)
  }
  const tail = filter.flush()
  text += tail.text
  calls.push(...tail.calls)
  assert.equal(calls.length, 1, `calls=${JSON.stringify(calls)} text=${text}`)
  assert.equal(calls[0].name, 'bash')
  assert.deepEqual(JSON.parse(calls[0].arguments), { cmd: 'ls -la' })
  assert.ok(!text.includes('tool_calls'), `正文不应泄露协议 JSON：${text}`)
  assert.ok(text.includes('我先看一下目录。'))
})

test('filter: 围栏代码块包裹的调用', () => {
  const filter = new ToolCallStreamFilter(new Set(['read']))
  const out1 = filter.push('```json\n{"tool_calls":[{"name":"read","arguments":{"path":"a.txt"}}]}\n```')
  const tail = filter.flush()
  const calls = [...out1.calls, ...tail.calls]
  const text = out1.text + tail.text
  assert.equal(calls.length, 1, `text=${JSON.stringify(text)}`)
  assert.equal(calls[0].name, 'read')
  assert.equal(text.trim(), '')
})

test('filter: 多个工具调用', () => {
  const filter = new ToolCallStreamFilter(new Set(['a', 'b']))
  const out = filter.push('{"tool_calls":[{"name":"a","arguments":{}},{"name":"b","arguments":{"x":1}}]}')
  const tail = filter.flush()
  const calls = [...out.calls, ...tail.calls]
  assert.equal(calls.length, 2)
  assert.deepEqual(calls.map((call) => call.name), ['a', 'b'])
})

test('filter: 非协议 JSON（假阳性）按正文吐出', () => {
  const filter = new ToolCallStreamFilter(new Set(['bash']))
  const out = filter.push('配置如下：{"name":"demo","arguments":{"a":1}}')
  const tail = filter.flush()
  const text = out.text + tail.text
  assert.equal((out.calls.length + tail.calls.length), 0)
  assert.ok(text.includes('{"name":"demo"'))
})

test('filter: 调用后的剩余文本继续透传', () => {
  const filter = new ToolCallStreamFilter(new Set(['bash']))
  const out = filter.push('{"tool_calls":[{"name":"bash","arguments":{"cmd":"pwd"}}]}\n\n补充说明。')
  const tail = filter.flush()
  const text = out.text + tail.text
  assert.equal(out.calls.length + tail.calls.length, 1)
  assert.ok(text.includes('补充说明。'), text)
})

test('extractBalancedJson: 字符串内的花括号不破坏配平', () => {
  const result = extractBalancedJson('{"tool_calls":[{"name":"bash","arguments":{"cmd":"echo {a}"}}]}{"x":1}')
  assert.ok(result)
  assert.deepEqual(JSON.parse(result.json).tool_calls[0].name, 'bash')
  assert.equal(result.end, 63)
})

test('parseToolCallJson: 单数与字符串参数容错', () => {
  const single = parseToolCallJson('{"tool_call":{"name":"bash","arguments":"{\\"cmd\\":\\"ls\\"}"}}')
  assert.equal(single.length, 1)
  assert.deepEqual(JSON.parse(single[0].arguments), { cmd: 'ls' })
  assert.equal(parseToolCallJson('{"foo":1}'), null)
})

// ── SSE 状态机 ────────────────────────────────────────────
function drain(state, payloads) {
  const events = []
  for (const [payload, eventName] of payloads) events.push(...state.handle(payload, eventName))
  events.push(...state.finish())
  return events
}
function textOf(events, kind) {
  return events.filter((event) => event.kind === kind).map((event) => event.text).join('')
}

test('sse: fragments 格式（思考 + 正文）', () => {
  const state = createSseState()
  const events = drain(state, [
    [{ v: { response: { message_id: 'm1' } } }],
    [{ p: 'response/fragments', o: 'APPEND', v: { type: 'THINK', content: '让我想' } }],
    [{ v: '想一下' }],
    [{ p: 'response/fragments', o: 'APPEND', v: { type: 'RESPONSE', content: '答案是' } }],
    [{ p: 'response/fragments/-1/content', v: ' 42' }],
    [{ v: '。' }],
    [{ p: 'response/status', v: 'FINISHED' }],
  ])
  assert.equal(textOf(events, 'thinking'), '让我想想一下')
  assert.equal(textOf(events, 'text'), '答案是 42。')
  assert.equal(events.at(-1).kind, 'finish')
})

test('sse: 首帧 ready 的 response_message_id 交给调用方（链式投喂的 parent 来源）', () => {
  // 真实帧（`.workbuddy/tmp/shortq-r1-2026-09-14T04-17-41.sse` 首两帧）：
  //   event: ready
  //   data: {"request_message_id":1,"response_message_id":2,"model_type":"default"}
  // 下一轮就把它当 parent_message_id 发上去 —— 拿不到它，链式投喂就没有父消息可指。
  const ids = []
  const state = createSseState({ thinkingEnabled: true, onResponseMessageId: (id) => ids.push(id) })
  drain(state, [
    [{ request_message_id: 1, response_message_id: 2, model_type: 'default' }, 'ready'],
    [{ v: { response: { message_id: 2, fragments: [{ type: 'RESPONSE', content: '嗨' }] } } }],
    [{ p: 'response/status', v: 'FINISHED' }],
  ])
  assert.deepEqual(ids, [2])
})

test('sse: 没有 ready 帧时不误报 message_id（也不抛）', () => {
  const ids = []
  const state = createSseState({ onResponseMessageId: (id) => ids.push(id) })
  drain(state, [
    [{ p: 'response/content', v: '正文' }],
    [{ p: 'response/status', v: 'FINISHED' }],
  ])
  assert.deepEqual(ids, [])
})

test('sse: 不传 onResponseMessageId 时照常工作（老调用点不受影响）', () => {
  const state = createSseState({ thinkingEnabled: true })
  const events = drain(state, [
    [{ request_message_id: 1, response_message_id: 2, model_type: 'default' }, 'ready'],
    [{ v: { response: { fragments: [{ type: 'RESPONSE', content: '正常' }] } } }],
    [{ p: 'response/status', v: 'FINISHED' }],
  ])
  assert.equal(textOf(events, 'text'), '正常')
})

test('sse: 直连 thinking_content / content（含 APPEND 续段）', () => {
  const state = createSseState()
  const events = drain(state, [
    [{ p: 'response/thinking_content', v: '思考A' }],
    [{ o: 'APPEND', v: '思考B' }],
    [{ v: '思考C' }],
    [{ p: 'response/content', o: 'APPEND', v: '正文1' }],
    [{ v: '正文2' }],
    [{ p: 'response/status', v: 'FINISHED' }],
  ])
  assert.equal(textOf(events, 'thinking'), '思考A思考B思考C')
  assert.equal(textOf(events, 'text'), '正文1正文2')
})

test('sse: 快照覆盖 + JSON patch 形态', () => {
  const state = createSseState()
  const events = drain(state, [
    [{ v: { response: { fragments: [{ type: 'RESPONSE', content: '第一段' }] } } }],
    [{ p: 'response', v: [{ p: 'fragments', o: 'APPEND', v: { type: 'RESPONSE', content: '第二段' } }] }],
    [{ v: { response: { fragments: [{ type: 'RESPONSE', content: '第一段第二段' }] } } }],
  ])
  assert.equal(textOf(events, 'text'), '第一段第二段')
})

test('sse: 错误事件与 toast', () => {
  const state = createSseState()
  const events = drain(state, [[{ type: 'error', content: '内容过长', finish_reason: 'content_length' }]])
  const error = events.find((event) => event.kind === 'error')
  assert.ok(error, JSON.stringify(events))
  assert.equal(error.message, '内容过长')

  const toastState = createSseState()
  const toastEvents = drain(toastState, [[{ content: '版本过低' }, 'toast']])
  assert.ok(toastEvents.some((event) => event.kind === 'error' && event.message.includes('版本过低')))
})

test('sse: 未收到数据时不产出 finish', () => {
  const state = createSseState()
  assert.deepEqual(state.finish(), [])
})

// ── F24：思考续段不得上屏（2026-09-13 实测）──────────────────────
// 思考阶段服务端分两步下发：先 `response/thinking_content` 发开头一小段（建立 sink='thinking'），
// 再用 `response/fragments/-1/content` 发**思考的其余全部**。旧实现在 fragments 为空时把这条
// 路径无条件当正文发射 → 整段思考上屏（该会话 268 条消息里 7 条中招，最长 14877 字符），
// 且这些正文块开头都缺 2~4 个字符（" me analyze…" 本该是 "Let me analyze…"）。
test('sse: fragments 为空时 -1/content 必须跟随 sink=thinking（F24）', () => {
  const state = createSseState()
  const events = drain(state, [
    [{ p: 'response/thinking_content', v: 'Let' }],
    [{ p: 'response/fragments/-1/content', v: ' me analyze the situation.' }],
    // 后续续段也要跟对 —— sink 不能被这条路径改掉，否则下面这条会退回正文
    [{ p: 'response/fragments/-1/content', v: ' The user wants a plugin.' }],
    // 裸续段走 appendSink，同样必须留在思考通道
    [{ v: ' 结论：可行。' }],
    [{ p: 'response/content', v: '正文开始' }],
    [{ p: 'response/status', v: 'FINISHED' }],
  ])
  assert.equal(textOf(events, 'thinking'), 'Let me analyze the situation. The user wants a plugin. 结论：可行。')
  assert.equal(textOf(events, 'text'), '正文开始')
})

test('sse: fragments 非空时 -1/content 仍续在最后一个 fragment 上（F24 不回归）', () => {
  const state = createSseState()
  const events = drain(state, [
    [{ p: 'response/fragments', o: 'APPEND', v: { type: 'THINK', content: '思考甲' } }],
    [{ p: 'response/fragments/-1/content', v: '思考乙' }],
    [{ p: 'response/fragments', o: 'APPEND', v: { type: 'RESPONSE', content: '正文甲' } }],
    [{ p: 'response/fragments/-1/content', v: '正文乙' }],
    [{ p: 'response/status', v: 'FINISHED' }],
  ])
  assert.equal(textOf(events, 'thinking'), '思考甲思考乙')
  assert.equal(textOf(events, 'text'), '正文甲正文乙')
})

// 守"修 bug 别引入丢字"：首帧就是 -1/content 时没有通道信息可用，当正文是唯一合理兜底。
test('sse: 首帧就是 -1/content 时不得丢字（F24 不回归）', () => {
  const state = createSseState()
  const events = drain(state, [
    [{ p: 'response/fragments/-1/content', v: '内容甲' }],
    [{ v: '内容乙' }], // 裸续段：sink 已被置为 'fragments' → 应当继续按正文发
    [{ p: 'response/status', v: 'FINISHED' }],
  ])
  assert.equal(textOf(events, 'text'), '内容甲内容乙')
})

test('sse: sink=content 时 -1/content 仍归正文（F24 不回归）', () => {
  const state = createSseState()
  const events = drain(state, [
    [{ p: 'response/content', v: '正文甲' }],
    [{ p: 'response/fragments/-1/content', v: '正文乙' }],
    [{ v: '正文丙' }],
    [{ p: 'response/status', v: 'FINISHED' }],
  ])
  assert.equal(textOf(events, 'text'), '正文甲正文乙正文丙')
})

// ── F25：首帧快照丢失时，思考不得上屏（2026-09-14 用真实帧复现）──────────
// 抓包实测（4 轮同构）的真实形态：
//   快照(fragments=[{type:"THINK", content:…}]) → -1/content → 380× 裸续段
//   → fragments+1 [RESPONSE] → -1/content → 110× 裸续段 → BATCH/status
// 即：思考的归属**完全依赖首帧快照里的 THINK fragment**，之后全走 -1/content 与裸续段；
// `response/thinking_content` 一次都不出现。所以快照整帧丢失（或服务端先发
// `fragments: []` 的快照）时，旧实现会在「无 fragment 可续」的分支里无条件当正文发射
// → **整段思考上屏**。用真实帧删掉快照后回放：thinking=0 / text=818（思考 661 字全在里面）。
// 现在：开了思考却还没有 fragment 时先把文本暂存，等 fragment 出现再定归属。
test('sse: 首帧快照丢失时思考仍须归位（F25）', () => {
  const state = createSseState({ thinkingEnabled: true })
  // 自证：开了思考又没有 fragment 时，第一段必须进暂存、不得立刻发射
  assert.deepEqual(state.handle({ p: 'response/fragments/-1/content', v: '我们需要回答' }), [])
  assert.equal(state.stats().orphanLen, 6, '自证：文本确实进了暂存缓冲')
  const events = drain(state, [
    [{ v: '中文，约150字。' }],
    // 正文开始：服务端 APPEND 一个 RESPONSE fragment（真实帧的顺序就是这样）
    [{ p: 'response/fragments', o: 'APPEND', v: { type: 'RESPONSE', content: '两次不够：' } }],
    [{ p: 'response/fragments/-1/content', v: '服务器只能确认客户端能发。' }],
    [{ p: 'response/status', v: 'FINISHED' }],
  ])
  assert.equal(textOf(events, 'thinking'), '我们需要回答中文，约150字。')
  assert.equal(textOf(events, 'text'), '两次不够：服务器只能确认客户端能发。')
  // 顺序断言：思考必须在**正文 fragment 出现的那一刻**就结算发射，而不是拖到流结束。
  // 少了这条，把结算点从 appendFragments 挪到 finish() 也能"通过内容断言" ——
  // 但 UI 上会变成「先出正文、最后才补思考」，方向就错了。
  const order = events.filter((e) => e.kind === 'thinking' || e.kind === 'text').map((e) => e.kind)
  assert.deepEqual(order, ['thinking', 'text', 'text'], '思考段必须在正文之前结算并发射')
})

test('sse: 整轮没有 fragment 时暂存文本按**正文**收尾（F27 修订 F25 的兜底）', () => {
  // F25 当初的兜底是"开了思考就归思考"，理由是"避免以正文名义补发思考"。
  // 2026-09-14 的实测反例推翻了它：DSH 里问"在吗？"，回答"在的，YG。有什么需要我做的？"
  // 整段出现在**思考**里、正文 0 字（用户原话："不是思考的内容，应该是正文的内容，
  // 结果卡在思考里了"）。用户看不到回答 = 明确的功能故障。
  // 两种错法的代价不对等 ⇒ 无线索时一律归正文：最坏只是把一段思考显示到正文（内容都在）。
  const state = createSseState({ thinkingEnabled: true })
  const events = drain(state, [
    [{ p: 'response/fragments/-1/content', v: '思考甲' }],
    [{ v: '思考乙' }],
    [{ p: 'response/status', v: 'FINISHED' }],
  ])
  assert.equal(textOf(events, 'text'), '思考甲思考乙', '无线索时必须把暂存交出去（不能静默丢字），且归正文')
  assert.equal(textOf(events, 'thinking'), '')
})

test('sse: 孤儿是 <analysis>/<summary> 思考包装 → 归思考（F28）', () => {
  // 实测 2026-09-14 [998]：text 块 27397 字**整块**都是 analysis+summary 复盘、
  // 没有一句对用户说的话 —— 模型不会把整条回答写成纯复盘 ⇒ 那是思考走错了通道。
  // 普通正文几乎不会以这些标签为主体，误伤面很小；不含标签的孤儿仍按正文收尾（上一条用例）。
  const state = createSseState({ thinkingEnabled: true })
  const events = drain(state, [
    [{ p: 'response/fragments/-1/content', v: '<analysis>\n让我按时间顺序梳理这次对话。\n</analysis>' }],
    [{ p: 'response/status', v: 'FINISHED' }],
  ])
  assert.equal(
    textOf(events, 'thinking'),
    '<analysis>\n让我按时间顺序梳理这次对话。\n</analysis>',
    '思考包装的孤儿必须归思考',
  )
  assert.equal(textOf(events, 'text'), '')
})

test('sse: 思考耗时（elapsed_secs）是"这段属于思考"的证据（F27）', () => {
  // 真实帧：思考结束时服务端会发 `response/fragments/-1/elapsed_secs`（值=思考耗时），
  // 它紧跟 THINK fragment、在正文 fragment 之前。快照丢失时它是唯一的通道线索。
  const state = createSseState({ thinkingEnabled: true })
  const events = drain(state, [
    [{ p: 'response/fragments/-1/content', v: '思考甲' }], // 快照丢失，思考续段先进暂存
    [{ p: 'response/fragments/-1/elapsed_secs', o: 'SET', v: 0.36 }], // 思考结束的证据
    [{ p: 'response/fragments/-1/content', v: '思考乙' }], // 又来一段无 fragment 可续的
    [{ p: 'response/fragments', o: 'APPEND', v: { type: 'RESPONSE', content: '正文' } }],
    [{ p: 'response/status', v: 'FINISHED' }],
  ])
  // 有证据（思考耗时）的那段归思考；随后的"思考乙"仍是"第一个 RESPONSE fragment 之前的内容"，
  // 同属思考（F25 的实测依据）；只有正文 fragment 自带的内容才算正文。
  assert.equal(textOf(events, 'thinking'), '思考甲思考乙')
  assert.equal(textOf(events, 'text'), '正文')
})

test('sse: 无 fragment 但有 elapsed_secs 时，暂存归思考而不是正文（F27 不回归）', () => {
  // 与上一条相对：有证据（思考耗时）就必须归思考 —— 别因为"兜底改成正文"就把思考也放出去。
  const state = createSseState({ thinkingEnabled: true })
  const events = drain(state, [
    [{ p: 'response/fragments/-1/content', v: '这是一段思考' }],
    [{ p: 'response/fragments/-1/elapsed_secs', o: 'SET', v: 1.2 }],
    [{ p: 'response/status', v: 'FINISHED' }],
  ])
  assert.equal(textOf(events, 'thinking'), '这是一段思考')
  assert.equal(textOf(events, 'text'), '')
})

test('sse: 迟到快照也能把暂存文本认回思考（F25）', () => {
  const state = createSseState({ thinkingEnabled: true })
  const events = drain(state, [
    [{ p: 'response/fragments/-1/content', v: '思考甲' }], // 快照还没到
    [{ v: { response: { fragments: [{ type: 'THINK', content: '思考甲' }] } } }], // 快照迟到
    [{ p: 'response/fragments/-1/content', v: '思考乙' }],
    [{ p: 'response/status', v: 'FINISHED' }],
  ])
  assert.equal(textOf(events, 'thinking'), '思考甲思考乙', '暂存段与快照对账不得重复')
  assert.equal(textOf(events, 'text'), '')
})

test('sse: 未开思考时不缓冲（F25 不回归）', () => {
  const state = createSseState({ thinkingEnabled: false })
  const events = drain(state, [
    [{ p: 'response/fragments/-1/content', v: '正文甲' }],
    [{ v: '正文乙' }],
    [{ p: 'response/status', v: 'FINISHED' }],
  ])
  assert.equal(textOf(events, 'text'), '正文甲正文乙', '没开思考就没有歧义，必须即时发射')
  assert.equal(textOf(events, 'thinking'), '')
})

test('sse: 快照正常时缓冲逻辑不介入（F25 不回归）', () => {
  const state = createSseState({ thinkingEnabled: true })
  const events = drain(state, [
    [{ v: { response: { fragments: [{ type: 'THINK', content: '思考甲' }] } } }],
    [{ p: 'response/fragments/-1/content', v: '思考乙' }],
    [{ p: 'response/fragments', o: 'APPEND', v: { type: 'RESPONSE', content: '正文' } }],
    [{ p: 'response/status', v: 'FINISHED' }],
  ])
  assert.equal(textOf(events, 'thinking'), '思考甲思考乙')
  assert.equal(textOf(events, 'text'), '正文')
  assert.equal(state.stats().orphanLen, undefined, '自证：正常路径下从未用过暂存')
})

// ── 凭证解包（实测踩坑回归）─────────────────────────────
// 2026-09 网页端把 userToken 存成 AppKit 包装 JSON：{"value":"<token>","__version":...}。
// 早期实现把包装 JSON 原文当 token 用 → 服务端 40003 Authorization Failed →
// 校验永远失败 → 凭证从不落盘（用户已登录成功却报错）。
test('unwrapStoredToken: 解包 AppKit 包装 JSON', () => {
  const wrapped = JSON.stringify({ value: 'dfbDggo/X9dmpyTOKENVALUE', __version: '1.0.0' })
  assert.equal(unwrapStoredToken(wrapped), 'dfbDggo/X9dmpyTOKENVALUE')
})

test('unwrapStoredToken: 兼容裸 token 与空值', () => {
  assert.equal(unwrapStoredToken('dfbDggo/X9dmpyBARE'), 'dfbDggo/X9dmpyBARE')
  assert.equal(unwrapStoredToken(''), '')
  assert.equal(unwrapStoredToken(undefined), '')
  assert.equal(unwrapStoredToken('{"value":123}'), '')
  assert.equal(unwrapStoredToken('{bad json'), '')
})

test('maskIdentifier: 邮箱/手机号/通用', () => {
  assert.equal(maskIdentifier('user1234567@example.com'), 'use***@example.com')
  assert.equal(maskIdentifier('13812345678'), '138****5678')
  assert.equal(maskIdentifier('abcdefgh'), 'abc***gh')
  assert.equal(maskIdentifier(''), '')
  assert.equal(maskIdentifier('ab'), 'a***')
})

test('maskIdentifier: 幂等（网页端 display 已屏蔽过，别二次抹掉可辨识部分）', () => {
  // 服务端只给屏蔽后的值，记录里存的就是它 —— 两个不同账号的差异全在这截尾巴上
  const a = 'lidin*********md01@gmail.com'
  const b = 'lidi*********+mn1@gmail.com'
  assert.equal(maskIdentifier(a), a)
  assert.equal(maskIdentifier(b), b)
  // 曾经的 bug：两者都变成 'lid***@gmail.com'，用户以为是一个账号
  assert.notEqual(maskIdentifier(a), maskIdentifier(b))
  assert.equal(maskIdentifier('192******27'), '192******27')
  assert.equal(maskIdentifier('137******78'), '137******78')
  assert.equal(maskIdentifier('294*****43@qq.com'), '294*****43@qq.com')
  assert.equal(maskIdentifier('173******36'), '173******36')
  // 自己产出的掩码再进来也不该变样
  assert.equal(maskIdentifier('use***@example.com'), 'use***@example.com')
  assert.equal(maskIdentifier('138****5678'), '138****5678')
  // 未屏蔽过的原始值照旧要屏蔽（安全网不能丢）
  assert.equal(maskIdentifier('user1234567@example.com'), 'use***@example.com')
  assert.equal(maskIdentifier('13987654321'), '139****4321')
})

// ── XML 风格工具调用（实测漂移：思考模式下模型偶发改用 XML 标记）──────
// 用户实测样本（原实现会把标记当正文吐给用户 —— 必须被识别成真正的工具调用）：
// <tool_calls>
//   <invoke name="read"><parameter name="file_path">C:\...\settings.yaml</parameter></invoke>
//   <invoke name="pwsh"><parameter name="command">python -c "..."</parameter></invoke>
// </tool_calls>

const XML_SAMPLE = `<tool_calls>
<invoke name="read">
<parameter name="file_path">C:\\Users\\me\\.dsh\\settings.yaml</parameter>
</invoke>
<invoke name="pwsh">
<parameter name="command">python -c "import PIL, sys; print('PIL', PIL.__version__)"</parameter>
</invoke>
</tool_calls>`

test('xml: 用户实测样本被解析为两个工具调用', () => {
  const calls = parseXmlToolCalls(XML_SAMPLE)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls.map((c) => c.name), ['read', 'pwsh'])
  assert.deepEqual(JSON.parse(calls[0].arguments), { file_path: 'C:\\Users\\me\\.dsh\\settings.yaml' })
  assert.ok(JSON.parse(calls[1].arguments).command.includes('import PIL'))
})

test('filter: XML 调用跨包流入 → 转成 calls，不泄漏标记', () => {
  const filter = new ToolCallStreamFilter(new Set(['read', 'pwsh']))
  const chunks = ['先看一下配置。\n<tool_ca', 'lls>\n<invoke name="read">\n<parameter name="file_path">C:\\a.yaml</parameter>\n</inv', 'oke>\n</tool_calls>']
  let text = ''
  const calls = []
  for (const chunk of chunks) {
    const out = filter.push(chunk)
    text += out.text
    calls.push(...out.calls)
  }
  const tail = filter.flush()
  text += tail.text
  calls.push(...tail.calls)
  assert.equal(calls.length, 1, `calls=${JSON.stringify(calls)} text=${text}`)
  assert.equal(calls[0].name, 'read')
  assert.deepEqual(JSON.parse(calls[0].arguments), { file_path: 'C:\\a.yaml' })
  assert.ok(!/<tool_calls|<invoke/.test(text), `标记泄漏：${text}`)
  assert.ok(text.includes('先看一下配置。'))
})

test('xml: 裸 invoke（无包裹）+ CDATA + 单引号属性', () => {
  const calls = parseXmlToolCalls(`<invoke name='pwsh'><parameter name="command"><![CDATA[echo "hi" && ls]]></parameter></invoke>`)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'pwsh')
  assert.deepEqual(JSON.parse(calls[0].arguments), { command: 'echo "hi" && ls' })
})

test('xml: DSML 前缀与连字符变体', () => {
  const calls = parseXmlToolCalls(`<|DSML|tool_calls><|DSML|invoke name="read"><|DSML|parameter name="file_path">a.txt</|DSML|parameter></|DSML|invoke></|DSML|tool_calls>`)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'read')
  assert.deepEqual(JSON.parse(calls[0].arguments), { file_path: 'a.txt' })

  const hyphen = parseXmlToolCalls(`<dsml-tool_calls><dsml-invoke name="x"><dsml-parameter name="y">1</dsml-parameter></dsml-invoke></dsml-tool_calls>`)
  assert.equal(hyphen.length, 1)
  assert.deepEqual(JSON.parse(hyphen[0].arguments), { y: 1 })
})

test('xml: 参数值按 JSON 解析（数字/对象/布尔）', () => {
  const calls = parseXmlToolCalls(`<invoke name="t"><parameter name="n">42</parameter><parameter name="o">{"a":1}</parameter><parameter name="b">true</parameter><parameter name="s">plain</parameter></invoke>`)
  assert.deepEqual(JSON.parse(calls[0].arguments), { n: 42, o: { a: 1 }, b: true, s: 'plain' })
})

// ── 0.6.40：DSML 的 `parameter name="arguments"` 包装层 ─────────────────────
// 为什么加：2026-10-04 20:03 真机（DSH 会话 8a66f573）第一次抓到 **DSML 被执行**：
// 模型写成 `<parameter name="arguments" string="false">{"command":…}</parameter>`，
// 解析后变成 `{arguments: {command:…}}` ⇒ 执行器报 `missing required property "command"`，
// 而**模型看不懂这条报错**（它不知道参数被包了一层），下一轮继续错。
// ⇒ 解析时把这一层剥掉。
//
// 🔴 用例必须用**现场原文的形态**（全角竖线 `｜｜` + `string="false"` 属性）——
// 0.6.37 踩过"判据只列了规范写法、现场是另一种"。
const V = '｜' // 全角竖线
const DSML_WRAPPED =
  `<${V}${V}DSML${V}${V}calls>\n` +
  `<${V}${V}DSML${V}${V}invoke name="pwsh">\n` +
  `<${V}${V}DSML${V}${V}parameter name="arguments" string="false">` +
  `{"command":"node audit-tool-args.mjs","description":"Classify DSML hits"}` +
  `</${V}${V}DSML${V}${V}parameter>\n` +
  `</${V}${V}DSML${V}${V}invoke>\n` +
  `</${V}${V}DSML${V}${V}calls>`

test('dsml: parameter name="arguments" 包装层要剥掉（真机样本）', () => {
  const calls = parseXmlToolCalls(DSML_WRAPPED)
  assert.equal(calls?.length, 1, '应解析出一个调用')
  const args = JSON.parse(calls[0].arguments)
  assert.equal(calls[0].name, 'pwsh')
  assert.ok('command' in args, `command 应在参数顶层，实际键：${Object.keys(args).join(',')}`)
  assert.ok('description' in args, 'description 应在参数顶层')
  assert.ok(!('arguments' in args), '包装层必须剥掉，否则执行器认不到 command')
})

test('dsml: 正常形态（parameter 直接是 command）不被这次改动破坏', () => {
  // 反向用例：剥包装层不能变成"无脑剥一层"——正常 DSML 本来就没有那层包装。
  const normal =
    `<${V}${V}DSML${V}${V}calls>\n` +
    `<${V}${V}DSML${V}${V}invoke name="pwsh">\n` +
    `<${V}${V}DSML${V}${V}parameter name="command">node x.js</${V}${V}DSML${V}${V}parameter>\n` +
    `<${V}${V}DSML${V}${V}parameter name="description">do it</${V}${V}DSML${V}${V}parameter>\n` +
    `</${V}${V}DSML${V}${V}invoke>\n` +
    `</${V}${V}DSML${V}${V}calls>`
  const calls = parseXmlToolCalls(normal)
  const args = JSON.parse(calls?.[0]?.arguments ?? '{}')
  assert.ok('command' in args && 'description' in args, `实际键：${Object.keys(args).join(',')}`)
  assert.ok(!('arguments' in args), '正常形态不该凭空多出 arguments 层')
})

test('dsml: 收尾不全走 salvage 时也要剥包装层（同一语义，第二条来源）', () => {
  // 🔴 为什么要单独一条：`parseXmlToolCalls` 与 `salvageXmlToolCalls` 是**两个**来源，
  // 只修一个就等于给另一个留后门（0.6.38 的「同一语义多个来源」教训）。
  // 现场形态：闭栏整段缺失 —— DSML 变体里最常见的那种残缺。
  const broken =
    `<${V}${V}DSML${V}${V}invoke name="pwsh">\n` +
    `<${V}${V}DSML${V}${V}parameter name="arguments">{"command":"node x.js"}</parameter>`
  const calls = parseXmlToolCalls(broken)
  assert.equal(calls?.length, 1, 'salvage 路径也应救回一个调用')
  const args = JSON.parse(calls[0].arguments)
  assert.ok('command' in args, `salvage 路径没剥包装层，实际键：${Object.keys(args).join(',')}`)
})

test('dsml: 多个键时不得剥（某个工具真有名为 arguments 的参数）', () => {
  // 回归守卫：`unwrapDsmlArguments` 只在"只有一个 arguments 键"时剥。
  const mixed =
    `<${V}${V}DSML${V}${V}calls>\n` +
    `<${V}${V}DSML${V}${V}invoke name="custom">\n` +
    `<${V}${V}DSML${V}${V}parameter name="arguments">keep-me</${V}${V}DSML${V}${V}parameter>\n` +
    `<${V}${V}DSML${V}${V}parameter name="other">x</${V}${V}DSML${V}${V}parameter>\n` +
    `</${V}${V}DSML${V}${V}invoke>\n` +
    `</${V}${V}DSML${V}${V}calls>`
  const calls = parseXmlToolCalls(mixed)
  const args = JSON.parse(calls?.[0]?.arguments ?? '{}')
  assert.ok('arguments' in args, '有多个键时 arguments 是真参数名，不许剥')
  assert.ok('other' in args, '其它参数必须保留')
})

test('xml: 围栏包裹与后续正文分离', () => {
  const filter = new ToolCallStreamFilter(new Set(['read']))
  const out = filter.push('```xml\n<tool_calls><invoke name="read"><parameter name="file_path">b.txt</parameter></invoke></tool_calls>\n```\n以上就是我要做的。')
  const tail = filter.flush()
  const text = out.text + tail.text
  const calls = [...out.calls, ...tail.calls]
  assert.equal(calls.length, 1)
  assert.ok(text.includes('以上就是我要做的。'), text)
  assert.ok(!text.includes('<invoke'), text)
})

test('xml: 未闭合的调用在 flush 时降级（内容不消失）', () => {
  const filter = new ToolCallStreamFilter(new Set(['read']))
  const out = filter.push('<tool_calls><invoke name="read"><parameter name="file_path">c.txt</parameter>')
  const tail = filter.flush()
  const text = out.text + tail.text
  const calls = [...out.calls, ...tail.calls]
  assert.ok(calls.length > 0 || text.includes('<tool_calls'), `calls=${calls.length} text=${text}`)
})

test('xml: 正文里讨论 <invoke> 不被误吞', () => {
  const filter = new ToolCallStreamFilter(new Set(['read']))
  const out = filter.push('在 HTML 里 <invoke> 不是一个标准标签，它只是普通文字。')
  const tail = filter.flush()
  const text = out.text + tail.text
  const calls = [...out.calls, ...tail.calls]
  assert.equal(calls.length, 0)
  assert.ok(text.includes('<invoke>'), text)
})

// ── JSON 宽容解析（实测：模型发 Windows 路径用单反斜杠 → JSON.parse 抛错 →
//    工具调用解析失败、整段标记被当正文吐给用户，见用户实测回复）────────────
test('repair: 未转义的 Windows 路径仍能解析出工具调用', () => {
  const malformed = '{"tool_calls":[{"name":"pwsh","arguments":{"command":"Get-ChildItem D:\\apps\\DSH Desktop","description":"list"}}]}'
  assert.throws(() => JSON.parse(malformed), '前提：原文确实是非法 JSON')
  const calls = parseToolCallJson(malformed)
  assert.ok(calls && calls.length === 1, `calls=${JSON.stringify(calls)}`)
  assert.equal(calls[0].name, 'pwsh')
  const args = JSON.parse(calls[0].arguments)
  assert.equal(args.command, 'Get-ChildItem D:\\apps\\DSH Desktop')
  assert.equal(args.description, 'list')
})

test('repair: 尾逗号与字符串内裸换行', () => {
  const trailing = parseJsonLenient('{"a":1,"b":[1,2,],}')
  assert.deepEqual(trailing, { a: 1, b: [1, 2] })
  const newline = parseJsonLenient('{"s":"line1\nline2"}')
  assert.deepEqual(newline, { s: 'line1\nline2' })
})

test('repair: 合法 JSON 不受影响（含转义反斜杠/引号/unicode）', () => {
  const good = '{"p":"C:\\\\Users\\\\a","q":"say \\"hi\\"","u":"\\u4e2d"}'
  assert.deepEqual(parseJsonLenient(good), JSON.parse(good))
})

test('filter: 用户实测的非法 JSON 工具调用不再泄漏为正文', () => {
  const filter = new ToolCallStreamFilter(new Set(['pwsh', 'grep']))
  const leaked = '{"tool_calls":[{"name":"pwsh","arguments":{"command":"Get-ChildItem env: | Where-Object { $_.Name -match \'DSH|API\' }","description":"List env vars"}},{"name":"grep","arguments":{"pattern":"baseURL|describe-image","path":"D:\\apps\\harness\\DSH Desktop\\resources\\app.asar\\","include":"*.json"}}]}'
  const out = filter.push(leaked)
  const tail = filter.flush()
  const calls = [...out.calls, ...tail.calls]
  const text = out.text + tail.text
  assert.equal(calls.length, 2, `calls=${JSON.stringify(calls)} text=${text}`)
  assert.deepEqual(calls.map((c) => c.name), ['pwsh', 'grep'])
  const grepArgs = JSON.parse(calls[1].arguments)
  // 路径必须逐字还原：\A/\D 不丢反斜杠、\r 不得变成回车、结尾 \ 保持单个
  assert.equal(grepArgs.path, 'D:\\apps\\harness\\DSH Desktop\\resources\\app.asar\\')
  assert.ok(!grepArgs.path.includes('\r'), '路径里不应出现回车字符')
  assert.ok(!text.includes('tool_calls'), `正文泄漏：${text}`)
})

test('serializePrompt: 图片输出可定位占位标记（本体走 ref_file_ids）', () => {
  const prompt = serializePrompt({
    system: 'S',
    messages: [{ role: 'user', content: [{ type: 'text', text: '看这张图' }, { type: 'image', attachment: { attachmentId: 'a1' } }] }],
  })
  assert.ok(prompt.includes('看这张图'))
  assert.ok(prompt.includes('[image attached]'), prompt)
  assert.ok(!prompt.includes('text-only'), '不应再声称纯文本')
})

test('collectImageRefs: 收集正文与工具结果里的图片引用', () => {
  const refs = collectImageRefs([
    { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a' } }] },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'image', attachment: { attachmentId: 'b' } }] }] },
    { role: 'assistant', content: [{ type: 'text', text: 'x' }] },
  ])
  assert.deepEqual(refs.map((r) => r.attachmentId), ['a', 'b'])
})

// 用户实测样本 #2（2026-09）：命令里带 app.asar 路径，单反斜杠
// （\A 非法；而 \r 在 JSON 里合法 → 只补非法转义会把 \resources 变成回车，路径被改坏）
const SAMPLE_2 = '{"tool_calls":[{"name":"pwsh","arguments":{"command":"Get-ChildItem \'D:\\apps\\harness\\DSH Desktop\\resources\\app.asar\' | Select-Object Name, Length, Mode","description":"List app.asar checkout contents"}}]}'

test('repair: 样本#2 解析成功且 \\resources 不被当成回车', () => {
  assert.throws(() => JSON.parse(SAMPLE_2), '前提：原文非法 JSON')
  const calls = parseToolCallJson(SAMPLE_2)
  assert.ok(calls && calls.length === 1, `calls=${JSON.stringify(calls)}`)
  const args = JSON.parse(calls[0].arguments)
  assert.equal(args.description, 'List app.asar checkout contents')
  // 关键：路径必须逐字还原（\A 不丢反斜杠、\r 不得变成回车）
  assert.ok(args.command.includes('D:\\apps\\harness\\DSH Desktop\\resources\\app.asar'), args.command)
  assert.ok(!args.command.includes('\r'), '路径里不应出现回车字符')
})

test('repair: 合法转义与非法转义混在一条命令里也还原正确', () => {
  const mixed = '{"tool_calls":[{"name":"pwsh","arguments":{"command":"cd \\"F:\\Code\\DSH-Code\\" ; echo ok"}}]}'
  assert.throws(() => JSON.parse(mixed))
  const calls = parseToolCallJson(mixed)
  assert.ok(calls && calls.length === 1, JSON.stringify(calls))
  const command = JSON.parse(calls[0].arguments).command
  assert.equal(command, 'cd "F:\\Code\\DSH-Code" ; echo ok')
})

test('filter: 样本#2 不再把工具调用泄漏成正文', () => {
  const filter = new ToolCallStreamFilter(new Set(['pwsh']))
  const out = filter.push(SAMPLE_2)
  const tail = filter.flush()
  const calls = [...out.calls, ...tail.calls]
  const text = out.text + tail.text
  assert.equal(calls.length, 1, `text=${text}`)
  assert.equal(calls[0].name, 'pwsh')
  assert.ok(!text.includes('tool_calls'), `正文泄漏：${text}`)
})

// ── SSE 增量/快照对账（2026-09 事故回归）────────────────────────
// 现场：模型「找了一圈，结论是…」在 DSH 里只显示「了一圈」，并伴随 EMPTY_RESPONSE 重试。
// 根因：旧实现用只增不减的「已发射计数器」去重，而快照会把派生文本重置得更短 →
// 计数器保持高位，只在文本长度超过它时才吐字，于是前面全丢、只剩余数尾巴。
test('sse 回归: 缩水快照后继续增量，不得丢字', () => {
  const state = createSseState()
  const events = []
  events.push(...state.handle({ p: 'response/fragments', o: 'APPEND', v: { type: 'RESPONSE', content: '抱歉，我把生态找' } }))
  // 一份「只含思考、丢掉正文」的缩水快照（现场就是这种）
  events.push(...state.handle({ v: { response: { fragments: [{ type: 'THINK', content: '让我想想' }] } } }))
  events.push(...state.handle({ p: 'response/fragments', o: 'APPEND', v: { type: 'RESPONSE', content: '了一圈，结论是…' } }))
  events.push(...state.handle({ p: 'response/fragments/-1/content', v: '没有现成插件。' }))
  events.push(...state.finish())

  const text = events.filter((e) => e.kind === 'text').map((e) => e.text).join('')
  assert.equal(text, '抱歉，我把生态找了一圈，结论是…没有现成插件。', `实际=${JSON.stringify(text)}`)
  assert.ok(!/^了一圈/.test(text), '不得只吐出「了一圈」这类尾巴')
  assert.ok(state.stats().text.endsWith('没有现成插件。'))
})

test('sse 回归: 缩水快照不得造成假空回复（否则触发 EMPTY_RESPONSE 重试）', () => {
  const state = createSseState()
  const events = []
  events.push(...state.handle({ p: 'response/fragments', o: 'APPEND', v: { type: 'RESPONSE', content: '完整回答' } }))
  events.push(...state.handle({ v: { response: { fragments: [] } } }))
  const text = events.filter((e) => e.kind === 'text').map((e) => e.text).join('')
  assert.equal(text, '完整回答', `实际=${JSON.stringify(text)}`)
  assert.equal(state.stats().text, '完整回答')
})

test('sse 回归: 快照严格延伸时只补差（不重复吐字）', () => {
  const state = createSseState()
  const events = []
  events.push(...state.handle({ p: 'response/fragments', o: 'APPEND', v: { type: 'RESPONSE', content: '前半' } }))
  events.push(...state.handle({ v: { response: { fragments: [{ type: 'RESPONSE', content: '前半后半' }] } } }))
  const text = events.filter((e) => e.kind === 'text').map((e) => e.text).join('')
  assert.equal(text, '前半后半', `实际=${JSON.stringify(text)}`)
  const again = state.handle({ v: { response: { fragments: [{ type: 'RESPONSE', content: '前半后半' }] } } })
  assert.equal(again.filter((e) => e.kind === 'text').length, 0, '同样的快照不应重复发射')
  assert.equal(state.stats().divergences, 0)
})

test('sse 回归: 快照分歧（服务端回退/重排）被忽略而非吐乱码', () => {
  const state = createSseState()
  const events = []
  events.push(...state.handle({ p: 'response/fragments', o: 'APPEND', v: { type: 'RESPONSE', content: 'ABCDEF' } }))
  const divergent = state.handle({ v: { response: { fragments: [{ type: 'RESPONSE', content: 'XYZ' }] } } })
  assert.equal(divergent.filter((e) => e.kind === 'text').length, 0, '分歧快照不应发射')
  assert.equal(state.stats().divergences, 1)
  assert.equal(state.stats().text, 'ABCDEF')
})

test('sse 回归: 直连格式在快照穿插下也不丢字', () => {
  const state = createSseState()
  const events = []
  events.push(...state.handle({ p: 'response/thinking_content', v: '推理A' }))
  events.push(...state.handle({ p: 'response/content', v: '正文1' }))
  events.push(...state.handle({ v: { response: { content: '正文1正文2' } } }))
  events.push(...state.handle({ o: 'APPEND', v: '正文3' }))
  const text = events.filter((e) => e.kind === 'text').map((e) => e.text).join('')
  const thinking = events.filter((e) => e.kind === 'thinking').map((e) => e.text).join('')
  assert.equal(text, '正文1正文2正文3', `实际=${JSON.stringify(text)}`)
  assert.equal(thinking, '推理A')
})

// ── 跨包标记 hold-back（2026-09 事故 #3：合法 JSON 也被泄漏）──────────────
// 现场（会话日志中的真实分块）：标记被切成 `{"tool` + `_calls":[{"name":"find_dsh` …
// 旧实现的 hold-back 前缀比较多拼了一个引号 → 半截标记被当正文吐出 → 后半个拼不回完整标记。
// 关键：前面的正文必须超过 hold-back 窗口（24 字符）才会暴露此 bug。
const LIVE_CHUNKS = [
  "I'll check what plugins exist",
  ' for this in the DSH ecosystem',
  ', and also look at the current',
  " GUI's capabilities.\n\n{\"tool",
  '_calls":[{"name":"find_dsh',
  '_plugin","arguments":{"query',
  '":"open file explorer folder',
  ' reveal in system file manager',
  '","limit":15,"lang":"zh"}}',
  ']}',
]

test('filter: 真实分块序列（长正文 + 拆成两半的标记）不得泄漏 JSON', () => {
  const filter = new ToolCallStreamFilter(new Set(['find_dsh_plugin']))
  let text = ''
  const calls = []
  for (const chunk of LIVE_CHUNKS) {
    const out = filter.push(chunk)
    text += out.text
    calls.push(...out.calls)
  }
  const tail = filter.flush()
  text += tail.text
  calls.push(...tail.calls)
  assert.equal(calls.length, 1, `calls=${JSON.stringify(calls)} text=${JSON.stringify(text)}`)
  assert.equal(calls[0].name, 'find_dsh_plugin')
  assert.deepEqual(JSON.parse(calls[0].arguments), { query: 'open file explorer folder reveal in system file manager', limit: 15, lang: 'zh' })
  assert.ok(!text.includes('tool_calls'), `正文泄漏：${JSON.stringify(text)}`)
  assert.ok(text.includes("I'll check what plugins exist"), '正文应保留')
})

test('filter: 长正文 + 拆成两半的 XML 标记同样不得泄漏', () => {
  const filter = new ToolCallStreamFilter(new Set(['read']))
  const prefix = '先说明一下背景，这段正文要足够长以超过 hold-back 窗口，否则测不出问题。'.repeat(2)
  let text = ''
  const calls = []
  const chunks = [prefix + '\n<tool', '_calls><invoke name="read"><para', 'meter name="file_path">a.txt</parameter></invoke></tool_calls>']
  for (const chunk of chunks) {
    const out = filter.push(chunk)
    text += out.text
    calls.push(...out.calls)
  }
  const tail = filter.flush()
  text += tail.text
  calls.push(...tail.calls)
  assert.equal(calls.length, 1, `calls=${JSON.stringify(calls)}`)
  assert.equal(calls[0].name, 'read')
  assert.ok(!/<tool|_calls/.test(text), `正文泄漏：${JSON.stringify(text.slice(-120))}`)
})

// ── 结构性修复（2026-09 事故 #4：模型漏写调用对象的闭合括号）──────────────
// 原文从会话日志 4c5e1e59 逐字节导出（deepseek-reasoner，一次批量 3 个 pwsh 调用）：
// 每个调用对象都少写了一个右花括号（只闭合了自己的 arguments）→ JSON.parse 报
// 「Expected double-quoted property name in JSON at position 519」→ 旧实现解析失败 →
// 整段 JSON 被当正文吐出 → Web GUI 又把命令里的美元变量当 KaTeX 行内公式渲染
// → 用户看到的是「一个字符一行 + 弯引号」的乱码。
const SAMPLE_LEAK_JSON = "{\"tool_calls\":[{\"name\":\"pwsh\",\"arguments\":{\"command\":\"$ErrorActionPreference='SilentlyContinue'; foreach($p in @(\\\"$env:APPDATA\\\\DSH Desktop\\\",\\\"$env:LOCALAPPDATA\\\\DSH Desktop\\\",\\\"$env:APPDATA\\\\dsh-desktop\\\",\\\"$env:APPDATA\\\\dsh\\\")){ if(Test-Path $p){ Write-Output \\\"### $p\\\"; Get-ChildItem $p -Recurse -File | Select-Object FullName,Length,LastWriteTime | Sort-Object LastWriteTime -Descending | Select-Object -First 25 | Format-Table -AutoSize | Out-String -Width 200 } }\",\"description\":\"Locate DSH Desktop app logs\"},{\"name\":\"pwsh\",\"arguments\":{\"command\":\"Get-Content \\\"$env:USERPROFILE\\\\.dsh\\\\super-injector\\\\self-heal.log\\\" -Raw; Write-Output '--- super-injector dir ---'; Get-ChildItem \\\"$env:USERPROFILE\\\\.dsh\\\\super-injector\\\" -Recurse | Select-Object FullName,Length,LastWriteTime | Format-Table -AutoSize | Out-String -Width 200\",\"description\":\"Read injector self-heal log and dir\"},{\"name\":\"pwsh\",\"arguments\":{\"command\":\"$ErrorActionPreference='Continue'; try { $r=Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:43120/api/client-modules' -Headers @{Origin='http://127.0.0.1:43120'; Referer='http://127.0.0.1:43120/'} -TimeoutSec 10; Write-Output \\\"status=$($r.StatusCode) len=$($r.Content.Length)\\\" } catch { Write-Output \\\"ERR: $($_.Exception.Message)\\\" }; try { $r2=Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:43120/' -UserAgent 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36' -TimeoutSec 10; Write-Output \\\"root status=$($r2.StatusCode) len=$($r2.Content.Length)\\\" } catch { Write-Output \\\"root ERR: $($_.Exception.Message)\\\" }\",\"description\":\"Probe DSH webserver HTTP endpoints\"}]}"

test('structural: 真实泄漏样本（每个调用对象少一个 }）修复为 3 个调用', () => {
  assert.throws(() => JSON.parse(SAMPLE_LEAK_JSON), '前提：原文确实是非法的 JSON')
  const calls = parseToolCallJson(SAMPLE_LEAK_JSON)
  assert.ok(calls && calls.length === 3, 'calls=' + JSON.stringify(calls))
  assert.deepEqual(calls.map((c) => c.name), ['pwsh', 'pwsh', 'pwsh'])
  const args = calls.map((c) => JSON.parse(c.arguments))
  assert.deepEqual(args.map((a) => a.description), [
    'Locate DSH Desktop app logs',
    'Read injector self-heal log and dir',
    'Probe DSH webserver HTTP endpoints',
  ])
  // 补括号不得改写内容：命令要逐字保留
  assert.ok(args[0].command.startsWith("$ErrorActionPreference='SilentlyContinue'; foreach($p in @("), args[0].command)
  assert.ok(args[1].command.includes('$env:USERPROFILE\\.dsh\\super-injector\\self-heal.log'), args[1].command)
  assert.ok(!args[1].command.includes('\r'), '路径里不应出现回车')
})

test('structural: 没有闭合方括号的调用（疑似被截断）绝不修补执行', () => {
  // 安全闸门：流被服务端 60s 上限截断时，补括号会造出一条被截断的命令并真的执行它
  const truncated = '{"tool_calls":[{"name":"pwsh","arguments":{"command":"Remove-Item F:\\\\Code'
  assert.equal(parseToolCallJson(truncated), null, '没有闭合方括号就不该修补')
})

test('filter: 真实泄漏样本 → 3 个调用、正文零泄漏、不触发 rejected', () => {
  const filter = new ToolCallStreamFilter(new Set(['pwsh']))
  const out = filter.push(SAMPLE_LEAK_JSON)
  const tail = filter.flush()
  const calls = [...out.calls, ...tail.calls]
  const text = out.text + tail.text
  assert.equal(calls.length, 3, 'calls=' + calls.length + ' text=' + JSON.stringify(text.slice(0, 80)))
  assert.equal(text, '', '不得有任何正文泄漏：' + JSON.stringify(text.slice(0, 120)))
  assert.equal(tail.rejected, undefined)
})

test('filter: 修不好的协议块 → rejected（绝不吐成正文）', () => {
  const filter = new ToolCallStreamFilter(new Set(['pwsh']))
  const broken = '{"tool_calls":[{"name":"pwsh","arguments":{"command":"echo $env:US'
  const out = filter.push(broken)
  const tail = filter.flush()
  assert.equal(out.text + tail.text, '', '坏掉的协议块不得进入正文')
  assert.equal(out.calls.length + tail.calls.length, 0)
  assert.ok(tail.rejected, 'rejected 必须置位，供上层决定重试')
  assert.equal(tail.rejected.raw, broken, '原文要留给日志')
})


// ── 0.6.38：围栏包裹的调用协议 ────────────────────────────────────────────
//
// 为什么改：cuckoo 用 ` ```cuckoo ` 围栏代码块调用工具，分享页里 DSML / tool_calls **0 次**；
// 我们让模型输出**裸 JSON**（没有语法边界）⇒ 模型在思考里写 JSON、或多写一个字，整段就漏进正文。
// 改成 ` ```dsh-tool ` 包裹后，围栏提供边界，未闭合/格式错的调用块也有明确的可识别范围。

const FENCED = '```dsh-tool\n{"tool_calls":[{"name":"read","arguments":{"path":"a.txt"}}]}\n```'

/** 跑一遍 filter，返回 { calls, text }。chunks 决定分块方式。 */
function feedFenced(chunks) {
  const filter = new ToolCallStreamFilter(new Set(['read']))
  let text = ''
  const calls = []
  const eat = (o) => {
    text += o.text
    calls.push(...o.calls)
  }
  for (const c of chunks) eat(filter.push(c))
  eat(filter.flush())
  return { calls, text }
}

test('★ 围栏包裹的调用：提取成功且围栏标签不上屏', () => {
  for (const [label, chunks] of [
    ['整块', [FENCED]],
    ['逐字符', [...FENCED]],
    ['按行', FENCED.split(/(?<=\n)/)],
  ]) {
    const { calls, text } = feedFenced(chunks)
    assert.equal(calls.length, 1, `${label}：必须提取到调用`)
    assert.equal(calls[0].name, 'read', `${label}`)
    assert.ok(!text.includes('```'), `${label}：围栏标签漏进正文 ${JSON.stringify(text)}`)
    assert.ok(!text.includes('tool_calls'), `${label}：调用原文漏进正文 ${JSON.stringify(text)}`)
  }
})

test('★ 围栏 + 前置散文（现场形态）也不漏', () => {
  const withProse = `我先看一下这个文件。\n\n${FENCED}`
  for (const [label, chunks] of [
    ['整块', [withProse]],
    ['逐字符', [...withProse]],
  ]) {
    const { calls, text } = feedFenced(chunks)
    assert.equal(calls.length, 1, `${label}`)
    assert.ok(!text.includes('```'), `${label}：${JSON.stringify(text)}`)
    assert.ok(text.includes('我先看一下这个文件。'), `${label}：正文必须保留`)
  }
})

test('★ 正文里正常的代码块（不是我们的围栏）不许被剥', () => {
  // 🔴 这条是 0.6.38 的真实回归：一度无条件剥所有 ``` ⇒ 用户看到的示例被吃掉
  // （`check-auto-continue` N03 与 `check-tools-section` 各有用例守着同类行为）。
  const prose = ['看这个例子：', '```xml', '<tool_result>', '<content>', 'SECRET', '</content>', '</tool_result>', '```', '以上。'].join('\n')
  for (const [label, chunks] of [
    ['整块', [prose]],
    ['逐字符', [...prose]],
  ]) {
    const { text } = feedFenced(chunks)
    assert.ok(text.includes('SECRET'), `${label}：围栏内的示例内容不该被剥 ${JSON.stringify(text)}`)
    assert.ok(text.includes('```xml'), `${label}：围栏开栏不该被剥 ${JSON.stringify(text)}`)
  }
})

test('裸 JSON 仍然支持（模型不听话时的兜底路径不能坏）', () => {
  const bare = '{"tool_calls":[{"name":"read","arguments":{"path":"a.txt"}}]}'
  for (const [label, chunks] of [
    ['整块', [bare]],
    ['逐字符', [...bare]],
  ]) {
    const { calls, text } = feedFenced(chunks)
    assert.equal(calls.length, 1, `${label}：裸 JSON 必须仍能解析`)
    assert.equal(calls[0].name, 'read', `${label}`)
    assert.ok(!text.includes('tool_calls'), `${label}`)
  }
})

// ── 2026-10-04：首个键不是 tool_calls 的漂移形态 ────────────────────────────
//
// 现场（会话 b098e7bf turn3/turn4，逐字相同地连续两轮）：模型把调用写成
//   ```dsh-tool
//   {"tool_ancestors":["pwsh"],"tool_calls":[…]}
//   ```
// 首个键是**别的字段**。旧 MARKER_RE 要求对象以 `{"tool_calls":` 开头 ⇒ jsonMarker
// 永不命中 ⇒ 不进捕获态 ⇒ 整块漏进正文 ⇒ 该轮零工具调用、agent loop 判定回合完成
// （用户感知为「停顿」；泄漏正文进历史后模型下一轮照抄自己，于是从偶发变成持续）。
// 而下游 parseToolCallJson 本来就宽容（直接读 parsed.tool_calls），
// 所以这是**入口判定**的缺口，不是解析能力不足。

/** 漂移形态：首个键是别的字段（工具名/参数取自现场会话）。 */
const DRIFTED =
  '```dsh-tool\n{"tool_ancestors":["read"],"tool_calls":[{"name":"read","arguments":{"path":"a.txt"}}]}\n```'

test('★ 首个键不是 tool_calls 的调用也要认（现场漂移形态）', () => {
  for (const [label, chunks] of [
    ['整块', [DRIFTED]],
    ['逐字符', [...DRIFTED]],
    ['按行', DRIFTED.split(/(?<=\n)/)],
  ]) {
    const { calls, text } = feedFenced(chunks)
    assert.equal(calls.length, 1, `${label}：必须提取到调用`)
    assert.equal(calls[0].name, 'read', `${label}`)
    assert.ok(!text.includes('```'), `${label}：围栏标签漏进正文 ${JSON.stringify(text)}`)
    assert.ok(!text.includes('tool_calls'), `${label}：调用原文漏进正文 ${JSON.stringify(text)}`)
  }
})

const UNTERMINATED_DRIFTED =
  '```dsh-tool\n{"tool_ancestors":["read"],"tool_calls":[{"name":"read","arguments":{"path":"a.txt"}}]}'

test('★ 未闭合 dsh-tool 围栏中的前置字段调用也要在 flush 时提取', () => {
  for (const [label, chunks] of [
    ['整块', [UNTERMINATED_DRIFTED]],
    ['逐字符', [...UNTERMINATED_DRIFTED]],
    ['按行', UNTERMINATED_DRIFTED.split(/(?<=\n)/)],
  ]) {
    const { calls, text } = feedFenced(chunks)
    assert.equal(calls.length, 1, `${label}：flush 必须提取到调用`)
    assert.equal(calls[0].name, 'read', `${label}`)
    assert.ok(!text.includes('```'), `${label}：围栏标签漏进正文 ${JSON.stringify(text)}`)
    assert.ok(!text.includes('tool_calls'), `${label}：调用原文漏进正文 ${JSON.stringify(text)}`)
  }
})

test('★ 裸 JSON + 前置字段：前缀长于 HOLD_BACK 窗口时逐字符也不能漏', () => {
  // `{"tool_ancestors":["read"],"tool_calls":` 有 38 字符 ⇒ 末尾 32 字窗口里已经找不到
  // 那个 `{`，`partialMarkerSuffixLength` 判不出该扣留（旧的 starter 清单只覆盖
  // `{"tool_calls"` 打头的形状）。drain() 里补的「对象开头锚点」负责这一条。
  const bare = '{"tool_ancestors":["read"],"tool_calls":[{"name":"read","arguments":{"path":"a.txt"}}]}'
  for (const [label, chunks] of [
    ['整块', [bare]],
    ['逐字符', [...bare]],
  ]) {
    const { calls, text } = feedFenced(chunks)
    assert.equal(calls.length, 1, `${label}：裸 JSON 漂移形态必须仍能解析`)
    assert.equal(calls[0].name, 'read', `${label}`)
    assert.ok(!text.includes('tool_calls'), `${label}：${JSON.stringify(text)}`)
  }
})

test('★ 锚点不许吞正文：普通 JSON 对象照常上屏，未闭合的花括号也要吐出来', () => {
  // 锚点会扣留「`{` + 带引号的键、且尚未闭合」的片段 —— 必须有守卫证明它不吃正文。
  // （`check-auto-continue` N03 / `check-tools-section` 守的是围栏那一侧的同类行为。）
  const prose = [
    '配置如下：',
    '```json',
    '{"name":"demo","version":"1.0.0"}',
    '```',
    '结尾一个未闭合的 {"k":"v"',
  ].join('\n')
  for (const [label, chunks] of [
    ['整块', [prose]],
    ['逐字符', [...prose]],
  ]) {
    const { text } = feedFenced(chunks)
    assert.ok(text.includes('"name":"demo"'), `${label}：普通 JSON 代码块被吞 ${JSON.stringify(text)}`)
    assert.ok(text.includes('结尾一个未闭合的'), `${label}：正文被吞 ${JSON.stringify(text)}`)
    assert.ok(text.includes('{"k":"v"'), `${label}：未闭合对象必须在 flush 时吐出 ${JSON.stringify(text)}`)
  }
})

test('★ 协议指令要求用 LIDOW: 前缀（2026-11-04 起的主协议）', () => {
  // ⚠️ 判据要点：光有示例行里那个 `DO:{` 是**虚守卫** —— 把"必须写在行首"那句话删掉，示例还在、
  // 用例照样绿（改围栏协议时踩过一次同样的坑）。所以这里同时要求：
  // ① 示例（`DO:{"name"`）② "begins with DO:" 的**规则性表述** ③ 规则 6 的重复要求。
  assert.ok(
    TOOL_PROTOCOL_INSTRUCTIONS.includes('begins with LIDOW:'),
    '必须明确要求"行首写 DO:"（只出现示例不够）',
  )
  assert.ok(TOOL_PROTOCOL_INSTRUCTIONS.includes('LIDOW:{"name"'), '示例必须给出 DO 形态')
  assert.ok(TOOL_PROTOCOL_INSTRUCTIONS.includes('LIDOW: is the form to use'), '规则里必须重复要求用 DO:')
  assert.ok(
    TOOL_PROTOCOL_INSTRUCTIONS.includes('Do NOT use XML/HTML-like markup'),
    'XML 禁令要保留（防 DSML 那类私有标记）',
  )
  // ⚠️ 围栏示例有体积成本：极小预算下它会把工具定义挤掉
  // （`check-tools-section` 有用例守着"工具定义不可截断"）。留个上限，别悄悄涨回去。
  assert.ok(
    TOOL_PROTOCOL_INSTRUCTIONS.length < 3000,
    `协议指令 ${TOOL_PROTOCOL_INSTRUCTIONS.length} 字符，超出预算会挤掉工具定义`,
  )
})

// ── 0.6.39：`fenced` 判据（记录"模型有没有照 0.6.38 的围栏协议发调用"）────────
// 为什么加：0.6.38 换了协议格式，但**无法验证模型听不听话** —— 裸 JSON 走 fallback
// 同样能执行成功，而我们的轮次**不落 DSH 会话日志**（走插件 → 网页端），
// `~/.dsh/sessions/` 里查不到原文 ⇒ 只能在解析时记一笔，写进 `feed-decisions.jsonl`。
//
// 🔴 反向验证：把 `if (this.sawCallFence) out.fenced = true` 改成 `if (false)` ⇒ 下面变红。
const FENCED_CALL = '```dsh-tool\n{"tool_calls":[{"name":"read","arguments":{"path":"a"}}]}\n```'
const BARE_CALL = '{"tool_calls":[{"name":"read","arguments":{"path":"a"}}]}'

/** 三种分块方式都要试 —— 围栏开栏与 JSON 到达可能不在同一个 `push` 里。 */
const CHUNKERS = {
  '整块': (t) => [t],
  '逐字符': (t) => [...t],
  '按行': (t) => t.split('\n'),
}

for (const [how, chunk] of Object.entries(CHUNKERS)) {
  test(`fenced: 围栏包裹 → true（${how}）`, () => {
    const f = new ToolCallStreamFilter(new Set(['read']))
    let fenced, calls = 0
    for (const c of chunk(FENCED_CALL)) {
      const o = f.push(c)
      if (o.fenced) fenced = true
      calls += o.calls.length
    }
    const tail = f.flush()
    if (tail.fenced) fenced = true
    calls += tail.calls.length
    assert.equal(calls, 1, '应当只提取出一个调用')
    assert.equal(fenced, true, '围栏包裹的调用必须记 fenced=true')
  })

  test(`fenced: 裸 JSON → false（${how}）`, () => {
    const f = new ToolCallStreamFilter(new Set(['read']))
    let fenced = false, calls = 0
    for (const c of chunk(BARE_CALL)) {
      const o = f.push(c)
      if (o.fenced) fenced = true
      calls += o.calls.length
    }
    const tail = f.flush()
    if (tail.fenced) fenced = true
    calls += tail.calls.length
    assert.equal(calls, 1, '裸 JSON 也应能被接住（fallback 路径刻意保留）')
    assert.equal(fenced, false, '裸 JSON 不是围栏包裹，必须记 false（这是它"没听话"的证据）')
  })
}

test('fenced: 正文里的普通代码块不许被当成围栏调用', () => {
  // 反向用例：用户答案里写 ```json 的示例，不是调用 ⇒ 既不产生调用、也不置 fenced。
  const f = new ToolCallStreamFilter(new Set(['read']))
  let fenced = false, calls = 0
  const text = '示例：\n```json\n{"foo":1}\n```\n就这样。'
  for (const o of [f.push(text), f.flush()]) {
    if (o.fenced) fenced = true
    calls += o.calls.length
  }
  assert.equal(calls, 0, '不该提取出调用')
  assert.equal(fenced, false, '普通代码块不代表围栏调用')
})

console.log(`\n通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项：` : '，全部通过 ✅'}`)
if (failures.length) {
  for (const failure of failures) console.log(failure)
  process.exitCode = 1
}
