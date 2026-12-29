import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Store, visibleLinks } from './store.mjs'

const user = { actor: 'user' }
const agent = { actor: 'agent' }
const create = (content) => ({ action: 'create', title: '标题', content, tags: [] })
const ref = ({ id, revision }) => ({ id, revision })
const file = () => join(mkdtempSync(join(tmpdir(), 'hippocampus-')), 'test.db')
function open(t, path = file()) {
  const db = new Store(path)
  t.after(() => db.close())
  return db
}

if (process.argv[2] === '--db-peer') {
  const db = new Store(process.argv[3])
  process.on('message', ([method, ...args]) => {
    try {
      process.send({ value: db[method](...args) })
    } catch (e) {
      process.send({ error: e.message })
    }
  })
  process.on('disconnect', () => db.close())
  process.send('ready')
} else {
  async function peer(t, path) {
    const child = fork(new URL(import.meta.url), ['--db-peer', path], { execArgv: [] })
    const exit = once(child, 'exit')
    t.after(async () => {
      if (child.connected) child.disconnect()
      assert.equal((await exit)[0], 0)
    })
    await Promise.race([
      once(child, 'message'),
      exit.then(() => {
        throw new Error('子进程初始化失败')
      }),
    ])
    return async (...request) => {
      const reply = once(child, 'message')
      child.send(request)
      const [{ value, error }] = await reply
      if (error) throw new Error(error)
      return value
    }
  }

  test('T18 进程间并发写入、版本冲突、置顶保护与租约互斥', { timeout: 15000 }, async (t) => {
    const path = file()
    const [a, b] = await Promise.all([peer(t, path), peer(t, path)])
    const [one, two] = await Promise.all([
      a('apply', create('一'), user),
      b('apply', create('二'), user),
    ])
    assert.deepEqual(new Set((await a('list')).map((r) => r.id)), new Set([one.id, two.id]))
    const first = await a('apply', { ...ref(one), action: 'edit', content: '改动' }, user)
    await assert.rejects(b('apply', { ...ref(one), action: 'edit', content: '覆盖' }, user), /版本冲突/)
    assert.deepEqual((await b('history', one.id))[0], first)
    const leases = await Promise.all([a('acquire', 'a', 30000), b('acquire', 'b', 30000)])
    assert.equal(leases.filter(Boolean).length, 1)
    const [holder, writer, owner] = leases[0] ? [a, b, 'a'] : [b, a, 'b']
    const pinned = await writer('apply', { ...ref(two), action: 'pin' }, user)
    await assert.rejects(
      holder('apply', { ...ref(two), action: 'edit', content: '覆盖' }, { ...agent, owner }),
      /置顶/,
    )
    await assert.rejects(
      holder('apply', { ...ref(first), action: 'merge', others: [ref(two)] }, { ...agent, owner }),
      /置顶/,
    )
    assert.deepEqual((await holder('history', two.id))[0], pinned)
    assert.equal(await holder('release', owner, true), true)
    assert.equal(await writer('changed'), true)
  })

  test('添加去重、来源与权限', (t) => {
    const db = open(t)
    const a = db.apply(create('正文'), { actor: 'main', sessionId: 'S1' })
    assert.deepEqual(db.apply(create(' 正文 '), { actor: 'extract', sessionId: 'S2' }), a)
    assert.deepEqual(a.sources, ['S1'])
    assert.equal(db.list().length, 1)
    for (const actor of ['main', 'extract', 'unknown']) {
      assert.throws(() => db.apply({ ...ref(a), action: 'archive' }, { actor }))
      assert.throws(() => db.apply({ ...create('另一条'), relations: [a.id] }, { actor }))
    }
    assert.throws(() => db.apply({ ...ref(a), action: 'pin' }, agent))
    assert.throws(() => db.apply(create(' '), user))
    assert.throws(() => db.apply({ ...create('另一条'), tags: [false] }, user))
    assert.deepEqual(db.history(a.id), [a])
  })

  test('归档暂停双向关联，编辑或合并不写归档端，双方恢复后重新生效', t => {
    const db = open(t)
    const add = (name, relations = []) => db.apply({ ...create(name), relations }, user).id
    const row = id => db.history(id)[0]
    const change = (id, action, args = {}, actor = user) => db.apply({ ...ref(row(id)), action, ...args }, actor)
    const shown = id => visibleLinks(db.list()).find(r => r.id === id).relations
    const a = add('A'), b = add('B', [a]), c = add('C', [a]), d = add('D')
    const saved = change(b, 'archive')
    assert.deepEqual(shown(a), [c])
    assert.deepEqual(shown(b), [])
    change(a, 'edit', { relations: [d] }, agent)
    change(a, 'edit', { relations: [c] })
    assert.deepEqual(row(b), saved)
    change(d, 'merge', { others: [ref(row(a))] }, agent)
    assert.deepEqual(shown(d), [c])
    assert.deepEqual(row(b), saved)
    change(b, 'restore')
    assert.deepEqual(shown(b), [])
    change(a, 'restore')
    assert.deepEqual(shown(b), [a])
    assert.deepEqual(shown(a), [b])
    const pinned = change(a, 'pin')
    change(b, 'archive', {}, agent)
    assert.deepEqual(row(a), pinned)
    assert.deepEqual(shown(a), [])
    change(b, 'restore')
    assert.deepEqual(shown(a), [b])
  })

  test('双向关系、间接置顶保护、回滚、归档和历史恢复', (t) => {
    const db = open(t)
    const a = db.apply(create('一'), user)
    const b = db.apply({ ...create('二'), relations: [a.id] }, user)
    const linked = db.history(a.id)[0]
    assert.deepEqual(linked.relations, [b.id])
    const pinned = db.apply({ ...ref(linked), action: 'pin' }, user)
    assert.throws(() => db.apply({ ...ref(b), action: 'edit', relations: [] }, agent), /置顶/)
    assert.throws(() => db.apply({ ...ref(b), action: 'edit', relations: ['missing'] }, user))
    assert.deepEqual(db.history(a.id)[0], pinned)
    assert.deepEqual(db.history(b.id), [b])
    const edited = db.apply({ ...ref(b), action: 'edit', relations: [], tags: ['标签'] }, user)
    assert.equal(edited.updatedAt, b.updatedAt)
    assert.deepEqual(db.history(a.id)[0].relations, [])
    const restored = db.apply({ ...ref(edited), action: 'revert', targetRevision: 1 }, user)
    assert.deepEqual(restored.relations, [a.id])
    assert.deepEqual(db.history(a.id)[0].relations, [b.id])
    assert.deepEqual(
      db.history(b.id).map((r) => r.revision),
      [3, 2, 1],
    )
    const archived = db.apply({ ...ref(restored), action: 'archive' }, user)
    assert.equal(db.apply({ ...ref(archived), action: 'restore' }, user).status, 'active')
  })

  test('合并校验全部版本，保留来源、关联、原始时间及历史', (t) => {
    const db = open(t)
    const a = db.apply(create('甲'), { actor: 'main', sessionId: 'S1' })
    const c = db.apply(create('丙'), user)
    const b = db.apply({ ...create('乙'), relations: [c.id] }, { actor: 'user', sessionId: 'S2' })
    const op = { action: 'merge', ...ref(a), content: '合并结果' }
    assert.throws(() => db.apply({ ...op, others: [{ id: b.id, revision: 0 }] }, agent), /版本冲突/)
    const result = db.apply({ ...op, others: [ref(b)] }, agent)
    assert.deepEqual(result.sources, ['S1', 'S2'])
    assert.equal(result.updatedAt, b.updatedAt)
    assert.deepEqual(result.relations, [c.id])
    assert.deepEqual(db.history(c.id)[0].relations, [a.id])
    assert.equal(db.history(b.id)[0].status, 'archived')
    assert.deepEqual(db.history(b.id)[1], b)
  })

  test('拆分按版本继承多个来源，不改原条目，拒绝伪造和过期引用', t => {
    const db = open(t)
    const make = (s, w) => db.apply(create(s), { actor: 'main', sessionId: s, workspace: w })
    const a = make('a', 'one'), b = make('b', 'one'), c = make('c', 'two')
    const op = { ...create('new'), origins: [a,b,c,a].map(ref), sources: ['fake'] }
    assert.throws(() => db.apply(create('new'), agent), /origins/)
    assert.throws(() => db.apply({ ...op, origins: [{ id: a.id, revision: 0 }] }, agent), /版本/)
    assert.throws(() => db.apply({ ...op, content: '事实。来源会话 `session-00000000-0000-0000-0000-000000000000`。' }, agent), /来源会话编号/)
    const child = db.apply(op, agent)
    assert.deepEqual(child.sources, ['a','b','c'])
    assert.deepEqual(child.workspaces, ['one','two'])
    assert.deepEqual(db.history(a.id), [a])
    assert.ok(!db.recallCandidates('b').some(r => r.id === child.id))
    assert.throws(() => db.apply(op, agent), /已存在/)
  })

  test('只允许本次租约恢复自己归档的版本，失败操作不进入审阅', t => {
    const db = open(t), owner = 'round'
    const journal = { owner, operations: [], archived: new Map() }
    const opts = { ...agent, owner, journal }
    const change = (r, action, ctx = opts) => db.apply({ action, ...ref(r) }, ctx)
    const old = change(db.apply(create('old'), user), 'archive', user)
    assert.ok(db.acquire(owner, 30000))
    assert.throws(() => change(old, 'restore'))
    const a = change(db.apply(create('a'), user), 'archive')
    assert.equal(change(a, 'restore').status, 'active')
    const b = change(db.apply(create('b'), user), 'archive')
    const external = change(change(b, 'restore', user), 'archive', user)
    assert.throws(() => change(b, 'restore'), /冲突/)
    assert.throws(() => change(external, 'restore'))
    assert.equal(journal.operations.length, 3)
    db.release(owner, true)
    assert.throws(() => change(b, 'restore'), /租约/)
  })

  test('租约过期与接管、失败重试、成功后跳过自身改动', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 10000 })
    const db = open(t)
    assert.equal(db.changed(), false)
    const original = db.apply(create('一'), user)
    assert.ok(db.acquire('a', 10))
    assert.ok(db.renew('a', 20))
    t.mock.timers.tick(15)
    assert.equal(db.acquire('b', 10), false)
    t.mock.timers.tick(6)
    assert.equal(db.renew('a', 20), false)
    assert.ok(db.acquire('b', 10))
    assert.equal(db.release('a', true), false)
    assert.throws(() => db.apply(create('失效'), { ...agent, owner: 'a' }), /租约/)
    assert.ok(db.release('b', false))
    assert.ok(db.changed())
    assert.ok(db.acquire('c', 10))
    db.apply({ ...create('整理'), origins: [ref(original)] }, { ...agent, owner: 'c' })
    assert.ok(db.release('c', true))
    assert.equal(db.changed(), false)
  })

  test('拒绝相对路径和其他数据库，写锁超时后可继续使用', (t) => {
    assert.throws(() => new Store('relative.db'), /绝对路径/)
    const other = file()
    const foreign = new DatabaseSync(other)
    foreign.exec('CREATE TABLE other (id INTEGER)')
    foreign.close()
    assert.throws(() => new Store(other), /其他 SQLite/)
    const path = file()
    const db = open(t, path)
    const lock = new DatabaseSync(path)
    try {
      lock.exec('BEGIN IMMEDIATE')
      assert.throws(() => db.apply(create('锁'), user), /超时/)
    } finally {
      lock.close()
    }
    assert.equal(db.list().length, 0)
    db.apply(create('成功'), user)
    assert.equal(db.list().length, 1)
  })

  test('T21 bulk purge is atomic against restored or active rows', (t) => {
    const path = file(),
      db = open(t, path),
      other = open(t, path)
    const add = (c) => db.apply(create(c), user)
    const archive = (r) => db.apply({ action: 'archive', ...ref(r) }, user)
    const a = archive(add('a')),
      b = archive(add('b')),
      c = add('c')
    assert.throws(() => db.purgeArchived([ref(a), ref(c)]))
    assert.throws(() => db.purgeArchived([ref(a), ref(a)]))
    assert.throws(() => db.apply({ action: 'purgeArchived', refs: [ref(a)] }, agent))
    other.apply({ action: 'restore', ...ref(b) }, user)
    assert.throws(() => db.purgeArchived([ref(a), ref(b)]), /整批/)
    assert.equal(db.list().length, 3)
    assert.equal(db.history(a.id).length, 2)
  })
  test('T21 clears archived revisions and old links', (t) => {
    const db = open(t),
      a = db.apply(create('a'), user)
    const b = db.apply({ ...create('b'), relations: [a.id] }, user)
    const c = db.apply(create('c'), user)
    const archive = (id) =>
      db.apply({ action: 'archive', ...ref(db.list().find((r) => r.id === id)) }, user)
    const aa = archive(a.id),
      cc = archive(c.id)
    assert.equal(db.purgeArchived([ref(aa), ref(cc)]), 2)
    assert.deepEqual(db.history(a.id), [])
    assert.deepEqual(db.history(c.id), [])
    const [kept] = db.list()
    assert.equal(kept.id, b.id)
    assert.deepEqual(kept.relations, [])
    assert.ok(db.history(b.id).every((r) => !r.relations.includes(a.id)))
    assert.deepEqual(db.apply({ action: 'revert', ...ref(kept), targetRevision: 1 }, user).relations, [])
  })
}
