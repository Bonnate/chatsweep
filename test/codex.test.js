const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { fixture, uuid } = require('../scripts/fixture')
const { makeState, sqliteOptions, stateName, historyName } = require('../scripts/codex-fixture')
const { scan } = require('../src/core/scan')
const { select, executePlan } = require('../src/core/cleanup')
const { codexRemover } = require('../src/core/codex')
const codexDelete = codexRemover()
const { STATE, HISTORY, dbInfo, read, pageStats, compactDatabase, hasThread } = require('../src/core/database')
const { writerBusy } = require('../src/core/locks')
const idle = { claude: false, codex: false }
const running = { claude: false, codex: true }
const group = (plan, key) => plan.categories.find(c => c.id === key)
const threads = plan => plan.categories.flatMap(g => g.items).filter(i => i.method === 'codex')
const testDb = (name, fn) => test(name, sqliteOptions, fn)

function setup(t, opts) {
  const f = fixture()
  const db = makeState(f, opts)
  const old = { home: process.env.CHATSWEEP_HOME, path: process.env.PATH }
  process.env.CHATSWEEP_HOME = f.home
  process.env.PATH = db.fakeCli() + path.delimiter + old.path
  t.after(() => {
    if (old.home === undefined) delete process.env.CHATSWEEP_HOME
    else process.env.CHATSWEEP_HOME = old.home
    process.env.PATH = old.path
    f.dispose()
  })
  const lines = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(row => JSON.parse(row))
  const calls = () => lines(f.file('.codex/cli-calls.jsonl'))
  const log = () => lines(path.join(f.userData, 'cleanup.jsonl'))
  const plan = options => scan({ platform: 'win32', keep: 0, running: idle, ...options })
  const run = (plan, options) => executePlan(plan, { trash: f.trash, userData: f.userData,
    getRunning: async () => idle, codexDelete, ...options })
  const image = (n, age = 40) => f.put('.codex/generated_images/' + uuid(n) + '/preview.png', 'image', age)
  return { f, db, calls, log, plan, run, image }
}

testDb('read-only state controls age, title, archive, extended paths, IDs, images and database estimate', async t => {
  const { db, f, plan, image } = setup(t)
  const a = db.thread(1, { prefix: true, fileId: 109, zst: true, multi: true, archived: true,
    name: 'chosen name', title: 'other title', secondsOnly: true, fileAge: 1 })
  const picture = image(1)
  db.thread(2, { title: 'chosen title', preview: 'other', recency: 22, updated: 80 })
  db.thread(3, { title: '', preview: 'preview' })
  db.thread(4, { recency: 1 })
  db.thread(5, { updated: 1, secondsOnly: true })
  db.thread(6, { pinned: true })
  const before = fs.readFileSync(f.file(stateName))
  const p = await plan()
  assert.equal(p.codex.approximate, false)
  assert.equal(p.codex.threads, 6)
  assert.equal(p.codex.olderCount, 4)
  assert.equal(threads(p).length, 3)
  const [item] = group(p, 'archived').items
  assert.equal(item.uuid, uuid(1))
  assert.equal(item.title, 'chosen name')
  assert.equal(item.project, '/Users/kim/code')
  assert.equal(item.parts[0].path, a.file)
  assert.equal(item.image.path, path.dirname(picture))
  assert.equal(item.bytes, fs.statSync(a.file).size + fs.statSync(picture).size)
  assert.ok(item.dbEstimateBytes > 0)
  assert.deepEqual(group(p, 'codex').items.map(i => i.title).sort(), ['chosen title', 'preview'])
  assert.deepEqual(fs.readFileSync(f.file(stateName)), before)
  assert.throws(() => read(f.home, STATE, db => db.exec('DELETE FROM threads')), /readonly|read-only/i)
})

testDb('keeps pinned, busy and in-progress threads and every ancestor of a protected descendant', async t => {
  const { db, plan } = setup(t)
  for (let i = 1; i <= 14; i++) db.thread(i, { pinned: i === 6, age: i === 3 ? 1 : 40 + i })
  for (const [parent, child] of [[1, 2], [2, 3], [4, 5], [5, 6], [7, 8], [9, 10], [13, 14], [14, 13]]) db.edge(parent, child)
  db.turn(10, 3)
  db.turn(11, 4, 'inProgress', true)
  db.turn(12, 60)
  const p = await plan({ writerBusy: (_home, id) => id === uuid(8) })
  assert.deepEqual(threads(p).map(i => i.uuid), [uuid(12)])
})

