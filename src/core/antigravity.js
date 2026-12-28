const fs = require('node:fs')
const path = require('node:path')
const { UUID, eligibleChats } = require('./policy')
const { children, inspect, checkedStat } = require('./files')
const { withDatabase, tables, databaseFile, supported } = require('./sqlite')

const roots = ['antigravity', 'antigravity-ide', 'antigravity-backup']
const chatFile = new RegExp('^(' + UUID + ')\\.(?:db|pb)(?:-wal|-shm)?$', 'i')
const indexTables = ['conversation_summaries', 'conversations_fts', 'conversation_parents']

function antigravityChats(ctx) {
  const { home, warn } = ctx
  for (const name of roots) {
    const base = path.join(home, '.gemini', name)
    const files = new Map()
    for (const entry of children(home, path.join(base, 'conversations'), warn)) {
      const id = chatFile.exec(entry.name)?.[1].toLowerCase()
      if (!id) continue
      if (!files.has(id)) files.set(id, [])
      files.get(id).push(path.join(base, 'conversations', entry.name))
    }
    if (!files.size) continue
    const details = new Map()
    const index = path.join(base, 'conversation_summaries.db')
    try {
      if (supported && databaseFile(home, index)) withDatabase(home, index, false, db => {
        if (!tables(db).has('conversation_summaries')) return
        for (const row of db.prepare('SELECT * FROM conversation_summaries').all()) details.set(row.conversation_id, row)
      })
    } catch (error) { warn(index, error) }
    const entries = []
    for (const [uuid, paths] of files) {
      ctx.progress('Antigravity 대화')
      const parts = [...paths.sort(), path.join(base, 'brain', uuid), path.join(base, 'annotations', uuid + '.pbtxt')]
        .map(file => inspect(home, file, warn, false, true)).filter(Boolean)
      const row = details.get(uuid)
      ctx.total('antigravity', parts.reduce((n, p) => n + p.bytes, 0))
      let project = name
      try { project = decodeURIComponent(JSON.parse(row.workspace_uris)[0].replace(/^file:\/\/\/?/, '')) } catch { /* no folder recorded */ }
      entries.push({ uuid, parts, project, method: 'antigravity', owner: 'antigravity', index: base,
        title: String(row?.title || row?.preview || '제목 없는 대화').replace(/\s+/g, ' ').trim().slice(0, 180),
        lastUsed: Math.max(...parts.map(p => p.lastUsed), Date.parse(row?.last_modified_time) || 0),
        protected: parts.some(p => p.blocked) })
    }
    const eligible = eligibleChats(entries, ctx.cutoff, ctx.keep)
    if (eligible.length && ctx.running.antigravity) { ctx.block('antigravity'); continue }
    for (const entry of eligible) ctx.add('antigravity', entry)
  }
}

// The app's list file is a sequence of entries (field 1), each starting with its chat ID.
function withoutEntry(buffer, id) {
  const kept = []
  let at = 0
  const varint = () => {
    let value = 0
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = buffer[at++]
      if (byte === undefined) break
      value += (byte & 127) * 2 ** shift
      if (byte < 128) return value
    }
    throw new Error('Antigravity 목록 형식 확인 필요')
  }
  while (at < buffer.length) {
    const start = at
    if (varint() !== 10) throw new Error('Antigravity 목록 형식 확인 필요')
    const length = varint()
    at += length
    if (at > buffer.length) throw new Error('Antigravity 목록 형식 확인 필요')
    const entry = buffer.subarray(start, at)
    if (entry.subarray(0, 48).indexOf(id) < 0) kept.push(entry)
  }
  return Buffer.concat(kept)
}

function listWithout(home, item) {
  const file = path.join(item.index, 'agyhub_summaries_proto.pb')
  const info = checkedStat(home, file)
  if (!info) return null
  if (!info.isFile() || info.nlink > 1) throw new Error('Antigravity 목록 형식 확인 필요')
  const next = withoutEntry(fs.readFileSync(file), item.uuid)
  return next.length === info.size ? null : { file, next }
}

// Without this the app would still list the chat and open it empty. The caller
// runs listWithout before removing files, so an unknown format stops everything.
function forget(home, item) {
  const id = item.uuid
  const list = listWithout(home, item)
  if (list) {
    fs.writeFileSync(list.file + '.chatsweep', list.next)
    fs.renameSync(list.file + '.chatsweep', list.file)
  }
  const index = path.join(item.index, 'conversation_summaries.db')
  if (databaseFile(home, index)) withDatabase(home, index, true, db => {
    const have = tables(db)
    db.exec('BEGIN IMMEDIATE')
    for (const name of indexTables) if (have.has(name)) db.prepare(`DELETE FROM ${name} WHERE conversation_id=?`).run(id)
    db.exec('COMMIT')
  })
}

module.exports = { antigravityChats, listWithout, forget, withoutEntry }
