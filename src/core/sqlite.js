const { pathToFileURL } = require('node:url')
const { checkedStat } = require('./files')

let DatabaseSync
try { ({ DatabaseSync } = require('node:sqlite')) } catch { /* Unavailable on older Electron builds. */ }

function databaseFile(home, file) {
  const info = checkedStat(home, file)
  if (!info) return null
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const part = suffix ? checkedStat(home, file + suffix) : info
    if (part && (!part.isFile() || part.nlink > 1)) throw new Error('데이터베이스 경로를 확인해 주세요.')
  }
  return { file, identity: info.dev + ':' + info.ino, bytes: info.size, lastUsed: info.mtimeMs }
}

function openDatabase(home, file, write = false) {
  const info = databaseFile(home, file)
  if (!DatabaseSync || !info) throw new Error('데이터베이스를 열 수 없습니다.')
  const uri = pathToFileURL(info.file)
  uri.search = write ? '?mode=rw' : '?mode=ro'
  // The readOnly flag also enforces RO on Node releases that strip URL search.
  const db = new DatabaseSync(uri, { readOnly: !write, allowExtension: false })
  try {
    if (!write) db.exec('PRAGMA query_only=ON')
    db.exec('PRAGMA busy_timeout=1500; PRAGMA trusted_schema=OFF')
    return db
  } catch (error) { db.close(); throw error }
}

function withDatabase(home, file, write, visit) {
  const db = openDatabase(home, file, write)
  try { return visit(db) } finally { db.close() }
}

const tables = db => new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name))

module.exports = { databaseFile, openDatabase, withDatabase, tables, supported: !!DatabaseSync }
