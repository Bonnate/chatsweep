const fs = require('node:fs')
const path = require('node:path')
const { scan, sum } = require('./scan')
const { runningApps } = require('./processes')
const { unchanged, checkedStat } = require('./files')
const { DAY, SCRATCH_DAYS } = require('./policy')
const { hasThread, assertDeletable, compactDatabase, dbInfo } = require('./database')
const { writerBusy } = require('./locks')
const { resolveRollout } = require('./threads')
const { exportSessions, removeSession, shrink } = require('./opencode')
const { listWithout, forget } = require('./antigravity')

const PARALLEL = 4

// The renderer can only name IDs from the last main-process scan, never paths.
function select(plan, ids, excludeImages = []) {
  const all = plan.categories.flatMap(category => category.items)
  if (ids === undefined) ids = all.filter(item => !item.optIn).map(item => item.id)
  if (!Array.isArray(ids) || ids.length > all.length) throw new Error('선택 항목을 확인해 주세요.')
  const selected = new Set(ids)
  const items = all.filter(item => selected.has(item.id))
  const selectedThreads = new Set(items.filter(item => item.method === 'codex').map(item => item.uuid))
  if (items.length !== ids.length || !Array.isArray(excludeImages) ||
      items.some(item => item.descendants?.some(child => !selectedThreads.has(child)))) {
    throw new Error('선택 항목을 확인해 주세요.')
  }
  const omit = new Set(excludeImages)
  const bytes = sum(items) - items.reduce((n, i) => n + (omit.has(i.id) ? i.image?.bytes || 0 : 0), 0)
  // A child receives its own backup, CLI call and row check before any parent.
  function priority(i) {
    if (i.method === 'compact') return Infinity
    return i.descendants?.length || 0
  }
  items.sort((a, b) => priority(a) - priority(b))
  return { items, bytes, count: items.length, omit }
}

function assertUnchanged(home, part) {
  if (!unchanged(home, part)) throw new Error('검사 후 파일이 변경되었습니다.')
}

function auditLog(userData) {
  fs.mkdirSync(userData, { recursive: true, mode: 0o700 })
  const file = path.join(userData, 'cleanup.jsonl')
  const existing = checkedStat(userData, file)
  if (existing && (!existing.isFile() || existing.nlink > 1)) throw new Error('로그 경로를 확인해 주세요.')
  const fd = fs.openSync(file, 'a', 0o600)
  return {
    record(target, size, method, details = {}) {
      fs.writeSync(fd, JSON.stringify({ time: new Date().toISOString(), path: target, size, method, ...details }) + '\n')
    },
    close() { fs.closeSync(fd) }
  }
}

async function backupText(name, text, { userData, trash }, log) {
  const dir = await fs.promises.mkdtemp(path.join(userData, 'recovery-'))
  const copy = path.join(dir, name)
  await fs.promises.writeFile(copy, text, { flag: 'wx', mode: 0o600 })
  await trash(copy)
  log.record(copy, Buffer.byteLength(text), 'backup-trash')
  await fs.promises.rmdir(dir).catch(() => {})
}

async function backupRollout(part, { userData, trash }, log) {
  const dir = await fs.promises.mkdtemp(path.join(userData, 'recovery-'))
  const copy = path.join(dir, path.basename(part.path))
  await fs.promises.copyFile(part.path, copy, fs.constants.COPYFILE_EXCL)
  if ((await fs.promises.lstat(copy)).size !== part.bytes) throw new Error('대화 백업을 확인할 수 없습니다.')
  await trash(copy)
  log.record(copy, part.bytes, 'backup-trash')
  // Only discard our own empty staging directory. Failed copies remain available.
  await fs.promises.rmdir(dir).catch(() => {})
}

