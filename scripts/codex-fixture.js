const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const { uuid, rollout, codexMessage } = require('./fixture')

let DatabaseSync
try { ({ DatabaseSync } = require('node:sqlite')) } catch {}
const sqliteOptions = DatabaseSync ? {} : { skip: 'node:sqlite unavailable; skipping SQLite fixture' }
const stateName = '.codex/state_5.sqlite'
const historyName = '.codex/thread_history_1.sqlite'

function withDb(f, name, callback) {
  const db = new DatabaseSync(f.file(name))
  try { return callback(db) } finally { db.close() }
}

function makeState(f, { freePages = false, incremental = true } = {}) {
  if (!DatabaseSync) throw new Error('node:sqlite required for the Codex fixture')
  fs.mkdirSync(f.file('.codex'), { recursive: true })
  f.put('.codex/.chatsweep-fixture-only', 'test')
  for (const name of [stateName, historyName]) {
    withDb(f, name, db => {
      db.exec('PRAGMA auto_vacuum=' + (incremental ? 'INCREMENTAL' : 'NONE'))
      if (name === stateName) {
        db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, history_mode TEXT, archived INTEGER, ' +
          'archived_at INTEGER, created_at_ms INTEGER, created_at INTEGER, updated_at_ms INTEGER, updated_at INTEGER, ' +
          'recency_at_ms INTEGER, source TEXT, cwd TEXT, name TEXT, title TEXT, preview TEXT, is_pinned INTEGER);' +
          'CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT);')
      } else {
        db.exec('CREATE TABLE thread_turns(thread_id TEXT,status TEXT,started_at INTEGER,updated_at_ms INTEGER)')
      }
      if (freePages) {
        db.exec('CREATE TABLE padding(payload BLOB); INSERT INTO padding VALUES(zeroblob(524288)); DROP TABLE padding')
      }
    })
  }
  const state = fn => withDb(f, stateName, fn)
  const history = fn => withDb(f, historyName, fn)
  function thread(n, options = {}) {
    const { fileId = n, age = 40, archived = false, zst = false, pinned = false, prefix = false,
      multi = false, name = '', title = 'Thread ' + n, preview = '', updated = age, recency = age,
      fileAge = age, text = 'fixture', storedPath, secondsOnly = false, source = 'cli', cwd = '/Users/kim/code' } = options
    const id = uuid(n)
    let relative = rollout(fileId, archived)
    if (multi) relative = relative.replace('.jsonl', '_' + uuid(n + 1000) + '.jsonl')
    const raw = codexMessage(n, text, f.ago(age))
    const file = f.put(relative + (zst ? '.zst' : ''), zst ? zlib.zstdCompressSync(raw) : raw, fileAge)
    const stored = storedPath || (prefix ? '\\\\?\\' : '') + f.file(relative)
    const updatedMs = f.ago(updated).getTime()
    state(db => db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id, stored, 'paginated',
      +archived, archived ? updatedMs : null, null, Math.floor(updatedMs / 1000),
      secondsOnly ? null : updatedMs, Math.floor(updatedMs / 1000), f.ago(recency).getTime(),
      source, cwd, name, title, preview, +pinned))
    return { id, file, stored }
  }
  function edge(parent, child) {
    state(db => db.prepare('INSERT INTO thread_spawn_edges VALUES(?,?)').run(uuid(parent), uuid(child)))
  }
  function turn(n, age, status = 'inProgress', seconds = false) {
    history(db => db.prepare('INSERT INTO thread_turns VALUES(?,?,?,?)').run(uuid(n), status,
      Math.floor(f.ago(seconds ? age : 100).getTime() / 1000), seconds ? null : f.ago(age).getTime()))
  }
  function fakeCli() {
    const bin = path.join(f.dir, 'bin')
    const target = path.join(bin, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(path.join(__dirname, 'fake-codex.js'), target)
    return bin
  }
  return { state, history, thread, edge, turn, fakeCli }
}

module.exports = { makeState, sqliteOptions, stateName, historyName }
