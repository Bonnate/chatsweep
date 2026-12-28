const { app, BrowserWindow, dialog, ipcMain, shell, nativeTheme } = require('electron')
const { Worker } = require('node:worker_threads')
const path = require('node:path')
const fs = require('node:fs')
const { pathToFileURL } = require('node:url')
const { policy } = require('./core/policy')
const { select, executePlan } = require('./core/cleanup')
const { codexRemover } = require('./core/codex')
const { formatSize } = require('./format')

const args = process.argv.slice(app.isPackaged ? 1 : 2)
const capture = args[0] === '--capture'
const page = path.join(__dirname, 'ui', 'index.html')
let win
let latest
let busy = false
let cleaning = false

function sendProgress(data) {
  if (win && !win.isDestroyed()) win.webContents.send('sweep:progress', data)
}

function scanInWorker(options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'core', 'worker.js'), { workerData: options })
    worker.on('message', ({ progress, plan }) => {
      if (progress) sendProgress(progress)
      if (plan) resolve(plan)
    })
    worker.on('error', reject)
    worker.on('exit', () => reject(new Error('검사 작업이 중단되었습니다.')))
  })
}

function view(plan) {
  return {
    days: plan.days, keep: plan.keep, keepOpen: plan.keepOpen, count: plan.count, bytes: plan.bytes,
    skipped: plan.warnings.length, missing: plan.codex.unresolved, databases: plan.databases,
    approximate: plan.codex.approximate, freePagesBytes: plan.codex.freePagesBytes,
    categories: plan.categories.map(({ items, ...group }) => ({
      ...group, items: items.map(({ id, title, project, bytes, lastUsed, uuid, descendants, image, dbEstimateBytes }) =>
        ({ id, title, project, bytes, lastUsed, uuid: descendants ? uuid : undefined, descendants,
          imageBytes: image?.bytes || 0, dbEstimateBytes }))
    }))
  }
}

function handle(name, callback) {
  ipcMain.handle('sweep:' + name, async (event, arg) => {
    if (event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame ||
        event.senderFrame.url !== pathToFileURL(page).href || busy) throw new Error('요청을 처리할 수 없습니다.')
    busy = true
    try { return await callback(arg) } finally { busy = false }
  })
}

function registerIPC() {
  handle('scan', async filters => {
    latest = undefined
    latest = await scanInWorker(policy(filters))
    return view(latest)
  })
  handle('clean', async ({ ids, excludeImages = [], permanent = false }) => {
    if (typeof permanent !== 'boolean' || capture || !latest || !Array.isArray(ids) || !ids.length) throw new Error('다시 검사해 주세요.')
    const { count, bytes, items } = select(latest, ids, excludeImages)
    const hasCodex = items.some(item => item.method === 'codex')
    const hasCompact = items.some(item => item.method === 'compact')
    const descendants = new Set(items.flatMap(item => item.descendants || []))
    const details = []
    if (descendants.size) details.push('하위 대화 ' + descendants.size + '개 포함')
    if (permanent) details.push('휴지통을 거치지 않고 바로 삭제합니다. 되돌릴 수 없습니다.')
    else if (hasCodex || items.some(item => item.method === 'opencode')) details.push('Codex와 OpenCode 대화는 사본을 휴지통에 보낸 뒤 삭제합니다.')
    if (hasCompact) details.push('선택한 Codex 데이터베이스를 압축합니다. 예상 용량은 달라질 수 있습니다.')
    if (!permanent && items.some(item => ['trash', 'antigravity'].includes(item.method) || item.image && !excludeImages.includes(item.id))) {
      details.push('선택한 파일과 폴더는 휴지통으로 이동합니다.')
    }
    const answer = await dialog.showMessageBox(win, {
      type: 'warning', buttons: ['취소', permanent ? '완전히 삭제' : '정리'], defaultId: 0, cancelId: 0,
      title: 'ChatSweep', message: count.toLocaleString('ko-KR') + '개 항목, ' + formatSize(bytes) + (permanent ? ' 완전히 삭제할까요?' : ' 정리할까요?'),
      detail: details.join('\n')
    })
    if (answer.response !== 1) return null
    const plan = latest
    latest = undefined
    cleaning = true
    try {
      sendProgress({ stage: '선택 항목' })
      const result = await executePlan(plan, {
        ids, excludeImages, permanent,
        // Every path was re-inspected just before this call, and links are refused there.
        trash: permanent ? file => fs.promises.rm(file, { recursive: true }) : file => shell.trashItem(file),
        codexDelete: codexRemover(), userData: app.getPath('userData'),
        rescan: scanInWorker, onProgress: sendProgress, onRescan: next => { latest = next },
        compact: ({ home, name, identity }) => scanInWorker({ compact: { home, name, identity } })
      })
      return { ...result, plan: latest && view(latest) }
    } finally { cleaning = false }
  })
  if (capture) handle('capture', async () => {
    if (!latest) throw new Error('검사 실패')
    const output = path.resolve(args[1])
    if (path.extname(output).toLowerCase() !== '.png' || fs.lstatSync(output, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Invalid capture path')
    }
    // The compositor may still hold the last progress frame when IPC arrives.
    win.webContents.invalidate()
    await new Promise(resolve => setTimeout(resolve, 550))
    const image = await win.webContents.capturePage()
    if (image.isEmpty()) throw new Error('Empty capture')
    await fs.promises.writeFile(output, image.toPNG())
    console.log(output)
    app.exit(0)
  })
}

async function start() {
  if (args[0] === '--cli') {
    const code = await require('./cli').main(args.slice(1))
    app.exit(code)
    return
  }
  if (capture && !args[1]) throw new Error('Expected --capture <out.png>')
  win = new BrowserWindow({
    width: 990, height: 900, minWidth: 790, minHeight: 610, useContentSize: true,
    show: false, title: 'ChatSweep', autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#17191f' : '#f5f6fa',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false,
      sandbox: true, webviewTag: false, backgroundThrottling: !capture,
      additionalArguments: capture ? ['--sweep-capture'] : []
    }
  })
  win.removeMenu()
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', event => event.preventDefault())
  win.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  win.on('close', event => { if (cleaning) event.preventDefault() })
  win.once('ready-to-show', () => win.show())
  registerIPC()
  if (capture) {
    setTimeout(() => { console.error('Capture timed out'); app.exit(1) }, 300000).unref()
    win.webContents.on('console-message', event => {
      if (event.level === 'error') { console.error(event.message); app.exit(1) }
    })
  }
  await win.loadFile(page)
}

app.setName('ChatSweep')
if (args[0] === '--cli') {
  app.disableHardwareAcceleration()
  app.commandLine.appendSwitch('disable-gpu-shader-disk-cache')
  app.commandLine.appendSwitch('disable-http-cache')
}
app.whenReady().then(start).catch(error => { console.error(error); app.exit(1) })
app.on('window-all-closed', () => app.quit())
