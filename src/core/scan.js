const path = require('node:path')
const os = require('node:os')
const { DAY, policy, sessionPattern, rolloutPattern, eligibleChats } = require('./policy')
const { children, inspect, snapshot, digest, oldParts } = require('./files')
const { runningApps } = require('./processes')
const { readMessages, readIndex, decodeProject } = require('./messages')
const { desktopCaches, codexCaches, extras } = require('./discovery')
const { writerBusy } = require('./locks')
const { indexedThreads } = require('./threads')
const { claudeOpen } = require('./open-chats')
const { openCodeChats } = require('./opencode')
const { antigravityChats } = require('./antigravity')

const labels = {
  codex: 'Codex 대화', archived: 'Codex 보관 대화', scratch: 'Codex 임시 작업 기록', images: 'Codex 생성 이미지', codexCache: 'Codex 캐시',
  claude: 'Claude Code 대화', helpers: '열린 Claude 대화의 보조 작업', extras: 'Claude Code 부가 기록',
  opencode: 'OpenCode 대화', opencodeOutput: 'OpenCode 명령 출력', antigravity: 'Antigravity 대화',
  claudeApp: 'Claude 앱 캐시', codexApp: 'Codex 앱 캐시', partitionCache: 'Codex 파티션 CacheStorage',
  compact: 'Codex DB 압축'
}
const owners = { codexCache: 'codex', claudeApp: 'claude', codexApp: 'codex', partitionCache: 'codex', compact: 'codex' }
const sum = list => list.reduce((acc, item) => acc + item.bytes, 0)

function *rollouts(ctx) {
  const { home, warn } = ctx
  const active = path.join(home, '.codex', 'sessions')
  function *byDate(dir, depth) {
    if (depth === 3) { yield dir; return }
    for (const entry of children(home, dir, warn)) {
      const pattern = depth === 0 ? /^\d{4}$/ : /^\d\d$/
      if (entry.isDirectory() && pattern.test(entry.name)) yield *byDate(path.join(dir, entry.name), depth + 1)
    }
  }
  const archive = path.join(home, '.codex', 'archived_sessions')
  for (const dir of [...byDate(active, 0), archive]) {
    for (const entry of children(home, dir, warn)) {
      const match = rolloutPattern.exec(entry.name)
      if (!match || !entry.isFile()) continue
      yield { category: dir === archive ? 'archived' : 'codex', uuid: match[1].toLowerCase(), file: path.join(dir, entry.name) }
    }
  }
}

async function metadata(ctx, entry, kind, file) {
  // A recent mtime already outranks every eligible chat. There is no need
  // to load its text or expose it to the renderer.
  if (entry.lastUsed >= ctx.cutoff || entry.unknown) return
  try {
    const data = await readMessages(file, kind, () => ctx.progress(kind === 'claude' ? labels.claude : labels[entry.category], false, false))
    if (data.unknown || (data.uuid && data.uuid.toLowerCase() !== entry.uuid)) {
      entry.unknown = true
      ctx.warn(file, new Error('대화 형식 확인 필요'))
    }
    entry.lastUsed = Math.max(entry.lastUsed, data.lastUsed)
    entry.title ||= data.title
    entry.project ||= data.project
  } catch (error) {
    entry.unknown = true
    ctx.warn(file, error)
  }
}

async function codexChats(ctx) {
  if (indexedThreads(ctx)) return
  // Rollout names do not prove thread identity, pinned state or parentage.
  // Without the authoritative index the fallback is a read-only estimate.
  ctx.stats.approximate = true
  const { home, warn } = ctx
  const base = path.join(home, '.codex')
  const index = readIndex(home, path.join(base, 'session_index.jsonl'), warn)
  for (const { category, uuid, file } of rollouts(ctx)) {
    ctx.progress(labels[category])
    const main = inspect(home, file, warn)
    if (!main || main.blocked || main.directory) continue
    ctx.total(category, main.bytes)
    ctx.stats.threads++
    const indexed = index.get(uuid)
    const entry = { category, uuid, title: indexed?.title, lastUsed: Math.max(main.lastUsed, indexed?.updated || 0) }
    await metadata(ctx, entry, 'codex', file)
    if (!entry.unknown && entry.lastUsed < ctx.cutoff) {
      ctx.stats.olderCount++
      ctx.stats.olderBytes += main.bytes
      ctx.stats.olderRollouts += main.bytes
      ctx.stats.rollouts.push({ category, title: entry.title, lastUsed: entry.lastUsed, bytes: main.bytes })
    }
  }
}

function *subagentFiles(node) {
  for (const child of node.children || []) {
    if (child.blocked) continue
    if (child.directory) yield *subagentFiles(child)
    else if (child.path.endsWith('.jsonl')) yield child.path
  }
}

