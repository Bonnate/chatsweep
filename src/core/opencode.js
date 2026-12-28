const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const { eligibleChats } = require('./policy')
const { children, inspect, oldParts, digest } = require('./files')
const { databaseFile, withDatabase, tables, supported } = require('./sqlite')
const run = promisify(execFile)

const data = home => path.join(home, '.local', 'share', 'opencode')
const database = home => path.join(data(home), 'opencode.db')
// Message tables only: sign-in and account tables are never read or copied.
const messageTables = ['message', 'part', 'session_message', 'session_part']

// Terminal chats live in "session", the desktop app's chats in "session_v2".
function readSessions(home) {
  return withDatabase(home, database(home), false, db => {
    const have = tables(db)
    const sizes = new Map()
    for (const name of messageTables) {
      if (!have.has(name)) continue
      for (const row of db.prepare(`SELECT session_id id, sum(octet_length(data)) n FROM ${name} GROUP BY 1`).all()) {
        sizes.set(row.id, (sizes.get(row.id) || 0) + row.n)
      }
    }
    const rows = []
    for (const table of ['session', 'session_v2']) {
      if (!have.has(table)) continue
      for (const row of db.prepare(`SELECT id, parent_id parent, title, directory, time_updated updated, time_archived archived FROM ${table}`).all()) {
        rows.push({ ...row, table, bytes: sizes.get(row.id) || 0 })
      }
    }
    return rows
  })
}

// A chat and its sub-chats are one item, as recent as the newest of them.
function families(rows) {
  const byId = new Map(rows.map(row => [row.table + row.id, row]))
  const groups = new Map()
  for (const row of rows) {
    let top = row
    for (const seen = new Set([row]); top.parent && byId.has(top.table + top.parent);) {
      const next = byId.get(top.table + top.parent)
      if (seen.has(next)) break
      seen.add(next)
      top = next
    }
    if (!groups.has(top)) groups.set(top, [])
    groups.get(top).push(row)
  }
  return [...groups].map(([top, members]) => ({ top, members }))
}

function openCodeChats(ctx) {
  const { home, warn } = ctx
  const file = database(home)
  try {
    const info = databaseFile(home, file)
    if (info && supported) {
      ctx.total('opencode', info.bytes)
      ctx.databases.push({ name: 'opencode.db', bytes: info.bytes })
      const entries = families(readSessions(home)).map(({ top, members }) => {
        ctx.progress('OpenCode 대화')
        const lastUsed = Math.max(...members.map(row => row.updated))
        const app = top.table === 'session_v2'
        const bytes = members.reduce((n, row) => n + row.bytes, 0)
        return { uuid: top.id, app, lastUsed, title: top.title || '제목 없는 대화', project: top.directory || '',
          method: 'opencode', protected: !/^ses_\w+$/.test(top.id) || (app && ctx.keepOpen && !top.archived), table: top.table,
          sessions: members.map(row => row.id).sort(),
          parts: [{ path: file + '#' + top.id, bytes, stamp: digest(JSON.stringify(members.map(r => [r.id, r.updated, r.bytes]).sort())) }] }
      })
      for (const entry of eligibleChats(entries, ctx.cutoff, ctx.keep)) {
        // The app keeps its own chats in memory and has no delete command.
        if (entry.app && ctx.running.opencode) { ctx.block('opencode'); continue }
        ctx.add('opencode', { ...entry, uuid: undefined, owner: entry.app ? 'opencode' : undefined })
      }
    }
  } catch (error) { warn(file, error) }
  for (const name of ['shell', 'tool-output']) {
    const base = path.join(data(home), name)
    for (const entry of children(home, base, warn)) {
      const node = inspect(home, path.join(base, entry.name), warn, true, true)
      if (!node) continue
      ctx.total('opencodeOutput', node.bytes)
      const parts = oldParts(node, ctx.cutoff)
      if (parts.length) ctx.add('opencodeOutput', { title: '저장된 명령 출력', project: name + '/' + entry.name,
        lastUsed: Math.max(...parts.map(p => p.lastUsed)), parts })
    }
  }
}

