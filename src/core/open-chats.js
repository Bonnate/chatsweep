const path = require('node:path')
const fs = require('node:fs')
const { children, checkedStat } = require('./files')

// Chats the Claude desktop app still lists, and sessions that are running now.
// An unreadable list means "unknown", which the caller must treat as "all open".
function claudeOpen({ home, platform, warn }) {
  const open = new Map()
  const running = new Set()
  let complete = true
  const fail = (file, error) => { complete = false; warn(file, error) }
  const read = file => {
    if (!checkedStat(home, file)?.isFile()) throw new Error('목록 파일 확인 필요')
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  }
  const app = platform === 'darwin' ? ['Library', 'Application Support', 'Claude'] : ['AppData', 'Roaming', 'Claude']
  const root = path.join(home, ...app, 'claude-code-sessions')
  for (const account of children(home, root, fail)) {
    if (!account.isDirectory()) continue
    for (const org of children(home, path.join(root, account.name), fail)) {
      if (!org.isDirectory()) continue
      const dir = path.join(root, account.name, org.name)
      for (const entry of children(home, dir, fail)) {
        if (!entry.isFile() || !/^local_.+\.json$/.test(entry.name)) continue
        const file = path.join(dir, entry.name)
        try {
          const chat = read(file)
          if (chat.isArchived) continue
          for (const id of [chat.cliSessionId, chat.lastAssistantCliSessionId]) {
            if (typeof id === 'string') open.set(id.toLowerCase(), String(chat.title || ''))
          }
        } catch (error) { fail(file, error) }
      }
    }
  }
  const live = path.join(home, '.claude', 'sessions')
  for (const entry of children(home, live, fail)) {
    if (!entry.isFile() || !/^\d+\.json$/.test(entry.name)) continue
    try {
      const id = read(path.join(live, entry.name)).sessionId
      if (typeof id === 'string') running.add(id.toLowerCase())
    } catch (error) { fail(path.join(live, entry.name), error) }
  }
  return { open, running, complete }
}

module.exports = { claudeOpen }
