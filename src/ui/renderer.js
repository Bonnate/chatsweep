'use strict'
const $ = selector => document.querySelector(selector)
const api = window.chatSweep
const icons = {
  refresh: 'M20 11a8 8 0 0 0-14-5L3 9m0-5v5h5M4 13a8 8 0 0 0 14 5l3-3m0 5v-5h-5',
  chevron: 'm6 9 6 6 6-6',
  codex: 'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 3v-3a2 2 0 0 1-1-2V6a2 2 0 0 1 2-2Zm2 5 2.5 2L7 13m6 0h4',
  archived: 'M3 4h18v4H3zm2 4v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8m-9 4h4',
  scratch: 'M6 3h12M6 21h12M7 3c0 6 10 6 10 9s-10 3-10 9M17 3c0 6-10 6-10 9s10 3 10 9',
  codexCache: 'm12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5',
  images: 'M3 4h18v16H3zM3 17l6-6 4 4 3-3 5 5M15 8h.1',
  partitionCache: 'M4 4h6v6H4zm10 0h6v6h-6zM4 14h6v6H4zm10 0h6v6h-6z',
  compact: 'M4 8h16M4 16h16M9 2l3 3 3-3M9 22l3-3 3 3',
  claude: 'M12 3a9 8 0 1 1-3.8 15.3L3 20l1.6-4.5A8 8 0 0 1 12 3Zm-4 7h8m-8 3h5',
  helpers: 'M12 3v5m0 0H6v4m6-4h6v4M4 12h4v5H4zm12 0h4v5h-4zM10 12h4v5h-4zm2-4v4',
  opencode: 'M4 4h16v16H4zM8 9l3 3-3 3m6 0h3',
  opencodeOutput: 'M6 3h9l4 4v14H6zM9 11h7m-7 4h7',
  antigravity: 'M12 3 4 20c4-6 12-6 16 0L12 3Z',
  extras: 'M8 3h8l4 4v10H8zm8 0v5h4m-8 4h4M4 7v14h12',
  claudeApp: 'M3 5h18v14H3zm0 4h18M7 7h.1m3 0h.1m-3 6h4m-4 3h7',
  codexApp: 'M3 5h18v14H3zm0 4h18M7 7h.1m3 0h.1m-3 6h4m-4 3h7',
  database: 'M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0Zm0 0v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0',
  lock: 'M6 10h12a1 1 0 0 1 1 1v9H5v-9a1 1 0 0 1 1-1Zm2 0V7a4 4 0 1 1 8 0v3m-4 4v2',
  sparkle: 'M10 4c.6 6 2.5 8 8 9-5.5 1-7.4 3-8 9-.6-6-2.5-8-8-9 5.5-1 7.4-3 8-9Zm9-2v6m-3-3h6'
}
const names = { codex: 'Codex 대화', archived: 'Codex 보관 대화', scratch: 'Codex 임시 작업 기록', images: 'Codex 생성 이미지', codexCache: 'Codex 캐시',
  claude: 'Claude Code 대화', helpers: '열린 Claude 대화의 보조 작업', opencode: 'OpenCode 대화',
  opencodeOutput: 'OpenCode 명령 출력', antigravity: 'Antigravity 대화', extras: 'Claude Code 부가 기록', claudeApp: 'Claude 앱 캐시', codexApp: 'Codex 앱 캐시',
  partitionCache: 'Codex 파티션 CacheStorage', compact: 'Codex DB 압축' }
const number = n => n.toLocaleString('ko-KR')
const date = new Intl.DateTimeFormat('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit' })
const selected = new Set()
const excludeImages = new Set()
const threads = new Map()
let plan
let busy = false

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function icon(name) {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const line = document.createElementNS(ns, 'path')
  line.setAttribute('d', icons[name])
  svg.append(line)
  return svg
}
document.querySelectorAll('[data-icon]').forEach(span => span.append(icon(span.dataset.icon)))

function checkbox(label) {
  const box = el('input')
  box.type = 'checkbox'
  box.setAttribute('aria-label', label)
  return box
}

function choose(item, enabled) {
  if (enabled) {
    selected.add(item.id)
    for (const uuid of item.descendants || []) selected.add(threads.get(uuid).id)
  } else {
    selected.delete(item.id)
    if (item.uuid) {
      for (const ancestor of threads.values()) {
        if (ancestor.descendants.includes(item.uuid)) selected.delete(ancestor.id)
      }
    }
  }
}

function selectedBytes(item) {
  return item.bytes - (excludeImages.has(item.id) ? item.imageBytes : 0)
}

