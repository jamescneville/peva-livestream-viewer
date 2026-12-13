// Electron shell: serves the web app from http://127.0.0.1:<fixed port> (a secure context, so the service worker,
// IndexedDB and WebCrypto behave exactly like the installable web app) and adds Chromecast support.
const { app, BrowserWindow, ipcMain, shell, Menu } = require('electron');
const http = require('http'), fs = require('fs'), path = require('path');

const PORT = 47615; // fixed so the origin (and therefore saved video + highlights) stays the same between launches
const ROOT = path.join(__dirname, 'app');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.svg': 'image/svg+xml' };

function serve() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (p.endsWith('/')) p += 'index.html';
      const f = path.normalize(path.join(ROOT, p));
      if (!f.startsWith(ROOT)) { res.writeHead(403).end(); return; }
      fs.readFile(f, (err, buf) => {
        if (err) { res.writeHead(404).end('Not found'); return; }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' }).end(buf);
      });
    });
    srv.on('error', () => resolve(null));
    srv.listen(PORT, '127.0.0.1', () => resolve(PORT));
  });
}

/* ---- Chromecast (castv2) ---- */
const devices = new Map(); // id -> { id, name, host, port }
let sessions = new Map(); // id -> { client, player }
function startDiscovery() {
  try {
    const { Bonjour } = require('bonjour-service');
    const b = new Bonjour();
    b.find({ type: 'googlecast' }, (svc) => {
      const txt = svc.txt || {};
      const id = txt.id || svc.name;
      devices.set(id, { id, name: txt.fn || svc.name, host: (svc.addresses || []).find((a) => /^\d+\./.test(a)) || svc.host, port: svc.port });
    });
  } catch (e) { console.error('Cast discovery unavailable:', e.message); }
}
ipcMain.handle('cast:list', () => [...devices.values()].map(({ id, name }) => ({ id, name })));
ipcMain.handle('cast:play', async (_e, { id, url, title, live, start }) => {
  const d = devices.get(id); if (!d) throw new Error('Device not found');
  const { Client, DefaultMediaReceiver } = require('castv2-client');
  await stopCast(id);
  return new Promise((resolve, reject) => {
    const client = new Client();
    client.connect({ host: d.host, port: d.port }, () => {
      client.launch(DefaultMediaReceiver, (err, player) => {
        if (err) { client.close(); return reject(err); }
        sessions.set(id, { client, player });
        const media = { contentId: url, contentType: 'application/x-mpegURL', streamType: live ? 'LIVE' : 'BUFFERED', metadata: { type: 0, metadataType: 0, title } };
        player.load(media, { autoplay: true, currentTime: live ? undefined : start || 0 }, (e2) => (e2 ? reject(e2) : resolve(true)));
      });
    });
    client.on('error', (e) => { client.close(); reject(e); });
  });
});
async function stopCast(id) { const s = sessions.get(id); if (s) { try { s.client.close(); } catch (e) { /* ignore */ } sessions.delete(id); } }
ipcMain.handle('cast:stop', (_e, id) => stopCast(id));

/* ---- window ---- */
async function createWindow() {
  const port = (await serve()) || 0;
  const win = new BrowserWindow({ width: 1280, height: 860, backgroundColor: '#000000', title: 'PEVA Livestream', icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, autoplayPolicy: 'no-user-gesture-required' } });
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.loadURL(`http://127.0.0.1:${port}/`);
}
const lock = app.requestSingleInstanceLock();
if (!lock) app.quit();
else {
  app.on('second-instance', () => { const w = BrowserWindow.getAllWindows()[0]; if (w) { if (w.isMinimized()) w.restore(); w.focus(); } });
  app.whenReady().then(() => { Menu.setApplicationMenu(null); startDiscovery(); createWindow(); });
  app.on('window-all-closed', () => app.quit());
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
}
