import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import runtime from './runtime/inference.cjs'

import { createHash } from 'node:crypto'
const root = new URL('./models/tiny27/', import.meta.url)
const tokenizerData = readFileSync(new URL('tokenizer.json',root))
const modelPath = fileURLToPath(new URL('model.onnx',root))
export const model = createHash('sha256').update('tiny-v1').update(tokenizerData).update(readFileSync(modelPath)).digest('hex')
export async function encoder() {
  const { ort, Tokenizer } = runtime
  const tokenizer = new Tokenizer(JSON.parse(tokenizerData.toString()), {})
  const session = await ort.InferenceSession.create(modelPath, {
    executionProviders: ['cpu'], intraOpNumThreads: 2, interOpNumThreads: 1,
  })
  async function encode(text) {
    if (!text.trim() || text.length > 16384) return null
    const { ids } = tokenizer.encode(text)
    if (ids.length > 512 || ids.length <= 2) return null
    return infer(ids)
  }
  async function chunks(text) {
    const result=[]
    // Split before tokenization on exceptionally large inputs to bound tokenizer work.
    for (let start=0;start<text.length;) {
      let end=Math.min(start+16384,text.length)
      if (end<text.length && /[\uD800-\uDBFF]/.test(text[end-1])) end--
      const {ids}=tokenizer.encode(text.slice(start,end))
      start=end
      for (let i=1;i<ids.length-1;i+=510) {
        result.push(await infer([ids[0],...ids.slice(i,Math.min(i+510,ids.length-1)),ids.at(-1)]))
      }
    }
    return result
  }
  async function infer(ids) {
    const input_ids = new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [ids.length])
    const output = await session.run({ input_ids })
    const v = output[session.outputNames[0]].data
    if (v.length !== 512 || !v.every(Number.isFinite)) throw Error('Tiny 向量异常')
    return v
  }
  await encode('预热')
  return { encode, chunks, close: () => session.release() }
}

export function pack(v) {
  const buf = Buffer.alloc(1024), view = new DataView(buf.buffer, buf.byteOffset)
  for (let i=0;i<512;i++) view.setFloat16(i*2,v[i],true)
  return buf
}
export function unpack(buf) {
  const view = new DataView(buf.buffer,buf.byteOffset,buf.byteLength)
  return Float32Array.from({length:512},(_,i)=>view.getFloat16(i*2,true))
}
export function similarity(a,b) {
  let dot=0
  for (let i=0;i<512;i++) dot+=a[i]*b[i]
  return dot
}