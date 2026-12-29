const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { inspect, children, snapshot, inside } = require('./files')
const { eligibleChats, UUID, rolloutPattern, DAY, SCRATCH_DAYS } = require('./policy')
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

// A finished one-off run: started by "codex exec" in a temporary folder that no longer
// exists. Nobody reopens these (image generation leaves one per picture), so they get a
// short retention of their own instead of crowding out real chats in the newest-N ranking.
function tempRoots(home, platform) {
  const roots = [os.tmpdir()]
  if (platform === 'win32') roots.push(path.join(home, 'AppData', 'Local', 'Temp'))
  else roots.push('/tmp', '/private/tmp', '/var/folders', '/private/var/folders')
  return roots.map(r => path.resolve(r))
}

function isScratch(row, roots, linked) {
  if (row.source !== 'exec' || row.archived || linked.has(String(row.id).toLowerCase())) return false
  const dir = typeof row.cwd === 'string' ? row.cwd.replace(/^\\\\\?\\/, '') : ''
  if (!dir || !path.isAbsolute(dir)) return false
  const target = path.resolve(dir)
  if (!roots.some(root => target !== root && inside(root, target))) return false
  try { fs.lstatSync(target); return false } catch (error) { return error.code === 'ENOENT' }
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
  const roots = tempRoots(ctx.home, ctx.platform)
  const linked = new Set(data.edges.flatMap(e => [String(e.parent_thread_id).toLowerCase(), String(e.child_thread_id).toLowerCase()]))
  const scratchCutoff = (ctx.now ?? Date.now()) - SCRATCH_DAYS * DAY
  const targets = new Map()
  const entries = []
  let totalRollouts = 0
  for (const row of data.rows) {
    const uuid = row.id
    const scratch = isScratch(row, roots, linked)
    const category = scratch ? 'scratch' : row.archived ? 'archived' : 'codex'
    const cutoff = scratch ? scratchCutoff : ctx.cutoff
    ctx.progress(scratch ? 'Codex 임시 작업 기록' : row.archived ? 'Codex 보관 대화' : 'Codex 대화')
    const lastUsed = Math.max(row.recency_at_ms || 0, row.updated_ms || 0)
    const main = resolveRollout(ctx.home, row.rollout_path, ctx.warn)
    const image = validId.test(uuid) ? inspect(ctx.home, path.join(base, 'generated_images', uuid), ctx.warn) : null
    const imageBytes = image?.directory ? image.bytes : 0
    const bytes = (main?.bytes || 0) + imageBytes
    ctx.total(category, bytes)
    totalRollouts += main?.bytes || 0
    ctx.stats.threads++
    const older = lastUsed > 0 && lastUsed < cutoff
    if (older) {
      ctx.stats.olderCount++
      ctx.stats.olderBytes += bytes
      ctx.stats.olderRollouts += main?.bytes || 0
      ctx.stats.olderImages += imageBytes
    }
    const entry = {
      category, uuid, lastUsed, method: 'codex', rolloutPath: row.rollout_path, scratch: scratch || undefined,
      title: String(row.name || row.title || row.preview || '제목 없는 대화').replace(/\s+/g, ' ').trim().slice(0, 180),
      project: row.cwd || '', parts: main ? [main] : [],
      image: image?.directory && image.bytes && !image.blocked && image.lastUsed < cutoff ? snapshot(image) : undefined,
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
  // Real chats share one ranking for the newest-N rule; finished temporary runs have none.
  const eligible = [...eligibleChats(entries.filter(e => !e.scratch), ctx.cutoff, ctx.keep),
    ...eligibleChats(entries.filter(e => e.scratch), scratchCutoff, 0)]
  for (const entry of descendantsFor(eligible, data.edges)) {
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
