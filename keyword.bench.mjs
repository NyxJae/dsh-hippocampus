import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from './store.mjs'
import { searchService } from './search.mjs'

const file = () => join(mkdtempSync(join(tmpdir(), 'hippocampus-keyword-')), 'test.db')

async function p95(run) {
  const times = []
  for (let i = 0; i < 110; i++) {
    const start = performance.now()
    await run(i)
    if (i >= 10) times.push(performance.now() - start)
  }
  return +times.sort((a, b) => a - b)[94].toFixed(3)
}

for (const size of [100, 1000, 10000]) {
  const path = file()
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE hippocampus_state(id INTEGER PRIMARY KEY,generation,processed,owner,expires,baseline);
    CREATE TABLE memories(id TEXT PRIMARY KEY,snapshot TEXT NOT NULL); BEGIN`)
  const insert = db.prepare('INSERT INTO memories VALUES(?,?)')
  for (let i = 0; i < size; i++) {
    const id = String(i)
    insert.run(id, JSON.stringify({ id, title: `插件构建配置 module${i}`, tags: [`repo${i % 100}`],
      content: `项目 ${i} 的开发环境中运行 npm test，检查编译结果和测试报告。`,
      status: i === 0 ? 'pinned' : 'active', revision: 1, relations: ['0'], sources: [] }))
  }
  db.exec('COMMIT')
  db.close()
  const start = performance.now()
  const store = new Store(path)
  const migrationMs = Math.round(performance.now() - start)
  assert.equal(store.keyword('module1')[0].id, '1')
  assert.equal(store.keyword('repo1').length, Math.min(3, size / 100))
  assert.equal(store.keyword('插件构建配置').length, 3)
  assert.equal(store.pinned().length, 1)
  const controller = new AbortController()
  const { keyword } = searchService(path, controller.signal, console.warn)
  try {
    console.log({ size, migrationMs, workerP95ms: {
      unique: await p95(i => keyword(`查一下 module${i % (size - 1) + 1}`)),
      percent1: await p95(i => keyword(`repo${i % 100}`)),
      broad: await p95(() => keyword('插件构建配置')),
    } })
  } finally { controller.abort() }
  store.close()
}
