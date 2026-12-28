// Drives the real window, hidden, on a generated home: electron scripts/ui-check.js <home> (OUT=<png> saves the screen)
const { app, dialog } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const home = path.resolve(process.argv[2] || '')
if (!path.basename(path.dirname(home)).startsWith('chatsweep-test-')) throw new Error('Not a fixture')
process.env.CHATSWEEP_HOME = home
app.setPath('userData', path.join(path.dirname(home), 'ui-userData'))
const asked = []
dialog.showMessageBox = async (_win, options) => { asked.push([options.message, options.detail]); return { response: 1 } }
process.argv.splice(2)
app.on('browser-window-created', (_event, win) => {
  win.show = () => {}
  win.webContents.setBackgroundThrottling(false)
  const js = code => win.webContents.executeJavaScript(code)
  const idle = async () => { for (let i = 0; i < 600; i++) { if (await js("!document.body.classList.contains('busy') && !!plan")) return; await new Promise(r => setTimeout(r, 100)) } throw new Error('timeout') }
  const cards = () => js("[...document.querySelectorAll('.card')].map(c => c.querySelector('.name').textContent + ' ' + c.querySelector('.count').textContent)")
  win.webContents.once('did-finish-load', async () => {
    try {
      await idle()
      console.log('before', await cards())
      await js("$('#keep').value = 0; $('#keep').dispatchEvent(new Event('change'))"); await idle()
      console.log('keep 0', await cards(), await js("$('#selectedCount').textContent"))
      await js("$('#keepOpen').click()"); await idle()
      console.log('open included', await cards())
      await js("$('#keepOpen').click()"); await idle()
      await js("$('#permanent').click(); $('#clean').click()")
      for (let i = 0; i < 600 && !(await js("$('#result').open")); i++) await new Promise(r => setTimeout(r, 100))
      console.log('asked', asked, 'result', await js("$('#resultTitle').textContent + ' / ' + $('#failures').textContent"))
      if (process.env.OUT) fs.writeFileSync(process.env.OUT, (await win.webContents.capturePage()).toPNG())
      console.log('after', await cards(), 'saved', await js("localStorage.getItem('filters')"))
      app.exit(0)
    } catch (error) { console.error(error); app.exit(1) }
  })
})
require('../src/main.js')
