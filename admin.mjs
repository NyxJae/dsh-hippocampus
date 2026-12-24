import { withAge } from './organize.mjs'
import { visibleLinks } from './store.mjs'

const str = { type: 'string' }
const num = { type: 'integer' }
const strings = { type: 'array', items: str }
const ref = { id: { ...str, required: true }, revision: { ...num, required: true } }
const filters = {
  query: { ...str, description: '标题、正文或标签中的文字' },
  tag: { ...str, description: '精确标签' },
  status: { ...str, enum: ['active', 'pinned', 'archived', 'live', 'all'], description: '默认 live，含普通和置顶' },
  ageBand: { ...str, enum: ['under_day', 'day', 'week', 'month', 'quarter', 'year'] },
  minAgeDays: num, minUpdateDays: num, minIdleDays: num, minRecalls: num, maxRecalls: num,
  noRecord: { type: 'boolean', description: 'true 只看无召回记录，false 只看有记录' },
}
const paging = { offset: num, limit: { ...num, description: '每页 1–50 条，默认 10' } }
const listParameters = {
  action: { ...str, enum: ['list', 'stats', 'get', 'history', 'relations'], description: '默认 list。stats 按筛选统计，get 用 ids，历史和关联用 id' },
  ...filters, ...paging,
  sort: { ...str, enum: ['createdAt', 'updatedAt', 'modifiedAt', 'lastRecalledAt', 'recallCount'] },
  order: { ...str, enum: ['asc', 'desc'] },
}
export const inspectParameters = { ...listParameters, id: str, ids: strings }
const edits = { title: str, content: str, tags: strings }
export const manageParameters = {
  action: { ...str, required: true, enum: ['edit', 'merge', 'archive', 'restore', 'pin', 'unpin'] },
  ...ref, ...edits,
  relations: { ...strings, description: 'edit 时替换全部可见关联 ID' },
  others: { type: 'array', items: { type: 'object', properties: ref, additionalProperties: false },
    description: 'merge 时提供被合并的普通记忆及各自当前版本' },
}

function validate(args, fields) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('需要参数对象')
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(fields, key)) throw Error(`不支持参数 ${key}`)
    const spec = fields[key]
    if (spec.type === 'array') {
      if (!Array.isArray(value)) throw Error(`${key} 必须是数组`)
      for (const item of value) {
        if (spec.items.type === 'object') validate(item, ref)
        else if (typeof item !== 'string' || !item.trim()) throw Error(`${key} 需要非空字符串`)
      }
    } else if (spec.type === 'integer') {
      if (!Number.isSafeInteger(value) || value < 0) throw Error(`${key} 必须是非负整数`)
    } else if (typeof value !== spec.type || (spec.type === 'string' && !value.trim())
      || (spec.enum && !spec.enum.includes(value))) throw Error(`${key} 参数无效`)
  }
  for (const [key, spec] of Object.entries(fields)) {
    if (spec.required && !Object.hasOwn(args, key)) throw Error(`缺少 ${key}`)
  }
}

function page(rows, { offset = 0, limit = 10 }) {
  if (limit < 1 || limit > 50) throw Error('limit 范围为 1–50')
  return { total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null,
    rows: rows.slice(offset, offset + limit) }
}

function matches(rows, args) {
  const { status = 'live', query, tag, ageBand, minAgeDays = 0, minUpdateDays = 0, minIdleDays = 0,
    minRecalls = 0, maxRecalls = Number.MAX_SAFE_INTEGER, noRecord } = args
  if (minRecalls > maxRecalls) throw Error('召回次数下限不能超过上限')
  const search = query?.trim().toLowerCase()
  return rows.filter(r => (status === 'all' || (status === 'live' ? r.status !== 'archived' : status === r.status))
    && (!search || [r.title, r.content, ...r.tags].some(v => v.toLowerCase().includes(search)))
    && (!tag || r.tags.includes(tag)) && (!ageBand || r.ageBand === ageBand)
    && r.ageDays >= minAgeDays && r.daysSinceUpdate >= minUpdateDays
    && (r.daysSinceLastRecall ?? r.ageDays) >= minIdleDays
    && (noRecord === undefined || noRecord === (r.lastRecalledAt === null))
    && r.recallCount >= minRecalls && r.recallCount <= maxRecalls)
}

export function inspectMemories(store, args = {}) {
  const { action = 'list', id, ids, sort = 'modifiedAt', order = 'desc' } = args
  const spec = { action: inspectParameters.action }
  if (action === 'history' || action === 'relations') {
    validate(args, { ...spec, id: ref.id, ...paging })
    if (action === 'history') return page(store.history(id), args)
  } else if (action === 'get') {
    validate(args, { ...spec, ids: { ...strings, required: true } })
    if (!ids.length || ids.length > 50) throw Error('请提供 1–50 个 ID')
  } else validate(args, action === 'stats' ? { ...spec, ...filters } : listParameters)

  const now = Date.now()
  const rows = visibleLinks(store.listWithStats()).map(r => withAge(r, now))
  if (action === 'get' || action === 'relations') {
    const byId = new Map(rows.map(r => [r.id, r]))
    if (action === 'relations') {
      const row = byId.get(id)
      if (!row) throw Error('记忆不存在')
      return page(row.relations.map(key => byId.get(key)), args)
    }
    const keys = [...new Set(ids)]
    return { rows: keys.filter(key => byId.has(key)).map(key => byId.get(key)), missing: keys.filter(key => !byId.has(key)) }
  }
  const selected = matches(rows, args)
  if (action === 'stats') {
    const counts = { active: 0, pinned: 0, archived: 0, autoRecallCount: 0, manualRecallCount: 0, noRecord: 0 }
    for (const r of selected) {
      counts[r.status]++
      counts.autoRecallCount += r.autoRecallCount
      counts.manualRecallCount += r.manualRecallCount
      if (!r.lastRecalledAt) counts.noRecord++
    }
    return { total: selected.length, ...counts, recallCount: counts.autoRecallCount + counts.manualRecallCount }
  }
  selected.sort((a, b) => {
    const x = a[sort], y = b[sort]
    if ((x === null) !== (y === null)) return x === null ? 1 : -1
    return x === y ? a.id.localeCompare(b.id) : (x < y ? -1 : 1) * (order === 'asc' ? 1 : -1)
  })
  return page(selected, args)
}

export function manageMemory(store, args) {
  const { action, id, revision } = args
  const fields = { action: manageParameters.action, ...ref }
  if (action === 'edit') Object.assign(fields, edits, { relations: manageParameters.relations })
  if (action === 'merge') Object.assign(fields, edits, { others: { ...manageParameters.others, required: true } })
  validate(args, fields)
  const op = { action, id, revision }
  for (const key of ['title', 'content', 'tags', 'relations']) {
    if (Object.hasOwn(args, key)) op[key] = args[key]
  }
  if (action === 'edit' && !['title', 'content', 'tags', 'relations'].some(k => Object.hasOwn(op, k))) throw Error('请选择需要编辑的字段')
  if (action === 'merge') op.others = args.others.map(({ id, revision }) => ({ id, revision }))
  const row = store.apply(op, { actor: 'user' })
  return { id: row.id, revision: row.revision, status: row.status }
}