testDb('writer-lock probe treats a stale lock as unlocked and a linked lock as busy', async t => {
  const { f, db, plan } = setup(t)
  db.thread(1)
  db.thread(2)
  const file = f.put('.codex/thread-writer-locks/' + uuid(1) + '.lock', '')
  const dir = f.file('.codex/thread-writer-locks/' + uuid(2) + '.lock')
  fs.symlinkSync(path.dirname(file), dir, 'junction')
  try {
    if (process.platform === 'win32' || process.platform === 'darwin') assert.equal(writerBusy(f.home, uuid(1)), false)
    assert.equal(writerBusy(f.home, uuid(2)), true)
    assert.ok(!threads(await plan()).some(i => i.uuid === uuid(2)))
  } finally { fs.unlinkSync(dir) }
})

testDb('real Windows exclusive sharing conflict protects a locked thread', async t => {
  if (process.platform !== 'win32') return t.skip('Windows sharing semantics')
  const { f, db, plan } = setup(t)
  db.thread(1)
  const file = f.put('.codex/thread-writer-locks/' + uuid(1) + '.lock', '')
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const child = require('node:child_process').spawn(ps, ['-NonInteractive', '-NoProfile', '-Command',
    '$f=[IO.File]::Open($env:LOCK_FIXTURE,"Open","ReadWrite","None");[Console]::WriteLine("ready");[Console]::ReadLine();$f.Dispose()'],
    { env: { ...process.env, LOCK_FIXTURE: file }, windowsHide: true })
  try {
    const result = await new Promise((resolve, reject) => {
      child.stdout.once('data', data => resolve(data.toString()))
      child.once('error', reject)
      child.once('exit', () => reject(new Error('failed to acquire test lock')))
    })
    assert.match(result, /ready/)
    assert.equal(threads(await plan()).length, 0)
  } finally {
    const done = require('node:events').once(child, 'close')
    child.stdin.end('\n')
    await done
  }
})

testDb('children are previewed, copied and deleted sequentially before parents using the DB UUID', async t => {
  const { f, db, calls, plan, run, log, image } = setup(t)
  const parent = db.thread(1, { fileId: 51, multi: true })
  const child = db.thread(2, { fileId: 52, archived: true, zst: true })
  db.edge(1, 2)
  const img1 = image(1)
  const img2 = image(2)
  const p = await plan()
  const thread = threads(p).find(i => i.uuid === uuid(1))
  assert.deepEqual(thread.descendants, [uuid(2)])
  assert.throws(() => select(p, [thread.id]))
  assert.equal(select(p).count, 2)
  const expected = select(p, undefined, [thread.id]).bytes
  const sequence = []
  const result = await run(p, { excludeImages: [thread.id], trash: async file => {
    if (file.endsWith('.jsonl.zst') || file.endsWith('.jsonl')) {
      const source = file.endsWith('.zst') ? child.file : parent.file
      assert.equal(path.basename(file), path.basename(source))
      assert.notEqual(file, source)
      assert.deepEqual(fs.readFileSync(file), fs.readFileSync(source))
      sequence.push('copy')
    } else {
      assert.equal(hasThread(f.home, uuid(2)), false)
      sequence.push('image')
    }
    await f.trash(file)
  }, codexDelete: async (id, context) => {
    sequence.push(id)
    return codexDelete(id, context)
  } })
  assert.deepEqual(result.failures, [])
  assert.equal(result.count, 2)
  assert.equal(result.bytes, expected)
  assert.deepEqual(calls(), [['delete', '--force', uuid(2)], ['delete', '--force', uuid(1)]])
  assert.deepEqual(sequence, ['copy', uuid(2), 'image', 'copy', uuid(1)])
  assert.ok(fs.existsSync(img1) && !fs.existsSync(img2))
  assert.ok(!hasThread(f.home, uuid(1)) && !hasThread(f.home, uuid(2)))
  assert.deepEqual(log().map(r => r.method), ['backup-trash', 'codex-delete', 'trash', 'backup-trash', 'codex-delete'])
  assert.match(log()[1].stderr, /synthetic deletion/)
})

