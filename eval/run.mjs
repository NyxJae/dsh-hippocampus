import { readFileSync } from 'node:fs'
import { fixture,start } from './fixture.mjs'
const data=f=>JSON.parse(readFileSync(new URL(f+'.json',import.meta.url),'utf8'))
const results=[]
for(const file of ['cases','difficult','extra']){
  const {docs,qs}=data(file)
  if(file==='cases') qs.push(...data('hold').qs)
  const {path,store,create}=fixture()
  docs.forEach((text,i)=>create(text,`样例 ${i}`))
  const run=start(path)
  try {
    const ready=await run.next()
    if(ready.size!==docs.length) throw Error('缓存不完整')
    for(const [q,t] of qs){
      const before=store.keyword(q)
      const start=performance.now(),after=await run.service.keyword(q)
      results.push({file,q,t,ms:performance.now()-start,before:before.map(x=>docs.indexOf(x.title)),after:after.map(x=>docs.indexOf(x.title))})
    }
  } finally {run.close();store.close()}
}
for(const key of ['before','after']){
 const pos=results.filter(r=>r.t>=0),neg=results.filter(r=>r.t<0)
 console.log(key,{top1:pos.filter(r=>r[key][0]===r.t).length,top3:pos.filter(r=>r[key].includes(r.t)).length,unrelated:neg.filter(r=>r[key].length).length})
}
console.log('p95 ms',results.map(x=>x.ms).sort((a,b)=>a-b)[Math.ceil(results.length*.95)-1])
if(process.argv.includes('--details')) console.log(JSON.stringify(results))