async function claudeChats(ctx) {
  const { home, warn } = ctx
  const base = path.join(home, '.claude')
  const listed = claudeOpen(ctx)
  const projects = path.join(base, 'projects')
  const todos = new Map()
  const sessionIds = new Set()
  const entries = []
  let complete = listed.complete
  const incomplete = (file, error) => { complete = false; warn(file, error) }
  for (const item of children(home, path.join(base, 'todos'), incomplete)) {
    const id = item.name.slice(0, 36).toLowerCase()
    if (!item.name.endsWith('.json')) continue
    if (!todos.has(id)) todos.set(id, [])
    todos.get(id).push(path.join(base, 'todos', item.name))
  }
  for (const project of children(home, projects, incomplete)) {
    if (project.isSymbolicLink()) complete = false
    if (!project.isDirectory() || /^(?:memory|memories|hooks|skills|plugins)$/i.test(project.name)) continue
    const dir = path.join(projects, project.name)
    for (const session of children(home, dir, incomplete)) {
      const match = sessionPattern.exec(session.name)
      if (!match) continue
      const id = match[1]
      const uuid = id.toLowerCase()
      sessionIds.add(uuid)
      if (!session.isFile()) { complete = false; continue }
      ctx.progress(labels.claude)
      const file = path.join(dir, session.name)
      const main = inspect(home, file, warn)
      if (!main || main.blocked || main.directory) continue
      const folder = inspect(home, path.join(dir, id), warn, true, 'session')
      const dirs = [folder, inspect(home, path.join(base, 'file-history', id), warn),
        inspect(home, path.join(base, 'session-env', id), warn)].filter(Boolean)
      const files = [inspect(home, path.join(base, 'debug', id + '.txt'), warn),
        ...(todos.get(uuid) || []).map(todo => inspect(home, todo, warn))].filter(Boolean)
      const parts = [main, ...dirs, ...files]
      ctx.total('claude', sum(parts))
      const entry = { uuid, parts, lastUsed: Math.max(...parts.map(p => p.lastUsed)),
        protected: listed.running.has(uuid) || (ctx.keepOpen && listed.open.has(uuid)) || parts.some(p => p.blocked) || dirs.some(p => !p.directory) || files.some(p => p.directory),
        project: decodeProject(project.name) }
      if (ctx.keepOpen && listed.open.has(uuid)) {
        // The chat itself stays. Finished helper logs are only a copy of work it already reports.
        const logs = inspect(home, path.join(dir, id, 'subagents'), warn, true, true)
        ctx.total('helpers', logs?.bytes || 0)
        const old = oldParts(logs, ctx.cutoff)
        if (old.length) ctx.add('helpers', { title: listed.open.get(uuid) || '제목 없는 대화', project: entry.project,
          lastUsed: Math.max(...old.map(p => p.lastUsed)), parts: old })
      } else if (!entry.protected) await metadata(ctx, entry, 'claude', file)
      if (folder && !entry.protected && entry.lastUsed < ctx.cutoff) {
        for (const sub of subagentFiles(folder)) await metadata(ctx, entry, 'claude', sub)
      }
      entries.push(entry)
    }
  }
  if (complete) {
    for (const entry of eligibleChats(entries, ctx.cutoff, ctx.keep)) ctx.add('claude', entry)
  }
  extras(ctx, sessionIds, complete)
}

async function scan(options = {}) {
  const { days, keep, keepOpen } = policy(options)
  const home = path.resolve(options.home || process.env.CHATSWEEP_HOME || os.homedir())
  const platform = options.platform || process.platform
  const running = options.running || await runningApps()
  const now = options.now ?? Date.now()
  const categories = Object.entries(labels).map(([id, label]) => ({
    id, label, blocked: !!running[owners[id]], optIn: id === 'compact' || id === 'partitionCache',
    totalBytes: 0, bytes: 0, items: []
  }))
  const groups = Object.fromEntries(categories.map(group => [group.id, group]))
  const databases = []
  const warnings = []
  let inspected = 0
  let lastReport = 0
  const ctx = {
    home, platform, running, keep, keepOpen, now, cutoff: now - days * DAY, databases, writerBusy: options.writerBusy || writerBusy,
    stats: { approximate: false, threads: 0, olderCount: 0, olderBytes: 0, olderRollouts: 0,
      olderImages: 0, unresolved: 0, freePagesBytes: 0, rollouts: [] },
    progress(stage, force = false, next = true) {
      if (next) inspected++
      if (force || Date.now() - lastReport >= 100) {
        options.onProgress?.({ stage, inspected })
        lastReport = Date.now()
      }
    },
    warn(file, error) {
      warnings.push({ file: path.relative(home, file), reason: error.code || error.message })
    },
    block(category) { groups[category].blocked = true },
    total(category, bytes) {
      groups[category].totalBytes += bytes
    },
    add(category, fields) {
      const { title, project = '', lastUsed, uuid, owner, method = 'trash', image, descendants,
        orphan, dbEstimateBytes, rolloutPath, sessions, table, index, scratch } = fields
      const parts = fields.parts.map(snapshot)
      const id = digest([category, ...parts.map(p => p.path)].join('\0'))
      const item = { id, title, project, lastUsed, uuid, owner, method, parts, image, descendants, orphan,
        dbEstimateBytes, rolloutPath, sessions, table, index, scratch, optIn: groups[category].optIn, bytes: fields.bytes ?? (sum(parts) + (image?.bytes || 0)) }
      groups[category].items.push(item)
      groups[category].bytes += item.bytes
      return item
    }
  }
  ctx.progress('Codex 대화', true)
  await codexChats(ctx)
  ctx.progress('Claude Code 대화', true)
  await claudeChats(ctx)
  ctx.progress('OpenCode 대화', true)
  openCodeChats(ctx)
  ctx.progress('Antigravity 대화', true)
  antigravityChats(ctx)
  ctx.progress('Codex 캐시', true)
  codexCaches(ctx)
  ctx.progress('앱 캐시', true)
  desktopCaches(ctx)
  for (const group of categories) group.items.sort((a, b) => a.lastUsed - b.lastUsed)
  return { home, platform, days, keep, keepOpen, scannedAt: now, running, categories, databases, warnings, codex: ctx.stats,
    bytes: sum(categories), count: categories.reduce((n, c) => n + c.items.length, 0) }
}

module.exports = { scan, sum, labels }