testDb('failed backup, CLI refusal and false success never bypass row checks or delete parent or images', async t => {
  const { f, db, calls, plan, run, image, log } = setup(t)
  db.thread(1)
  const b = db.thread(2)
  db.edge(1, 2)
  const img = image(2)
  const p = await plan()
  const copyFailure = await run(p, { trash: async () => { throw new Error('trash failed') } })
  assert.equal(copyFailure.failures.length, 2)
  assert.ok(!fs.existsSync(f.file('.codex/cli-calls.jsonl')))
  const flag = f.put('.codex/fail-cli')
  const failed = await run(p)
  assert.equal(failed.failures.length, 2)
  assert.match(failed.failures[0].stderr, /synthetic failure/)
  assert.equal(log().at(-1).exitCode, 42)
  fs.renameSync(flag, f.file('.codex/no-op-cli'))
  const noop = await run(p)
  assert.equal(noop.failures.length, 2)
  assert.match(noop.failures[0].reason, /DB/)
  assert.deepEqual(calls(), Array(2).fill(['delete', '--force', uuid(2)]))
  assert.equal(noop.bytes, 0)
  assert.ok(fs.existsSync(img) && fs.existsSync(b.file) && hasThread(f.home, uuid(2)))
})

testDb('old orphan image folders only, recheck membership and protect outside rollouts', async t => {
  const { f, db, image, plan, run } = setup(t)
  const old = image(1)
  const retained = [image(2, 1), image(3), image(4), f.put('.codex/generated_images/unknown/file')]
  db.thread(3, { age: 2 })
  db.thread(4, { storedPath: f.put('.codex/worktrees/sample/rollout-2025-01-01T00-00-00-' + uuid(4) + '.jsonl') })
  const p = await plan()
  assert.equal(p.codex.unresolved, 1)
  assert.equal(threads(p).length, 0)
  assert.deepEqual(group(p, 'images').items.map(i => i.orphan), [uuid(1)])
  const result = await run(p)
  assert.equal(result.count, 1)
  assert.ok(!fs.existsSync(old) && retained.every(file => fs.existsSync(file)))
  const late = image(8)
  const next = await plan()
  db.thread(8, { pinned: true })
  assert.equal((await run(next)).failures.length, 1)
  assert.ok(fs.existsSync(late))
})

testDb('a new child or pin between backup and CLI invalidates the irreversible step', async t => {
  const { f, db, plan, run } = setup(t)
  db.thread(1)
  const p = await plan()
  const result = await run(p, { trash: async file => {
    await f.trash(file)
    db.thread(9, { age: 1 })
    db.edge(1, 9)
  } })
  assert.equal(result.count, 0)
  assert.ok(hasThread(f.home, uuid(1)) && !fs.existsSync(f.file('.codex/cli-calls.jsonl')))
})

testDb('incremental compaction is opt-in, runs last and reports measured shrinkage in multiple batches', async t => {
  const { f, db, plan, run, calls, log } = setup(t, { freePages: true })
  db.thread(1)
  const before = [stateName, historyName].map(name => fs.statSync(f.file(name)).size)
  const p = await plan()
  const items = group(p, 'compact').items
  assert.equal(select(p).count, 1)
  assert.equal(items.length, 2)
  assert.equal(group(p, 'compact').bytes, [STATE, HISTORY].reduce((n, name) => {
    const stats = read(f.home, name, pageStats)
    return n + stats.pageSize * stats.freePages
  }, 0))
  let batches = 0
  const result = await run(p, { ids: [...items, ...threads(p)].map(i => i.id),
    compact: async options => {
      assert.equal(calls().length, 1)
      await compactDatabase({ ...options, batch: 11, progress: () => batches++ })
    } })
  assert.deepEqual(result.failures, [])
  assert.equal(result.count, 3)
  assert.ok(batches > 2)
  const after = [stateName, historyName].map(name => fs.statSync(f.file(name)).size)
  const delta = before[0] + before[1] - after[0] - after[1]
  assert.ok(delta > 0)
  assert.equal(result.bytes, delta + threads(p)[0].bytes)
  for (const name of [STATE, HISTORY]) assert.equal(read(f.home, name, pageStats).freePages, 0)
  assert.deepEqual(log().slice(-2).map(row => row.method), ['incremental-vacuum', 'incremental-vacuum'])
})

testDb('compaction is blocked while running and right before starting, and rejects other databases', async t => {
  const { f, plan, run } = setup(t, { freePages: true })
  const locked = await plan({ running })
  assert.equal(group(locked, 'compact').blocked, true)
  assert.equal(group(locked, 'compact').items.length, 0)
  assert.ok(locked.codex.freePagesBytes > 0)
  const p = await plan()
  const selected = group(p, 'compact').items[0]
  let checks = 0
  const before = fs.readFileSync(selected.parts[0].path)
  const result = await run(p, { ids: [selected.id], getRunning: async () => ++checks === 1 ? idle : running })
  assert.equal(result.failures.length, 1)
  assert.deepEqual(fs.readFileSync(selected.parts[0].path), before)
  assert.throws(() => dbInfo(f.home, 'logs_2.sqlite'))
  assert.throws(() => dbInfo(f.home, '../anything.sqlite'))
})

