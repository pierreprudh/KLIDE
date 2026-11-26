const { app, BrowserWindow } = require('electron');
if (process.env.KLIDE_BENCH_PIDFILE) require('node:fs').writeFileSync(process.env.KLIDE_BENCH_PIDFILE, String(process.pid));
// Electron replaces its package export with the native API inside Electron.
const url = new URL(process.argv[2]);
if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/preview/renderer-bench/index.html') throw new Error('Expected loopback benchmark URL');
if (!process.env.KLIDE_BENCH_PROFILE) throw new Error('Expected isolated profile');
app.setPath('userData', process.env.KLIDE_BENCH_PROFILE);
app.whenReady().then(() => {
  const window = new BrowserWindow({
    title: 'Klide renderer benchmark — Electron', width: 1440, height: 900,
    useContentSize: true, resizable: false, frame: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, target) => {
    if (new URL(target).origin !== url.origin) event.preventDefault();
  });
  window.loadURL(url.href);
  window.focus();
  app.focus({ steal: true });
  console.log(JSON.stringify({ versions: process.versions }));
});
app.on('window-all-closed', () => app.quit());
