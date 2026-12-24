import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from './store.mjs'
import { sessionWorkspace } from './index.mjs'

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
