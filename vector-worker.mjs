import { parentPort, workerData } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import { encoder, model, pack, unpack, similarity } from './tiny.mjs'

const db = new DatabaseSync(workerData)
db.exec('PRAGMA busy_timeout=150')
const clock = db.prepare('SELECT seq FROM tiny_clock WHERE id=1')
const rows = db.prepare(`SELECT m.id, m.snapshot, c.vector FROM memories m
  LEFT JOIN tiny_cache c ON c.id=m.id AND c.model=? WHERE json_extract(m.snapshot,'$.status')='active'`)
// Do not attach an old vector to an item edited while inference ran.
const save = db.prepare(`INSERT OR REPLACE INTO tiny_cache(id,model,vector)
  SELECT id,?,? FROM memories WHERE id=? AND snapshot=?`)
const engine = await encoder()
let generation = -1, indexing = false, querying = 0
const vectors = new Map()
async function refresh() {
  if (indexing) return
  indexing = true
  try {
    const seq = clock.get().seq
    if (seq === generation) return
    const current = rows.all(model), pending = []
    vectors.clear()
    for (const {id,snapshot,vector} of current) {
      const row = JSON.parse(snapshot)
      if (!vector || (vector.length !== 1024 && vector.length !== 0)) pending.push({row,snapshot})
      else if (vector.length) vectors.set(id,{ revision:row.revision, sources:row.sources, v:unpack(vector) })
    }
    let encoded = 0
    for (const {row,snapshot} of pending) {
      while (querying) await new Promise(resolve=>setTimeout(resolve,10))
      const v = await engine.encode([row.title,row.tags.join(' '),row.content].join('\n'))
      const data = v ? pack(v) : Buffer.alloc(0)
      if (save.run(model,data,row.id,snapshot).changes && v) {
        vectors.set(row.id,{revision:row.revision,sources:row.sources,v:unpack(data)})
        encoded++
      }
    }
    generation = seq
    parentPort.postMessage({ready:true,size:vectors.size,encoded})
  } catch (error) {
    parentPort.postMessage({warning:error.message})
  } finally { indexing=false }
}
parentPort.on('message',async ({id,query,sessionId,context,prepare})=>{
  querying++
  try {
    if (prepare) {
      const user=await engine.encode(prepare.user)
      const assistant=await engine.chunks(prepare.assistant)
      parentPort.postMessage({id,picks:{user,assistant}})
      return
    }
    const v=await engine.encode(query), picks=[]
    if (!v) { parentPort.postMessage({id,picks:null}); return }
    for (const [id,entry] of vectors) {
      if (sessionId && entry.sources?.includes(sessionId)) continue
      const current=similarity(entry.v,v)
      let assistant=0
      for (const chunk of context?.assistant ?? []) assistant=Math.max(assistant,similarity(entry.v,chunk))
      const user=context?.user ? similarity(entry.v,context.user) : 0
      // Thresholds were calibrated on individual cosines, not weighted scores.
      const score=Math.max(current,assistant,user)
      const rank=context ? 0.60*current+0.25*assistant+0.15*user : current
      if (score>=0.35) picks.push({id,model,revision:entry.revision,score,rank,lanes:context ? [current,assistant,user] : [current]})
    }
    picks.sort((a,b)=>b.rank-a.rank)
    parentPort.postMessage({id,picks:picks.slice(0,8)})
  } catch(error) { parentPort.postMessage({id,warning:error.message,picks:null}) }
  finally { querying-- }
})
void refresh()
setInterval(refresh,1500)
