const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')
const { fixture, uuid, project, claude, rollout, message, codexMessage } = require('../scripts/fixture')
const { DAY, policy } = require('../src/core/policy')
const { scan } = require('../src/core/scan')
const { select, executePlan } = require('../src/core/cleanup')
const { makeState, sqliteOptions } = require('../scripts/codex-fixture')
const { findCodex } = require('../src/core/codex')
const { parseProcesses } = require('../src/core/processes')
const { fixturePaths, parseArgs } = require('../src/cli')

const idle = { codex: false, claude: false, opencode: false, antigravity: false }
const busy = { codex: true, claude: true, opencode: false, antigravity: false }
const group = (plan, id) => plan.categories.find(g => g.id === id)
const entries = plan => plan.categories.flatMap(g => g.items)
const targets = plan => entries(plan).flatMap(i => i.parts.map(p => p.path))
const ids = plan => entries(plan).filter(item => item.uuid).map(item => item.uuid).sort()
const exists = file => fs.existsSync(file)
const log = f => fs.readFileSync(path.join(f.userData, 'cleanup.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))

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

test('default and valid retention policies, invalid and unbounded inputs fail safely', () => {
  assert.deepEqual(policy(), { days: 7, keep: 3, keepOpen: true })
  for (const days of [3, 7, 14, 30, 60, 90]) assert.equal(policy({ days }).days, days)
  for (const value of [{ days: 1 }, { days: 14.5 }, { keep: -1 }, { keep: NaN }, { keep: 1.1 }]) assert.throws(() => policy(value))
  assert.throws(() => parseArgs(['scan', '--days', '']))
  assert.throws(() => parseArgs(['clean', '--oops']))
  assert.deepEqual(parseArgs(['scan', '--keep', '0', '--days', '90', '--json']).options, { keep: 0, days: 90 })
})

test('latest file time, last message, index, subagent and inclusive cutoff protect recent chats', async t => {
  const f = setup(t)
  const now = Date.now()
  const old = f.ago(40)
  f.put(claude(1), message('old', old), 1)
  f.put(claude(2), message('old', old) + message('recent', f.ago(3)))
  f.put(claude(3), message('at cutoff', new Date(now - 14 * DAY)))
  f.put(claude(4), message('stale', old))
  f.put(claude(5), message('old', old))
  f.put(project + '/' + uuid(5) + '/subagents/agent.jsonl', message('activity', f.ago(1)))
  f.put(claude(6), message('old', old))
  f.put('.claude/file-history/' + uuid(6) + '/new', 'active', 1)
  f.put(rollout(7), codexMessage(7, 'old', old))
  f.put('.codex/session_index.jsonl', JSON.stringify({ id: uuid(7), updated_at: f.ago(1), thread_name: 'new' }))
  f.put(rollout(8), codexMessage(8, 'old', old) + JSON.stringify({ timestamp: f.ago(2), type: 'response_item' }))
  f.put(rollout(9), codexMessage(9, 'old', old), 2)
  const plan = await f.scan({ now })
  assert.deepEqual(ids(plan), [uuid(4)])
  assert.equal((await f.scan({ days: 60 })).count, 0)
  assert.equal(exists(f.userData), false)
})

test('newest N per tool, shared across active and archived Codex, even on ties', sqliteOptions, async t => {
  const f = setup(t)
  const db = makeState(f)
  for (let i = 1; i <= 13; i++) {
    const age = i + 20
    f.put(claude(i), message('chat', f.ago(age)), age)
    db.thread(i + 20, { age, archived: i % 2 === 0 })
  }
  assert.deepEqual(ids(await f.scan({ keep: 10 })), [11, 12, 13, 31, 32, 33].map(uuid))
  assert.equal(ids(await f.scan({ keep: 50 })).length, 0)
  const same = f.ago(15)
  f.put(claude(100), message('tie', same))
  f.put(claude(101), message('tie', same))
  assert.ok(!ids(await f.scan({ keep: 1 })).includes(uuid(101)))
})

test('Claude title filters wrappers, summaries, and removes only matching artifacts as one selection', async t => {
  const f = setup(t)
  const id = uuid(1)
  const records = [
    { type: 'user', isMeta: true, message: { content: 'meta' } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'tool' }] } },
    { type: 'user', message: { content: '<command-name>/help</command-name>' } },
    { type: 'user', message: { content: [{ type: 'text', text: '  실제   질문입니다  ' }] } }
  ]
  const main = f.put(claude(1), records.map(v => JSON.stringify(v)).join('\n'))
  const artifacts = [
    project + '/' + id + '/tool-results/x', project + '/' + id + '/subagents/agent.jsonl',
    '.claude/file-history/' + id + '/copy', '.claude/session-env/' + id + '/env',
    '.claude/todos/' + id + '-agent-1.json', '.claude/todos/' + id + '.json', '.claude/debug/' + id + '.txt'
  ].map(name => f.put(name, '{}'))
  const other = f.put(claude(2), JSON.stringify({ type: 'summary', summary: '요약' }))
  const orphan = f.put('.claude/debug/' + uuid(999) + '.txt')
  const keep = f.put('.claude/todos/' + uuid(2) + '.json')
  const plan = await f.scan()
  const item = entries(plan).find(e => e.uuid === id)
  assert.equal(item.title, '실제 질문입니다')
  assert.equal(item.project, '/Users/kim/code')
  assert.equal(item.parts.length, 7)
  assert.equal(entries(plan).find(e => e.uuid === uuid(2)).title, '요약')
  assert.deepEqual(group(plan, 'extras').items.map(i => i.parts[0].path), [orphan])
  assert.ok([main, ...artifacts].every(exists))
  assert.throws(() => select(plan, ['fake-path']))
  assert.throws(() => select(plan, [item.id, item.id]))
  const result = await f.run(plan, { ids: [item.id] })
  assert.deepEqual(result, { bytes: item.bytes, count: 1, failures: [] })
  assert.ok([main, ...artifacts].every(p => !exists(p)))
  assert.ok([other, orphan, keep].every(exists))
  assert.equal(log(f).length, item.parts.length)
  assert.ok(log(f).every(row => row.path && row.size > 0 && Date.parse(row.time) && row.method === 'trash'))
})

