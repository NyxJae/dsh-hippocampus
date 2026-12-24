import { parentPort, workerData } from 'node:worker_threads'
import { Store } from './store.mjs'
import { setTimeout as delay } from 'node:timers/promises'
const store = new Store(workerData, { reader: true })
parentPort.on('message', async ({ id, type, args }) => {
  try {
    if (type === 'vectors') {
      parentPort.postMessage({ id, rows:store.vectorHits(...args) })
      return
    }
    if (type === 'count') {
      for (let i = 0; ; i++) {
        try { store.recordRecall(...args); break }
        catch (e) {
          if (e.cause?.errcode !== 5 || i >= 20) throw e
          await delay(200)
        }
      }
    }
    const rows = type === 'keyword' ? store.keyword(...args) : type === 'list' ? store.recallCandidates(args[0]) : []
    parentPort.postMessage({ id, rows })
  } catch (e) { parentPort.postMessage({ id, error: e.message }) }
})