function findOpenCode(env = process.env, platform = process.platform) {
  const windows = platform === 'win32'
  const dirs = (env.PATH || env.Path || '').split(windows ? ';' : ':')
    .map(s => s.replace(/^"(.*)"$/, '$1')).filter(dir => path.isAbsolute(dir))
  if (windows && env.APPDATA) dirs.push(path.join(env.APPDATA, 'npm'))
  if (!windows) dirs.push('/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.opencode', 'bin'))
  const name = windows ? 'opencode.exe' : 'opencode'
  for (const dir of dirs) {
    for (const file of [path.join(dir, 'node_modules', 'opencode-ai', 'bin', name), path.join(dir, name)]) {
      // The desktop app is also called OpenCode.exe and is not the command line tool.
      if (fs.existsSync(path.join(dir, 'resources')) || !fs.existsSync(file) || !fs.statSync(file).isFile()) continue
      return file
    }
  }
  throw new Error('OpenCode CLI를 찾을 수 없습니다.')
}

// The CLI also removes the chat's own snapshots. Its data folder follows XDG_DATA_HOME.
async function openCodeDelete(id, { home }) {
  await run(findOpenCode(), ['session', 'delete', id], { cwd: home, windowsHide: true, timeout: 60000, maxBuffer: 1024 * 1024,
    env: { ...process.env, XDG_DATA_HOME: path.join(home, '.local', 'share'), HOME: home, USERPROFILE: home } })
}

// Text of the chosen chats as JSON, for the recovery copy.
function exportSessions(home, item) {
  return withDatabase(home, database(home), false, db => {
    const have = tables(db)
    const marks = item.sessions.map(() => '?').join(',')
    const rows = name => db.prepare(`SELECT * FROM ${name} WHERE session_id IN (${marks})`).all(...item.sessions)
    return JSON.stringify({ sessions: db.prepare(`SELECT * FROM ${item.table} WHERE id IN (${marks})`).all(...item.sessions),
      ...Object.fromEntries(messageTables.filter(name => have.has(name)).map(name => [name, rows(name)])) })
  })
}

// Re-read just before removal: a chat used after the scan is left alone.
function stillOld(home, item, cutoff) {
  const rows = readSessions(home).filter(row => row.table === item.table)
  const members = families(rows).find(group => group.top.id === item.sessions.find(id => id === group.top.id))?.members || []
  return members.length === item.sessions.length && members.every(row => item.sessions.includes(row.id) && row.updated < cutoff)
}

async function removeSession(home, item, { cli = openCodeDelete, cutoff }) {
  if (!stillOld(home, item, cutoff)) throw new Error('대화 상태가 변경되었습니다.')
  if (item.table === 'session') await cli(item.parts[0].path.split('#').at(-1), { home })
  else {
    withDatabase(home, database(home), true, db => {
      db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000; BEGIN IMMEDIATE')
      const remove = db.prepare('DELETE FROM session_v2 WHERE id=?')
      for (const id of item.sessions) remove.run(id)
      db.exec('COMMIT')
    })
  }
  if (readSessions(home).some(row => row.table === item.table && item.sessions.includes(row.id))) throw new Error('OpenCode 대화가 DB에 남아 있습니다.')
}

// The database has no automatic shrinking, so return its free pages once after the last chat.
function shrink(home) {
  const before = databaseFile(home, database(home)).bytes
  withDatabase(home, database(home), true, db => {
    db.exec('PRAGMA busy_timeout=20000; VACUUM')
    db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
  })
  return Math.max(0, before - databaseFile(home, database(home)).bytes)
}

module.exports = { openCodeChats, findOpenCode, openCodeDelete, exportSessions, removeSession, shrink }