async function executePlan(plan, options) {
  const { ids, trash, codexDelete, userData, permanent = false, getRunning = runningApps,
    rescan = scan, onProgress = () => {} } = options
  if (typeof trash !== 'function' || typeof codexDelete !== 'function' || !userData) throw new Error('정리 설정 오류')
  const { items, count, omit } = select(plan, ids, options.excludeImages)
  const result = { bytes: 0, count: 0, failures: [] }
  if (!count) return result
  const { home, platform, days, keep, keepOpen } = plan
  const removal = permanent ? 'delete' : 'trash'
  // Redo discovery and the global newest-N ranking after confirmation.
  const fresh = await rescan({ home, platform, days, keep, keepOpen, running: await getRunning() })
  const current = new Map(fresh.categories.flatMap(group => group.items.map(item => [item.id, item])))
  const completed = new Set()
  const moved = []
  const compacted = new Map()
  const lockHeld = options.writerBusy || writerBusy
  const compact = options.compact || compactDatabase
  const log = auditLog(userData)
  let done = 0
  let openCode = 0
  async function clean(item) {
    onProgress({ done: done++, count, title: item.title })
      try {
        const verified = current.get(item.id)
        if (!verified || (item.method === 'compact'
            ? verified.parts[0].stamp !== item.parts[0].stamp || verified.title !== item.title
            : JSON.stringify(verified.parts) !== JSON.stringify(item.parts) || verified.lastUsed !== item.lastUsed) ||
            JSON.stringify(verified.descendants) !== JSON.stringify(item.descendants) ||
            JSON.stringify(verified.image) !== JSON.stringify(item.image) || verified.orphan !== item.orphan ||
            verified.rolloutPath !== item.rolloutPath || JSON.stringify(verified.sessions) !== JSON.stringify(item.sessions) ||
            verified.method !== item.method || verified.scratch !== item.scratch || verified.owner !== item.owner || verified.uuid !== item.uuid) {
          throw new Error('보존 대상이거나 검사 후 변경되었습니다.')
        }
        const [primary] = item.parts
        if (item.method === 'compact') {
          if ((await getRunning()).codex) throw new Error('앱 종료 필요')
          const before = dbInfo(home, item.title)
          await compact({ home, name: item.title, identity: primary.stamp, getRunning, progress: onProgress })
          const after = dbInfo(home, item.title)
          compacted.set(item.title, before.bytes)
          log.record(primary.path, Math.max(0, before.bytes - after.bytes), 'incremental-vacuum')
        } else if (item.method === 'codex') {
          if (item.descendants.some(child => !completed.has(child))) throw new Error('하위 대화가 유지되었습니다.')
          assertUnchanged(home, primary)
          if (lockHeld(home, item.uuid)) throw new Error('사용 중인 대화입니다.')
          if (!permanent) await backupRollout(primary, options, log)
          assertUnchanged(home, primary)
          if (resolveRollout(home, item.rolloutPath)?.path !== primary.path) throw new Error('대화 파일 경로가 변경되었습니다.')
          assertDeletable(home, item, Date.now() - (item.scratch ? SCRATCH_DAYS : days) * DAY, item.scratch ? 0 : keep)
          if (lockHeld(home, item.uuid)) throw new Error('사용 중인 대화입니다.')
          let cli
          try {
            cli = await codexDelete(item.uuid, { home, rollout: primary.path })
            if (cli?.exitCode || hasThread(home, item.uuid)) throw new Error('Codex 대화가 DB에 남아 있습니다.')
            if (checkedStat(home, primary.path)) throw new Error('Codex 대화 파일이 남아 있습니다.')
          } catch (error) {
            error.stderr ||= cli?.stderr || ''
            log.record(primary.path, 0, 'codex-failed', { uuid: item.uuid, exitCode: error.exitCode ?? cli?.exitCode,
              stderr: error.stderr, reason: error.message })
            throw error
          }
          log.record(primary.path, primary.bytes, 'codex-delete', { uuid: item.uuid,
            exitCode: cli?.exitCode ?? 0, stderr: cli?.stderr || '' })
          moved.push(primary)
          if (item.image && !omit.has(item.id)) {
            if (hasThread(home, item.uuid) || lockHeld(home, item.uuid)) throw new Error('이미지에 연결된 대화가 있습니다.')
            assertUnchanged(home, item.image)
            await trash(item.image.path)
            log.record(item.image.path, item.image.bytes, removal)
            moved.push(item.image)
          }
          completed.add(item.uuid)
        } else if (item.method === 'opencode') {
          if (item.owner && (await getRunning())[item.owner]) throw new Error('앱 종료 필요')
          if (!permanent) await backupText('opencode-' + item.sessions[0] + '.json', exportSessions(home, item), options, log)
          await removeSession(home, item, { cli: options.openCodeDelete, cutoff: Date.now() - days * DAY })
          log.record(primary.path, primary.bytes, 'opencode-delete')
          openCode++
        } else {
          for (const part of item.parts) assertUnchanged(home, part)
          if (item.method === 'antigravity') listWithout(home, item)
          if (item.orphan && (hasThread(home, item.orphan) || lockHeld(home, item.orphan))) {
            throw new Error('이미지에 연결된 대화가 있습니다.')
          }
          // Keep a session's transcript until the associated artifacts have moved.
          for (const part of [...item.parts].reverse()) {
            if (item.owner && (await getRunning())[item.owner]) throw new Error('앱 종료 필요')
            if (item.uuid) assertUnchanged(home, primary)
            assertUnchanged(home, part)
            await trash(part.path)
            log.record(part.path, part.bytes, removal)
            moved.push(part)
          }
          if (item.method === 'antigravity') forget(home, item)
        }
        result.count++
      } catch (error) {
        result.failures.push({ id: item.id, title: item.title, reason: error.message, stderr: error.stderr })
      }
  }
  try {
    // Chats without sub-chats do not depend on each other; each one waits on a CLI process.
    const single = items.filter(i => ['codex', 'opencode'].includes(i.method) && !i.descendants?.length)
    const queue = single.values()
    await Promise.all(Array.from({ length: PARALLEL }, async () => { for (const item of queue) await clean(item) }))
    const parallel = new Set(single)
    for (const item of items) if (!parallel.has(item)) await clean(item)
    if (openCode) {
      try { result.bytes += shrink(home) } catch (error) {
        result.failures.push({ title: 'OpenCode 저장 파일 줄이기', reason: error.message })
      }
    }
  } finally {
    await codexDelete.close?.()
    log.close()
  }
  // Only count confirmed disappearances and measured DB shrinkage. Unrelated
  // writes elsewhere in a busy profile must not distort the reported delta.
  if (moved.length || compacted.size || openCode) {
    onProgress({ stage: '정리 결과' })
    const after = await rescan({ home, platform, days, keep, keepOpen, running: await getRunning() })
    for (const part of moved) {
      try { if (!checkedStat(home, part.path)) result.bytes += part.bytes } catch { /* cannot verify */ }
    }
    for (const [name, before] of compacted) {
      const found = after.databases.find(db => db.name === name)
      if (found) result.bytes += Math.max(0, before - found.bytes)
    }
    options.onRescan?.(after)
  }
  onProgress({ done: count, count })
  return result
}

module.exports = { select, executePlan }
