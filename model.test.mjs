import test from 'node:test'
import assert from 'node:assert/strict'
import { generate, systemFor, parseReply, single, user } from './model.mjs'
import { search } from './search.mjs'
import { due, compact, organize } from './organize.mjs'

test('主动回忆指导不依赖置顶，仅面向主会话', async () => {
  const { memoryGuidance, searchDescription } = await import('./index.mjs')
  const render = origin => memoryGuidance.text({ session: { header: { origin } } })
  assert.equal(memoryGuidance.name, 'memory:guidance')
  assert.equal(memoryGuidance.interpolate, false)
  for (const origin of ['subagent', 'side']) assert.equal(render(origin), '')
  for (const origin of ['user', undefined]) {
    const text = render(origin)
    assert.match(text, /新会话.*换话题.*工具返回/)
    assert.match(text, /先调用 memory_search.*sync=true/)
    assert.match(text, /无需重复查/)
    assert.match(text, /记忆不构成授权/)
  }
  assert.match(searchDescription, /主动用.*sync=true.*排除来源含本会话/)
})

function timedStream(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const owner = new AbortController()
  let signal, send
  const llm = { stream(opts) {
    signal = opts.signal
    return {
      [Symbol.asyncIterator]() { return this },
      next() {
        return new Promise((resolve, reject) => {
          const fail = () => reject(Error('Request was aborted'))
          signal.addEventListener('abort', fail, { once: true })
          send = value => {
            signal.removeEventListener('abort', fail)
            resolve({ value, done: false })
          }
        })
      },
    }
  } }
  const result = generate(llm, { provider: 'p', model: 'm' }, '', [], owner.signal)
  return { signal, owner, result, tick: ms => t.mock.timers.tick(ms), emit: async chunk => { send(chunk); await Promise.resolve() } }
}
test('silent stream and empty deltas hit idle timeout at ten minutes', async t => {
  const s = timedStream(t)
  s.tick(599999)
  await s.emit({ type: 'reasoning-delta', text: ' ' })
  assert.equal(s.signal.aborted, false)
  s.tick(1)
  await assert.rejects(s.result, /10 分钟/)
})
test('整理预测搜索词；超长快查结果留给语义路径完整发送',async()=>{
  assert.match(systemFor('organize',{}),/未来哪些真实提问/)
  assert.match(systemFor('organize',{}),/准确、精炼.*独立检索或更新.*再精简原条/)
  const big={...row('A'),content:'长'.repeat(6500)}
  const p=probe({keyword:()=>[big],semantic:()=>[big]})
  const q=await p.run();assert.doesNotMatch(q,/长长长/);await flush()
  assert.match(p.deliveries[0],/长长长/);assert.equal(p.counts.length,1)
})
test('long thinking, text and tool output renew idle time, completion clears timers', async t => {
  const s = timedStream(t)
  for (const chunk of [{ type: 'reasoning-delta', text: 'a' }, { type: 'reasoning-delta', text: 'b' },
    { type: 'text-delta', text: 'x' }, { type: 'tool-call-delta', argumentsDelta: '{}' }]) {
    s.tick(360000)
    await s.emit(chunk)
  }
  s.tick(300000)
  await s.emit({ type: 'finish', reason: 'stop' })
  assert.deepEqual(await s.result, [])
  s.tick(1800000)
  assert.equal(s.signal.aborted, false)
})
test('continuous reasoning cannot extend total time past thirty minutes', async t => {
  const s = timedStream(t)
  for (let i = 0; i < 5; i++) {
    s.tick(300000)
    await s.emit({ type: 'reasoning-delta', text: 'a' })
  }
  s.tick(299999)
  assert.equal(s.signal.aborted, false)
  s.tick(1)
  await assert.rejects(s.result, /30 分钟/)
})
test('owner cancellation is immediate', async t => {
  const s = timedStream(t)
  s.owner.abort(Error('cancelled'))
  await assert.rejects(s.result, /cancelled/)
})
test('T03 T12 JSON wrappers, ambiguities and privilege escalation', () => {
  assert.deepEqual(parseReply('ok ```json\n{"ids":["a","a",1]}\n```', 'recall'), ['a'])
  assert.deepEqual(parseReply('{"memories":[]}', 'extract'), [])
  for (const v of [
    'oops',
    '{}{}',
    '{"memories":[{"title":"a","tags":[],"content":"c","status":"pinned"}]}',
  ])
    assert.throws(() => parseReply(v, 'extract'))
})
const header = (text) => JSON.parse(text.split('\n')[0])
const row = (id,revision=1) => ({id,revision,status:'active'})
function probe(opts={}) {
  const counts=[], deliveries=[]
  const run = () => search({query:'query',signal:new AbortController().signal,sent:new Set(),log:()=>{},
    count: rows=>counts.push(...rows),deliver:r=>deliveries.push(r),keyword:async()=>[],...opts})
  return {run,counts,deliveries}
}
const flush = async () => {await new Promise(setImmediate);await new Promise(setImmediate)}
test('语义先完成，仍等待快查去重，计数一次',async()=>{
  const gate=Promise.withResolvers();let started=false
  const p=probe({keyword:()=>gate.promise,semantic:async()=>{started=true;return [row('b'),row('d')]}})
  const pending=p.run();await flush();assert.ok(started);assert.equal(p.deliveries.length,0)
  gate.resolve(['a','b','c','x'].map(id=>row(id)));const quick=await pending;await flush()
  assert.match(quick,/可能误匹配/);assert.doesNotMatch(quick,/"x"/)
  assert.equal(header(quick).queryId,header(p.deliveries[0]).queryId);assert.doesNotMatch(p.deliveries[0],/"b"/)
  assert.deepEqual(p.counts.map(r=>r.id),['a','b','c','d'])
})
test('快查零命中和语义后补，自动无新增静默，主动无新增完成',async()=>{
  for(const auto of [false,true]) for(const hit of [false,true]) {
    const gate=Promise.withResolvers(),p=probe({auto,semantic:()=>gate.promise})
    const q=await p.run();if(auto)assert.equal(q,null);else assert.match(q,/本地检索未命中/)
    gate.resolve(hit?[row('A')]:[]);await flush();assert.equal(p.deliveries.length,Number(hit||!auto))
    if(!auto)assert.equal(header(p.deliveries[0]).queryId,header(q).queryId)
  }
})
test('同步只走语义，超过六秒仍直接返回一次',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});let keywords=0
  const p=probe({sync:true,keyword:()=>keywords++,semantic:()=>new Promise(resolve=>setTimeout(()=>resolve([row('A')]),8000))})
  const q=p.run();await Promise.resolve();t.mock.timers.tick(7000);assert.equal(await Promise.race([q,'waiting']),'waiting');t.mock.timers.tick(1000)
  assert.match(await q,/完整结果/);assert.equal(keywords,0);assert.equal(p.deliveries.length,0)
})
test('未配置、失败、同会话版本变化和并发查询',async()=>{
  assert.match(await probe().run(),/未配置/);assert.match(await probe({sync:true}).run(),/不可用/)
  const fail=()=>{throw Error('timeout')};assert.match(await probe({sync:true,semantic:fail}).run(),/查询失败/)
  const p=probe({keyword:async()=>[row('x')],semantic:fail});const a=await p.run();const b=await p.run();await flush()
  assert.notEqual(header(a).queryId,header(b).queryId);assert.equal(p.deliveries.length,2);assert.match(p.deliveries[0],/查询失败/)
  const auto=probe({auto:true,sent:new Set(['x:1']),keyword:async()=>[row('x')],semantic:async()=>[row('x',2)]});assert.equal(await auto.run(),null);await flush();assert.equal(auto.counts[0].revision,2)
})
test('T15 T16 T17 no catch-up or duplicate minute', () => {
  const now = new Date(2026, 1, 1, 12, 0),
    times = ['12:00']
  const first = due(times, 'previous', now)
  assert.ok(first.run)
  assert.ok(!due(times, first.stamp, now).run)
  assert.ok(!due(times, null, now).run)
  assert.ok(!due([], first.stamp, new Date(+now + 60000)).run)
})
test('T07 summary replaces only full exchanges', async () => {
  const tail = [{ role: 'assistant' }, { role: 'tool' }]
  const out = await compact([[user('long'.repeat(400))], tail], 800, async (old) => {
    assert.equal(old.length, 1)
    return 'done'
  })
  assert.equal(out.at(-1), tail)
  assert.match(out[0][0].content[0].text, /done/)
})
test('single ignores reasoning; no model retries', async () => {
  let calls = 0
  const llm = {
    async *stream(opts) {
      assert.equal(Object.hasOwn(opts, 'maxTokens'), false)
      calls++
      yield { type: 'reasoning-delta', text: 'idea' }
      yield { type: 'text-delta', text: ' ' }
      yield { type: 'text-delta', text: '{' }
      yield { type: 'block-end', block: { type: 'text', text: '{"ids":[]}' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  assert.deepEqual(
    await single(llm, { model: 't', provider: 'p' }, 'recall', [], {}),
    [],
  )
  assert.equal(calls, 1)
})
import { dialogue } from './index.mjs'
test('T13 keeps the original dialogue across summaries and ignores injected content', () => {
  const content = (text) => [{ type: 'text', text }]
  const event = (kind, text) => ({
    type: 'user/message',
    data: { source: { kind }, content: content(text) },
  })
  const assistant = (text) => ({
    type: 'assistant/message',
    data: { turn: 1, message: { content: content(text) } },
  })
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    event('user', '我想选方案'),
    assistant('第一种甲，第二种乙'),
    { type: 'compaction/summary' },
    event('hippocampus', '资料'),
    { type: 'turn/start', data: { turn: 2 } },
    event('user', '就用第二个'),
    event('user', '改成甲'),
  ]
  assert.deepEqual(
    dialogue(events.slice(0, 7)).map((r) => r.text),
    ['我想选方案', '第一种甲，第二种乙', '就用第二个'],
  )
  assert.equal(dialogue(events).at(-1).text, '改成甲')
})
test('T11 groups by session, excludes unrelated archives and disables tools', async () => {
  let invocation
  const llm = {
    async *stream(opts) {
      invocation = opts
      assert.equal(Object.hasOwn(opts, 'maxTokens'), false)
      yield { type: 'block-end', block: { type: 'text', text: '{"memories":[]}' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  await single(
    llm,
    { provider: 'p', model: 'a', effort: 'xhigh', prompt: '关注偏好' },
    'extract',
    [
      { id: '1', status: 'active', sources: ['other'] },
      { id: '2', status: 'archived', sources: ['other'], content: '不应发送' },
      { id: '3', status: 'active', sources: ['other','local'], content: '合并结果', relations: ['1','2','4'] },
      { id: '4', status: 'archived', sources: ['local'], title: '旧话', content: '曾经记录' },
      { id: '5', status: 'pinned', sources: ['local'] },
    ],
    { sessionId: 'local', dialogue: [{ turn: 1, role: 'user', text: '旧话' }, { turn: 2, role: 'user', text: '新问题' }] },
  )
  const data = JSON.parse(invocation.messages[0].content[0].text)
  assert.deepEqual(data.sessionMemories.map(r => r.id), ['3','5'])
  assert.deepEqual(data.sessionMemories[0].relations, ['1'])
  assert.deepEqual(data.sessionArchived, [{ title: '旧话', content: '曾经记录' }])
  assert.doesNotMatch(JSON.stringify(data), /不应发送|sessionId|"saved"/)
  assert.equal(JSON.stringify(data).split('合并结果').length, 2)
  assert.equal(data.currentTurn, 2)
  assert.equal(data.dialogue.length, 2)
  assert.match(invocation.system, /零写入.*成功/)
  assert.match(invocation.system, /达标的每一项都必须记/)
  assert.match(invocation.system, /明确结论时直接执行.*仅遇到未覆盖.*冲突/)
  assert.match(invocation.system, /重查的成本.*误导/)
  assert.doesNotMatch(invocation.system, /默认跳过|默认不记/)
  for (const criterion of ['证据明确', '本轮新增', '跨会话价值', '存放位置合适']) {
    assert.ok(invocation.system.includes(criterion))
  }
  assert.deepEqual(
    data.memories.map((r) => r.id),
    ['1'],
  )
  assert.equal(invocation.tools, undefined)
  assert.match(invocation.system, /关注偏好/)
  assert.equal(invocation.reasoningEffort, 'xhigh')
})
test('organizing and summarizing preserve effort without a plugin output cap', async () => {
  const requests = []
  const llm = {
    async resolveModelInfo() { return { context: { contextWindow: 32000 } } },
    async *stream(opts) {
      requests.push(opts)
      if (requests.length === 1) yield { type: 'block-end', block: { type: 'reasoning', text: 'secret-thought' } }
      const block = requests.length === 1
        ? { type: 'tool-call', name: 'inspect_memory', id: 'read', arguments: '{}' }
        : { type: 'text', text: opts.tools ? '完成' : '已读第一页' }
      yield { type: 'block-end', block }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const store = {
    acquire: () => true, release() {},
    listWithStats: () => [{ status: 'active', content: 'x'.repeat(18000), createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(), lastRecalledAt: null, recallCount: 0 }],
  }
  const route = { provider: 'p', model: 'm', effort: 'xhigh' }
  await organize(llm, store, route, new AbortController().signal, () => {})
  assert.deepEqual(requests.map(r => Boolean(r.tools)), [true, false, true])
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /secret-thought/)
  for (const request of requests) {
    assert.equal(Object.hasOwn(request, 'maxTokens'), false)
    assert.equal(request.reasoningEffort, 'xhigh')
  }
})
test('organizer only runs allowlisted operations under the same lease', async () => {
  let calls = 0,
    released = false
  const llm = {
    resolveModelInfo: async () => ({}),
    async *stream({ messages }) {
      if (calls++ === 0)
        yield {
          type: 'block-end',
          block: { type: 'tool-call', name: 'shell', id: 't', arguments: '{}' },
        }
      else {
        assert.equal(messages.at(-1).isError, true)
        yield { type: 'block-end', block: { type: 'text', text: '完成' } }
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const store = { acquire: () => true, listWithStats: () => [], release: (_, ok) => (released = ok) }
  assert.equal(
    await organize(llm, store, { provider: 'p', model: 'm' }, new AbortController().signal, () => {}),
    '完成',
  )
  assert.ok(released)
})
