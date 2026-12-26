const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { checkedStat } = require('./files')
const { runningApps } = require('./processes')

let DatabaseSync
try { ({ DatabaseSync } = require('node:sqlite')) } catch { /* Unavailable on older Electron builds. */ }
const STATE = 'state_5.sqlite'
const HISTORY = 'thread_history_1.sqlite'
const allowed = [STATE, HISTORY]
const columns = 'id, rollout_path, history_mode, archived, archived_at, ' +
  'COALESCE(created_at_ms, created_at*1000) created_ms, COALESCE(updated_at_ms, updated_at*1000) updated_ms, ' +
  'recency_at_ms, source, cwd, name, title, preview, is_pinned'

function dbInfo(home, name) {
  if (!allowed.includes(name)) throw new Error('허용되지 않은 데이터베이스입니다.')
  const file = path.join(home, '.codex', name)
  const info = checkedStat(home, file)
  if (!info) return null
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const part = suffix ? checkedStat(home, file + suffix) : info
    if (part && (!part.isFile() || part.nlink > 1)) throw new Error('데이터베이스 경로를 확인해 주세요.')
  }
  return { file, identity: info.dev + ':' + info.ino, bytes: info.size, lastUsed: info.mtimeMs }
}

function open(home, name, write = false) {
  const info = dbInfo(home, name)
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

function read(home, name, visit) {
  const db = open(home, name)
  try {
    db.exec('BEGIN')
    return visit(db)
  } finally { db.close() }
}

function pragma(db, key) {
  return Number(db.prepare('PRAGMA ' + key).get()[key])
}

function pageStats(db) {
  const pageSize = pragma(db, 'page_size')
  const freePages = pragma(db, 'freelist_count')
  return { pageSize, freePages, reclaimable: freePages * pageSize,
    used: (pragma(db, 'page_count') - freePages) * pageSize, incremental: pragma(db, 'auto_vacuum') === 2 }
}

function recentTurns(db, cutoff, active, id) {
  const fields = new Set(db.prepare('PRAGMA table_info(thread_turns)').all().map(c => c.name))
  if (!fields.size) return
  const dates = ['updated_at_ms', 'updated_ms', 'updated_at', 'started_at_ms', 'started_at'].filter(k => fields.has(k))
  const query = 'SELECT thread_id' + dates.map(k => ', ' + k).join('') +
    " FROM thread_turns WHERE status='inProgress'" + (id ? ' AND thread_id=?' : '')
  for (const row of db.prepare(query).all(...(id ? [id] : []))) {
    let last = 0
    for (const key of dates) {
      const n = Number(row[key])
      const ms = Number.isFinite(n) ? (key.endsWith('_ms') || n > 1e11 ? n : n * 1000) : Date.parse(row[key])
      if (Number.isFinite(ms)) last = Math.max(last, ms)
    }
    if (!last || last >= cutoff) active.add(row.thread_id)
  }
}

function readThreads(home, cutoff) {
  const active = new Set()
  const data = read(home, STATE, db => {
    const rows = db.prepare('SELECT ' + columns + ' FROM threads').all()
    const edges = db.prepare('SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges').all()
    recentTurns(db, cutoff, active)
    return { rows, edges, active }
  })
  if (dbInfo(home, HISTORY)) read(home, HISTORY, db => recentTurns(db, cutoff, active))
  return data
}

function hasThread(home, id) {
  return read(home, STATE, db => !!db.prepare('SELECT 1 FROM threads WHERE id=?').get(id))
}

// Re-read the live DB immediately before each irreversible CLI call. Children
// must already be gone, including any attached after the confirmation scan.
function assertDeletable(home, item, cutoff, keep) {
  const id = item.uuid
  const active = new Set()
  read(home, STATE, db => {
    const row = db.prepare('SELECT ' + columns + ' FROM threads WHERE id=?').get(id)
    const newer = db.prepare('SELECT count(*) n FROM threads WHERE max(COALESCE(recency_at_ms,0), ' +
      'COALESCE(updated_at_ms,updated_at*1000,0)) > ?').get(item.lastUsed).n
    const child = db.prepare('SELECT 1 FROM thread_spawn_edges e JOIN threads t ON t.id=e.child_thread_id ' +
      'WHERE e.parent_thread_id=? LIMIT 1').get(id)
    if (!row || row.is_pinned || child || newer < keep || row.rollout_path !== item.rolloutPath ||
        Math.max(row.recency_at_ms || 0, row.updated_ms || 0) !== item.lastUsed || item.lastUsed >= cutoff) {
      throw new Error('대화 상태 또는 하위 대화가 변경되었습니다.')
    }
    recentTurns(db, cutoff, active, id)
  })
  if (dbInfo(home, HISTORY)) read(home, HISTORY, db => recentTurns(db, cutoff, active, id))
  if (active.has(id)) throw new Error('진행 중인 대화입니다.')
}

function databasePlan(ctx) {
  let historyUsed = 0
  for (const name of allowed) {
    try {
      const info = dbInfo(ctx.home, name)
      if (!info) continue
      ctx.total('compact', info.bytes)
      if (!DatabaseSync) continue
      const stats = read(ctx.home, name, pageStats)
      if (name === HISTORY) historyUsed = stats.used
      if (!stats.incremental) continue
      ctx.stats.freePagesBytes += stats.reclaimable
      if (ctx.running.codex) continue
      // A zero-page DB can gain free pages from the selected thread deletions.
      ctx.add('compact', { title: name, project: '.codex', lastUsed: info.lastUsed,
        method: 'compact', owner: 'codex', optIn: true, bytes: stats.reclaimable,
        parts: [{ path: info.file, stamp: info.identity, bytes: info.bytes }] })
    } catch (error) { ctx.warn(path.join(ctx.home, '.codex', name), error) }
  }
  return historyUsed
}

async function compactDatabase({ home, name, identity, getRunning = runningApps, batch = 20000, progress = () => {} }) {
  const offline = async () => {
    if ((await getRunning()).codex) throw new Error('앱 종료 필요')
    if (dbInfo(home, name)?.identity !== identity) throw new Error('데이터베이스 파일이 변경되었습니다.')
  }
  await offline()
  const db = open(home, name, true)
  try {
    if (pragma(db, 'auto_vacuum') !== 2) throw new Error('증분 압축을 지원하지 않습니다.')
    const check = db.prepare('PRAGMA quick_check').all()
    if (check.length !== 1 || check[0].quick_check !== 'ok') throw new Error('데이터베이스 무결성 검사 실패')
    let pages = pragma(db, 'freelist_count')
    const initial = pages
    while (pages) {
      await offline()
      const n = Math.min(pages, batch)
      if (!Number.isSafeInteger(n) || n <= 0) throw new Error('잘못된 페이지 수입니다.')
      db.exec('PRAGMA incremental_vacuum(' + n + ')')
      const next = pragma(db, 'freelist_count')
      if (next >= pages) throw new Error('압축을 진행할 수 없습니다.')
      pages = next
      progress({ stage: name, pages, initial })
    }
    await offline()
    if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy) throw new Error('데이터베이스 사용 중')
  } finally { db.close() }
}

module.exports = { STATE, HISTORY, supported: !!DatabaseSync, dbInfo, read, readThreads, hasThread,
  assertDeletable, databasePlan, compactDatabase, pageStats }
