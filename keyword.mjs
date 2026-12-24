const stop = new Set('the an and or to of is it for on in as be this that you my me please help find search remember about what how do can we are was with from memory memories'.split(' '))
const filler = /帮我|给我|我们|你们|请问|一下|这个|那个|这些|那些|什么|怎么|如何|为什么|是否|可以|需要|之前|以前|刚才|现在|相关|关于|有没有|还有|记得|记忆|回忆|查找|查询|搜索|看看|告诉|说过|帮忙|继续|好的|谢谢|[的吗呢我你]|请(?!求)/gu
const words = /\p{Script=Han}+|[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\+\+|#)?/giu
const camelBoundary = /(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/g

// Split queries only. Existing FTS indexes still contain every adjacent pair.
const weak = ['优化', '本地', '方法', '按照', '这种', '类似', '即可']
const vocabulary = ['关键词', '分词', '词库', '算法', '召回', '海马体', '冷启动', '语义', '缓存', '节假日']
const boundaries = new RegExp(`(${[...vocabulary, ...weak].join('|')})`, 'gu')

function* pairsOf(text) {
  let previous
  for (const char of text) {
    if (previous) yield previous + char
    previous = char
  }
}

function* chineseQuery(raw) {
  for (const part of raw.split(filler)) {
    const runs = part.split(boundaries).filter(Boolean)
    for (const run of runs) {
      if (weak.includes(run)) continue
      yield* pairsOf(run)
      if (run.length >= 3 && run.length <= 8) yield [...pairsOf(run)].join(' ')
    }
    // A cross-boundary pair can contribute only inside the complete phrase.
    if (runs.length > 1 && part.length <= 8 && !runs.some(run => weak.includes(run)))
      yield [...pairsOf(part)].join(' ')
  }
}


// Preserve complete identifiers, including punctuation. Component searches can still find them.
function* tokens(text, query) {
  for (const [raw] of text.normalize('NFKC').matchAll(words)) {
    if (/^\p{Script=Han}/u.test(raw)) {
      yield* query ? chineseQuery(raw) : pairsOf(raw)
      continue
    }
    if (raw.length > 96) continue
    const word = raw.toLowerCase()
    if (/[._+#-]/.test(word)) {
      const version = word.replace(/^v(?=\d+\.\d)/, '')
      yield 'tech' + Buffer.from(version).toString('hex')
      if (query) continue
    }
    for (const part of raw.split(/[._+#-]/)) {
      const components = query ? [] : part.split(camelBoundary)
      for (const value of components.length > 1 ? [part, ...components] : [part]) {
        const key = value.toLowerCase()
        if (key.length >= 2 && /[a-z]/.test(key) && !stop.has(key)) yield key
      }
    }
  }
}

export function keywordQuery(text) {
  // Reserve half the budget for the final question after a long paste.
  const long = text.length > 2048
  const head = [...tokens(long ? text.slice(0, 1024) : text, true)]
  const tail = long ? [...tokens(text.slice(-1024), true)] : head
  const selected = long || head.length > 24 ? [...head.slice(0, 12), ...tail.slice(-12)] : head
  const terms = new Set(selected)
  // An ordered English phrase gets an extra BM25 match alongside the individual terms.
  if (!long && head.length >= 2 && head.length <= 6 && head.every(term => /^[a-z0-9]+$/.test(term)))
    terms.add(head.join(' '))
  return [...terms].map(term => `"${term}"`).join(' OR ')
}

export function indexMemory(insert, rowid, row) {
  const field = value => [...tokens(value, false)].join(' ')
  insert.run(rowid, field(row.tags.join(' ')), field(row.title), field(row.content))
}

export function initializeKeywords(db) {
  db.exec(`CREATE INDEX IF NOT EXISTS memories_status ON memories(json_extract(snapshot,'$.status'))`)
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_fts'").get()) return
  db.exec('CREATE VIRTUAL TABLE memory_fts USING fts5(tags,title,content)')
  const insert = db.prepare('INSERT INTO memory_fts(rowid,tags,title,content) VALUES(?,?,?,?)')
  const active = db.prepare(`SELECT rowid,snapshot FROM memories WHERE json_extract(snapshot,'$.status')='active'`)
  for (const { rowid, snapshot } of active.iterate()) indexMemory(insert, rowid, JSON.parse(snapshot))
}
