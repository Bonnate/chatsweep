const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const { inside, children, checkedStat, inspect, oldParts } = require('./files')
const { protectedName } = require('./policy')

const cacheNames = new Set([
  'Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'GraphiteDawnCache', 'DawnGraphiteCache',
  'DawnWebGPUCache', 'Shared Dictionary', 'component_crx_cache', 'GPUPersistentCache',
  'GrShaderCache', 'ShaderCache'
])
const partitionNames = new Set(['Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'GraphiteDawnCache',
  'DawnGraphiteCache', 'DawnWebGPUCache', 'ShaderCache'])

function desktopRoots({ home, platform, warn }) {
  const roots = { codex: new Set(), claude: new Set() }
  function add(owner, dir) {
    if (!inside(home, dir)) return
    roots[owner].add(dir)
    if (owner === 'codex') roots.codex.add(path.join(dir, 'web', 'Codex'))
  }
  if (platform === 'darwin') {
    for (const name of ['Codex', 'Claude']) add(name.toLowerCase(), path.join(home, 'Library', 'Application Support', name))
  } else if (platform === 'win32') {
    const native = process.platform === platform && !process.env.CHATSWEEP_HOME && home === os.homedir()
    const roaming = (native && process.env.APPDATA) || path.join(home, 'AppData', 'Roaming')
    const local = (native && process.env.LOCALAPPDATA) || path.join(home, 'AppData', 'Local')
    for (const name of ['Codex', 'Claude']) add(name.toLowerCase(), path.join(roaming, name))
    const packages = path.join(local, 'Packages')
    for (const entry of children(home, packages, warn)) {
      if (!entry.isDirectory() || !/^(Claude|OpenAI\.Codex)_/i.test(entry.name)) continue
      const base = path.join(packages, entry.name, 'LocalCache')
      if (/^Claude_/i.test(entry.name)) add('claude', path.join(base, 'Roaming', 'Claude'))
      else {
        for (const part of ['Roaming', 'Local', '']) add('codex', path.join(base, part, 'Codex'))
      }
    }
  }
  return roots
}

function cacheGroup(ctx, category, target, title, owner, folderOnly = false) {
  const { home, cutoff, warn, running, add, total } = ctx
  const root = inspect(home, target, warn, !owner || !running[owner])
  if (!root || (folderOnly && !root.directory)) return
  total(category, root.bytes)
  if (owner && running[owner]) return
  const parts = oldParts(root, cutoff)
  if (!parts.length) return
  add(category, {
    title, project: path.relative(home, path.dirname(target)), owner,
    lastUsed: Math.max(...parts.map(n => n.lastUsed)), parts
  })
}

function versionOrder(a, b) {
  const av = a.split('.').map(Number)
  const bv = b.split('.').map(Number)
  return av[0] - bv[0] || av[1] - bv[1] || av[2] - bv[2]
}

function bundledVersions(ctx, dir) {
  const versions = children(ctx.home, dir, ctx.warn)
    .filter(entry => entry.isDirectory() && /^\d+\.\d+\.\d+$/.test(entry.name))
    .map(entry => entry.name).sort(versionOrder)
  if (!versions.length) return
  // A staged update is not proof the installed version was superseded.
  let pending
  try {
    const marker = path.join(dir, 'predownload-version')
    const info = checkedStat(ctx.home, marker)
    if (info) {
      if (!info.isFile() || info.size > 256) return
      pending = fs.readFileSync(marker, 'utf8').trim()
      if (!versions.includes(pending)) return
    }
  } catch (error) { ctx.warn(dir, error); return }
  const installed = versions.filter(v => v !== pending).at(-1)
  for (const version of versions) {
    const node = inspect(ctx.home, path.join(dir, version), ctx.warn)
    if (!node) continue
    ctx.total('claudeApp', node.bytes)
    if (!installed || version === pending || versionOrder(version, installed) >= 0 ||
        node.blocked || !node.bytes || node.lastUsed >= ctx.cutoff || ctx.running.claude) continue
    ctx.add('claudeApp', { title: path.basename(dir) + ' ' + version, project: path.relative(ctx.home, dir),
      lastUsed: node.lastUsed, owner: 'claude', parts: [node] })
  }
}

function oldLogs(ctx, category, dir, owner) {
  for (const entry of children(ctx.home, dir, ctx.warn)) {
    if (entry.isSymbolicLink() || protectedName(entry.name)) continue
    const file = path.join(dir, entry.name)
    if (entry.isDirectory() && /^\d{2,4}(?:[-_]\d\d){0,2}$/.test(entry.name)) oldLogs(ctx, category, file, owner)
    else if (entry.isFile() && /\.log(?:[.-][\d.-]+)?(?:\.gz)?$/i.test(entry.name)) {
      cacheGroup(ctx, category, file, entry.name, owner)
    }
  }
}