function syncSelection() {
  let bytes = 0
  for (const group of plan.categories) {
    const card = document.getElementById(group.id)
    if (!card) continue
    const box = card.querySelector('.row input')
    const eligible = group.items
    for (const item of group.items) {
      if (selected.has(item.id)) bytes += selectedBytes(item)
    }
    const checked = eligible.filter(item => selected.has(item.id)).length
    box.checked = checked > 0 && checked === eligible.length
    box.indeterminate = checked > 0 && checked < eligible.length
    box.disabled = busy || !eligible.length
    card.querySelectorAll('.entry > input').forEach((control, index) => {
      const item = group.items[index]
      control.checked = selected.has(item.id)
      control.disabled = busy
      const image = control.parentElement.querySelector('.image-option input')
      if (image) {
        image.checked = !excludeImages.has(item.id)
        image.disabled = busy || !control.checked
        control.parentElement.querySelector('b').textContent = formatSize(selectedBytes(item))
      }
    })
  }
  $('#selectedCount').textContent = number(selected.size) + '개 선택'
  $('#selectedSize').textContent = formatSize(bytes)
  $('#clean').disabled = busy || !selected.size
}

function fillList(container, items) {
  const legend = el('div', 'entry legend')
  for (const title of ['', '항목', '프로젝트 / 경로', '마지막 사용', '용량']) legend.append(el('span', '', title))
  container.append(legend)
  const fragment = document.createDocumentFragment()
  for (const item of items) {
    const row = el('div', 'entry')
    const box = checkbox(item.title)
    box.addEventListener('change', () => {
      choose(item, box.checked)
      syncSelection()
    })
    const title = el('span', 'truncate', item.title)
    title.title = item.title
    const project = el('span', 'truncate', item.project || '—')
    project.title = item.project
    const info = el('div', 'item-info')
    info.append(title)
    if (item.imageBytes || item.descendants?.length || item.dbEstimateBytes) {
      const meta = el('div', 'item-meta')
      if (item.imageBytes) {
        const label = el('label', 'image-option')
        const imageBox = checkbox('생성 이미지 포함')
        imageBox.addEventListener('change', () => {
          if (imageBox.checked) excludeImages.delete(item.id)
          else excludeImages.add(item.id)
          syncSelection()
        })
        label.append(imageBox, '이미지 ' + formatSize(item.imageBytes))
        meta.append(label)
      }
      if (item.descendants?.length) {
        const children = el('span', '', '하위 ' + item.descendants.length + '개 포함')
        children.title = item.descendants.map(uuid => threads.get(uuid).title).join('\n')
        meta.append(children)
      }
      if (item.dbEstimateBytes) meta.append(el('span', '', 'DB 추정 ' + formatSize(item.dbEstimateBytes)))
      info.append(meta)
    }
    row.addEventListener('click', event => {
      if (!event.target.closest('input,label')) box.click()
    })
    row.append(box, info, project, el('time', '', date.format(item.lastUsed)), el('b', '', formatSize(item.bytes)))
    fragment.append(row)
  }
  container.append(fragment)
}

function category(group) {
  const card = el('article', 'card')
  card.id = group.id
  const row = el('div', 'row')
  const check = checkbox(group.label + ' 전체 선택')
  check.addEventListener('change', () => {
    for (const item of group.items) choose(item, check.checked)
    syncSelection()
  })
  const toggle = el('button', 'toggle')
  toggle.disabled = !group.items.length
  const symbol = el('span', 'symbol ' + (/^(?:claude|helpers|extras)/.test(group.id) ? 'apricot' : /^(?:opencode|antigravity)/.test(group.id) ? 'mint' : 'blue'))
  symbol.append(icon(group.id))
  toggle.append(symbol, el('span', 'name', group.label), el('span', 'count', number(group.items.length) + '개'))
  if (group.optIn) toggle.append(el('span', 'optional', '선택 사항'))
  if (plan?.approximate && ['codex', 'archived', 'scratch'].includes(group.id)) toggle.append(el('span', 'optional', '추정 · 읽기 전용'))
  toggle.append(el('span', 'spacer'))
  if (group.blocked) {
    const tag = el('span', 'blocked', '앱 종료 필요')
    tag.prepend(icon('lock'))
    toggle.append(tag)
  }
  const size = el('span', 'size')
  const potential = group.id === 'compact' && plan ? plan.freePagesBytes : group.bytes
  size.append(el('b', group.bytes ? '' : 'empty', (group.id === 'compact' ? '추정 ' : '') + formatSize(potential)), el('span', 'divider', '/'),
    el('span', 'full', formatSize(group.totalBytes)))
  const arrow = el('span', 'arrow')
  arrow.append(icon('chevron'))
  toggle.append(size, arrow)
  row.append(check, toggle)
  card.append(row)
  if (group.items.length) {
    const list = el('div', 'list')
    list.hidden = true
    toggle.setAttribute('aria-expanded', 'false')
    toggle.addEventListener('click', () => {
      if (!list.childElementCount) fillList(list, group.items)
      list.hidden = !list.hidden
      toggle.setAttribute('aria-expanded', String(!list.hidden))
      syncSelection()
    })
    card.append(list)
  }
  return card
}

