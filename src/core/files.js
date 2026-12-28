const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { protectedName } = require('./policy')

function inside(root, file) {
  const rel = path.relative(path.resolve(root), path.resolve(file))
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

function stat(file) {
  try {
    return fs.lstatSync(file, { throwIfNoEntry: false })
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

// Lexical containment alone is not enough. Check every component, including
// the home and any intervening junctions, before descending into a known path.
function checkedStat(home, file) {
  if (!inside(home, file)) throw new Error('허용된 경로가 아닙니다.')
  let current = home
  const parts = path.relative(home, file).split(path.sep).filter(Boolean)
  for (let i = 0; ; i++) {
    const info = stat(current)
    if (!info) return undefined
    if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
      throw new Error('연결된 경로는 건너뜁니다.')
    }
    if (i === parts.length) return info
    if (!info.isDirectory()) throw new Error('잘못된 상위 경로입니다.')
    current = path.join(current, parts[i])
  }
}

function children(home, dir, warn) {
  try {
    if (!checkedStat(home, dir)?.isDirectory()) return []
    return fs.readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    warn?.(dir, error)
    return []
  }
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex')
}

function blocked(file) {
  return { path: file, bytes: 0, lastUsed: 0, blocked: true }
}

// Inspect one allowed subtree. An unsafe descendant taints its parent, so a
// whole-directory trash operation can never include an excluded entry.
// "named" marks a tree whose file names an app generated, such as a chat stored as
// <id>.db: names say nothing there, links still block. "session" is a Claude session
// folder, where only tool results (mcp-…-blob.jpg) and helper logs are named that way.
function inspect(home, file, warn, includeChildren = false, named = false) {
  const generated = ['tool-results', 'subagents']
  function visit(target, info, loose = named === true) {
    if (!info || info.isSymbolicLink() || (!loose && protectedName(path.basename(target)))) return blocked(target)
    const stamp = [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':')
    if (info.isFile()) {
      if (info.nlink > 1) return blocked(target)
      return { path: target, bytes: info.size, lastUsed: info.mtimeMs, stamp, named }
    }
    if (!info.isDirectory()) return blocked(target)
    const node = { path: target, bytes: 0, lastUsed: 0, directory: true, named }
    const hash = createHash('sha256').update(stamp)
    if (includeChildren) node.children = []
    for (const name of fs.readdirSync(target).sort()) {
      const sub = path.join(target, name)
      const free = loose || (named === 'session' && target === file && generated.includes(name))
      const child = !free && protectedName(name) ? blocked(sub) : visit(sub, stat(sub), free)
      if (child.blocked) node.blocked = true
      hash.update(JSON.stringify([name, child.stamp]))
      node.bytes += child.bytes
      node.lastUsed = Math.max(node.lastUsed, child.lastUsed)
      node.children?.push(child)
    }
    node.lastUsed ||= info.mtimeMs
    node.stamp = hash.digest('hex')
    return node
  }

  try {
    const info = checkedStat(home, file)
    return info ? visit(file, info) : null
  } catch (error) {
    warn?.(file, error)
    return blocked(file)
  }
}

function snapshot({ path, bytes, stamp, directory, named }) {
  return { path, bytes, stamp, directory: !!directory, named: named || false }
}

function unchanged(home, part) {
  const live = inspect(home, part.path, undefined, false, part.named)
  return live && !live.blocked && live.stamp === part.stamp && live.bytes === part.bytes
}

function oldParts(node, cutoff) {
  if (!node || !node.bytes) return []
  if (!node.blocked && node.lastUsed < cutoff) return [node]
  return node.children?.flatMap(child => oldParts(child, cutoff)) || []
}

module.exports = { inside, checkedStat, children, inspect, snapshot, unchanged, digest, oldParts }
