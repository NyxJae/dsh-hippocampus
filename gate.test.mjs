import test from 'node:test'
import assert from 'node:assert/strict'
import { installGate, previouslyLoaded } from './gate.mjs'
const call = { type:'tool/call', data:{ callId:'x', name:'skill', arguments:{ name:'hippocampus' } } }
const result = isError => ({ type:'tool/result', data:{ message:{toolCallId:'x',isError} } })
test('技能恢复只认配对成功的结果', () => {
  assert.equal(previouslyLoaded([call]), false)
  assert.equal(previouslyLoaded([call,result(true)]), false)
  assert.equal(previouslyLoaded([call,result(false)]), true)
})
test('仅加载成功的主代理获得工具，各会话隔离且不重复注册', async () => {
  const events = {}, ctx = { on(name, fn) { events[name] = fn }, inject(_,fn) { fn({skills:{ register(d){assert.equal(d.name,'hippocampus');assert.ok(d.content.length)} }}) } }
  const agent = (main=true) => { const tools = new Set(); return { session:{main},tools,ctx:{tools:{register(n){assert.ok(!tools.has(n));tools.add(n);return ()=>tools.delete(n)}}} } }
  const a=agent(), b=agent(), sub=agent(false)
  const allowed=installGate(ctx,s=>s.main,['memory_inspect','memory_manage'])
  const load=(agent,isError=false,name='hippocampus')=>events['tools/post-execute']({name:'skill',arguments:{name},agent},{isError},async()=>null)
  await load(a,true);await load(a,false,'other');await load(sub);assert.equal(a.tools.size+sub.tools.size,0)
  await load(a);await load(a);assert.ok(allowed(a));assert.equal(a.tools.size,2);assert.equal(b.tools.size,0);assert.ok(!allowed(b))
  b.session.snapshotEvents=()=>[call,result(false)];events['agent/created']({agent:b});assert.ok(allowed(b))
})
