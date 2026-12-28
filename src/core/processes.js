const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const path = require('node:path')
const run = promisify(execFile)

function parseProcesses(output, platform) {
  const names = output.split(/\r?\n/).map(line => platform === 'win32'
    ? line.split(',')[0].replaceAll('"', '').trim()
    : path.posix.basename(line.trim()))
  // The Windows OpenAI.Codex MSIX can run ChatGPT.exe as its desktop host.
  // Treat an ambiguous CLI process as busy too.
  return {
    claude: names.some(n => /^claude(?: helper.*|\.exe)?$/i.test(n)),
    codex: names.some(n => /^(?:codex|chatgpt)(?: helper.*|\.exe)?$/i.test(n) || /^codex-.*(?:\.exe)?$/i.test(n))
      || /[\\/]Codex\.app[\\/]/i.test(output),
    opencode: names.some(n => /^opencode(?: helper.*|\.exe)?$/i.test(n)),
    antigravity: names.some(n => /^antigravity(?: helper.*|\.exe)?$/i.test(n))
  }
}

async function runningApps() {
  const windows = process.platform === 'win32'
  const command = windows ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32',
    'WindowsPowerShell', 'v1.0', 'powershell.exe') : '/bin/ps'
  try {
    const { stdout } = await run(command, windows ? ['-NoLogo', '-NoProfile', '-NonInteractive',
      '-Command', '[System.Diagnostics.Process]::GetProcesses().ProcessName'] : ['-A', '-o', 'comm='],
      { windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024 })
    if (!stdout.trim()) throw new Error('No process list')
    return parseProcesses(stdout, process.platform)
  } catch {
    // Never infer "closed" from a failed query.
    return { claude: true, codex: true, opencode: true, antigravity: true }
  }
}

module.exports = { runningApps, parseProcesses }
