import { Worker } from 'node:worker_threads'

export function vectorSearch(path, signal, log, ready) {
  const worker = new Worker(new URL('./vector-worker.mjs',import.meta.url),{workerData:path,execArgv:[]})
  let seq=0, available=false
  const pending=new Map()
  function finish(id, picks=[]) {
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
      available=m.size>0
      ready?.(m)
      log(`本地向量就绪 ${m.size} 条，本次编码 ${m.encoded} 条`)
    } else if (m.id) finish(m.id,m.picks)
  })
  signal.addEventListener('abort',()=>{stop();void worker.terminate()},{once:true})
  return (query, sessionId, context, prepare)=>{
    if (!available || signal.aborted || pending.size>=8) return Promise.resolve([])
    const id=++seq
    return new Promise(resolve=>{
      pending.set(id,{resolve,timer:setTimeout(()=>finish(id),prepare ? 30000 : 2000)})
      worker.postMessage({id,query,sessionId,context,prepare})
    })
  }
}

// Cosine thresholds are for Tiny c32b16, not portable to a different encoder.
export function fuse(words,picks,rows,query) {
  const scores=new Map(picks.map(p=>[p.id,p]))
  // A strong historical match must not raise the cutoff for the current question.
  const eligible=new Set()
  for (let i=0;i<(picks[0]?.lanes?.length ?? 1);i++) {
    const strength=p=>p.lanes?.[i] ?? p.score
    const [top,second=0]=picks.map(strength).sort((a,b)=>b-a)
    for (const p of picks) {
      const s=strength(p)
      if ((s>=0.59 && top-s<=0.045) || (s===top && top>=0.53 && top-second>=0.065)) eligible.add(p.id)
    }
  }
  const ranked=new Map()
  for (const [i,row] of words.entries()) {
    const p=scores.get(row.id)
    const score=p?.revision===row.revision ? p.score : 0
    const text = [row.title,...row.tags,row.content].join(' ').toLowerCase()
    const exact = text.includes(query.trim().toLowerCase()) || (query.match(/[a-z][a-z0-9_.-]+/gi) || []).some(t=>text.includes(t.toLowerCase()))
    if (!exact && score<0.51 && query.trim().length>4) continue
    ranked.set(row.id,{row,rank:0.54-i*0.04+Math.max(0,(score ? p.rank ?? score : 0)-0.4)+(exact?0.35:0)})
  }
  for (const row of rows) {
    const p=scores.get(row.id)
    if (!p || p.revision!==row.revision || ranked.has(row.id)) continue
    if (eligible.has(p.id)) ranked.set(row.id,{row,rank:p.rank ?? p.score})
  }
  return [...ranked.values()].sort((a,b)=>b.rank-a.rank).slice(0,3).map(x=>x.row)
}
