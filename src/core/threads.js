const path = require('node:path')
const { inspect, children, snapshot, inside } = require('./files')
const { eligibleChats, UUID, rolloutPattern } = require('./policy')
const { dbInfo, databasePlan, readThreads, STATE, supported } = require('./database')
const { writerBusy } = require('./locks')

const validId = new RegExp('^' + UUID + '$', 'i')

function resolveRollout(home, value, warn) {
  if (typeof value !== 'string') return null
  const stripped = value.replace(/^\\\\\?\\/, '')
  if (!path.isAbsolute(stripped)) return null
  const base = path.join(home, '.codex')
  const target = path.resolve(stripped)
  if (!inside(base, target)) return null
  const parts = path.relative(base, target).split(path.sep)
  const archived = parts.length === 2 && parts[0] === 'archived_sessions'
  const dated = parts.length === 5 && parts[0] === 'sessions' && /^\d{4}$/.test(parts[1]) &&
    /^\d\d$/.test(parts[2]) && /^\d\d$/.test(parts[3])
  if ((!archived && !dated) || !rolloutPattern.test(parts.at(-1))) return null
  const plain = target.replace(/\.zst$/i, '')
  const files = [plain, plain + '.zst'].map(f => inspect(home, f, warn)).filter(Boolean)
  // Refuse an ambiguous second copy, or a link masquerading as one.
  return files.length === 1 && !files[0].blocked && !files[0].directory ? files[0] : null
}

function descendantsFor(entries, edges) {
  const eligible = new Map(entries.map(e => [e.uuid, e]))
  const children = new Map()
  for (const edge of edges) {
    if (!children.has(edge.parent_thread_id)) children.set(edge.parent_thread_id, new Set())
    children.get(edge.parent_thread_id).add(edge.child_thread_id)
  }
  // A cycle, missing child or protected descendant disqualifies every ancestor.
  function visit(id, seen) {
    if (seen.has(id) || !eligible.has(id)) return null
    const entry = eligible.get(id)
    if (entry.descendants !== undefined) return entry.descendants
    seen.add(id)
    const result = new Set()
    for (const child of children.get(id) || []) {
      const nested = visit(child, seen)
      if (!nested) { entry.descendants = null; break }
      result.add(child)
      for (const uuid of nested) result.add(uuid)
    }
    seen.delete(id)
    if (entry.descendants !== null) entry.descendants = [...result].sort()
    return entry.descendants
  }
  return entries.filter(entry => visit(entry.uuid, new Set()) !== null)
}

function threadPlan(ctx, data, historyUsed) {
  const base = path.join(ctx.home, '.codex')
  const ids = new Set(data.rows.map(r => String(r.id).toLowerCase()))
  const targets = new Map()
  const entries = []
  let totalRollouts = 0
  for (const row of data.rows) {
    const uuid = row.id
    const category = row.archived ? 'archived' : 'codex'
    ctx.progress(row.archived ? 'Codex 보관 대화' : 'Codex 대화')
    const lastUsed = Math.max(row.recency_at_ms || 0, row.updated_ms || 0)
    const main = resolveRollout(ctx.home, row.rollout_path, ctx.warn)
    const image = validId.test(uuid) ? inspect(ctx.home, path.join(base, 'generated_images', uuid), ctx.warn) : null
    const imageBytes = image?.directory ? image.bytes : 0
    const bytes = (main?.bytes || 0) + imageBytes
    ctx.total(category, bytes)
    totalRollouts += main?.bytes || 0
    ctx.stats.threads++
    const older = lastUsed > 0 && lastUsed < ctx.cutoff
    if (older) {
      ctx.stats.olderCount++
      ctx.stats.olderBytes += bytes
      ctx.stats.olderRollouts += main?.bytes || 0
      ctx.stats.olderImages += imageBytes
    }
    const entry = {
      category, uuid, lastUsed, method: 'codex', rolloutPath: row.rollout_path,
      title: String(row.name || row.title || row.preview || '제목 없는 대화').replace(/\s+/g, ' ').trim().slice(0, 180),
      project: row.cwd || '', parts: main ? [main] : [],
      image: image?.directory && image.bytes && !image.blocked && image.lastUsed < ctx.cutoff ? snapshot(image) : undefined,
      protected: (ctx.keepOpen && row.source === 'vscode' && !row.archived) || !validId.test(uuid) || !main || !lastUsed || !!row.is_pinned || data.active.has(uuid) ||
        (older && ctx.writerBusy(ctx.home, uuid))
    }
    if (main) {
      const key = ctx.platform === 'win32' ? main.path.toLowerCase() : main.path
      if (targets.has(key)) entry.protected = targets.get(key).protected = true
      targets.set(key, entry)
    } else ctx.stats.unresolved++
    entries.push(entry)
  }
  for (const entry of descendantsFor(eligibleChats(entries, ctx.cutoff, ctx.keep), data.edges)) {
    // Do not include an estimated SQLite share in reclaimable totals.
    entry.dbEstimateBytes = totalRollouts ? Math.round(historyUsed * entry.parts[0].bytes / totalRollouts) : 0
    ctx.add(entry.category, entry)
  }
  const generated = path.join(base, 'generated_images')
  for (const child of children(ctx.home, generated, ctx.warn)) {
    if (!child.isDirectory() || !validId.test(child.name) || ids.has(child.name.toLowerCase())) continue
    const node = inspect(ctx.home, path.join(generated, child.name), ctx.warn)
    if (!node || node.blocked || !node.directory) continue
    ctx.total('images', node.bytes)
    if (node.lastUsed < ctx.cutoff && node.bytes && !ctx.writerBusy(ctx.home, child.name)) {
      ctx.add('images', { title: child.name, project: 'generated_images', lastUsed: node.lastUsed,
        orphan: child.name, parts: [node] })
    }
  }
}

function indexedThreads(ctx) {
  const historyUsed = databasePlan(ctx)
  const file = path.join(ctx.home, '.codex', STATE)
  let data
  try {
    if (!supported || !dbInfo(ctx.home, STATE)) return false
    data = readThreads(ctx.home, ctx.cutoff)
  } catch (error) {
    ctx.warn(file, error)
    return false
  }
  threadPlan(ctx, data, historyUsed)
  return true
}

module.exports = { indexedThreads, resolveRollout, descendantsFor }
