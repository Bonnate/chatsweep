const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { checkedStat } = require('./files')

function writerBusy(home, id) {
  const file = path.join(home, '.codex', 'thread-writer-locks', id + '.lock')
  try {
    const stat = checkedStat(home, file)
    if (!stat) return false
    if (!stat.isFile() || stat.nlink !== 1) return true
    const options = { windowsHide: true, timeout: 6000, encoding: 'utf8' }
    if (process.platform === 'win32') {
      const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      // Open the existing file only, with no sharing. A stale filename alone
      // is not proof of a writer. No lock files are created or modified.
      const result = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command',
        'try { $f=[IO.File]::Open($env:CHATSWEEP_LOCK,"Open","Read","None"); $f.Dispose(); exit 0 } catch { exit 1 }'],
        { ...options, env: { ...process.env, CHATSWEEP_LOCK: file } })
      return result.status !== 0
    }
    // macOS lsof reports any open writer handle, including advisory locks.
    const result = spawnSync('/usr/sbin/lsof', ['-nP', '-Fp', '--', file], options)
    return result.status !== 1 || !!result.stdout || !!result.stderr
  } catch { return true }
}
module.exports = { writerBusy }
