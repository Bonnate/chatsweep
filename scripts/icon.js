// Render the vector once using the Chromium bundled with Electron.
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

app.whenReady().then(async () => {
  const file = path.join(__dirname, '../assets/icon')
  const svg = fs.readFileSync(file + '.svg').toString('base64')
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } })
  await win.loadURL('data:text/html,<canvas width="1024" height="1024"></canvas>')
  const png = await win.webContents.executeJavaScript(`(async () => {
    const img = new Image()
    img.src = "data:image/svg+xml;base64,${svg}"
    await img.decode()
    const canvas = document.querySelector("canvas")
    canvas.getContext("2d").drawImage(img, 0, 0, 1024, 1024)
    return canvas.toDataURL().split(",")[1]
  })()`)
  fs.writeFileSync(file + '.png', Buffer.from(png, 'base64'))
  app.quit()
}).catch(error => { console.error(error); app.exit(1) })