test('sensitive files, settings and memory are never swept, even inside allowed trees', async t => {
  const f = setup(t)
  const kept = [
    '.codex/auth.json', '.codex/config.toml', '.codex/history.jsonl', '.codex/goals_1.sqlite',
    '.codex/memories_1.sqlite', '.codex/sqlite/automations.sqlite', '.codex/thread_history_1.sqlite',
    '.codex/cache/nested/auth.json', '.codex/.tmp/plugins/a/code', '.codex/tmp/work/skills/README',
    '.claude/CLAUDE.md', '.claude/.credentials.json', '.claude/.mcp.json', '.claude/settings.local.json',
    '.claude/history.jsonl', '.claude/hooks/entry', '.claude/plugins/code', '.claude/skills/file',
    project + '/memory/MEMORY.md', project + '/memory/' + uuid(5) + '.jsonl',
    '.claude/telemetry/config.toml', '.claude/image-cache/mcp.json', '.claude/paste-cache/settings-dev.json',
    '.claude/shell-snapshots/credentials.json', '.claude/debug/CLAUDE.md',
    project + '/' + uuid(1) + '/memory/private', claude(1), '.claude/debug/' + uuid(1) + '.txt',
    'unknown/' + uuid(2) + '.jsonl'
  ].map(name => f.put(name, '{}'))
  const removable = f.put('.codex/cache/nested/junk')
  const plan = await f.scan()
  assert.deepEqual(targets(plan), [removable])
  assert.equal(plan.databases.length, 3)
  assert.deepEqual((await f.run(plan)).failures, [])
  assert.ok(kept.every(exists))
  assert.ok(!exists(removable))
})

