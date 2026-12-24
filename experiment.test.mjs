import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from './store.mjs'
import { sessionWorkspace } from './index.mjs'
import { experiment, searchService, search } from './search.mjs'

const user = { actor: 'user' }
const create = title => ({ action: 'create', title, content: title })
const ref = ({ id, revision }) => ({ id, revision })
function setup(t) {
  const path = join(mkdtempSync(join(tmpdir(), 'hippo-lab-')), 'lab.db')
  const db = new Store(path)
  t.after(() => db.close())
  return { path, db }
}

test('来源工作区由会话提供，跨项目合并、回退和手工编辑保留版本', t => {
  const { db } = setup(t)
  const session = { header: { cwd: 'D:/A' } }
  assert.equal(sessionWorkspace({ header: {} }), undefined)
  const a = db.apply({ ...create('甲'), workspaces: ['fake'] }, { actor: 'main', sessionId: 'a', workspace: sessionWorkspace(session) })
  const b = db.apply(create('乙'), { actor: 'extract', sessionId: 'b', workspace: 'D:/B' })
  const merged = db.apply({ action: 'merge', ...ref(a), others: [ref(b)] }, user)
  assert.deepEqual(merged.workspaces, ['D:/A', 'D:/B'])
  const original = db.apply({ action: 'revert', ...ref(merged), targetRevision: 1 }, user)
  assert.deepEqual(original.workspaces, ['D:/A'])
  const edited = db.apply({ action: 'edit', ...ref(original), workspaces: ['D:/C', 'D:/C'] }, user)
  assert.deepEqual(edited.workspaces, ['D:/C'])
  assert.deepEqual(db.apply(create('手动'), user).workspaces, [])
})

test('实验允许跨项目命中、读取用量、跳过归档且不记次数', async t => {
  const { path, db } = setup(t)
  const a = db.apply(create('北辰发布'), { actor: 'main', sessionId: 'a', workspace: 'D:/A' })
  const b = db.apply(create('北辰旧规则'), user)
  db.apply({ action: 'archive', ...ref(b) }, user)
  const controller = new AbortController()
  const ready = Promise.withResolvers()
  const service = searchService(path, controller.signal, () => {}, ready.resolve)
  t.after(() => controller.abort())
  await ready.promise
  const data = { query: '北辰发布', workspace: 'D:/B', lane: 'local' }
  const llm = { async *stream({ messages, system }) {
    assert.match(system, /不是硬性过滤条件.*工作区不同或路径缺失也应召回/)
    const input = JSON.parse(messages[0].content[0].text)
    assert.equal(input.workspace, 'D:/B')
    assert.deepEqual(input.memories.map(r => r.workspaces), [['D:/A']])
    yield { type: 'block-end', block: { type: 'text', text: JSON.stringify({ ids: [a.id, b.id] }) } }
    yield { type: 'usage', usage: { inputTokens: 42, outputTokens: 6 } }
    yield { type: 'finish', reason: 'stop' }
  } }
  const run = route => experiment(service, llm, route, data, controller.signal)
  assert.equal((await run({})).rows[0].id, a.id)
  data.lane = 'semantic'
  assert.equal((await run({})).unavailable, true)
  const result = await run({ model: 'test', provider: 'mock' })
  assert.deepEqual(result.rows.map(r => r.id), [a.id])
  assert.equal(result.usage.inputTokens, 42)
  assert.ok(db.listWithStats().every(r => r.recallCount === 0))
})

test('取消本地召回后不计数', async () => {
  const controller = new AbortController()
  const result = await search({ signal: controller.signal, count: assert.fail,
    keyword: async () => { controller.abort(); return [] },
  })
  assert.equal(result, null)
})
