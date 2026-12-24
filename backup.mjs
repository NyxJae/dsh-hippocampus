import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'

const snapshot = 'hippocampus.sqlite'

function localDay(now) {
  if (!Number.isFinite(now.getTime())) throw new RangeError('无效的备份日期')
  const pad = n => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

// Bind ownership to the original file so replacing a snapshot with a manual copy opts it out.
function marker(file) {
  const { ino, birthtimeNs, size, mtimeNs } = statSync(file, { bigint: true })
  return `.hippocampus-${ino}-${birthtimeNs}-${size}-${mtimeNs}`
}

function rotate(root) {
  let retained = 0
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name))) {
    if (!entry.isDirectory() || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(entry.name)) continue
    const folder = join(root, entry.name)
    const file = join(folder, snapshot)
    const files = readdirSync(folder, { withFileTypes: true })
    if (!files.some(item => item.isFile() && item.name === snapshot)) continue
    const receipt = marker(file)
    if (!files.some(item => item.isFile() && item.name === receipt)) continue
    if (++retained <= 3) continue
    unlinkSync(file)
    unlinkSync(join(folder, receipt))
    if (files.length === 2) rmdirSync(folder)
  }
}

export async function dailyBackup(path, now = new Date()) {
  const source = realpathSync(path)
  const root = `${source}.backups`
  const folder = join(root, localDay(now))
  const result = join(folder, snapshot)
  if (existsSync(result)) return null
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const staging = mkdtempSync(join(root, '.pending-'))
  const file = join(staging, snapshot)
  let published = false
  try {
    const db = new DatabaseSync(source, { readOnly: true })
    try {
      await backup(db, file)
    } finally {
      db.close()
    }
    const copy = new DatabaseSync(file)
    try {
      copy.exec('PRAGMA journal_mode=DELETE')
      const checks = copy.prepare('PRAGMA integrity_check').all()
      if (checks.length !== 1 || checks[0].integrity_check !== 'ok') throw new Error('记忆库备份完整性校验失败')
    } finally {
      copy.close()
    }
    writeFileSync(join(staging, marker(file)), '')
    // Renaming a directory cannot replace another process's non-empty daily folder.
    try {
      renameSync(staging, folder)
      published = true
    } catch (error) {
      if (existsSync(result)) return null
      throw error
    }
    rotate(root)
    return result
  } finally {
    if (!published) rmSync(staging, { recursive: true, force: true })
  }
}
