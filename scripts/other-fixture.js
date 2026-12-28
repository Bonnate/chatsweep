const fs = require('node:fs')
const path = require('node:path')
const { uuid } = require('./fixture')

let DatabaseSync
try { ({ DatabaseSync } = require('node:sqlite')) } catch {}

// The tables ChatSweep uses, with the same cascade the real OpenCode database has.
function makeOpenCode(f) {
  const file = f.put('.local/share/opencode/opencode.db', '')
  const db = new DatabaseSync(file)
  const session = name => `CREATE TABLE ${name} (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_updated INTEGER, time_archived INTEGER);`
  const child = (name, parent) => `CREATE TABLE ${name} (session_id TEXT NOT NULL REFERENCES ${parent}(id) ON DELETE CASCADE, data TEXT);`
  db.exec('PRAGMA foreign_keys=ON;' + session('session') + session('session_v2') + child('message', 'session') + child('part', 'session') +
    child('session_message', 'session_v2') + child('session_part', 'session_v2') +
    "CREATE TABLE credential (value TEXT); INSERT INTO credential VALUES ('SECRET-MARK');")
  function chat(id, age, { app = false, parent = null, archived = false, title = id } = {}) {
    const time = f.ago(age).getTime()
    db.prepare(`INSERT INTO ${app ? 'session_v2' : 'session'} VALUES (?,?,?,?,?,?)`).run('ses_' + id, parent && 'ses_' + parent, title, '/work', time, archived ? time : null)
    db.prepare(`INSERT INTO ${app ? 'session_part' : 'part'} VALUES (?,?)`).run('ses_' + id, JSON.stringify({ text: id.repeat(20000) }))
  }
  const list = table => db.prepare(`SELECT id FROM ${table} ORDER BY id`).all().map(r => r.id.slice(4))
  const parts = table => db.prepare(`SELECT session_id id FROM ${table} ORDER BY 1`).all().map(r => r.id.slice(4))
  // Stands in for "opencode session delete": children go with their parent.
  const cli = async id => {
    for (const row of db.prepare('SELECT id FROM session WHERE parent_id=?').all(id)) await cli(row.id)
    db.prepare('DELETE FROM session WHERE id=?').run(id)
  }
  return { file, chat, list, parts, cli, secrets: () => db.prepare('SELECT count(*) n FROM credential').get().n, close: () => db.close() }
}

function makeAntigravity(f) {
  const base = '.gemini/antigravity/'
  const index = new DatabaseSync(f.put(base + 'conversation_summaries.db', ''))
  index.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, last_modified_time TEXT, workspace_uris TEXT);' +
    'CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, body)')
  const entries = []
  function chat(n, age) {
    const id = uuid(n)
    f.put(base + 'conversations/' + id + '.db', 'chat', age)
    f.put(base + 'brain/' + id + '/settings.json', 'plan', age)
    f.put(base + 'annotations/' + id + '.pbtxt', 'x', age)
    index.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?)').run(id, '제목 ' + n, '', f.ago(age).toISOString().replace('T', ' ').replace('Z', '+00:00'), '["file:///c%3A/Work"]')
    index.prepare('INSERT INTO conversations_fts VALUES (?,?)').run(id, 'hello')
    const body = Buffer.concat([Buffer.from([10, 36]), Buffer.from(id), Buffer.from([18, 200, 1]), Buffer.alloc(200, 65)])
    entries.push(Buffer.concat([Buffer.from([10, (body.length & 127) | 128, body.length >> 7]), body]))
    f.put(base + 'agyhub_summaries_proto.pb', Buffer.concat(entries))
  }
  const list = table => index.prepare(`SELECT conversation_id id FROM ${table} ORDER BY 1`).all().map(r => r.id)
  return { chat, list, entries, hub: () => fs.readFileSync(f.file(base + 'agyhub_summaries_proto.pb')), close: () => index.close(), dir: path.join(f.home, base) }
}

module.exports = { makeOpenCode, makeAntigravity }
