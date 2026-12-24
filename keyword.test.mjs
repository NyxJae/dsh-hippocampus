import assert from 'node:assert/strict'
import test from 'node:test'
import { keywordQuery } from './keyword.mjs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from './store.mjs'

const file = () => join(mkdtempSync(join(tmpdir(), 'hippocampus-keyword-')), 'test.db')

function fixture(t, path = file()) {
  const store = new Store(path)
  t.after(() => store.close())
  const apply = (action, props) => store.apply({ action, ...props }, { actor: 'user' })
  const create = (title, content, tags = []) => apply('create', { title, content, tags })
  return { store, path, apply, create }
}

test('同长度标签、标题、正文按权重排序，最多三条完整记忆', t => {
  const { store, create } = fixture(t)
  const body = create('alpha', 'unity', ['gamma'])
  const title = create('unity', 'beta', ['gamma'])
  const tag = create('alpha', 'delta', ['unity'])
  assert.deepEqual(store.keyword('Unity'), [tag, title, body])
  create('unity', 'zeta', ['gamma'])
  assert.equal(store.keyword('UNITY').length, 3)
})

test('技术词界排除跨词伪命中，保留真短语和未知名称', t => {
  const { store, create } = fixture(t)
  const topic = create('关键词召回', '分词和词库')
  const holiday = create('法定节假日', '假期安排')
  create('构建优化', '本地打包')
  const name = create('蓝鹭计划', '港口调度')
  assert.deepEqual(store.keyword('关键词召回是按照啥算法定取那三条的'), [topic])
  assert.deepEqual(store.keyword('可以优化分词'), [topic])
  assert.deepEqual(store.keyword('有什么可以优化的'), [])
  assert.deepEqual(store.keyword('法定节假日'), [holiday])
  assert.deepEqual(store.keyword('蓝鹭'), [name])
  assert.match(keywordQuery('缓存策略'), /缓存 存策 策略/)
})

test('短词、标识符、标点和查询预算', t => {
  const { store, create } = fixture(t)
  const row = create('缓存策略 C++', 'the UI 之前如何查询 Node.js', ['dsh-hippocampus', 'memory_save'])
  create('C#', 'js dsh memory search')
  for (const query of ['请帮我查一下缓存', 'UI', 'C++', 'node.js', 'memory_save', 'DSH-HIPPOCAMPUS'])
    assert.deepEqual(store.keyword(query), [row], query)
  for (const query of ['', '的', '请帮我查一下之前的记忆', 'the OR * " ()', 'x 1 9', 'x'.repeat(100000)])
    assert.deepEqual(store.keyword(query), [])
  assert.equal(keywordQuery(Array.from({ length: 500 }, (_, i) => `word${i}`).join(' ')).split(' OR ').length, 24)
})

test('缩写和驼峰组成词可检索，版本号保留分隔符', t => {
  const { create, store } = fixture(t)
  const row = create('getHTTPResponse', 'API 请求 v2.14.3', ['readFileSync'])
  create('response2', 'v2.14.4')
  for (const query of ['gethttpresponse', 'HTTP', 'response', 'file', 'API', '请求', '2.14.3', 'v2.14.3'])
    assert.deepEqual(store.keyword(query), [row], query)
})

test('相同字段的有序短语优先，长消息同时保留开头和结尾', t => {
  const { create, store } = fixture(t)
  const row = create('分支策略', 'build cache')
  create('策略分支', 'cache build')
  for (const query of ['分支策略', 'build cache']) assert.equal(store.keyword(query)[0].id, row.id)
  const text = 'heading ' + 'sample '.repeat(5000) + ' ending'
  assert.match(keywordQuery(text), /heading.*ending/)
})

test('只返回直接命中，归档隐藏关联、恢复重现，清除不留旧命中', t => {
  const { store, apply, create } = fixture(t)
  const peer = create('peer', 'linked')
  const row = apply('create', { title: 'topic', content: 'alpha', relations: [peer.id] })
  const linked = store.keyword('peer')[0]
  assert.deepEqual(store.keyword('topic'), [row])
  const pinned = apply('pin', linked)
  assert.deepEqual(store.keyword('peer'), [])
  assert.deepEqual(store.pinned(), [pinned])
  const archived = apply('archive', pinned)
  assert.deepEqual(store.pinned(), [])
  assert.deepEqual(store.keyword('topic')[0].relations, [])
  const restored = apply('restore', archived)
  assert.deepEqual(store.keyword('topic'), [row])
  assert.deepEqual(store.keyword('peer'), [restored])
  store.purgeArchived([apply('archive', restored)])
  assert.deepEqual(store.keyword('peer'), [])
  assert.deepEqual(store.keyword('topic')[0].relations, [])
})

test('编辑、合并、历史恢复和写失败保持索引与快照一致', t => {
  const { store, path, apply, create } = fixture(t)
  const first = create('origin', 'before')
  const edit = apply('edit', { ...first, title: 'updated' })
  assert.deepEqual(store.keyword('origin'), [])
  const other = create('other', 'extra')
  const merged = apply('merge', { id: edit.id, revision: edit.revision, others: [other] })
  assert.deepEqual(store.keyword('extra'), [merged])
  const reverted = apply('revert', { ...merged, targetRevision: 1 })
  assert.deepEqual(store.keyword('extra'), [])
  const db = new DatabaseSync(path)
  db.exec(`CREATE TRIGGER fail BEFORE INSERT ON revisions BEGIN SELECT RAISE(ABORT,'abort-test'); END`)
  db.close()
  assert.throws(() => apply('edit', { ...reverted, title: 'failed' }), /abort-test/)
  assert.deepEqual(store.keyword('failed'), [])
  assert.deepEqual(store.keyword('origin'), [reverted])
})

test('旧库回填一次，快捷连接在写锁下读已提交记忆且不等待统计写锁', t => {
  const path = file()
  assert.throws(() => new Store(path, { reader: true }))
  const original = new Store(path)
  const row = original.apply({ action: 'create', title: 'existing', content: '内容' }, { actor: 'user' })
  original.close()
  const db = new DatabaseSync(path)
  t.after(() => db.close())
  db.exec('DROP TABLE memory_fts; DROP INDEX memories_status')
  const { store } = fixture(t, path)
  assert.deepEqual(store.keyword('existing'), [row])
  db.exec('BEGIN IMMEDIATE')
  const reader = new Store(path, { reader: true })
  t.after(() => reader.close())
  assert.deepEqual(reader.keyword('existing'), [row])
  const start = performance.now()
  assert.throws(() => reader.recordRecall([row], true), /繁忙/)
  assert.ok(performance.now() - start < 500)
  db.exec('ROLLBACK')
  reader.recordRecall([row], true)
  assert.equal(store.listWithStats()[0].autoRecallCount, 1)
})