test('links and junctions, including a linked ancestor and a nested link, never reach trash', async t => {
  const f = setup(t)
  const outside = path.join(f.dir, 'outside')
  fs.mkdirSync(outside)
  const secret = path.join(outside, 'data')
  fs.writeFileSync(secret, 'secret')
  fs.utimesSync(secret, f.ago(200), f.ago(200))
  f.put('.claude/shell-snapshots/safe')
  fs.symlinkSync(outside, f.file('.codex'), 'junction')
  fs.symlinkSync(outside, f.file('.claude/shell-snapshots/link'), 'junction')
  f.put(claude(1), message('old'))
  f.put(project + '/' + uuid(1) + '/normal')
  fs.symlinkSync(outside, f.file(project + '/' + uuid(1) + '/linked'), 'junction')
  const plan = await f.scan()
  assert.deepEqual(targets(plan), [f.file('.claude/shell-snapshots/safe')])
  await f.run(plan)
  assert.ok(exists(secret) && exists(f.file(claude(1))))
  assert.ok(fs.lstatSync(f.file('.codex')).isSymbolicLink())
})

for (const platform of ['win32', 'darwin']) {
  test(platform + ' discovery limits app data to old caches, logs and clearly superseded versions', async t => {
    const f = setup(t)
    const mac = platform === 'darwin'
    const base = mac ? 'Library/Application Support/' : 'AppData/Roaming/'
    const codex = mac ? base + 'Codex' : 'AppData/Local/Packages/OpenAI.Codex_123/LocalCache/Roaming/Codex/web/Codex'
    const claudeApp = mac ? base + 'Claude' : 'AppData/Local/Packages/Claude_abc/LocalCache/Roaming/Claude'
    const cache = mac ? 'Cache.noindex' : 'Cache'
    const old = [
      codex + '/Default/' + cache + '/blob', codex + '/component_crx_cache/pkg',
      codex + '/Default/Service Worker/CacheStorage/old/cache', base + 'Codex/Code Cache/javascript',
      claudeApp + '/GPUCache/old', claudeApp + '/Shared Dictionary/dict',
      base + 'Claude/claude-code/2.1.9/app', base + 'Claude/logs/old.log', base + 'Claude/claude-code-vm/1.0.1/vm',
      base + 'Claude/claude-code-fixed/1.0.0/old', '.codex/tmp/arg0-old/helper', '.codex/cache/c',
      codex + '/Default/Partitions/x/Cache/raw', codex + '/Default/Partitions/x/Code Cache/data',
      codex + '/Default/Partitions/x/GPUCache/data', codex + '/Default/Partitions/x/GraphiteDawnCache/data',
      codex + '/Default/Partitions/x/ShaderCache/data', codex + '/Default/Partitions/x/DawnCache/data',
      (mac ? 'Library/Logs/Codex' : 'AppData/Local/Packages/OpenAI.Codex_123/LocalCache/Local/Codex/Logs/2025/01/02') + '/old.log'
    ].map(name => f.put(name))
    f.put(base + 'Claude/claude-code/predownload-version', '2.1.11')
    const keep = [
      codex + '/Default/Local Storage/a', codex + '/Default/IndexedDB/a', codex + '/Default/Service Worker/Database/site',
      codex + '/Default/Partitions/x/Service Worker/Database/reg', codex + '/Default/History', codex + '/artifact-sessions/a',
      codex + '/Default/Partitions/x/Local Storage/site', codex + '/Default/Partitions/x/WebStorage/site',
      codex + '/Default/Partitions/x/IndexedDB/a', codex + '/Default/Partitions/x/Session Storage/a',
      codex + '/Default/Partitions/x/Network/Cookies', codex + '/Local State', codex + '/Default/Preferences',
      '.codex/tmp/a', '.codex/.tmp/b', '.codex/tmp/arg0-regular-file', '.codex/worktrees/dirty/.git',
      '.codex/visualizations/doc', '.codex/packages/files', '.codex/plugins/cache/files', '.codex/attachments/files',
      '.codex/browser/profile', '.codex/.sandbox-secrets/a', '.codex/computer-use/config.json', '.codex/automations/job',
      '.codex/queue_1.sqlite', '.codex/logs_2.sqlite', '.codex/sqlite/codex.db',
      claudeApp + '/local-agent-mode-sessions/a', claudeApp + '/IndexedDB/user', claudeApp + '/config.json',
      base + 'Claude/claude-code/2.1.10/app', base + 'Claude/claude-code/2.1.11/app',
      base + 'Claude/claude-code/unknown/app', base + 'Claude/claude-code-fixed/2.0.0/new',
      base + 'Claude/claude-code-vm/1.0.3/vm', base + 'Claude/logs/personal.txt'
    ].map(name => f.put(name))
    keep.push(f.put(claudeApp + '/GPUCache/today', 'new', 1), f.put('.codex/cache/hot', 'new', 1))
    const storage = f.put(codex + '/Default/Partitions/x/Service Worker/CacheStorage' + (mac ? '.noindex' : '') + '/data')
    const locked = await f.scan({ platform, running: busy })
    assert.equal(locked.count, 0)
    for (const id of ['codexCache', 'claudeApp', 'codexApp']) {
      assert.equal(group(locked, id).blocked, true)
      assert.ok(group(locked, id).totalBytes > 0)
    }
    const plan = await f.scan({ platform })
    assert.equal(plan.count, old.length + 1)
    assert.equal(group(plan, 'partitionCache').optIn, true)
    const result = await f.run(plan)
    assert.deepEqual(result.failures, [])
    assert.ok(keep.every(exists))
    assert.deepEqual(old.filter(exists), [])
    assert.ok(exists(storage))
    const fresh = await f.scan({ platform })
    const extra = await f.run(fresh, { ids: [group(fresh, 'partitionCache').items[0].id] })
    assert.equal(extra.count, 1)
    assert.ok(!exists(storage))
    assert.ok(keep.every(exists))
  })
}

