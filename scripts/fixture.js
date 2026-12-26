const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DAY } = require('../src/core/policy')

const uuid = n => '01234567-1111-4abc-8def-' + String(n).padStart(12, '0')
const rollout = (n, archive = false) => '.codex/' + (archive ? 'archived_sessions/' : 'sessions/2025/01/02/') +
  'rollout-2025-01-02T12-13-14-' + uuid(n) + '.jsonl'
const project = '.claude/projects/-Users-kim-code'
const claude = n => project + '/' + uuid(n) + '.jsonl'
const message = (text, time) => JSON.stringify({ type: 'user', message: { role: 'user', content: text }, timestamp: time }) + '\n'
const codexMessage = (n, text, time) => JSON.stringify({ type: 'session_meta', payload: { id: uuid(n), cwd: '/Users/kim/code' } }) +
  '\n' + JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: text }, timestamp: time }) + '\n'

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatsweep-test-'))
  const home = path.join(dir, 'home')
  const userData = path.join(dir, 'userData')
  const trashDir = path.join(dir, 'trash')
  fs.mkdirSync(home)
  const file = name => path.join(home, name)
  const ago = days => new Date(Date.now() - days * DAY)
  function put(name, content = 'sample', age = 100) {
    const target = file(name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
    fs.utimesSync(target, ago(age), ago(age))
    return target
  }
  async function trash(target) {
    fs.mkdirSync(trashDir, { recursive: true })
    const bucket = fs.mkdtempSync(path.join(trashDir, 'entry-'))
    fs.renameSync(target, path.join(bucket, path.basename(target)))
  }
  const dispose = () => {
    if (path.dirname(dir) !== path.resolve(os.tmpdir()) || !path.basename(dir).startsWith('chatsweep-test-')) throw new Error('Invalid test path')
    // Test runners can collect generated trees without recursive deletion.
    const archive = process.env.CHATSWEEP_TEST_ARCHIVE
    if (archive) {
      const target = path.resolve(archive, path.basename(dir))
      if (path.dirname(target) !== path.resolve(archive) || fs.existsSync(target)) throw new Error('Invalid archive')
      fs.mkdirSync(archive, { recursive: true })
      fs.renameSync(dir, target)
    }
  }
  return { dir, home, file, userData, trashDir, put, ago, trash, dispose }
}

module.exports = { fixture, claude, rollout, uuid, message, codexMessage, project }

if (require.main === module) {
  const f = fixture()
  for (let i = 1; i <= 14; i++) f.put(claude(i), message('테스트 대화 ' + i, f.ago(i * 2)), i * 2)
  f.put(project + '/' + uuid(14) + '/tool-results/example.txt', 'fixture')
  f.put('.claude/debug/' + uuid(14) + '.txt')
  f.put('.claude/shell-snapshots/test.sh')
  f.put('.claude/settings.json', '{}')
  f.put('.claude/projects/-Users-kim-code/memory/MEMORY.md')
  f.put('.codex/config.toml', '')
  f.put('.codex/auth.json', '{}')
  const db = require('./codex-fixture').makeState(f, { freePages: true })
  for (let i = 1; i <= 12; i++) db.thread(i, {
    age: 30 + i, title: '테스트 스레드 ' + i, archived: i === 12, multi: i === 12,
    fileId: 100 + i, zst: i === 12, prefix: process.platform === 'win32'
  })
  db.edge(11, 12)
  f.put('.codex/generated_images/' + uuid(11) + '/preview.png', 'fixture')
  f.put('.codex/generated_images/' + uuid(99) + '/orphan.png', 'fixture')
  f.put('AppData/Roaming/Claude/Cache/index')
  console.log(JSON.stringify({ home: f.home, trashDir: f.trashDir, bin: db.fakeCli() }))
}