testDb('non-incremental databases are never offered for vacuum', async t => {
  const { plan } = setup(t, { freePages: true, incremental: false })
  assert.equal(group(await plan(), 'compact').items.length, 0)
})

testDb('quick_check must succeed before even one incremental batch', async t => {
  const { f, db, plan, run } = setup(t, { freePages: true })
  db.state(conn => conn.exec('CREATE TABLE bad(v INTEGER CHECK(v > 0)); PRAGMA ignore_check_constraints=ON; INSERT INTO bad VALUES(-1)'))
  const p = await plan()
  const item = group(p, 'compact').items.find(i => i.title === STATE)
  const before = read(f.home, STATE, pageStats)
  const result = await run(p, { ids: [item.id] })
  assert.equal(result.count, 0)
  assert.equal(result.failures.length, 1)
  assert.match(result.failures[0].reason, /무결성/)
  assert.deepEqual(read(f.home, STATE, pageStats), before)
})

testDb('sentinel files and a missing rollout block unsafe DB-directed paths', async t => {
  const { f, db, plan } = setup(t)
  db.thread(1, { storedPath: f.put('.codex/config.toml', 'sensitive') })
  db.thread(2, { storedPath: f.put('.codex/archived_sessions/history.jsonl') })
  db.thread(3, { storedPath: path.join(f.dir, 'outside.jsonl') })
  db.thread(4, { storedPath: f.file('.codex/archived_sessions/rollout-2025-01-01T00-00-00-' + uuid(8) + '.jsonl') })
  const p = await plan()
  assert.equal(threads(p).length, 0)
  assert.equal(p.codex.unresolved, 4)
})

test('one Codex process takes every delete request, and a refused one is reported', sqliteOptions, async t => {
  const { f, db, plan: scanPlan, run } = setup(t)
  for (const n of [1, 2, 3, 4, 5, 6]) db.thread(n)
  f.put('.codex/server-cli', '1')
  const plan = await scanPlan()
  const remove = codexRemover()
  const result = await run(plan, { codexDelete: Object.assign(async (id, context) => {
    if (id === uuid(3)) return remove('ffffffff-1111-4abc-8def-000000000003', context)
    return remove(id, context)
  }, { close: remove.close }) })
  const calls = fs.readFileSync(f.file('.codex/server-calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(result.failures.map(e => e.reason).length, 1, JSON.stringify(result.failures))
  assert.equal(result.count, 5)
  assert.match(result.failures[0].reason, /Codex CLI 삭제 실패/)
  assert.equal(new Set(calls.map(c => c[0])).size, 1)
  assert.equal(calls.filter(c => c[1] === 'thread/delete').length, 6)
  assert.ok(!fs.existsSync(f.file('.codex/cli-calls.jsonl')))
})

testDb('finished one-off runs in a removed temp folder get their own 1-day retention', async t => {
  const { db, f, plan, run, calls } = setup(t)
  const temp = name => path.join(f.home, 'AppData', 'Local', 'Temp', name)
  fs.mkdirSync(temp('codex-imagen-live'), { recursive: true })
  db.thread(1, { source: 'exec', cwd: '\\\\?\\' + temp('codex-imagen-gone'), age: 2 })
  db.thread(2, { source: 'exec', cwd: temp('codex-imagen-live'), age: 2 })
  db.thread(3, { source: 'exec', cwd: f.home, age: 2 })
  db.thread(4, { source: 'cli', cwd: temp('codex-imagen-gone2'), age: 2 })
  db.thread(5, { source: 'exec', cwd: temp('codex-imagen-today'), age: 0 })
  for (const n of [6, 7, 8]) db.thread(n, { age: 50 - n })
  db.thread(9, { age: 60 })
  const p = await plan({ days: 7, keep: 5 })
  assert.deepEqual(group(p, 'scratch').items.map(i => i.uuid), [uuid(1)])
  // The newest five real chats (2, 3, 4, 7, 8) stay; the newer one-off runs do not count toward them.
  assert.deepEqual(group(p, 'codex').items.map(i => i.uuid), [uuid(9), uuid(6)])
  const result = await run(p, { ids: group(p, 'scratch').items.map(i => i.id) })
  assert.equal(result.count, 1, JSON.stringify(result.failures))
  assert.equal(hasThread(f.home, uuid(1)), false)
  assert.equal(hasThread(f.home, uuid(2)), true)
  assert.ok(calls().some(c => JSON.stringify(c).includes(uuid(1))))
})