test('desktop process detection handles helper processes and Windows MSIX host names', () => {
  assert.deepEqual(parseProcesses('"Claude.exe","42"\r\n"ChatGPT.exe","1"', 'win32'), busy)
  assert.deepEqual(parseProcesses('/Applications/Claude.app/Contents/MacOS/Claude\n/Applications/Codex Helper (GPU)', 'darwin'), busy)
  assert.deepEqual(parseProcesses('WindowsTerminal.exe\nChatSweep.exe', 'win32'), idle)
})

test('cache cleanup checks again if an app starts after the scan', async t => {
  const f = setup(t)
  const file = f.put('AppData/Roaming/Codex/GPUCache/blob')
  const plan = await f.scan()
  let checks = 0
  const result = await f.run(plan, { getRunning: async () => ++checks === 1 ? idle : busy })
  assert.equal(result.count, 0)
  assert.equal(result.failures.length, 1)
  assert.ok(exists(file))
})

test('rollout fallback marks data approximate, keeps unknown/corrupt conversations read-only', async t => {
  const f = setup(t)
  f.put(rollout(1), codexMessage(1, 'fallback old', f.ago(30)))
  f.put(rollout(2), codexMessage(2, 'fallback recent', f.ago(3)))
  if (zlib.zstdCompressSync) f.put(rollout(3, true) + '.zst', zlib.zstdCompressSync(codexMessage(3, 'archive', f.ago(40))))
  f.put(rollout(4) + '.zst', 'corrupt')
  f.put('.codex/generated_images/' + uuid(2) + '/img.png')
  const plan = await f.scan()
  assert.equal(plan.codex.approximate, true)
  assert.deepEqual(ids(plan), [])
  assert.equal(plan.codex.olderCount, zlib.zstdCompressSync && zlib.createZstdDecompress ? 2 : 1)
  assert.equal(plan.codex.rollouts[0].title, 'fallback old')
  assert.equal(group(plan, 'images').items.length, 0)
})

test('changes to a selected chat or to the newest-N ranking invalidate a stale plan', async t => {
  const f = setup(t)
  const a = f.put(claude(1), message('recently modified'), 25)
  const b = f.put(claude(2), message('old'), 30)
  const c = f.put(claude(3), message('newest'), 15)
  const plan = await f.scan({ keep: 1 })
  assert.equal(plan.count, 2)
  fs.renameSync(c, path.join(f.dir, 'moved'))
  // The second file changed but is still older than the first. The first
  // therefore moves into the protected slot when the third disappears.
  fs.appendFileSync(b, message('changed content', f.ago(30)))
  fs.utimesSync(b, f.ago(30), f.ago(30))
  const result = await f.run(plan)
  assert.equal(result.count, 0)
  assert.equal(result.failures.length, 2)
  assert.ok(exists(a) && exists(b))
})

