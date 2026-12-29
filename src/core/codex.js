const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { execFile, spawn } = require('node:child_process')
const { promisify } = require('node:util')
const { UUID } = require('./policy')
const { checkedStat } = require('./files')
const { hasThread } = require('./database')

// Codex waits for its database while another Codex process (an image generation, a
// running chat) writes to it, so one delete can take minutes on a busy profile.
const DELETE_TIMEOUT = 5 * 60 * 1000
const run = promisify(execFile)

function executable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK)
    return fs.statSync(file).isFile()
  } catch { return false }
}

function findCodex(env = process.env, platform = process.platform) {
  const windows = platform === 'win32'
  const dirs = (env.PATH || env.Path || '').split(windows ? ';' : ':')
    .map(s => s.replace(/^"(.*)"$/, '$1')).filter(dir => path.isAbsolute(dir))
  if (windows && env.APPDATA) dirs.push(path.join(env.APPDATA, 'npm'))
  if (!windows) dirs.push('/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin'))
  for (const dir of new Set(dirs)) {
    const binary = path.join(dir, windows ? 'codex.exe' : 'codex')
    if (executable(binary)) return { type: 'binary', file: binary }
    const js = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    if (fs.existsSync(js) && fs.statSync(js).isFile()) return { type: 'node', file: js }
    const cmd = path.join(dir, 'codex.cmd')
    if (windows && executable(cmd)) return { type: 'cmd', file: cmd }
  }
  throw new Error('Codex CLI를 찾을 수 없습니다.')
}

// Refuse linked state files before handing the tree to an external program.
function command(home, args) {
  const cli = findCodex()
  const codexHome = path.join(home, '.codex')
  const env = { ...process.env, CODEX_HOME: codexHome, HOME: home, USERPROFILE: home }
  delete env.CODEX_SQLITE_HOME
  // Finder-launched apps may have a minimal PATH. npm's Unix launcher uses
  // /usr/bin/env node, so discovery alone isn't enough to run the script.
  if (process.platform === 'darwin') {
    env.PATH = [env.PATH, path.dirname(cli.file), '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(':')
  }
  if (home !== os.homedir()) {
    env.APPDATA = path.join(home, 'AppData', 'Roaming')
    env.LOCALAPPDATA = path.join(home, 'AppData', 'Local')
  }
  for (const entry of fs.readdirSync(codexHome, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('Codex 폴더에 연결된 경로가 있습니다.')
  }
  const options = { env, cwd: home, windowsHide: true }
  if (cli.type === 'node') {
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
    return { file: process.execPath, args: [cli.file, ...args], options }
  }
  if (cli.type === 'cmd') {
    // Only fixed words, a validated UUID and an absolute, shell-safe path reach cmd.exe.
    if (/[&|<>^%!"\r\n]/.test(cli.file)) throw new Error('Codex CLI 경로를 확인해 주세요.')
    options.windowsVerbatimArguments = true
    return { file: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'),
      args: ['/d', '/s', '/c', '""' + cli.file + '" ' + args.join(' ') + '"'], options }
  }
  return { file: cli.file, args, options }
}

function failed(reason, exitCode = null, stderr = '') {
  return Object.assign(new Error('Codex CLI 삭제 실패 (' + reason + ')'), { exitCode, stderr })
}

// One "codex app-server" takes every delete request of a clean-up. Starting the
// CLI again for each chat costs over a second. Resolves to null on versions
// without it, so the caller can use "codex delete".
function startServer(home) {
  return new Promise(resolve => {
    let child
    try {
      const run = command(home, ['app-server'])
      child = spawn(run.file, run.args, { ...run.options, stdio: ['pipe', 'pipe', 'ignore'] })
    } catch { resolve(null); return }
    const waiting = new Map()
    let next = 0
    let text = ''
    const end = () => {
      for (const { reject } of waiting.values()) reject(failed('연결 종료'))
      waiting.clear()
      resolve(null)
    }
    child.on('error', end)
    child.on('exit', end)
    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      const lines = (text + chunk).split('\n')
      text = lines.pop()
      for (const line of lines) {
        let message
        try { message = JSON.parse(line) } catch { continue }
        const request = !message.method && waiting.get(message.id)
        if (!request) continue
        waiting.delete(message.id)
        if (message.error) request.reject(failed(String(message.error.message || '오류').slice(0, 200)))
        else request.resolve(message.result)
      }
    })
    const call = (method, params) => new Promise((done, reject) => {
      const id = ++next
      const timer = setTimeout(() => { waiting.delete(id); reject(failed('시간 초과')) }, DELETE_TIMEOUT)
      waiting.set(id, { resolve: v => { clearTimeout(timer); done(v) }, reject: e => { clearTimeout(timer); reject(e) } })
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
    })
    // Never cut a delete short: Codex removes the rollout and the rows in steps.
    const close = async () => {
      for (const end = Date.now() + DELETE_TIMEOUT; waiting.size && Date.now() < end;) await new Promise(r => setTimeout(r, 200))
      child.stdin.end()
      setTimeout(() => child.kill(), 5000).unref()
    }
    call('initialize', { clientInfo: { name: 'chatsweep', version: require('../../package.json').version } }).then(() => {
      child.stdin.write('{"method":"initialized"}\n')
      resolve({ remove: threadId => call('thread/delete', { threadId }), close })
    }, () => { close(); resolve(null) })
  })
}

// Codex removal strategy. This is the only place that asks Codex to delete a
// chat. No direct edits to rollouts, the index or SQLite, even on older CLI
// versions that reject --force.
function codexRemover() {
  let server
  async function remove(uuid, { home, rollout }) {
    if (!new RegExp('^' + UUID + '$', 'i').test(uuid)) throw new Error('잘못된 대화 ID입니다.')
    if (!checkedStat(home, rollout)?.isFile()) throw new Error('대화 파일을 찾을 수 없습니다.')
    server ||= startServer(home)
    const live = await server
    try {
      if (live) {
        await live.remove(uuid)
        return { exitCode: 0, stderr: '' }
      }
      const { file, args, options } = command(home, ['delete', '--force', uuid])
      try {
        const { stderr } = await run(file, args, { ...options, timeout: DELETE_TIMEOUT, maxBuffer: 1024 * 1024 })
        return { exitCode: 0, stderr }
      } catch (error) {
        throw failed(error.killed ? '시간 초과' : error.code || '오류', error.code, error.stderr)
      }
    } catch (error) {
      // A slow delete may still land: count it once the row and the file are both gone.
      // A refusal from Codex is final and needs no waiting.
      if (!/시간 초과|연결 종료/.test(error.message)) throw error
      for (const end = Date.now() + 30000; Date.now() < end; await new Promise(r => setTimeout(r, 1000))) {
        if (!hasThread(home, uuid) && !checkedStat(home, rollout)) return { exitCode: 0, stderr: '', late: true }
      }
      throw error
    }
  }
  remove.close = async () => { await (await server)?.close(); server = undefined }
  return remove
}

module.exports = { findCodex, codexRemover }
