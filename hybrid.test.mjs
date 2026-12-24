import { turnCache } from './search.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { fixture, start } from './eval/fixture.mjs'
import { fuse, vectorSearch } from './hybrid.mjs'

test('离线语义、缓存复用、模型更新与跨连接改写',async t=>{
 const {path,store,apply,create}=fixture()
 const a=create('截图','截图使用浏览器的整页捕获功能')
 const b=create('回收站','回收站保留误删文件')
 create('超长','长'.repeat(520))
 const db=new DatabaseSync(path)
 let run=start(path)
 t.after(()=>{run.close();db.close();store.close()})
 assert.equal((await run.next()).encoded,2)
 const q='怎么把整个网页拍下来'
 assert.equal(store.keyword(q).length,0)
 assert.equal((await run.service.keyword(q))[0]?.id,a.id)
 const cache=id=>db.prepare('SELECT model,length(vector) n FROM tiny_cache WHERE id=?').get(id)
 assert.equal(cache(b.id).n,1024)
 run.close();run=start(path);assert.equal((await run.next()).encoded,0)
 run.close();db.exec(`UPDATE tiny_cache SET model='previous'`);run=start(path)
 assert.equal((await run.next()).encoded,2);assert.notEqual(cache(a.id).model,'previous')
 const edited=apply('edit',{...a,content:'屏幕亮度自动调节'})
 assert.equal(cache(a.id),undefined)
 assert.equal((await run.next()).encoded,1)
 const archived=apply('archive',edited)
 assert.equal(cache(a.id).n,1024)
 assert.equal(store.vectorHits([{id:a.id,revision:edited.revision,model:cache(a.id).model}]).length,0)
 const restored=apply('restore',archived)
 assert.equal((await run.next()).encoded,0)
 store.purgeArchived([apply('archive',restored)])
 assert.equal(cache(a.id),undefined)
})
test('混合召回保留标识符，过滤弱命中并去重',()=>{
 const rows=['ABC-32','报告','会议','材料'].map((title,i)=>({title,tags:[],content:'',id:String(i),revision:1}))
 const p=rows.slice(1).map(r=>({...r,score:0.61}))
 assert.equal(fuse(rows,p,rows,'ABC-32')[0].id,'0')
 assert.equal(fuse(rows,p,rows,'ABC-32').length,3)
 assert.deepEqual(fuse([rows[1]],[{...rows[1],score:0.4}],rows,'报告显示器价钱'),[])
})

test('按会话先排除再取前三，向量和模型均不受本会话候选挤占', async t => {
  const {path, store, create} = fixture()
  const add = (sessionId, i) => store.apply({action:'create', title:'截图', content:`截图使用浏览器的整页捕获功能 ${i}`,tags:[]},{actor:'main',sessionId})
  const other = [add('other',1),add('other',2),create('截图','截图使用浏览器的整页捕获功能 3')]
  const mine = Array.from({length:9},(_,i)=>add('current',i+4))
  const ids = rows => rows.map(r=>r.id).sort()
  assert.ok(store.keyword('截图').every(r=>r.sources.includes('current')))
  assert.deepEqual(ids(store.keyword('截图','current')),ids(other))
  const run=start(path)
  t.after(()=>{run.close();store.close()})
  await run.next()
  const q='怎么把整个网页拍下来'
  assert.equal(store.keyword(q).length,0)
  // Assert eligibility before the relevance threshold, independently of model scores.
  const ctrl = new AbortController()
  t.after(()=>ctrl.abort())
  const ready = Promise.withResolvers()
  const candidates = vectorSearch(path,ctrl.signal,console.info,ready.resolve)
  await ready.promise
  assert.equal((await candidates(q)).length,8)
  assert.deepEqual(ids(await candidates(q,'current')),ids(other))
  const hits = await run.service.keyword(q,'current')
  assert.ok(hits.length > 0 && hits.every(r=>!r.sources.includes('current')))
  assert.deepEqual(ids(await run.service.keyword('截图','current')),ids(other))
  assert.ok((await run.service.keyword('截图','other')).some(r=>r.sources.includes('current')))
  let input
  const llm={async *stream({messages}) {
    input=JSON.parse(messages.at(-1).content[0].text)
    yield {type:'block-end',block:{type:'text',text:JSON.stringify({ids:[mine[0].id,other[0].id]})}}
    yield {type:'finish',reason:{kind:'stop'}}
  }}
  const result=await run.service.semantic(llm,{provider:'p',model:'m'},q,async()=>[],'current')
  assert.deepEqual(ids(input.memories),ids(other))
  assert.deepEqual(ids(result),[other[0].id])
})

test('合并记忆任一来源命中都排除，其他会话可见', t => {
  const {store,apply}=fixture();t.after(()=>store.close())
  const add=sessionId=>store.apply({action:'create',title:'合并测试',content:sessionId},{actor:'extract',sessionId})
  const a=add('a'), b=add('b')
  apply('merge',{id:a.id,revision:a.revision,content:'合并测试',others:[b]})
  for(const id of ['a','b']) {
    assert.deepEqual(store.keyword('合并测试',id),[])
    assert.deepEqual(store.recallCandidates(id),[])
  }
  assert.equal(store.recallCandidates('c').length,1)
})
test('上一轮缓存五分钟到期，隔离会话，拒绝迟到覆盖，退出清理',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const ctrl=new AbortController(), cache=turnCache(ctrl.signal)
  const late=Promise.withResolvers()
  const first=cache.replace('a',late.promise)
  const next={assistant:[2]}
  await cache.replace('a',next)
  late.resolve({assistant:[1]});await first
  assert.equal(cache.get('a'),next)
  assert.equal(cache.get('b'),undefined)
  t.mock.timers.tick(299999)
  assert.equal(cache.get('a'),next)
  t.mock.timers.tick(1)
  assert.equal(cache.get('a'),undefined)
  await cache.replace('b',next)
  ctrl.abort()
  assert.equal(cache.get('b'),undefined)
})

test('真实 Tiny 从长回复尾块找回短追问指代，主动查询独立',async t=>{
  const {path,store,create}=fixture()
  const target=create('整页截图','截图使用浏览器的整页捕获功能')
  create('垃圾回收','回收站保留误删文件')
  const run=start(path), s=run.service
  t.after(()=>{run.close();store.close()})
  await run.next()
  const q='就这个吧'
  const ctx=await s.prepare('你推荐哪个','啊'.repeat(1020)+'整页截图 截图使用浏览器的整页捕获功能')
  assert.equal(ctx.assistant.length,3)
  const before=await s.keyword(q,'a')
  const hits=await s.keyword(q,'a',ctx)
  t.diagnostic(JSON.stringify({before:before.map(r=>r.title),after:hits.map(r=>r.title)}))
  assert.equal(hits[0]?.id,target.id)
  assert.deepEqual(await s.keyword(q,'a'),before)
})

test('换话题时历史高分不抬高当前问题门槛，按加权分排序',()=>{
  const picks=[
    {id:'new',revision:1,lanes:[0.68,0.2,0.1],score:0.68,rank:0.473},
    {id:'old',revision:1,lanes:[0.1,0.97,0.3],score:0.97,rank:0.3475},
  ]
  assert.deepEqual(fuse([],picks,picks,'新问题').map(r=>r.id),['new','old'])
})
