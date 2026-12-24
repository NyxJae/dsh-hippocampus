import test from 'node:test'
import assert from 'node:assert/strict'
import { organize } from './organize.mjs'
import { single } from './model.mjs'

const route = { provider: 'main', model: 'organizer' }
const recall = { provider: 'other', model: 'reader', effort: 'high', prompt: 'RECALL_ONLY' }
const review = 'review_memory_quality'
const check = 'inspect_memory'
const reminder = '此评价工具仅限在第一遍记忆库整理完成后调用一次。'
const text = value => ({ type: 'text', text: value })
const end = block => ({ type: 'block-end', block })
const finished = { type: 'finish', reason: 'stop' }

test('recall and extraction parse only visible content', async () => {
  let key = 'ids'
  const llm = { async *stream() {
    yield end({ type: 'reasoning', text: '{"ids":["hidden"]}' })
    yield end(text('<think>hidden {}</think>'))
    yield end(text(JSON.stringify({ [key]: [] })))
    yield finished
  } }
  for (const kind of ['recall', 'extract']) {
    key = kind === 'recall' ? 'ids' : 'memories'
    assert.deepEqual(await single(llm, route, kind, [], {}), [])
  }
})

test('one assistant turn can request three pages with distinct tool IDs', async () => {
  const now = new Date().toISOString()
  const rows = Array.from({ length: 61 }, (_, id) => ({
    id: String(id), status: 'active', createdAt: now, updatedAt: now, recallCount: 0, lastRecalledAt: null,
  }))
  const store = { acquire: () => true, release() {}, listWithStats: () => rows }
  let turns = 0
  const llm = { resolveModelInfo: async () => ({}), async *stream({ messages }) {
    if (++turns === 1) {
      for (const offset of [0, 30, 60]) yield end({ type: 'tool-call', name: check,
        id: 'page-' + offset, arguments: JSON.stringify({ offset }) })
    } else {
      const results = messages.filter(m => m.role === 'tool')
      assert.deepEqual(results.map(m => m.toolCallId), ['page-0', 'page-30', 'page-60'])
      const pages = results.map(m => JSON.parse(m.content[0].text))
      assert.deepEqual(pages.map(p => p.rows.length), [30, 30, 1])
      assert.deepEqual(pages.flatMap(p => p.rows.map(r => r.id)), rows.map(r => r.id))
      yield end(text('完成'))
    }
    yield finished
  } }
  await organize(llm, store, route, new AbortController().signal, () => {})
  assert.equal(turns, 2)
})

test('recall and extraction exclude archived links without changing storage', async () => {
  const rows = [{id:'a', status:'active', relations:['b','c']}, {id:'b', status:'archived'}, {id:'c', status:'pinned', relations:['a']}]
  for (const kind of ['recall', 'extract']) {
    const llm = { async *stream({messages}) {
      const data = JSON.parse(messages[0].content[0].text)
      assert.deepEqual(data.memories.map(m => m.relations), [['c'], ['a']])
      yield end(text(kind === 'recall' ? '{"ids":[]}' : '{"memories":[]}'))
      yield finished
    } }
    await single(llm, route, kind, rows, {})
  }
  assert.deepEqual(rows[0].relations, ['b','c'])
})

async function scenario(actions, fail = false) {
  const rows = ['active', 'pinned', 'archived'].map((status, i) => ({
    status, id: String(i), content: 'entry-' + i, revision: 1, recallCount: 0,
    relations: i === 0 ? ['1', '2'] : ['0'],
    lastRecalledAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }))
  const store = { acquire: () => true, release() {}, listWithStats: () => structuredClone(rows),
    apply() { rows[0].content = 'changed'; return rows[0] } }
  const requests = [], reviews = [], logs = []
  const llm = { resolveModelInfo: async () => ({}), async *stream(opts) {
    yield end({ type: 'reasoning', text: 'private-thought' })
    if (opts.model === 'reader') {
      reviews.push(opts)
      if (fail === true) throw Error('offline')
      yield end(text(typeof fail === 'string' ? fail : '<thinking>ignore</thinking>核实条件'))
    } else {
      const name = actions[requests.length]
      assert.deepEqual(opts.tools.map(t => t.name), [check, 'change_memory', review])
      const prefix = JSON.stringify([opts.system, opts.tools])
      if (requests.length) assert.equal(prefix, requests[0].prefix)
      requests.push({ ...opts, prefix })
      yield end(name ? { type: 'tool-call', name, arguments: '{}', id: String(requests.length) }
        : text('<think>ignore</think>报告'))
    }
    yield finished
  } }
  const report = await organize(llm, store, route, new AbortController().signal, s => logs.push(s), recall)
  assert.equal(report, '报告')
  return { requests, reviews, logs }
}

test('first pass, live review, one reminder, no further successful reviews', async () => {
  const { requests, reviews } = await scenario([review, check, 'change_memory', review, review])
  assert.equal(reviews.length, 1)
  assert.ok(!JSON.stringify(requests[0].messages).includes('entry-'))
  assert.match(requests[1].messages.at(-1).content[0].text, /未读/)
  const r = reviews[0]
  assert.equal(r.provider, 'other')
  assert.equal(r.reasoningEffort, 'high')
  assert.equal(r.tools, undefined)
  assert.ok(!('maxTokens' in r))
  assert.doesNotMatch(JSON.stringify(r), /private-thought|RECALL_ONLY|entry-2/)
  assert.deepEqual(JSON.parse(r.messages[0].content[0].text).memories.map(m => m.content), ['changed','entry-1'])
  assert.deepEqual(JSON.parse(r.messages[0].content[0].text).memories[0].relations, ['1'])
  assert.deepEqual(JSON.parse(requests[2].messages.at(-1).content[0].text).rows[0].relations, ['1'])
  assert.deepEqual(JSON.parse(requests[3].messages.at(-1).content[0].text).relations, ['1'])
  const advice = requests[4].messages.at(-1).content[0].text
  assert.ok(advice.includes('核实条件') && advice.includes(reminder))
  assert.doesNotMatch(advice, /ignore|private-thought/)
  assert.ok(requests[4].tools.some(t => t.name === review))
  assert.equal(requests[5].messages.at(-1).isError, true)
})

test('empty, thinking only and no advice have no suffix', async () => {
  for (const value of ['', '<think>hidden</think>', '无建议', '没有建议。']) {
    const { requests, reviews } = await scenario([check, review], value)
    assert.equal(reviews.length, 1)
    assert.equal(requests[2].messages.at(-1).content[0].text, '此工具暂时有问题')
  }
})
test('at most two provider attempts even when the reviewer fails', async () => {
  const { reviews, requests } = await scenario([check, review, review, review], true)
  assert.equal(reviews.length, 2)
  assert.equal(requests[2].messages.at(-1).content[0].text, '此工具暂时有问题')
  assert.equal(requests[4].messages.at(-1).isError, true)
})
