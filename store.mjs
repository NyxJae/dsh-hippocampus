import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { existsSync } from 'node:fs'
import { indexMemory, initializeKeywords, keywordQuery } from './keyword.mjs'

function text(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name}必须为非空字符串`)
  return value.trim()
}

function strings(values, name) {
  if (!Array.isArray(values)) throw new Error(`${name}必须为字符串数组`)
  return [...new Set(values.map((v) => text(v, name)))]
}

function expiry(owner, ttlMs, now) {
  text(owner, '租约标识')
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error('租期必须为正整数')
  return now + ttlMs
}

const unpack = (record) => ({ workspaces: [], ...JSON.parse(record.snapshot) })

export function visibleLinks(rows, current = rows) {
  const live = new Set(current.filter(r => r.status !== 'archived').map(r => r.id))
  return rows.map(r => ({ ...r,
    relations: r.status === 'archived' || !live.has(r.id) ? [] : (r.relations ?? []).filter(id => live.has(id)),
  }))
}


export class Store {
  #db

  constructor(path, { reader = false } = {}) {
    if (!isAbsolute(path)) throw new Error('记忆库必须使用绝对路径')
    if (reader && !existsSync(path)) throw new Error('记忆库不存在')
    this.#db = new DatabaseSync(path)
    try {
      if (reader) {
        this.#db.exec('PRAGMA busy_timeout=0')
        return
      }
      this.#db.exec('PRAGMA busy_timeout=5000')
      this.#write(() => {
        const tables = this.#db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()
        if (tables.length && !tables.some((t) => t.name === 'hippocampus_state')) {
          throw new Error('所选文件已有其他 SQLite 数据，请选择海马体记忆库或新文件')
        }
        this.#db.exec(`
          CREATE TABLE IF NOT EXISTS hippocampus_state (
            id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL,
            processed INTEGER NOT NULL, owner TEXT, expires INTEGER NOT NULL, baseline INTEGER NOT NULL
          );
          INSERT OR IGNORE INTO hippocampus_state(id,generation,processed,expires,baseline) VALUES(1,0,0,0,0);
          CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS tiny_cache (id TEXT PRIMARY KEY, model TEXT NOT NULL, vector BLOB NOT NULL);
          CREATE TABLE IF NOT EXISTS tiny_clock (id INTEGER PRIMARY KEY, seq INTEGER NOT NULL);
          INSERT OR IGNORE INTO tiny_clock VALUES(1,0);
          CREATE TRIGGER IF NOT EXISTS tiny_insert AFTER INSERT ON memories BEGIN
            UPDATE tiny_clock SET seq=seq+1 WHERE id=1;
          END;
          CREATE TRIGGER IF NOT EXISTS tiny_update AFTER UPDATE OF snapshot ON memories BEGIN
            UPDATE tiny_clock SET seq=seq+1 WHERE id=1;
            DELETE FROM tiny_cache WHERE id=OLD.id AND
              json_extract(OLD.snapshot,'$.title','$.tags','$.content') IS NOT json_extract(NEW.snapshot,'$.title','$.tags','$.content');
          END;
          CREATE TRIGGER IF NOT EXISTS tiny_delete AFTER DELETE ON memories BEGIN
            DELETE FROM tiny_cache WHERE id=OLD.id;
            UPDATE tiny_clock SET seq=seq+1 WHERE id=1;
          END;
          CREATE TABLE IF NOT EXISTS recall_stats (
            id TEXT PRIMARY KEY, auto INTEGER NOT NULL, manual INTEGER NOT NULL, last TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS review_clock (id INTEGER PRIMARY KEY CHECK(id=1), finished INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS revisions (
            id TEXT NOT NULL, revision INTEGER NOT NULL, snapshot TEXT NOT NULL,
            PRIMARY KEY(id,revision)
          );
        `)
        initializeKeywords(this.#db)
      })
      this.#db.exec('PRAGMA journal_mode=WAL')
    } catch (error) {
      this.close()
      throw error
    }
  }

  close() {
    this.#db.close()
  }

  #write(fn) {
    try {
      this.#db.exec('BEGIN IMMEDIATE')
      const result = fn()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
      if (error.errcode === 5) throw new Error('记忆库繁忙，等待锁超时，请稍后重试', { cause: error })
      throw error
    }
  }

  recallCandidates(sessionId = null) {
    return this.#db.prepare(`SELECT snapshot FROM memories m
      WHERE json_extract(snapshot,'$.status') <> 'archived'
        AND NOT EXISTS (SELECT 1 FROM json_each(m.snapshot,'$.sources') WHERE value=?)
      ORDER BY rowid DESC`).all(sessionId).map(unpack)
  }

  list() {
    return this.#db.prepare('SELECT snapshot FROM memories ORDER BY rowid DESC').all().map(unpack)
  }

  // Resolve links in the same read snapshot, visiting only the listed peers by primary key.
  #visible(sql, ...args) {
    return this.#db.prepare(`WITH hits AS MATERIALIZED (${sql})
      SELECT h.snapshot, (SELECT json_group_array(peer.id)
        FROM json_each(h.snapshot,'$.relations') AS link
        CROSS JOIN memories AS peer ON peer.id=link.value
        WHERE json_extract(peer.snapshot,'$.status') IN ('active','pinned')) AS links
      FROM hits h ORDER BY h.score, h.rowid DESC`).all(...args)
      .map(r => ({ ...unpack(r), relations: JSON.parse(r.links) }))
  }

  pinned() {
    return this.#visible(`SELECT rowid,snapshot,0 AS score FROM memories
      WHERE json_extract(snapshot,'$.status')='pinned'`)
  }

  keyword(query, sessionId = null) {
    const match = keywordQuery(query)
    if (!match) return []
    return this.#visible(`SELECT m.rowid,m.snapshot,bm25(memory_fts,6,4,1) AS score
      FROM memory_fts CROSS JOIN memories m ON m.rowid=memory_fts.rowid
      WHERE memory_fts MATCH ? AND json_extract(m.snapshot,'$.status')='active'
        AND NOT EXISTS (SELECT 1 FROM json_each(m.snapshot,'$.sources') WHERE value=?)
      ORDER BY score,m.rowid DESC LIMIT 3`, match, sessionId)
  }

  vectorHits(picks, sessionId = null) {
    if (!picks.length) return []
    return this.#visible(`SELECT m.rowid,m.snapshot,p.key AS score FROM json_each(?) p
      JOIN memories m ON m.id=json_extract(p.value,'$.id')
      LEFT JOIN tiny_cache c ON c.id=m.id AND c.model=json_extract(p.value,'$.model')
      WHERE (c.id IS NOT NULL OR json_extract(p.value,'$.model') IS NULL)
        AND json_extract(m.snapshot,'$.status')='active' AND json_extract(m.snapshot,'$.revision')=json_extract(p.value,'$.revision')
        AND NOT EXISTS (SELECT 1 FROM json_each(m.snapshot,'$.sources') WHERE value=?)`, JSON.stringify(picks), sessionId)
  }

  listWithStats() {
    return this.#db.prepare(`SELECT m.snapshot, s.auto, s.manual, s.last FROM memories m
      LEFT JOIN recall_stats s ON m.id=s.id ORDER BY m.rowid DESC`).all().map((r) => ({
        ...unpack(r), autoRecallCount: r.auto ?? 0, manualRecallCount: r.manual ?? 0,
        recallCount: (r.auto ?? 0) + (r.manual ?? 0), lastRecalledAt: r.last,
      }))
  }

  recordRecall(matches, auto) {
    if (!matches.length) return
    this.#write(() => {
      const hit = this.#db.prepare(`INSERT INTO recall_stats(id, auto, manual, last)
        SELECT id, ?, ?, ? FROM memories WHERE id=? AND json_extract(snapshot,'$.revision')=?
        AND json_extract(snapshot,'$.status')='active'
        ON CONFLICT(id) DO UPDATE SET auto=auto+excluded.auto, manual=manual+excluded.manual,
          last=max(last,excluded.last)`)
      const now = new Date().toISOString()
      for (const [id, revision] of new Map(matches.map(r => [r.id, r.revision])))
        hit.run(Number(auto), Number(!auto), now, id, revision)
    })
  }

  history(id) {
    return this.#db
      .prepare('SELECT snapshot FROM revisions WHERE id=? ORDER BY revision DESC')
      .all(text(id, 'ID'))
      .map(unpack)
  }

  purgeArchived(refs) {
    if (!Array.isArray(refs) || !refs.length) throw Error('请先选择归档记忆')
    return this.#write(() => {
      const ids = new Set(refs.map((r) => text(r.id, 'ID')))
      const rows = this.list()
      const byId = new Map(rows.map((row) => [row.id, row]))
      if (
        ids.size !== refs.length ||
        refs.some(({ id, revision }) => {
          const row = byId.get(id)
          return row?.status !== 'archived' || row.revision !== revision
        })
      )
        throw Error('归档记忆已变化，整批未删除，请刷新后重新选择')
      const drop = this.#db.prepare('DELETE FROM memories WHERE id=?')
      const revisions = this.#db.prepare('DELETE FROM revisions WHERE id=?')
      const stats = this.#db.prepare('DELETE FROM recall_stats WHERE id=?')
      for (const id of ids) {
        drop.run(id)
        revisions.run(id)
        stats.run(id)
      }
      // Old snapshots must never restore a link to a permanently deleted row.
      const scrub = this.#db.prepare('UPDATE revisions SET snapshot=? WHERE id=? AND revision=?')
      const save = this.#db.prepare('UPDATE memories SET snapshot=? WHERE id=?')
      const record = this.#db.prepare('INSERT INTO revisions(id,revision,snapshot) VALUES(?,?,?)')
      const linked = (r) => r.relations.some((id) => ids.has(id))
      const unlink = (r) => {
        r.relations = r.relations.filter((id) => !ids.has(id))
      }
      for (const row of this.#db
        .prepare("SELECT snapshot FROM revisions WHERE json_array_length(snapshot,'$.relations')>0")
        .all()
        .map(unpack)) {
        if (!linked(row)) continue
        unlink(row)
        scrub.run(JSON.stringify(row), row.id, row.revision)
      }
      for (const row of rows) {
        if (ids.has(row.id) || !linked(row)) continue
        unlink(row)
        row.revision++
        row.modifiedAt = new Date().toISOString()
        save.run(JSON.stringify(row), row.id)
        record.run(row.id, row.revision, JSON.stringify(row))
      }
      this.#db.exec('UPDATE hippocampus_state SET generation=generation+1 WHERE id=1')
      return ids.size
    })
  }

  changed() {
    return !!this.#db
      .prepare('SELECT generation > processed AS dirty FROM hippocampus_state WHERE id=1')
      .get().dirty
  }

  reviewDue(days, now = Date.now()) {
    if (this.changed()) return true
    if (!days) return false
    const last = this.#db.prepare('SELECT finished FROM review_clock WHERE id=1').get()
    if (last && now - last.finished < days * 86400000) return false
    return !!this.#db.prepare(`SELECT 1 FROM memories WHERE json_extract(snapshot,'$.status')='active' LIMIT 1`).get()
  }

  acquire(owner, ttlMs) {
    return this.#write(() => {
      const now = Date.now()
      return !!this.#db
        .prepare(
          `UPDATE hippocampus_state SET owner=?, expires=?, baseline=generation
        WHERE id=1 AND expires<=?`,
        )
        .run(owner, expiry(owner, ttlMs, now), now).changes
    })
  }

  renew(owner, ttlMs) {
    return this.#write(() => {
      const now = Date.now()
      return !!this.#db
        .prepare(
          `UPDATE hippocampus_state SET expires=?
        WHERE id=1 AND owner=? AND expires>?`,
        )
        .run(expiry(owner, ttlMs, now), owner, now).changes
    })
  }

  release(owner, success) {
    // Only acknowledge external writes visible when this lease was acquired.
    return this.#write(() => {
      const now = Date.now()
      const released = this.#db.prepare(`UPDATE hippocampus_state SET owner=NULL, expires=0,
        processed=CASE WHEN ? THEN baseline ELSE processed END
        WHERE id=1 AND owner=? AND expires>?`).run(Number(success === true), owner, now).changes
      if (released && success === true)
        this.#db.prepare('INSERT OR REPLACE INTO review_clock VALUES(1, ?)').run(now)
      return !!released
    })
  }

  apply(op, { actor, sessionId, workspace, owner, journal, verifiedSource }) {
    const { action } = op
    const user = actor === 'user'
    const agent = actor === 'agent'
    if (!user && !agent && !(['extract', 'main'].includes(actor) && action === 'create')) {
      throw new Error('当前角色没有此操作权限')
    }
    if (agent && typeof op.content === 'string' && /来源会话[：:\s`]*session-[0-9a-f-]{36}/i.test(op.content))
      throw Error('正文请省略来源会话编号，拆分时用 origins 继承来源')
    const restoring = agent && action === 'restore' && owner && journal?.owner === owner &&
      journal.archived.has(op.id) && journal.archived.get(op.id) === op.revision
    if (!user && !restoring && !['create', 'edit', 'archive', 'merge'].includes(action))
      throw new Error('后台不能置顶或恢复记忆')
    if (!user && !agent && op.relations !== undefined) throw new Error('保存记忆不能修改关联')
    const changes = []
    const result = this.#write(() => {
      if (
        agent &&
        owner !== undefined &&
        !this.#db
          .prepare('SELECT 1 FROM hippocampus_state WHERE id=1 AND owner=? AND expires>?')
          .get(owner, Date.now())
      )
        throw new Error('整理租约已失效')

      const now = new Date().toISOString()
      const pending = new Map()
      const lookup = this.#db.prepare('SELECT snapshot FROM memories WHERE id=?')
      function load(id) {
        id = text(id, 'ID')
        if (pending.has(id)) return pending.get(id)
        const record = lookup.get(id)
        if (!record) throw new Error(`记忆不存在 ${id}`)
        const row = unpack(record)
        if (!user && row.status !== 'active' && !(restoring && id === op.id && row.status === 'archived'))
          throw new Error('后台不能修改置顶或归档记忆，请重新读取')
        pending.set(id, row)
        return row
      }
      function checked(ref) {
        const row = load(ref.id)
        if (row.revision !== ref.revision) throw new Error('记忆版本冲突，请重新读取')
        return row
      }
      const archived = id => (pending.get(id) ?? unpack(lookup.get(id))).status === 'archived'
      function link(row, ids) {
        const next = strings(ids, '关联')
        // A visible-only edit must not erase links that are paused by archival.
        if (action !== 'revert') {
          for (const id of row.relations) {
            if ((row.status === 'archived' || archived(id)) && !next.includes(id)) next.push(id)
          }
        }
        if (next.includes(row.id)) throw new Error('不能关联自身')
        for (const id of row.relations) {
          if (!next.includes(id)) {
            const peer = load(id)
            peer.relations = peer.relations.filter((x) => x !== row.id)
          }
        }
        for (const id of next) {
          if (!row.relations.includes(id)) load(id).relations.push(row.id)
        }
        row.relations = next
      }

      let row
      if (action === 'create') {
        const title = text(op.title, '标题')
        const content = text(op.content, '正文')
        const tags = strings(op.tags === undefined ? [] : op.tags, '标签')
        const duplicate = this.#db
          .prepare(
            `SELECT snapshot FROM memories
          WHERE json_extract(snapshot,'$.content')=? AND json_extract(snapshot,'$.status')<>'archived' LIMIT 1`,
          )
          .get(content)
        const origins = []
        if (agent) {
          if (!Array.isArray(op.origins) || !op.origins.length) throw Error('请用 origins 指定拆分原条目和版本')
          for (const ref of op.origins) {
            const source = lookup.get(text(ref.id, '原条目 ID'))
            if (!source) throw Error('拆分原条目不存在')
            const original = unpack(source)
            if (original.status !== 'active' || original.revision !== ref.revision) throw Error('拆分来源状态或版本冲突')
            origins.push(original)
          }
          if (duplicate) throw Error('正文已存在，请核对后合并来源')
        }
        if (duplicate) return unpack(duplicate)
        row = {
          id: randomUUID(),
          title,
          content,
          tags,
          status: 'active',
          revision: 0,
          createdAt: now,
          updatedAt: now,
          modifiedAt: now,
          sources: agent ? [...new Set(origins.flatMap(r => r.sources))] : sessionId ? [text(sessionId, '来源会话')] : [],
          workspaces: agent ? [...new Set(origins.flatMap(r => r.workspaces))] : user ? strings(op.workspaces ?? [], '来源工作区') : workspace ? [text(workspace, '来源工作区')] : [],
          relations: [],
        }
        pending.set(row.id, row)
        if (op.relations !== undefined) link(row, op.relations)
      } else {
        row = checked(op)
        switch (action) {
          case 'edit':
          case 'merge': {
            if (op.title !== undefined) row.title = text(op.title, '标题')
            if (op.content !== undefined) {
              const content = text(op.content, '正文')
              if (user && action === 'edit' && content !== row.content) row.updatedAt = now
              row.content = content
            }
            if (op.tags !== undefined) row.tags = strings(op.tags, '标签')
            if (action === 'edit') {
              if (user && op.workspaces !== undefined) row.workspaces = strings(op.workspaces, '来源工作区')
              // Only a trusted maintenance caller can supply a verified source, never tool arguments.
              if (user && verifiedSource) {
                if (row.status !== 'active' || row.sources.length || row.workspaces.length) throw Error('来源已变化')
                const source = text(verifiedSource.sessionId, '来源会话')
                const suffix = '来源会话 `' + source + '`。'
                if (!row.content.endsWith(suffix)) throw Error('原文来源不匹配')
                row.content = text(row.content.slice(0, -suffix.length), '正文')
                row.sources = [source]
                row.workspaces = [text(verifiedSource.workspace, '工作区')]
              }
              if (op.relations !== undefined) link(row, op.relations)
              break
            }
            if (!Array.isArray(op.others) || !op.others.length) throw new Error('请指定合并来源')
            const others = op.others.map(checked)
            const group = new Set([row, ...others])
            if (group.size !== others.length + 1 || [...group].some((r) => r.status !== 'active')) {
              throw new Error('只能合并不同的普通记忆')
            }
            const ids = [...group].map((r) => r.id)
            const links = strings(op.relations === undefined ? row.relations : op.relations, '关联')
            for (const other of others) {
              links.push(...other.relations.filter(id => !archived(id)))
              row.sources = [...new Set([...row.sources, ...other.sources])]
              row.workspaces = [...new Set([...row.workspaces, ...other.workspaces])]
              if (other.updatedAt > row.updatedAt) row.updatedAt = other.updatedAt
              if (op.tags === undefined) row.tags = [...new Set([...row.tags, ...other.tags])]
              if (op.content === undefined && row.content !== other.content)
                row.content += '\n\n' + other.content
              link(other, [])
              other.status = 'archived'
            }
            link(
              row,
              links.filter((id) => !ids.includes(id)),
            )
            break
          }
          case 'revert': {
            if (!Number.isSafeInteger(op.targetRevision)) throw new Error('请选择历史版本')
            const record = this.#db
              .prepare('SELECT snapshot FROM revisions WHERE id=? AND revision=?')
              .get(row.id, op.targetRevision)
            if (!record) throw new Error('历史版本不存在')
            const saved = unpack(record)
            link(row, saved.relations)
            Object.assign(row, saved, { revision: row.revision })
            break
          }
          case 'pin':
          case 'unpin':
          case 'archive':
          case 'restore': {
            const allowed = {
              pin: ['active'],
              unpin: ['pinned'],
              archive: ['active', 'pinned'],
              restore: ['archived'],
            }
            if (!allowed[action].includes(row.status)) throw new Error('当前状态不允许此操作')
            row.status = action === 'archive' ? 'archived' : action === 'pin' ? 'pinned' : 'active'
            break
          }
          default:
            throw new Error('未知记忆操作')
        }
      }

      const save = this.#db.prepare(`INSERT INTO memories(id,snapshot) VALUES(?,?)
        ON CONFLICT(id) DO UPDATE SET snapshot=excluded.snapshot RETURNING rowid`)
      const remove = this.#db.prepare('DELETE FROM memory_fts WHERE rowid=?')
      const insert = this.#db.prepare('INSERT INTO memory_fts(rowid,tags,title,content) VALUES(?,?,?,?)')
      const record = this.#db.prepare('INSERT INTO revisions(id,revision,snapshot) VALUES(?,?,?)')
      for (const item of pending.values()) {
        if (agent && journal) {
          const before = item.revision ? unpack(lookup.get(item.id)) : null
          changes.push({ before, after: item })
        }
        item.revision++
        item.modifiedAt = now
        const snapshot = JSON.stringify(item)
        const { rowid } = save.get(item.id, snapshot)
        remove.run(rowid)
        if (item.status === 'active') indexMemory(insert, rowid, item)
        record.run(item.id, item.revision, snapshot)
      }
      if (!agent) this.#db.exec('UPDATE hippocampus_state SET generation=generation+1 WHERE id=1')
      return row
    })
    // Publish only committed writes. Rollbacks never grant restore rights.
    if (agent && journal && changes.length) {
      journal.operations.push({ action, id: result.id, origins: action === 'create' ? op.origins.map(r => r.id) : undefined, changes })
      for (const { after } of changes) {
        if (after.status === 'archived') journal.archived.set(after.id, after.revision)
        else journal.archived.delete(after.id)
      }
    }
    return result
  }
}
