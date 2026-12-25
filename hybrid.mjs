import { Worker } from 'node:worker_threads'

export function vectorSearch(path, signal, log, ready) {
  const worker = new Worker(new URL('./vector-worker.mjs',import.meta.url),{workerData:path,execArgv:[]})
  let seq=0, available=false
  const pending=new Map()
  function finish(id, picks=null) {
    const item=pending.get(id)
    if (!item) return
    clearTimeout(item.timer)
    pending.delete(id)
    item.resolve(picks)
  }
  function stop() {
    available=false
    for (const id of pending.keys()) finish(id)
  }
  worker.on('error',e=>{ stop(); log('本地模型不可用，回退关键词 '+e.message) })
  worker.on('exit',stop)
  worker.on('message',m=>{
    if (signal.aborted) return
    if (m.warning) log('向量召回 '+m.warning)
    if (m.ready) {
      available=true
      ready?.(m)
      log(`本地向量就绪 ${m.size} 条，本次编码 ${m.encoded} 条`)
    } else if (m.id) finish(m.id,m.picks)
  })
  signal.addEventListener('abort',()=>{stop();void worker.terminate()},{once:true})
  return (query, sessionId, context, prepare)=>{
    if (!available || signal.aborted || pending.size>=8) return Promise.resolve(null)
    const id=++seq
    return new Promise(resolve=>{
      pending.set(id,{resolve,timer:setTimeout(()=>finish(id),prepare ? 30000 : 2000)})
      worker.postMessage({id,query,sessionId,context,prepare})
    })
  }
}

// Calibrated on Tiny c32b16. Even the best match must clear the absolute floor.
export function selectVectors(picks) {
  const eligible = new Set()
  for (let i = 0; i < (picks[0]?.lanes?.length ?? 1); i++) {
    const strength = p => p.lanes?.[i] ?? p.score
    const top = Math.max(...picks.map(strength))
    for (const p of picks) {
      const score = strength(p)
      if (score >= 0.55 && top - score <= 0.045) eligible.add(p.id)
    }
  }
  return picks.filter(p => eligible.has(p.id)).sort((a,b) => (b.rank ?? b.score) - (a.rank ?? a.score))
}

// null means Tiny could not run. An empty result is a successful search.
export async function localSearch(vectors, quick, signal, query, sessionId, context) {
  const picks = await vectors(query, sessionId, context)
  if (signal.aborted) return []
  if (picks === null) return quick('keyword', query, sessionId)
  const selected = selectVectors(picks)
  if (!selected.length) return []
  return (await quick('vectors', selected, sessionId)).slice(0, 3)
}
