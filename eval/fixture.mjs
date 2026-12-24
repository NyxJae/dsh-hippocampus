import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../store.mjs'
import { searchService } from '../search.mjs'

export function fixture() {
  const path=join(mkdtempSync(join(tmpdir(),'hippocampus-tiny-')),'test.db')
  const store=new Store(path)
  const apply=(action,props)=>store.apply({action,...props},{actor:'user'})
  const create=(title,content=title)=>apply('create',{title,content,tags:[]})
  return {path,store,apply,create}
}
export function start(path) {
  const controller=new AbortController()
  const updates=[],waiters=[]
  const service=searchService(path,controller.signal,console.info,m=>{
    if (waiters.length) waiters.shift()(m)
    else updates.push(m)
  })
  const next=()=>new Promise((resolve,reject)=>{
    if(updates.length) return resolve(updates.shift())
    const timer=setTimeout(()=>reject(Error('等待向量缓存超时')),25000)
    waiters.push(m=>{clearTimeout(timer);resolve(m)})
  })
  return {service,next,close:()=>controller.abort()}
}