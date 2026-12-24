import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const skill = 'hippocampus'
const directory = new URL('./skills/hippocampus/', import.meta.url)
function requested(args) {
  try { return (typeof args === 'string' ? JSON.parse(args) : args)?.name === skill }
  catch { return false }
}
const invoked = event => event.type === 'user/message' && event.data.source?.kind === 'skill-invocation' && event.data.source.name === skill

export function previouslyLoaded(events) {
  const calls = new Set()
  for (const e of events) {
    if (invoked(e)) return true
    if (e.type === 'tool/call' && e.data.name === 'skill' && e.data.callId && requested(e.data.arguments)) calls.add(e.data.callId)
    if (e.type === 'tool/result' && calls.delete(e.data.message?.toolCallId) && !e.data.message.isError) return true
  }
  return false
}

export function installGate(ctx, primary, definitions) {
  const markdown = readFileSync(new URL('SKILL.md', directory), 'utf8')
  const content = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
  ctx.inject(['skills'], scope => {
    scope.skills.register({
      name: skill, source: 'bundled', content,
      description: '仅当用户明确要求管理记忆库（查看列表、编辑、合并、归档、恢复、关联等）或了解海马体记忆系统时加载。日常记住和回忆直接用 memory_save 和 memory_search，不加载此技能。',
      resourceBase: { kind: 'directory', path: fileURLToPath(directory) },
    })
  })
  const unlocked = new WeakSet()
  function enable(agent) {
    if (!agent || !primary(agent.session) || unlocked.has(agent)) return
    const remove = []
    try {
      for (const definition of definitions) remove.push(agent.ctx.tools.register(definition))
      unlocked.add(agent)
    } catch (error) {
      for (const dispose of remove) dispose()
      throw error
    }
  }
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (exec.name === 'skill' && !result.isError && requested(exec.arguments)) enable(exec.agent)
    return decision
  })
  ctx.on('session/event', (session, e) => { if (invoked(e)) enable(ctx.agents.get(session.id)) })
  ctx.on('agent/created', ({ agent }) => {
    if (primary(agent.session) && previouslyLoaded(agent.session.snapshotEvents())) enable(agent)
  })
  return agent => unlocked.has(agent) && primary(agent.session)
}