function partitionCaches(ctx, partitions) {
  for (const partition of children(ctx.home, partitions, ctx.warn)) {
    if (!partition.isDirectory() || protectedName(partition.name)) continue
    const dir = path.join(partitions, partition.name)
    for (const entry of children(ctx.home, dir, ctx.warn)) {
      if (!entry.isDirectory()) continue
      const file = path.join(dir, entry.name)
      const name = entry.name.replace(/\.noindex$/, '')
      if (partitionNames.has(name)) {
        cacheGroup(ctx, 'codexApp', file, name + ' · ' + partition.name, 'codex', true)
      } else if (name === 'Service Worker') {
        for (const sub of children(ctx.home, file, ctx.warn)) {
          if (sub.isDirectory() && /^CacheStorage(?:\.noindex)?$/.test(sub.name)) {
            cacheGroup(ctx, 'partitionCache', path.join(file, sub.name), partition.name, 'codex', true)
          }
        }
      }
    }
  }
}

function desktopCaches(ctx) {
  const roots = desktopRoots(ctx)
  if (ctx.platform === 'darwin') oldLogs(ctx, 'codexApp', path.join(ctx.home, 'Library', 'Logs', 'Codex'), 'codex')
  for (const owner of ['claude', 'codex']) {
    const category = owner + 'App'
    for (const root of roots[owner]) {
      for (const dir of [root, path.join(root, 'Default')]) {
        for (const entry of children(ctx.home, dir, ctx.warn)) {
          if (!entry.isDirectory()) continue
          const name = entry.name.replace(/\.noindex$/, '')
          const file = path.join(dir, entry.name)
          if (cacheNames.has(name)) cacheGroup(ctx, category, file, name, owner, true)
          else if (owner === 'codex' && dir !== root && name === 'Partitions') partitionCaches(ctx, file)
          else if (name === 'Service Worker') {
            for (const sub of children(ctx.home, file, ctx.warn)) {
              if (/^CacheStorage(?:\.noindex)?$/.test(sub.name) && sub.isDirectory()) {
                cacheGroup(ctx, category, path.join(file, sub.name), 'Service Worker / CacheStorage', owner, true)
              }
            }
          } else if (dir === root && /^logs$/i.test(name)) oldLogs(ctx, category, file, owner)
          else if (dir === root && owner === 'claude' && /^claude-code(?:-fixed|-vm)?$/.test(name)) bundledVersions(ctx, file)
        }
      }
    }
  }
}

function extras(ctx, sessionIds, complete) {
  for (const folder of ['shell-snapshots', 'debug', 'paste-cache', 'image-cache', 'telemetry']) {
    const base = path.join(ctx.home, '.claude', folder)
    for (const entry of children(ctx.home, base, ctx.warn)) {
      if (entry.isSymbolicLink() || protectedName(entry.name)) continue
      if (folder === 'debug' && (!complete || !entry.isFile() || sessionIds.has(entry.name.slice(0, 36).toLowerCase()))) continue
      cacheGroup(ctx, 'extras', path.join(base, entry.name), entry.name)
    }
  }
}

function codexCaches(ctx) {
  const base = path.join(ctx.home, '.codex')
  for (const name of ['cache', 'tmp']) {
    const dir = path.join(base, name)
    for (const entry of children(ctx.home, dir, ctx.warn)) {
      if (entry.isSymbolicLink() || protectedName(entry.name) || entry.name.endsWith('.lock')) continue
      if (name === 'tmp' && (!entry.isDirectory() || !/^arg0-.+/.test(entry.name))) continue
      if (name === 'tmp') {
        const node = inspect(ctx.home, path.join(dir, entry.name), ctx.warn)
        if (!node) continue
        ctx.total('codexCache', node.bytes)
        if (!ctx.running.codex && node.directory && !node.blocked && node.bytes && node.lastUsed < ctx.cutoff) {
          ctx.add('codexCache', { owner: 'codex', title: entry.name, project: '.codex/tmp', lastUsed: node.lastUsed, parts: [node] })
        }
        continue
      }
      cacheGroup(ctx, 'codexCache', path.join(dir, entry.name), entry.name, 'codex')
    }
  }
  for (const entry of children(ctx.home, base, ctx.warn)) {
      if (!entry.isFile() || !/\.sqlite\d*$/i.test(entry.name)) continue
      const file = path.join(base, entry.name)
      try {
        const info = checkedStat(ctx.home, file)
        if (info?.isFile()) ctx.databases.push({ name: path.relative(base, file), bytes: info.size })
      } catch (error) { ctx.warn(file, error) }
  }
  ctx.databases.sort((a, b) => b.bytes - a.bytes)
}

module.exports = { desktopCaches, codexCaches, extras }
