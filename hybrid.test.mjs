import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { fixture, start } from './eval/fixture.mjs'
import { fuse } from './hybrid.mjs'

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