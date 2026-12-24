import { Worker } from 'node:worker_threads'
import { randomUUID } from 'node:crypto'
import { visibleLinks } from './store.mjs'
import { vectorSearch, fuse } from './hybrid.mjs'
import { single } from './model.mjs'

function channel(path, signal) {
  const worker = new Worker(new URL('./search-worker.mjs', import.meta.url), { workerData: path, execArgv: [] })
  let seq = 0, failure
  const pending = new Map()
  function fail(error) {
    failure = error
    for (const request of pending.values()) request.reject(error)
    pending.clear()
  }
  worker.on('error', fail)
  worker.on('exit', () => fail(Error('搜索线程已退出')))
  worker.on('message', ({ id, rows, error }) => {
    const request = pending.get(id)
    pending.delete(id)
    if (error) request?.reject(Error(error))
    else request?.resolve(rows)
  })
  signal.addEventListener('abort', () => { fail(signal.reason); void worker.terminate() }, { once: true })
  return (type, ...args) => new Promise((resolve, reject) => {
    if (failure) return reject(failure)
    const id = ++seq
    pending.set(id, { resolve, reject })
    worker.postMessage({ id, type, args })
  })
}

export function turnCache(signal, ttl=300_000) {
  const entries=new Map()
  function clear(id) {
    clearTimeout(entries.get(id)?.timer)
    entries.delete(id)
  }
  signal.addEventListener('abort',()=>{ for (const id of entries.keys()) clear(id) },{once:true})
  return {
    clear,
    get: id => entries.get(id)?.value,
    async replace(id,pending) {
      clear(id)
      if (signal.aborted) return
      const entry={timer:setTimeout(()=>clear(id),ttl).unref()}
      entries.set(id,entry)
      const result=await pending
      if (entries.get(id)===entry && result?.assistant?.length) entry.value=result
    },
  }
}

export function searchService(path, signal, log, ready) {
  const quick = channel(path, signal), background = channel(path, signal)
  const vectors = vectorSearch(path,signal,log,ready)
  return {
    cache: turnCache(signal),
    prepare: (user,assistant) => vectors(null,null,null,{user,assistant}),
    async keyword(query, sessionId, context) {
      const [words,picks]=await Promise.all([quick('keyword',query,sessionId),vectors(query,sessionId,context)])
      if (signal.aborted || (!picks.length && !words.length)) return []
      // Refresh both lanes in one read snapshot after inference.
      const refs=words.map(({id,revision})=>({id,revision}))
      const rows=await quick('vectors',[...refs,...picks],sessionId)
      const latest=new Map(rows.map(r=>[r.id,r]))
      const fresh=words.map(r=>latest.get(r.id)).filter(r=>r && refs.some(w=>w.id===r.id && w.revision===r.revision))
      return picks.length ? fuse(fresh,picks,rows,query) : fresh
    },
    count: (rows, auto) => {
      if (rows.length) background('count', rows.map(({ id, revision }) => ({ id, revision })), auto)
        .catch(e => { if (!signal.aborted) log('统计失败 ' + e.message) })
    },
    async semantic(llm, route, query, history, sessionId, { workspace, signal: request = signal, onUsage } = {}) {
      const [rows, recent] = await Promise.all([background('list',sessionId), history()])
      signal.throwIfAborted()
      if (!rows.some(r => r.status === 'active')) return []
      const ids = await single(llm, route, 'recall', rows, { recent, query, workspace }, request, onUsage)
      const versions = new Map(rows.map(r => [r.id, r.revision]))
      const latest = new Map(visibleLinks(await background('list',sessionId)).map(r => [r.id, r]))
      return ids.map(id => latest.get(id)).filter(r => r?.status === 'active' && r.revision === versions.get(r.id))
    },
  }
}

function localHits(rows) {
  let remaining = 6000
  return rows.slice(0, 3).filter(row => {
    const size = JSON.stringify(row).length
    if (size > remaining) return false
    remaining -= size
    return true
  })
}

export async function experiment(service, llm, route, data, signal) {
  const { lane, query, workspace = '' } = data
  if (typeof query !== 'string' || !query.trim() || typeof workspace !== 'string') throw Error('请输入实验问题')
  const start = performance.now()
  let rows, usage
  if (lane === 'local') {
    rows = localHits(await service.keyword(query.trim(), null))
  } else if (lane === 'semantic') {
    if (!route.model) return { unavailable: true }
    rows = await service.semantic(llm, route, query.trim(), async () => [], null, {
      workspace: workspace.trim() || undefined, signal, onUsage: value => { usage = value },
    })
  } else throw Error('未知召回方式')
  signal.throwIfAborted()
  return { rows, usage, ms: Math.round(performance.now() - start) }
}

const key = r => r.id + ':' + r.revision
export async function search({ query, auto = false, sync = false, keyword, semantic, sent, count, deliver, signal, log }) {
  const queryId = randomUUID(), seen = new Set()
  const message = (phase, status, text, rows = []) => JSON.stringify({ queryId, query: auto ? undefined : query, phase, status }) + '\n' + text + (rows.length ? '\n' + JSON.stringify(rows) : '')
  function take(rows) {
    const matches = rows.filter(r => {
      if (r.status !== 'active' || seen.has(key(r)) || (auto && sent.has(key(r)))) return false
      seen.add(key(r)); sent.add(key(r)); return true
    })
    count(matches, auto)
    return matches
  }
  const result = semantic && Promise.resolve().then(semantic).then(rows => ({ rows }), error => ({ error }))
  async function finish() {
    if (!result) return message('语义', '不可用', '未配置语义召回模型。')
    const { rows, error } = await result
    if (signal.aborted) return null
    if (error) {
      log('语义召回失败 ' + error.message)
      return auto ? null : message('语义', '查询失败', '语义查询失败，不能据此判断有无记忆。' + error.message)
    }
    const matches = take(rows)
    if (auto && !matches.length) return null
    return message('语义', '完整结果', matches.length ? '语义召回结果，已去重。历史资料仅供核实。' : '无新增命中，不能据此判断记忆库为空。', matches)
  }
  if (sync) return finish()
  let fast = [], failed = false
  try { fast = await keyword(query) } catch (e) { failed = true; log('关键词召回失败 ' + e.message) }
  if (signal.aborted) return null
  const hits = take(localHits(fast))
  // Publish semantic additions only after the caller receives the local result.
  if (result) setImmediate(() => void finish().then(text => { if (text && !signal.aborted) deliver(text) }).catch(e => log(e.message)))
  if (auto && !hits.length) return null
  const note = failed ? '本地关键词查询失败。' : hits.length ? '以下是本地混合检索匹配的历史资料，可能误匹配或遗漏，请核实适用性。' : '本地检索未命中可直接提供的条目，不能据此判断没有相关记忆。'
  const state = result ? '语义召回正在后台进行，稍后按相同查询 ID 异步补充新增结果，无需轮询也无需 sleep/wait_agent 等形式阻塞等待。' : '未配置语义模型，本次查询已结束。'
  return message('本地', result ? '进行中' : failed ? '查询失败' : '已结束', note + state, hits)
}
