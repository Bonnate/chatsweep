const fs = require('node:fs')
const zlib = require('node:zlib')
const { checkedStat } = require('./files')

function timestamp(value) {
  const time = typeof value === 'number' ? (value < 1e11 ? value * 1000 : value) : Date.parse(value)
  return Number.isFinite(time) ? time : 0
}

function compact(text) {
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, 140) : ''
}

function userText(content) {
  const parts = Array.isArray(content) ? content : [content]
  for (const part of parts) {
    if (typeof part !== 'string' && !['text', 'input_text'].includes(part?.type)) continue
    const text = compact(typeof part === 'string' ? part : part.text)
    if (!text || /^(?:<(?:command[-_]|local-command|system-reminder|task-notification|environment_context|permissions instructions|app-context|user_instructions|instructions>|ide_|turn_aborted|collaboration_mode|skill>|subagent_notification|context|environment_details)|# AGENTS\.md instructions|This session is being continued from a previous conversation)/i.test(text)) continue
    return text
  }
  return ''
}

function readMessage(data, record, kind) {
  const p = record.payload || {}
  data.lastUsed = Math.max(data.lastUsed, timestamp(record.timestamp), timestamp(p.timestamp), timestamp(record.message?.timestamp))
  if (kind === 'codex') {
    if (record.type === 'session_meta') {
      data.project ||= compact(p.cwd)
      if (p.id) data.uuid = p.id
    }
    if (p.type === 'user_message') data.title ||= userText(p.message)
    if (p.role === 'user') data.title ||= userText(p.content)
  } else {
    data.project ||= compact(record.cwd)
    if (record.type === 'summary') data.summary ||= compact(record.summary)
    if (record.type !== 'user' || record.isMeta || record.isSidechain || record.isCompactSummary ||
        record.toolUseResult || record.message?.role === 'assistant') return
    data.title ||= userText(record.message?.content)
  }
}

// Stream old transcripts, including concatenated zstd frames. Bound individual
// records: a single inline image or tool result can be hundreds of MB.
async function readMessages(file, kind, tick = () => {}) {
  const compressed = file.endsWith('.zst')
  const data = { lastUsed: 0 }
  if (compressed && !zlib.createZstdDecompress) return { ...data, title: '(압축됨)', unknown: true }
  const stream = fs.createReadStream(file, { highWaterMark: 512 * 1024 })
  let input = stream
  if (compressed) {
    input = zlib.createZstdDecompress({ chunkSize: 256 * 1024 })
    stream.on('error', error => input.destroy(error)).pipe(input)
  }
  const limit = 4 * 1024 * 1024
  let pending = ''
  let oversized = false
  function line(text) {
    if (!text.trim()) return
    // Parse the small records needed for a title. For large records and later
    // messages, timestamps are sufficient and avoid materializing tool data.
    if (!oversized && (!data.title || text.length < 4096)) {
      try {
        const record = JSON.parse(text)
        if (record) readMessage(data, record, kind)
        return
      } catch {
        data.unknown = true
        return
      }
    }
    let found = false
    for (const match of text.matchAll(/"timestamp"\s*:\s*(?:"([^"]+)"|(\d+))/g)) {
      const time = timestamp(match[1] || Number(match[2]))
      if (time) found = true
      data.lastUsed = Math.max(data.lastUsed, time)
    }
    if (oversized && !found) data.unknown = true
  }
  try {
    input.setEncoding('utf8')
    for await (const chunk of input) {
      tick()
      let start = 0
      for (;;) {
        const end = chunk.indexOf('\n', start)
        const piece = chunk.slice(start, end < 0 ? undefined : end)
        if (pending.length + piece.length > limit) oversized = true
        if (oversized) pending = pending.slice(0, 8192) + (pending.slice(-8192) + piece).slice(-8192)
        else pending += piece
        if (end < 0) break
        line(pending)
        pending = ''
        oversized = false
        start = end + 1
      }
    }
    line(pending)
  } finally {
    stream.destroy()
    input.destroy()
  }
  data.title ||= data.summary || (compressed ? '(압축됨)' : '제목 없는 대화')
  return data
}

// The index is an additional use signal. It is never written by ChatSweep.
function readIndex(home, file, warn) {
  const index = new Map()
  try {
    if (!checkedStat(home, file)?.isFile()) return index
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      let row
      try { row = JSON.parse(line) } catch { continue }
      if (!row?.id) continue
      const previous = index.get(row.id)
      const updated = timestamp(row.updated_at)
      if (!previous || previous.updated <= updated) index.set(row.id, { updated, title: compact(row.thread_name) })
    }
  } catch (error) { warn(file, error) }
  return index
}

function decodeProject(slug) {
  return slug.replace(/^([A-Za-z])--/, '$1:/').replaceAll('-', '/')
}

module.exports = { readMessages, readIndex, decodeProject }
