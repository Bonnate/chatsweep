const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { scan, sum } = require('./core/scan')
const { executePlan } = require('./core/cleanup')
const { inside, checkedStat } = require('./core/files')
const { codexRemover } = require('./core/codex')
const { formatSize } = require('./format')

function parseArgs(args) {
  const [action, ...flags] = args
  if (!['scan', 'clean'].includes(action)) throw new Error('Expected scan or clean')
  const options = {}
  let json = false
  let trashDir
  const optIns = []
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i]
    if (flag === '--json') json = true
    else if (flag === '--include-open') options.keepOpen = false
    else if (flag === '--compact' && action === 'clean') optIns.push('compact')
    else if (flag === '--partition-cache' && action === 'clean') optIns.push('partitionCache')
    else if (flag === '--days' || flag === '--keep') {
      const value = flags[++i]
      if (!/^\d+$/.test(value)) throw new Error('Invalid ' + flag)
      options[flag.slice(2)] = Number(value)
    } else if (flag === '--trash-dir' && action === 'clean' && flags[i + 1] && !flags[i + 1].startsWith('--')) {
      trashDir = flags[++i]
    } else throw new Error('Unknown option: ' + flag)
  }
  return { action, options, json, trashDir, optIns }
}

// No unattended real-home cleaning. Check canonical paths as well as the
// spelling supplied by the caller, including aliases and junctions.
function fixturePaths(trashDir, override = process.env.CHATSWEEP_HOME) {
  if (!override || !trashDir) throw new Error('clean requires CHATSWEEP_HOME and --trash-dir')
  const realHomes = [os.homedir(), os.userInfo().homedir].map(dir => fs.realpathSync.native(dir))
  const root = path.resolve(override)
  const home = fs.realpathSync.native(root)
  if (fs.lstatSync(root).isSymbolicLink() || !fs.statSync(home).isDirectory()) throw new Error('Invalid fixture home')
  const forbidden = realHomes.flatMap(dir => ['.codex', '.claude', '.gemini', '.local/share/opencode', 'AppData/Roaming/Claude',
    'AppData/Roaming/Codex', 'AppData/Local/Packages', 'Library/Application Support/Claude',
    'Library/Application Support/Codex'].map(name => path.join(dir, name)))
  function deny(dir) {
    if (realHomes.some(real => inside(dir, real)) || forbidden.some(real => inside(real, dir))) {
      throw new Error('Refusing to clean the real home or its app data')
    }
  }
  deny(home)
  const trash = path.resolve(trashDir)
  let parent = trash
  while (!fs.existsSync(parent)) {
    if (parent === path.dirname(parent)) throw new Error('Invalid trash directory')
    parent = path.dirname(parent)
  }
  const canonical = path.resolve(fs.realpathSync.native(parent), path.relative(parent, trash))
  deny(canonical)
  if (inside(canonical, home) || ['.codex', '.claude', '.gemini', '.local', 'AppData', 'Library'].some(name => inside(path.join(home, name), canonical))) {
    throw new Error('Trash directory overlaps scan roots')
  }
  return { home, trash: canonical }
}

async function runCLI(args) {
  const { action, options, json, trashDir, optIns } = parseArgs(args)
  const fixture = action === 'clean' && fixturePaths(trashDir)
  if (fixture) options.home = fixture.home
  const plan = await scan(options)
  if (!fixture) {
    if (json) return JSON.stringify(plan, null, 2)
    return [
      'ChatSweep  ·  ' + plan.days + '일  ·  최근 ' + plan.keep + '개 보존',
      'Codex  ' + plan.codex.threads + '개  ·  보존 기간 경과 ' + plan.codex.olderCount + '개  ' +
        formatSize(plan.codex.olderBytes) + (plan.codex.approximate ? '  추정 · 읽기 전용' : ''),
      ...plan.categories.map(c => c.label + '  ' + c.items.length + '개  ' + formatSize(c.bytes) + ' / ' +
        formatSize(c.totalBytes) + (c.optIn ? '  선택 사항' : '') + (c.blocked ? '  앱 종료 필요' : '')),
      'DB 여유 페이지 (추정)  ' + formatSize(plan.codex.freePagesBytes),
      'SQLite (읽기 전용)  ' + formatSize(sum(plan.databases)),
      '정리 가능  ' + plan.count + '개  ' + formatSize(plan.bytes),
      ...(plan.warnings.length ? ['확인 불가  ' + plan.warnings.length + '개'] : []),
      ...(plan.codex.unresolved ? ['파일 없는 Codex 대화  ' + plan.codex.unresolved + '개'] : [])
    ].join('\n')
  }
  fs.mkdirSync(fixture.trash, { recursive: true })
  const userData = fs.mkdtempSync(path.join(fixture.trash, 'ChatSweep-'))
  const result = await executePlan(plan, {
    userData, codexDelete: codexRemover(),
    ids: plan.categories.filter(c => !c.optIn || optIns.includes(c.id)).flatMap(c => c.items.map(i => i.id)),
    async trash(file) {
      const root = inside(userData, file) ? userData : fixture.home
      if (!checkedStat(root, file)) throw new Error('Missing fixture item')
      const bucket = fs.mkdtempSync(path.join(fixture.trash, 'item-'))
      await fs.promises.rename(file, path.join(bucket, path.basename(file)))
    }
  })
  if (result.failures.length) process.exitCode = 1
  return json ? JSON.stringify(result, null, 2)
    : '정리 완료  ' + result.count + '개  ' + formatSize(result.bytes) + '  실패 ' + result.failures.length + '개'
}

async function main(args) {
  try {
    const output = await runCLI(args)
    await new Promise(resolve => process.stdout.write(output + '\n', resolve))
    return process.exitCode || 0
  } catch (error) {
    await new Promise(resolve => process.stderr.write(error.message + '\n', resolve))
    return 1
  }
}

if (require.main === module) main(process.argv.slice(2)).then(code => { process.exitCode = code })
module.exports = { main, runCLI, fixturePaths, parseArgs }
