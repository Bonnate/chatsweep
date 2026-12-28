// Test double installed only in a generated fixture's bin directory.
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const home = process.env.CODEX_HOME
const fixture = process.env.CHATSWEEP_HOME
if (!fixture || !home || path.resolve(fixture, '.codex') !== path.resolve(home) ||
    !path.basename(path.dirname(fixture)).startsWith('chatsweep-test-') ||
    !fs.existsSync(path.join(home, '.chatsweep-fixture-only'))) throw new Error('Not a fixture')
const args = process.argv.slice(2)
if (args[0] === 'app-server') {
  // Without the marker this double behaves like a version that has no server.
  if (!fs.existsSync(path.join(home, 'server-cli'))) process.exit(2)
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line)
    if (!id) return
    fs.appendFileSync(path.join(home, 'server-calls.jsonl'), JSON.stringify([process.pid, method]) + '\n')
    let reply = { id, result: {} }
    try { if (method === 'thread/delete') remove(params.threadId) } catch (error) { reply = { id, error: { message: error.message } } }
    process.stdout.write('{"method":"some/notification","params":{}}\n' + JSON.stringify(reply) + '\n')
  })
} else command(args[2])

function command(id) {
  fs.appendFileSync(path.join(home, 'cli-calls.jsonl'), JSON.stringify(args) + '\n')
  if (args.length !== 3 || args[0] !== 'delete' || args[1] !== '--force' || !/^[a-f0-9-]{36}$/i.test(id)) process.exit(2)
  if (fs.existsSync(path.join(home, 'fail-cli'))) {
    console.error('synthetic failure')
    process.exit(42)
  }
  if (fs.existsSync(path.join(home, 'no-op-cli'))) process.exit(0)
  remove(id)
}

function remove(id) {
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'))
  db.exec('PRAGMA busy_timeout=5000')
  try {
    const row = db.prepare('SELECT rollout_path FROM threads WHERE id=?').get(id)
    let file = row.rollout_path.replace(/^\\\\\?\\/, '')
    if (!fs.existsSync(file)) file += '.zst'
    if (!fs.realpathSync.native(file).startsWith(fs.realpathSync.native(home) + path.sep)) throw new Error('Outside fixture')
    fs.renameSync(file, path.join(home, 'retired-' + id))
    db.prepare('DELETE FROM threads WHERE id=?').run(id)
    db.prepare('DELETE FROM thread_spawn_edges WHERE parent_thread_id=? OR child_thread_id=?').run(id, id)
    console.error('synthetic deletion ' + id)
  } finally { db.close() }
}
