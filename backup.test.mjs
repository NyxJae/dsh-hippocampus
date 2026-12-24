import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { promisify } from 'node:util'
import { dailyBackup } from './backup.mjs'

const day = n => new Date(2026, 11, n, 0, 15)
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hippocampus-backup-'))
  const path = join(dir, '记忆 库.db')
  const db = new DatabaseSync(path)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE notes(id INTEGER); INSERT INTO notes VALUES(1)')
  return { db, path }
}

function rows(file) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    return db.prepare('SELECT id FROM notes ORDER BY id').all().map(row => row.id)
  } finally {
    db.close()
  }
}

test('online WAL snapshot contains only committed data and uses the local date', async t => {
  const { db, path } = setup(t)
  db.exec('BEGIN IMMEDIATE; INSERT INTO notes VALUES(2)')
  const file = await dailyBackup(path, day(1))
  assert.ok(isAbsolute(file))
  assert.equal(basename(dirname(file)), '2026-12-01')
  db.exec('COMMIT')
  assert.equal(await dailyBackup(path, day(1)), null)
  assert.deepEqual(rows(file), [1])
  assert.deepEqual(rows(path), [1, 2])
})

test('concurrent processes publish exactly one daily snapshot', async t => {
  const { path } = setup(t)
  const script = `import { dailyBackup } from ${JSON.stringify(new URL('./backup.mjs', import.meta.url))}
    console.log(JSON.stringify(await dailyBackup(process.argv[1], new Date(2026, 11, 1))))`
  const results = await Promise.all(Array.from({ length: 4 }, async () => {
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, path])
    return JSON.parse(stdout)
  }))
  assert.equal(results.filter(file => file === null).length, 3)
  const file = results.find(Boolean)
  assert.deepEqual(rows(file), [1])
  assert.deepEqual(readdirSync(dirname(dirname(file))), ['2026-12-01'])
})

test('only verified successes rotate the last three owned snapshots', async t => {
  const { db, path } = setup(t)
  const first = await dailyBackup(path, day(1))
  const root = dirname(dirname(first))
  const manual = join(root, '2026-11-29', basename(first))
  mkdirSync(dirname(manual))
  writeFileSync(manual, 'manual')
  const kept = [await dailyBackup(path, day(2)), await dailyBackup(path, day(4))]
  db.exec('PRAGMA ignore_check_constraints=ON; CREATE TABLE invalid(x CHECK(x>0)); INSERT INTO invalid VALUES(-1)')
  await assert.rejects(dailyBackup(path, day(5)), /完整性/)
  assert.deepEqual(rows(first), [1])
  db.exec('DROP TABLE invalid; INSERT INTO notes VALUES(2)')
  kept.push(await dailyBackup(path, day(5)))
  assert.equal(existsSync(first), false)
  assert.ok(existsSync(manual))
  assert.deepEqual(kept.map(rows), [[1], [1], [1, 2]])
  assert.deepEqual(rows(path), [1, 2])
  assert.deepEqual(readdirSync(root).sort(), ['2026-11-29', '2026-12-02', '2026-12-04', '2026-12-05'])
})
