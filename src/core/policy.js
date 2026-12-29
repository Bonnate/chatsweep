const DAYS = [3, 7, 14, 30, 60, 90]
const DAY = 86_400_000
// Finished one-off Codex runs whose temporary folder is gone (image generation and other scripts).
const SCRATCH_DAYS = 1
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const sessionPattern = new RegExp('^(' + UUID + ')\\.jsonl$', 'i')
const rolloutPattern = new RegExp('^rollout-\\d{4}-\\d\\d-\\d\\dT[\\d.:Z+-]+-(' + UUID + ')(?:_' + UUID + ')*\\.jsonl(?:\\.zst)?$', 'i')

function policy({ days = 7, keep = 3, keepOpen = true } = {}) {
  if (!DAYS.includes(days) || !Number.isSafeInteger(keep) || keep < 0 || typeof keepOpen !== 'boolean') {
    throw new Error('보존 설정을 확인해 주세요.')
  }
  return { days, keep, keepOpen }
}

// Both Codex locations share a single ranking. Keep ties at the cutoff.
// Duplicate IDs are ambiguous, including their associated files. Keep all copies.
function eligibleChats(entries, cutoff, keep) {
  const ids = new Map()
  for (const entry of entries) ids.set(entry.uuid, (ids.get(entry.uuid) || 0) + 1)
  const ranked = entries.filter(e => !e.unknown && ids.get(e.uuid) === 1)
    .sort((a, b) => b.lastUsed - a.lastUsed)
  const boundary = keep === 0 ? Infinity : ranked[keep - 1]?.lastUsed ?? -Infinity
  return ranked.filter(e => !e.protected &&
    e.lastUsed < cutoff && e.lastUsed < boundary)
}

// Defense in depth for nested artifacts, caches and version directories.
// The top-level discovery allowlists are intentionally much narrower.
const sensitive = /^(?:\.?(?:auth(?:entication)?|credentials?|secrets?|tokens?|passwords?|hooks?|skills?|plugins?|mcp|memories|memory|goals?|automations?|settings|config)(?:$|[._-])|settings.*\.json|claude\.md$|history\.jsonl$|session_index\.jsonl$|\.claude(?:\.|$)|\.codex(?:\.|$)|local-agent-mode-sessions$|artifact-sessions$|partitions$|indexeddb$|local storage$|session storage$|network$|cookies$|login data$|.*\.(?:sqlite\d*|db)(?:$|-))/i
function protectedName(name) {
  return sensitive.test(name) || /(?:^|[-_.])(?:auth|oauth2?|credentials?|api[-_]?key|mcp|settings|config|secrets?)(?:[._-]|$)/i.test(name) ||
    /^(?:\.env(?:\..*)?|\.sandbox.*|\.tmp|worktrees|packages|attachments|visualizations|browser|profiles?|webstorage|preferences|local state)$/i.test(name)
}

module.exports = { DAYS, DAY, SCRATCH_DAYS, policy, eligibleChats, protectedName, sessionPattern, rolloutPattern, UUID }
