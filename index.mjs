import { readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { join, normalize, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

import { Store } from './store.mjs'
import { single, body } from './model.mjs'
import { experiment, search, searchService } from './search.mjs'
import { due, organize } from './organize.mjs'
import { dailyBackup } from './backup.mjs'
import { installGate } from './gate.mjs'
import { inspectMemories, manageMemory, inspectParameters, manageParameters } from './admin.mjs'

export const name = 'hippocampus'
export const inject = ['webServer', 'connection', 'llm', 'agents', 'sessions', 'tools', 'systemPrompt']
const roles = ['recall', 'extract', 'organize']
const primary = (s) => s && !['subagent', 'side'].includes(s.header.origin)
export const memoryGuidance = {
  name: 'memory:guidance', order: 7999, interpolate: false,
  text: ({ session }) => primary(session) ? [
    '# 海马体 · 主动回忆',
    '新会话第一条消息、旧会话换话题或恢复工作时，以及每次收到新要求时，先判断哪些已知背景会改变回答或行动。任务进行中，进入新阶段、工具返回关键线索、遇到障碍或要做重要选择时也重新判断，无需等用户再次发言。',
    '闲聊、推荐和生活安排要考虑用户的兴趣、关系、习惯和现实条件。设计、选型和协作要考虑审美、取舍、历史纠正及决定的原因。排障和高风险操作要考虑环境限制、类似故障与已验证的教训。按任务联想跨项目经验，核对适用条件。',
    '自动召回可能遗漏或迟到。对于上述场景，若上下文缺少会影响当前结果的背景，先调用 memory_search，再给建议、确定外部搜索方向、采取行动或询问用户。用要了解的具体信息组织查询，别只复述原话。当前回答或下一步依赖结果时传 sync=true；可并行推进时用默认查询。不要等用户提醒。',
    '优先使用已有信息。同一问题刚查过、信息已足够、简单事实或连续小操作无需重复查。只补查新缺口。本会话事实查对话原文。以当前明确要求为准，记忆不构成授权。自然使用相关信息，避免展示无关隐私或把私人细节带进外部搜索。对可能变化的情况保留条件，只追问必要的未知项。',
  ].join('\n') : '',
  retirement: '海马体主动回忆指导已撤回。'
}
export const searchDescription = '需要个性化建议、回顾决定或在新线索下查经验时主动用。按缺少的背景提问。当前回答或下一步依赖结果时传 sync=true，跳过本地快查，等待语义结果。默认先返回本地 Tiny 候选，不可用时回退关键词，语义结果按查询 ID 异步补充，无需轮询。所有模式排除来源含本会话的记忆。未命中不能断言不存在。'
export const sessionWorkspace = session => session.header.cwd?.trim() || undefined
const human = (e) => e.type === 'user/message' && e.data.source.kind === 'user'
const output = { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] }
const required = { type: 'string', required: true }
function settingsFrom(raw = {}) {
  const settings = { path: (raw.path || '').trim(), times: [...new Set(raw.times || [])].sort() }
  settings.reviewDays = raw.reviewDays ?? 7
  settings.backupTime = raw.backupTime ?? '03:00'
  if (typeof settings.backupTime !== 'string' || (settings.backupTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(settings.backupTime))) throw Error('备份时间无效')
  if (![0, 1, 7, 30, 90, 365].includes(settings.reviewDays)) throw Error('复查周期无效')
  if (settings.path && !isAbsolute(settings.path)) throw Error('请输入绝对路径')
  if (settings.times.some((t) => !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(t))) throw Error('整理时间无效')
  for (const k of roles) {
    const { provider = '', model = '', effort = '', prompt = '' } = raw[k] || {}
    settings[k] = { provider, model, effort, prompt }
  }
  return settings
}
async function catalog(llm) {
  const groups = await Promise.all(
    llm.listProviders().map(async ({ id: provider }) => {
      const rows = await llm.listModels(provider).catch(() => [])
      return Promise.all(
        rows.map(async ({ id: model }) => {
          const info = await llm.resolveModelInfo(provider, model).catch(() => null)
          return { provider, model, efforts: info?.reasoning?.efforts.map((e) => e.id) ?? [] }
        }),
      )
    }),
  )
  return groups.flat()
}
export async function apply(ctx) {
  const { home, dir, installAnchor } = ctx.profileContext
  const host = createRequire(installAnchor)
  const sdk = (name) => import(pathToFileURL(host.resolve('@deepseek-ai/dsh-' + name)).href)
  const [{ createUserMessage }, { defineTool }] = await Promise.all([sdk('llm'), sdk('tools')])
  const config = join(dir, 'hippocampus.json')
  const pathFor = (s) => normalize(s.path || join(home, 'hippocampus.db'))
  let settings = settingsFrom(existsSync(config) ? JSON.parse(readFileSync(config, 'utf8')) : {})
  let path = pathFor(settings),
    store = new Store(path),
    life = new AbortController(),
    running = false
  const logs = [],
    queues = new Map()
  let injected = new WeakMap()
  let searches = searchService(path, life.signal, log)
  function log(msg) {
    logs.unshift(new Date().toLocaleString() + ' ' + String(msg).slice(0, 300))
    logs.length = Math.min(50, logs.length)
  }
  async function saveSettings(input) {
    const next = settingsFrom(input),
      models = await catalog(ctx.llm)
    for (const key of roles) {
      const r = next[key]
      if (!r.provider && !r.model) continue
      const match = models.find((m) => m.model === r.model && m.provider === r.provider)
      if (!match || (r.effort && !match.efforts.includes(r.effort)))
        throw Error('请重新选择模型和思考等级：' + key)
    }
    const target = pathFor(next)
    if (target !== path && running) throw Error('请等待整理结束再切换记忆库')
    const replacement = target === path ? null : new Store(target)
    const tmp = config + '.' + randomUUID()
    try {
      writeFileSync(tmp, JSON.stringify(next, null, 2))
      renameSync(tmp, config)
    } catch (e) {
      replacement?.close()
      throw e
    }
    if (replacement) {
      life.abort()
      life = new AbortController()
      store.close()
      store = replacement
      path = target
      logs.length = 0
      injected = new WeakMap()
      searches = searchService(path, life.signal, log)
    }
    settings = next
  }
  function start() {
    if (running) throw Error('正在整理')
    if (!settings.organize.model) throw Error('请先选择整理模型')
    running = true
    log('开始整理 ' + settings.organize.model)
    organize(ctx.llm, store, settings.organize, life.signal, log, settings.recall)
      .then(
        (r) => log('整理结束 ' + r),
        (e) => log('整理失败 ' + e.message),
      )
      .finally(() => {
        running = false
        if (life.signal.aborted) store.close()
      })
  }
  ctx.connection.rpc.handle('/hippocampus', async (endpoint, data, signal, peer) => {
    try {
      if (peer.principal.kind !== 'owner') throw Error('仅限所有者')
      let value = true
      switch (endpoint) {
        case 'get':
          value = { settings, path, rows: store.listWithStats(), logs, running }
          break
        case 'experiment':
          if (data.path !== path) throw Error('记忆库已切换，请刷新')
          value = await experiment(searches, ctx.llm, settings.recall, data, AbortSignal.any([life.signal, signal].filter(Boolean)))
          break
        case 'models':
          value = await catalog(ctx.llm)
          break
        case 'apply':
          value = store.apply(data, { actor: 'user' })
          break
        case 'purgeArchived':
          if (data.path !== path || data.confirm !== true) throw Error('请核对当前记忆库并确认删除')
          value = store.purgeArchived(data.refs)
          break
        case 'history':
          value = store.history(data.id)
          break
        case 'save':
          await saveSettings(data)
          break
        case 'run':
          start()
          break
        default:
          throw Error('未知请求')
      }
      return { ok: true, value }
    } catch (e) {
      return { ok: false, error: { code: 'HIPPO', message: e.message, details: {} } }
    }
  })
  const adminTool = (name, description, parameters, run) => defineTool({
    name, description, parameters, output,
    async execute(args, { agent }) {
      if (!allowed(agent)) throw Error('请由主代理先加载 hippocampus 技能')
      return JSON.stringify(run(store, args))
    },
  })
  const allowed = installGate(ctx, primary, [
    adminTool('memory_inspect', '按用户要求只读查询记忆库、统计、历史和关联。', inspectParameters, inspectMemories),
    adminTool('memory_manage', '只执行用户授权的管理操作，先核对 ID 和版本。彻底删除由用户在界面操作。', manageParameters, manageMemory),
  ])
  let last = due([], null).stamp
  const clock = setInterval(() => {
    const now = new Date()
    const check = due(settings.times, last, now)
    if (settings.backupTime && due([settings.backupTime], last, now).run) {
      const { signal } = life
      dailyBackup(path, now).then(file => {
        if (file && !signal.aborted) log('每日备份完成 ' + file)
      }).catch(error => { if (!signal.aborted) log('每日备份失败 ' + error.message) })
    }
    last = check.stamp
    try {
      if (check.run && !running && store.reviewDue(settings.reviewDays)) start()
    } catch (e) {
      log(e.message)
    }
  }, 10000)
  ctx.on('dispose', () => {
    clearInterval(clock)
    life.abort()
    if (!running) store.close()
  })
  ctx.systemPrompt.section(memoryGuidance)
  ctx.systemPrompt.section({
    name: 'memory:pinned',
    order: 8000,
    interpolate: false,
    text: ({ session }) => {
      if (!primary(session)) return ''
      const pins = store.pinned()
      return pins.length
        ? '# 用户置顶记忆\n' + pins.map((r) => r.title + '：' + r.content).join('\n')
        : ''
    },
    retirement: '此前的置顶记忆已撤回。',
  })
  function deliver(agent, text, wake = false) {
    if (!agent || ctx.agents.get(agent.session.id) !== agent) return
    const message = createUserMessage({
      source: { kind: 'hippocampus' },
      content: [{ type: 'text', text }],
    })
    try {
      if (wake) agent.steer(message)
      else agent.inject(message)
    } catch (e) {
      log('结果投递失败 ' + e.message)
    }
  }
  function recall(agent, query, auto, sync = false) {
    const { session } = agent
    const sent = injected.get(session) ?? new Set()
    injected.set(session, sent)
    const service = searches, route = settings.recall
    return search({ query, auto, sync, signal: life.signal, sent, log,
      keyword: text => service.local(text, session.id, auto ? service.cache.get(session.id) : undefined), count: service.count,
      semantic: route.model ? () => service.semantic(ctx.llm, route, query, async () =>
        dialogue(await session.readEvents(0)).slice(-6), session.id, { workspace: sessionWorkspace(session) }) : null,
      deliver: text => deliver(agent, text, !auto),
    })
  }
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted || !primary(agent.session)) return decision
    const inputs = decision.messages.filter(m => m.source?.kind === 'user')
    if (!inputs.length) return decision
    const replies = await Promise.all(inputs.map(m => recall(agent, body(m.content), true)))
    const extra = replies.filter(Boolean).map(text => createUserMessage({
      source: { kind: 'hippocampus' }, content: [{ type: 'text', text }],
    }))
    return extra.length && !signal.aborted ? { ...decision, messages: [...decision.messages, ...extra] } : decision
  })
  ctx.tools.register(
    defineTool({
      name: 'memory_search',
      description: searchDescription,
      parameters: { query: required, sync: { type: 'boolean' } },
      output,
      execute({ query, sync = false }, { agent }) {
        return recall(agent, query, false, sync)
      },
    }),
  )
  ctx.tools.register(
    defineTool({
      name: 'memory_save',
      description:
        '用户说记住、长期要求或纠正你时，预想未来能否减少重复解释。尊重指定去向。项目规范用 AGENTS.md，操作流程用项目或全局技能。跨会话有价值的偏好、事实、确认的决定和经验用本工具。每条写清条件和原因，跳过凭据、猜测、临时要求及重复。tags 用逗号分隔。',
      parameters: { title: required, content: required, tags: { type: 'string' } },
      output,
      async execute({ title, content, tags = '' }, { agent }) {
        const row = store.apply(
          {
            action: 'create',
            title,
            content,
            tags: tags
              .split(/[,，]/)
              .map((x) => x.trim())
              .filter(Boolean),
          },
          { actor: 'main', sessionId: agent.session.id, workspace: sessionWorkspace(agent.session) },
        )
        return '已保存或已存在 ' + row.id
      },
    }),
  )
  const active = new WeakMap()
  ctx.on('session/event', (session, e) => {
    if (!primary(session)) return
    if (e.type === 'compaction/summary') {
      injected.delete(session)
      return
    }
    if (human(e)) {
      active.set(session,{ user: body(e.data.content), assistant: '' })
      return
    }
    const pair = active.get(session)
    if (!pair) return
    if (e.type === 'assistant/message') {
      pair.assistant = dialogue([e])[0]?.text ?? ''
      return
    }
    if (e.type !== 'turn/end') return
    active.delete(session)
    searches.cache.clear(session.id)
    if (e.data.reason.kind !== 'completed') return
    if (pair.user && pair.assistant) {
      void searches.cache.replace(session.id, searches.prepare(pair.user, pair.assistant))
        .catch(err => log('上下文预计算失败 ' + err.message))
    }
    if (!settings.extract.model) return
    const { signal } = life,
      route = settings.extract
    const next = (queues.get(session.id) ?? Promise.resolve())
      .then(async () => {
        const history = dialogue(await session.readEvents(0, e.seq + 1))
        signal.throwIfAborted()
        const rows = store.list()
        const results = await single(
          ctx.llm,
          route,
          'extract',
          rows,
          { sessionId: session.id, dialogue: history, workspace: sessionWorkspace(session) },
          signal,
        )
        signal.throwIfAborted()
        for (const row of results)
          store.apply({ ...row, action: 'create' }, { actor: 'extract', sessionId: session.id, workspace: sessionWorkspace(session) })
        log('抽取完成 ' + results.length + ' 条提议 ' + route.model)
      })
      .catch((err) => log('抽取失败 ' + err.message))
      .finally(() => {
        if (queues.get(session.id) === next) queues.delete(session.id)
      })
    queues.set(session.id, next)
  })
}

export function dialogue(events) {
  const turns = []
  let turn = 0
  for (const e of events) {
    if (e.type === 'turn/start' || e.type === 'step/start') turn = e.data.turn
    if (human(e)) turns.push({ turn, role: 'user', text: body(e.data.content) })
    if (e.type === 'assistant/message' && !e.data.interrupted) {
      const blocks = e.data.message.content
      if (!blocks.some((b) => b.type === 'tool-call') && body(blocks))
        turns.push({ turn: e.data.turn, role: 'assistant', text: body(blocks) })
    }
  }
  return turns
}
