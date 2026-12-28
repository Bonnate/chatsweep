const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { fixture, uuid, project, claude, message } = require('../scripts/fixture')
const { scan } = require('../src/core/scan')
const { executePlan } = require('../src/core/cleanup')
const { makeState, sqliteOptions } = require('../scripts/codex-fixture')
const { makeOpenCode, makeAntigravity } = require('../scripts/other-fixture')
const { withoutEntry } = require('../src/core/antigravity')

const idle = { codex: false, claude: false, opencode: false, antigravity: false }
const group = (plan, id) => plan.categories.find(g => g.id === id)
const ids = plan => plan.categories.flatMap(g => g.items).filter(i => i.uuid).map(i => i.uuid).sort()
const exists = file => fs.existsSync(file)

function setup(t) {
  const f = fixture()
  const previous = process.env.CHATSWEEP_HOME
  process.env.CHATSWEEP_HOME = f.home
  t.after(() => {
    if (previous === undefined) delete process.env.CHATSWEEP_HOME
    else process.env.CHATSWEEP_HOME = previous
    f.dispose()
  })
  f.scan = options => scan({ platform: 'win32', days: 14, keep: 0, running: idle, ...options })
  f.run = (plan, overrides) => executePlan(plan, {
    trash: f.trash, userData: f.userData, getRunning: async () => idle,
    codexDelete: () => assert.fail('unexpected Codex call'), ...overrides
  })
  return f
}

const appChat = (f, n, id, archived = false) => f.put('AppData/Roaming/Claude/claude-code-sessions/a/b/local_' + n + '.json',
  JSON.stringify({ cliSessionId: id, isArchived: archived, title: '열린 ' + n }))
const trashed = f => fs.readdirSync(f.trashDir, { recursive: true }).map(String)

test('chats open in the Claude app or running now stay, only their old helper logs go', async t => {
  const f = setup(t)
  for (const n of [1, 2, 3, 4]) {
    f.put(claude(n), message('chat ' + n, f.ago(40)))
    f.put(project + '/' + uuid(n) + '/subagents/agent-old.jsonl', message('helper', f.ago(40)))
  }
  const fresh = f.put(project + '/' + uuid(1) + '/subagents/agent-new.jsonl', message('helper', f.ago(1)), 1)
  appChat(f, 1, uuid(1))
  appChat(f, 2, uuid(2), true)
  f.put('.claude/sessions/77.json', JSON.stringify({ sessionId: uuid(3) }))
  const plan = await f.scan()
  assert.deepEqual(group(plan, 'claude').items.map(i => i.uuid).sort(), [uuid(2), uuid(4)])
  assert.deepEqual(group(plan, 'helpers').items.map(i => i.title), ['열린 1'])
  assert.deepEqual((await f.run(plan)).failures, [])
  assert.ok(exists(f.file(claude(1))) && exists(fresh) && exists(f.file(claude(3))))
  assert.ok(!exists(f.file(project + '/' + uuid(1) + '/subagents/agent-old.jsonl')))
  assert.ok(!exists(f.file(claude(2))) && !exists(f.file(claude(4))))
})

test('open chats can be included, running ones never', async t => {
  const f = setup(t)
  for (const n of [1, 3]) f.put(claude(n), message('chat', f.ago(40)))
  appChat(f, 1, uuid(1))
  f.put('.claude/sessions/77.json', JSON.stringify({ sessionId: uuid(3) }))
  assert.deepEqual(ids(await f.scan({ keepOpen: false })), [uuid(1)])
})

test('an unreadable app chat list protects every Claude chat', async t => {
  const f = setup(t)
  f.put(claude(1), message('chat', f.ago(40)))
  f.put('AppData/Roaming/Claude/claude-code-sessions/a/b/local_1.json', '{broken')
  const plan = await f.scan()
  assert.equal(plan.count, 0)
  assert.equal(plan.warnings.length, 1)
})

test('generated tool result names do not protect a session, a private folder still does', async t => {
  const f = setup(t)
  for (const n of [1, 2]) f.put(claude(n), message('chat', f.ago(40)))
  f.put(project + '/' + uuid(1) + '/tool-results/mcp-browser-blob-1.jpg')
  f.put(project + '/' + uuid(2) + '/memory/mcp-note')
  const plan = await f.scan()
  assert.deepEqual(ids(plan), [uuid(1)])
  assert.deepEqual((await f.run(plan)).failures, [])
  assert.ok(!exists(f.file(claude(1))) && !exists(f.file(project + '/' + uuid(1))))
})

test('Codex app chats stay until archived unless included', sqliteOptions, async t => {
  const f = setup(t)
  const db = makeState(f)
  for (const n of [1, 2, 3]) db.thread(n, { archived: n === 2 })
  db.state(d => d.exec("UPDATE threads SET source='vscode' WHERE id IN ('" + uuid(1) + "','" + uuid(2) + "')"))
  assert.deepEqual(ids(await f.scan()), [uuid(2), uuid(3)])
  assert.deepEqual(ids(await f.scan({ keepOpen: false })), [uuid(1), uuid(2), uuid(3)])
})