function render() {
  const [value, unit] = formatSize(plan.bytes).split(' ')
  $('#total').replaceChildren(el('strong', '', value), el('span', '', unit))
  $('#categories').replaceChildren(...plan.categories.filter(group => group.totalBytes || group.items.length).map(category))
  const total = plan.databases.reduce((n, db) => n + db.bytes, 0)
  $('.databases').hidden = !plan.databases.length
  $('#databaseSize').textContent = formatSize(total)
  $('#databaseList').replaceChildren(...plan.databases.map(db => {
    const row = el('div')
    row.append(el('span', 'truncate', db.name), el('b', '', formatSize(db.bytes)))
    return row
  }))
  selected.clear()
  excludeImages.clear()
  threads.clear()
  for (const group of plan.categories) for (const item of group.items) {
    if (item.uuid) threads.set(item.uuid, item)
    if (!group.optIn) selected.add(item.id)
  }
  syncSelection()
}

function setStatus(text, state = '') {
  $('#status').textContent = text
  $('#status').className = state
}

function working(active) {
  busy = active
  document.body.classList.toggle('busy', active)
  $('.activity').hidden = !active
  $('progress').removeAttribute('value')
  for (const control of [$('#days'), $('#keep'), $('#keepOpen'), $('#permanent'), $('#refresh')]) control.disabled = active
  $('#categories').inert = active
  if (plan) syncSelection()
  else $('#clean').disabled = true
}

api.onProgress(progress => {
  if (progress.initial) setStatus('DB 압축 중 · ' + number(progress.initial - progress.pages) + ' / ' + number(progress.initial))
  else if (progress.stage) setStatus(progress.stage + ' 검사 중' + (progress.inspected ? ' · ' + number(progress.inspected) : ''))
  else {
    $('progress').max = progress.count
    $('progress').value = progress.done
    setStatus('정리 중 · ' + number(progress.done) + ' / ' + number(progress.count))
  }
})

function filters() {
  return { days: Number($('#days').value), keep: Number($('#keep').value), keepOpen: $('#keepOpen').checked }
}

// Keep the retention choice for the next start. Direct deletion is chosen anew each time.
function restoreFilters() {
  try {
    const saved = JSON.parse(localStorage.getItem('filters'))
    if ([...$('#days').options].some(option => option.value === String(saved.days))) $('#days').value = saved.days
    if (Number.isSafeInteger(saved.keep) && saved.keep >= 0) $('#keep').value = saved.keep
    $('#keepOpen').checked = saved.keepOpen !== false
  } catch { /* first start */ }
}

async function refresh() {
  if (busy || !$('#keep').reportValidity()) return
  working(true)
  setStatus('검사 중')
  try {
    plan = await api.scan(filters())
    localStorage.setItem('filters', JSON.stringify(filters()))
    render()
    showStatus()
    document.querySelector('main').scrollTop = 0
  } catch (error) {
    plan = undefined
    selected.clear()
    $('#categories').replaceChildren()
    $('#total').textContent = '—'
    $('#selectedCount').textContent = '0개 선택'
    $('#selectedSize').textContent = '0 B'
    $('.databases').hidden = true
    setStatus('검사 실패', 'warning')
    console.error(error)
  } finally { working(false) }
}

$('#clean').addEventListener('click', async () => {
  if (!plan || busy || !selected.size) return
  if (!$('#keep').reportValidity()) return
  if (Object.entries(filters()).some(([key, value]) => plan[key] !== value)) {
    await refresh()
    return
  }
  working(true)
  let result
  try {
    result = await api.clean([...selected], [...excludeImages], $('#permanent').checked)
  } catch (error) {
    result = { count: 0, bytes: 0, failures: [{ title: '정리 중단', reason: error.message }] }
  } finally { working(false) }
  if (!result) return
  $('#resultTitle').textContent = '정리 완료 ' + number(result.count) + '개 · 실패 ' + number(result.failures.length) + '개'
  $('#resultSize').textContent = formatSize(result.bytes)
  $('#failures').replaceChildren(...result.failures.map(error => el('div', '', error.title + ' · ' + error.reason +
    (error.stderr ? ' · ' + error.stderr.slice(0, 400) : ''))))
  $('#result').showModal()
  if (result.plan) {
    plan = result.plan
    render()
    showStatus()
  } else await refresh()
})
// Unreadable files are a warning; Codex DB entries whose file was already gone are only noted.
function showStatus() {
  const parts = []
  if (plan.skipped) parts.push('확인 불가 ' + number(plan.skipped) + '개')
  if (plan.missing) parts.push('파일 없는 Codex 대화 ' + number(plan.missing) + '개')
  setStatus(parts.length ? parts.join(' · ') : '검사 완료', plan.skipped ? 'warning' : 'ok')
}
$('#refresh').addEventListener('click', refresh)
$('#days').addEventListener('change', refresh)
$('#keepOpen').addEventListener('change', refresh)
$('#keep').addEventListener('change', refresh)
$('#keep').addEventListener('keydown', event => { if (event.key === 'Enter') event.target.blur() })
$('#categories').replaceChildren(...Object.entries(names).map(([id, label]) => category({ id, label, items: [], bytes: 0, totalBytes: 0 })))
restoreFilters()
refresh().then(async () => {
  await document.fonts.ready
  requestAnimationFrame(() => requestAnimationFrame(() => api.ready()))
})