test('fixture-only CLI rejects the real home, aliases, missing override and overlapping trash', t => {
  const f = setup(t)
  assert.throws(() => fixturePaths(f.trashDir, ''))
  assert.throws(() => fixturePaths(undefined, f.home))
  assert.throws(() => fixturePaths(f.trashDir, os.homedir()))
  const alias = path.join(f.dir, 'alias')
  fs.symlinkSync(f.home, alias, 'junction')
  assert.throws(() => fixturePaths(f.trashDir, alias))
  assert.throws(() => fixturePaths(f.file('.codex/trash'), f.home))
  assert.throws(() => fixturePaths(f.home, f.home))
  assert.equal(fixturePaths(f.trashDir, f.home).home, fs.realpathSync.native(f.home))
})

test('Codex lookup supports npm bin scripts and Windows command shims', t => {
  const f = setup(t)
  const cmd = f.put('bin/codex.cmd', '@echo off')
  fs.chmodSync(cmd, 0o755)
  const env = { PATH: f.file('bin') }
  assert.deepEqual(findCodex(env, 'win32'), { type: 'cmd', file: cmd })
  const file = f.put('bin/node_modules/@openai/codex/bin/codex.js', '')
  assert.deepEqual(findCodex(env, 'win32'), { type: 'node', file })
})

test('a rollout modified during backup is never handed to Codex', sqliteOptions, async t => {
  const f = setup(t)
  const original = makeState(f).thread(1).file
  const plan = await f.scan()
  let cliCalls = 0
  const result = await f.run(plan, {
    async trash(copy) {
      await f.trash(copy)
      fs.appendFileSync(original, codexMessage(1, 'new activity', new Date()))
    },
    codexDelete() { cliCalls++ }
  })
  assert.equal(cliCalls, 0)
  assert.equal(result.failures.length, 1)
  assert.equal(result.bytes, 0)
  assert.deepEqual(log(f).map(row => row.method), ['backup-trash'])
  assert.ok(fs.readFileSync(original, 'utf8').includes('new activity'))
})

test('two rows claiming one rollout are never deletable', sqliteOptions, async t => {
  const f = setup(t)
  const db = makeState(f)
  const a = db.thread(1)
  db.thread(2, { storedPath: a.file })
  assert.deepEqual(ids(await f.scan()), [])
})

test('mixed-age caches stop between moves if the app opens', async t => {
  const f = setup(t)
  const base = 'AppData/Roaming/Claude/Code Cache/'
  const old = [f.put(base + 'a'), f.put(base + 'b')]
  const recent = f.put(base + 'recent', 'new', 1)
  const plan = await f.scan()
  let checks = 0
  const result = await f.run(plan, { getRunning: async () => ++checks < 3 ? idle : busy })
  assert.equal(result.failures.length, 1)
  assert.equal(old.filter(exists).length, 1)
  assert.ok(exists(recent))
  assert.equal(log(f).length, 1)
  assert.equal(result.bytes, log(f)[0].size)
})

test('replacing an artifact directory with a junction after the rescan aborts the entire session', async t => {
  const f = setup(t)
  const transcript = f.put(claude(1), message('old'))
  const artifact = f.put('.claude/file-history/' + uuid(1) + '/old')
  const dir = path.dirname(artifact)
  const moved = path.join(f.dir, 'outside')
  const plan = await f.scan()
  const result = await f.run(plan, {
    async rescan(options) {
      const fresh = await scan(options)
      fs.renameSync(dir, moved)
      fs.symlinkSync(moved, dir, 'junction')
      return fresh
    }
  })
  assert.equal(result.count, 0)
  assert.equal(result.failures.length, 1)
  assert.ok(exists(transcript) && exists(path.join(moved, 'old')))
  assert.equal(exists(f.trashDir), false)
})
