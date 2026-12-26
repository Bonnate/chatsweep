const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const { UUID } = require('./policy')
const { checkedStat } = require('./files')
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

// Codex removal strategy. This is the only place that invokes the official
// delete command. No direct edits to rollouts, the index or SQLite, even on
// older CLI versions that reject --force.
async function codexDelete(uuid, { home, rollout }) {
  if (!new RegExp('^' + UUID + '$', 'i').test(uuid)) throw new Error('잘못된 대화 ID입니다.')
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
  // Refuse linked state files before handing this tree to an external program.
  for (const entry of fs.readdirSync(codexHome, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('Codex 폴더에 연결된 경로가 있습니다.')
  }
  if (!checkedStat(home, rollout)?.isFile()) throw new Error('대화 파일을 찾을 수 없습니다.')
  let command = cli.file
  let args = ['delete', '--force', uuid]
  const options = { env, cwd: home, windowsHide: true, timeout: 60000, maxBuffer: 1024 * 1024 }
  if (cli.type === 'node') {
    command = process.execPath
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
    args.unshift(cli.file)
  } else if (cli.type === 'cmd') {
    // Only a validated UUID and an absolute, shell-safe path reach cmd.exe.
    if (/[&|<>^%!"\r\n]/.test(command)) throw new Error('Codex CLI 경로를 확인해 주세요.')
    options.windowsVerbatimArguments = true
    args = ['/d', '/s', '/c', '""' + command + '" ' + args.join(' ') + '"']
    command = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
  }
  try {
    const { stderr } = await run(command, args, options)
    return { exitCode: 0, stderr }
  } catch (error) {
    const failure = new Error('Codex CLI 삭제 실패 (' + (error.killed ? '시간 초과' : error.code || '오류') + ')')
    failure.exitCode = error.code ?? null
    failure.stderr = error.stderr || ''
    throw failure
  }
}

module.exports = { findCodex, codexDelete }
