import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { Store } from './store.mjs'
import { inspectPage, withAge, organize } from './organize.mjs'
import { single } from './model.mjs'

const day = 86400000
const now = Date.parse('2026-12-23T00:00:00Z')
const ago = n => new Date(now - n * day).toISOString()
const sample = (age, count = 0) => withAge({
  id: String(age), status: 'active', createdAt: ago(age), updatedAt: ago(age),
  recallCount: count, lastRecalledAt: count ? ago(30) : null,
}, now)

test('S07 exact age thresholds and combined filters', () => {
  const rows = [0, 1, 7, 30, 90, 365].map(n => sample(n))
  assert.deepEqual(rows.map(r => r.ageBand), ['under_day','day','week','month','quarter','year'])
  const args = { minAgeDays: 90, minIdleDays: 30 }
  assert.equal(inspectPage(rows, args).total, 2)
  assert.equal(inspectPage(rows, { ...args, noRecord: false }).total, 0)
  assert.equal(inspectPage([sample(90, 2)], { ...args, minRecalls: 2, maxRecalls: 2, ageBand: 'quarter' }).total, 1)
  assert.equal(inspectPage(rows, { minUpdateDays: 91, noRecord: true }).total, 1)
  assert.throws(() => inspectPage(rows, { offset: -1 }))
})

test('S08 old database upgrade, concurrent profiles, revision safety, clock and purge', t => {
  const path = join(mkdtempSync(join(tmpdir(), 'hippo-')), 'old.db')
  const old = new Store(path), user = {actor:'user'}
  const r = old.apply({action:'create',title:'A',content:'B'}, user)
  old.close()
  const legacy = new DatabaseSync(path)
  legacy.exec('DROP TABLE recall_stats; DROP TABLE review_clock')
  legacy.close()
  const a = new Store(path), b = new Store(path)
  t.after(() => { a.close(); b.close() })
  assert.equal(a.listWithStats()[0].lastRecalledAt, null)
  assert.ok(a.acquire('test', 5000))
  const before = Date.now()
  assert.ok(a.release('test', true))
  a.recordRecall([r, r], true)
  b.recordRecall([r], false)
  a.recordRecall([{...r,revision:0}], false)
  assert.deepEqual(b.list()[0], r)
  assert.equal(b.history(r.id).length, 1)
  const hit = b.listWithStats()[0]
  assert.deepEqual([hit.recallCount,hit.autoRecallCount,hit.manualRecallCount],[2,1,1])
  assert.ok(hit.lastRecalledAt)
  assert.equal(a.changed(), false)
  assert.equal(a.reviewDue(7, before + 7 * day - 1), false)
  assert.equal(b.reviewDue(7, Date.now() + 7 * day), true)
  assert.equal(a.reviewDue(0, Date.now() + 8 * day), false)
  const archived = a.apply({action:'archive',id:r.id,revision:r.revision},user)
  b.recordRecall([archived],true)
  assert.equal(a.listWithStats()[0].recallCount,2)
  a.purgeArchived([archived])
  const check = new DatabaseSync(path)
  assert.equal(check.prepare('SELECT count(*) n FROM recall_stats').get().n, 0)
  check.close()
})

test('S07 agent filters 31 records across two pages and sees the reference time', async () => {
  let step = 0
  const llm = { resolveModelInfo: async () => ({}), async *stream({system, messages, tools}) {
    assert.match(system, /本次整理基准时间/)
    assert.ok(tools[0].parameters.properties.minIdleDays)
    if (step) {
      const page = JSON.parse(messages.at(-1).content[0].text)
      assert.equal(page.total, 31)
      assert.equal(page.rows.length, step === 1 ? 30 : 1)
      assert.equal(page.nextOffset, step === 1 ? 30 : null)
    }
    const block = step < 2 ? { type:'tool-call', name:'inspect_memory', id:String(step),
      arguments:JSON.stringify({minAgeDays:90, minIdleDays:30, offset:step * 30}) } : {type:'text',text:'完成'}
    step++
    yield {type:'block-end',block}
    yield {type:'finish',reason:'stop'}
  }}
  const rows = Array.from({length:31}, (_,i) => ({...sample(100),id:String(i),createdAt:new Date(Date.now()-100*day).toISOString()}))
  const store = {acquire:()=>true,release:()=>{},listWithStats:()=>rows}
  await organize(llm,store,{provider:'p',model:'m'},new AbortController().signal,()=>{})
  assert.equal(step, 3)
})

test('S08 recall prompt has no usage data', async () => {
  const llm = { async *stream({messages}) {
    assert.doesNotMatch(messages[0].content[0].text, /recallCount|lastRecalledAt/)
    yield {type:'block-end',block:{type:'text',text:'{"ids":[]}'}}
    yield {type:'finish',reason:'stop'}
  }}
  await single(llm,{provider:'p',model:'m'},'recall',[sample(100,2)],{})
})
