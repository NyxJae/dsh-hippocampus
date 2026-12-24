import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Store } from './store.mjs'
import { inspectMemories, manageMemory, inspectParameters, manageParameters } from './admin.mjs'

const ref = ({ id, revision }) => ({ id, revision })
function fixture(t) {
  const db = new Store(join(mkdtempSync(join(tmpdir(), 'hippocampus-admin-')), 'test.db'))
  t.after(() => db.close())
  const create = content => db.apply({ action: 'create', title: 'Test', content, tags: [content] },
    { actor: 'main', sessionId: content })
  const inspect = args => inspectMemories(db, args)
  const change = (row, action, extra) => manageMemory(db, { ...ref(row), action, ...extra })
  const get = row => inspect({ action: 'get', ids: [row.id] }).rows[0]
  return { db, create, inspect, change, get }
}

test('分页、筛选及统计按同一命中范围计算，批量读取保留 ID 顺序', t => {
  const { db, create, inspect, change } = fixture(t)
  const a = create('Alpha'), b = create('Beta'), c = create('Delta')
  db.recordRecall([a, b], true)
  db.recordRecall([a], false)
  change(b, 'pin')
  change(c, 'archive')
  const args = { query: 'TEST', sort: 'recallCount', limit: 1, ageBand: 'under_day' }
  for (const order of ['asc', 'desc']) {
    const sorted = inspect({ sort: 'lastRecalledAt', status: 'all', order })
    assert.equal(sorted.rows.at(-1).id, c.id)
  }
  const first = inspect(args)
  assert.equal(first.total, 2)
  assert.equal(first.rows[0].id, a.id)
  assert.equal(first.nextOffset, 1)
  const last = inspect({ ...args, offset: first.nextOffset })
  assert.equal(last.rows[0].id, b.id)
  assert.equal(last.nextOffset, null)
  assert.equal(inspect({ ...args, order: 'asc' }).rows[0].id, b.id)
  assert.equal(inspect({ status: 'all', noRecord: true, tag: 'Delta' }).rows[0].id, c.id)
  assert.equal(inspect({ minRecalls: 2, maxRecalls: 2, noRecord: false }).total, 1)
  assert.deepEqual(inspect({ action: 'stats', status: 'all' }), { total: 3, active: 1, pinned: 1, archived: 1,
    manualRecallCount: 1, autoRecallCount: 2, noRecord: 1, recallCount: 3 })
  assert.equal(inspect({ action: 'stats', query: 'alpha' }).total, 1)
  const result = inspect({ action: 'get', ids: [c.id, 'missing', a.id, c.id] })
  assert.deepEqual(result.rows.map(r => r.id), [c.id, a.id])
  assert.deepEqual(result.missing, ['missing'])
})

test('双向关联随归档暂停，恢复后保留，历史按最新版本分页', t => {
  const { create, inspect, change, get } = fixture(t)
  const a = create('旧'), b = create('关联')
  const edited = change(a, 'edit', { title: '标题', content: '新', tags: ['标签'], relations: [b.id] })
  const related = () => inspect({ action: 'relations', id: b.id }).rows.map(r => r.id)
  assert.deepEqual(related(), [a.id])
  assert.throws(() => change(a, 'archive'), /版本/)
  const archived = change(edited, 'archive')
  assert.deepEqual(related(), [])
  const restored = change(archived, 'restore')
  assert.deepEqual(related(), [a.id])
  const unpinned = change(change(restored, 'pin'), 'unpin')
  assert.equal(unpinned.status, 'active')
  change(unpinned, 'edit', { relations: [] })
  assert.deepEqual(get(b).relations, [])
  const history = inspect({ action: 'history', id: a.id, offset: 1, limit: 1 })
  assert.equal(history.rows[0].revision, unpinned.revision)
  assert.equal(history.rows[0].content, '新')
  assert.equal(history.nextOffset, 2)
})

test('合并检查全部版本，保留来源并归档被合并条目', t => {
  const { db, create, get, change } = fixture(t)
  const a = create('A'), b = create('B'), c = create('C')
  const newer = change(c, 'edit', { title: '新标题' })
  const before = db.list()
  assert.throws(() => change(a, 'merge', { others: [ref(b), ref(c)] }), /版本/)
  assert.deepEqual(db.list(), before)
  change(a, 'merge', { others: [ref(b), ref(newer)], content: '已合并' })
  assert.deepEqual(get(a).sources, ['A', 'B', 'C'])
  assert.equal(get(a).content, '已合并')
  assert.equal(get(b).status, 'archived')
  assert.equal(get(c).status, 'archived')
})

test('工具拒绝越权操作、跨操作参数和无效筛选', t => {
  const { db, create, inspect, change } = fixture(t)
  const a = create('A'), b = create('B'), before = db.list()
  assert.equal(inspectParameters.ids.items.type, 'string')
  assert.equal(manageParameters.others.items.properties.revision.required, true)
  for (const action of ['delete', 'purgeArchived', 'revert', 'create', 'constructor'])
    assert.throws(() => change(a, action))
  for (const args of [{ action: 'edit', content: '新', actor: 'user' }, { action: 'archive', tags: [] },
    { action: 'merge', others: [{ ...ref(b), status: 'active' }] }, { action: 'edit', tags: 'bad' },
    { action: 'edit' }, { action: 'pin', revision: '1' }, { action: 'pin', revision: undefined }])
    assert.throws(() => change(a, args.action, args))
  assert.throws(() => manageMemory(db, { action: 'archive', id: a.id }))
  for (const args of [{ action: 'purge' }, { offset: -1 }, { limit: 51 }, { sort: 'id' }, { id: 'missing' },
    { action: 'get', ids: [] }, { minRecalls: 3, maxRecalls: 2 }, { action: 'history' }])
    assert.throws(() => inspect(args))
  assert.deepEqual(db.list(), before)
})