test('OpenCode: old families go together, app chats only when archived, sign-in data is never copied', sqliteOptions, async t => {
  const f = setup(t)
  const oc = makeOpenCode(f)
  t.after(oc.close)
  oc.chat('old', 40); oc.chat('oldchild', 40, { parent: 'old' })
  oc.chat('mixed', 40); oc.chat('newchild', 1, { parent: 'mixed' })
  oc.chat('new', 1)
  oc.chat('appopen', 40, { app: true }); oc.chat('apparchived', 40, { app: true, archived: true })
  const output = f.put('.local/share/opencode/shell/aa/config-1.out')
  const auth = f.put('.local/share/opencode/auth.json')
  const blocked = await f.scan({ running: { ...idle, opencode: true } })
  assert.deepEqual(group(blocked, 'opencode').items.map(i => i.title), ['old'])
  assert.ok(group(blocked, 'opencode').blocked)
  const plan = await f.scan()
  assert.deepEqual(group(plan, 'opencode').items.map(i => i.title).sort(), ['apparchived', 'old'])
  const before = fs.statSync(oc.file).size
  const result = await f.run(plan, { openCodeDelete: oc.cli })
  assert.deepEqual(result.failures, [])
  assert.deepEqual(oc.list('session'), ['mixed', 'new', 'newchild'])
  assert.deepEqual(oc.parts('part'), ['mixed', 'new', 'newchild'])
  assert.deepEqual(oc.list('session_v2'), ['appopen'])
  assert.deepEqual(oc.parts('session_part'), ['appopen'])
  assert.ok(fs.statSync(oc.file).size < before && result.bytes > 0)
  assert.equal(oc.secrets(), 1)
  assert.ok(exists(auth) && !exists(output))
  const copies = trashed(f).filter(name => /opencode-ses_.*\.json$/.test(name))
  assert.equal(copies.length, 2)
  for (const name of copies) assert.ok(!fs.readFileSync(path.join(f.trashDir, name), 'utf8').includes('SECRET-MARK'))
  assert.equal(group(await f.scan({ keepOpen: false }), 'opencode').items.length, 1)
})

test('OpenCode: a chat used after the scan, or a CLI that does nothing, counts as a failure', sqliteOptions, async t => {
  const f = setup(t)
  const oc = makeOpenCode(f)
  t.after(oc.close)
  oc.chat('old', 40)
  const plan = await f.scan()
  const result = await f.run(plan, { openCodeDelete: async () => {} })
  assert.equal(result.count, 0)
  assert.match(result.failures[0].reason, /남아/)
  oc.chat('late', 1, { parent: 'old' })
  const second = await f.run(plan, { openCodeDelete: () => assert.fail('must not run') })
  assert.equal(second.count, 0)
  assert.deepEqual(oc.list('session'), ['late', 'old'])
})

test('Antigravity: files and list entries go together, and only while the app is closed', sqliteOptions, async t => {
  const f = setup(t)
  const ag = makeAntigravity(f)
  t.after(ag.close)
  ag.chat(1, 40); ag.chat(2, 1); ag.chat(3, 40)
  const running = await f.scan({ running: { ...idle, antigravity: true } })
  assert.equal(group(running, 'antigravity').items.length, 0)
  assert.ok(group(running, 'antigravity').blocked)
  const plan = await f.scan()
  assert.deepEqual(group(plan, 'antigravity').items.map(i => [i.title, i.project]).sort(), [['제목 1', 'c:/Work'], ['제목 3', 'c:/Work']])
  const closed = await f.run(plan, { getRunning: async () => ({ ...idle, antigravity: true }) })
  assert.equal(closed.count, 0)
  const next = await f.scan()
  assert.deepEqual((await f.run(next)).failures, [])
  for (const name of ['conversation_summaries', 'conversations_fts']) assert.deepEqual(ag.list(name), [uuid(2)])
  assert.deepEqual(ag.hub(), ag.entries[1])
  assert.deepEqual(fs.readdirSync(path.join(ag.dir, 'conversations')), [uuid(2) + '.db'])
  assert.deepEqual(fs.readdirSync(path.join(ag.dir, 'brain')), [uuid(2)])
  assert.throws(() => withoutEntry(Buffer.from([18, 1, 0]), uuid(1)))
  ag.chat(4, 40)
  fs.writeFileSync(path.join(ag.dir, 'agyhub_summaries_proto.pb'), Buffer.from([18, 1, 0]))
  const unknown = await f.run(await f.scan())
  assert.equal(unknown.failures.length, 1)
  assert.ok(exists(path.join(ag.dir, 'conversations', uuid(4) + '.db')))
})

test('direct delete makes no copies and many Codex chats run side by side', sqliteOptions, async t => {
  const f = setup(t)
  const db = makeState(f)
  for (let n = 1; n <= 12; n++) db.thread(n)
  db.edge(11, 12)
  const file = f.put('.claude/shell-snapshots/a.sh')
  let active = 0
  let most = 0
  const order = []
  const plan = await f.scan()
  const result = await f.run(plan, {
    permanent: true, trash: target => fs.promises.rm(target, { recursive: true }),
    async codexDelete(id, { rollout }) {
      most = Math.max(most, ++active)
      await new Promise(resolve => setTimeout(resolve, 20))
      fs.rmSync(rollout)
      db.state(d => { d.prepare('DELETE FROM threads WHERE id=?').run(id); d.prepare('DELETE FROM thread_spawn_edges WHERE child_thread_id=?').run(id) })
      order.push(id)
      active--
    }
  })
  assert.deepEqual(result.failures, [])
  assert.equal(result.count, 13)
  assert.equal(most, 4)
  assert.equal(order.at(-1), uuid(11))
  assert.ok(!exists(file) && !exists(f.trashDir))
  const log = fs.readFileSync(path.join(f.userData, 'cleanup.jsonl'), 'utf8')
  assert.ok(!log.includes('backup-trash') && log.includes('"delete"'))
})
