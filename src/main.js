'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, Menu, nativeImage } = require('electron');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { FtpClient, join } = require('./ftp');
const { Queue } = require('./queue');
const { scan, tidy } = require('./scan');
const { cleanName } = require('./fatx');
const { fromPath, inspectGame } = require('./sources');
const { findFolders } = require('./folders');
const store = require('./store');
const createSaves = require('./save-service');

let win = null, browse = null, transfer = null, login = null, single = false, scanning = null, settings = null, apps = null;
const games = new Map();
const tmpRoot = path.join(os.tmpdir(), `xtp-${process.pid}`);
const send = (ch, v) => { if (win && !win.isDestroyed()) win.webContents.send(ch, v); };
const log = (kind, text) => send('log', { kind, text, time: Date.now() });

// ---- settings ----
const DEFAULTS = { gameDir: 'Games', appDir: 'Apps', drive: 'E', localDir: '', savesDir: '', sites: [] };
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() {
  try { settings = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }; }
  catch { settings = { ...DEFAULTS }; }
}
function saveSettings() {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
}
const seal = s => safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(s).toString('base64') : '';
const unseal = s => { try { return s ? safeStorage.decryptString(Buffer.from(s, 'base64')) : ''; } catch { return ''; } };
const publicSettings = () => ({ ...settings, sites: settings.sites.map(s => ({ host: s.host, port: s.port, user: s.user, pass: unseal(s.pass) })) });

// ---- connections ----
function needLogin() { if (!login) throw new Error('Not connected to an Xbox'); }
function makeClient(tag) {
  const c = new FtpClient(login);
  c.on('log', (kind, text) => log(kind, tag ? `[${tag}] ${text}` : text));
  return c;
}
async function openBrowse() {
  const c = makeClient();
  await c.connect();
  c.on('close', err => { if (browse === c) log('status', `Connection closed: ${err.message}`); });
  return c;
}
async function remote() {
  needLogin();
  if (!browse || browse.closed) browse = await openBrowse(); // consoles drop idle sessions
  return browse;
}
async function transferClient() {
  needLogin();
  if (transfer && !transfer.closed) return transfer;
  if (single) return remote();
  const c = makeClient('transfer');
  try { await c.connect(); return (transfer = c); }
  catch (e) {
    // Some dashboards allow a single session, so share the browsing one from now on.
    const shared = await remote();
    single = true;
    log('status', `Second connection refused (${e.message}); sharing the main one`);
    return shared;
  }
}
function disconnect() {
  login = null; single = false;
  const b = browse, t = transfer; browse = transfer = null;
  b?.close(); t?.close();
}

const queue = new Queue(transferClient);
const busy = () => queue.jobs.some(j => j.state === 'active');
queue.on('change', v => send('queue', v));
queue.on('finished', j => {
  log(j.state === 'failed' ? 'error' : 'status', `${j.name}: ${j.state}${j.error ? ` (${j.error})` : ''}`);
  send('finished', { id: j.id, name: j.name, type: j.type, state: j.state, target: j.target, error: j.error });
});

const saves = createSaves({
  remote, queue, send, log, tmpRoot, host: () => login?.host,
  dir: () => settings.savesDir || path.join(app.getPath('documents'), 'XTP Saves'),
  trash: p => shell.trashItem(p)
});

// Names from the server must not leave the chosen folder or hit reserved Windows names.
const safeRel = rel => rel.split('/').map(p => {
  const n = p.replace(/[<>:"\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '_') || '_';
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n) ? '_' + n : n;
}).join('/');

// ---- handlers ----
const handlers = {
  init: () => ({
    settings: publicSettings(), version: app.getVersion(), storeApi: store.API,
    home: settings.localDir && fs.existsSync(settings.localDir) ? settings.localDir : os.homedir()
  }),
  settings: patch => {
    for (const k of ['gameDir', 'appDir', 'drive', 'localDir']) if (typeof patch[k] === 'string') settings[k] = patch[k].slice(0, 300);
    saveSettings(); return publicSettings();
  },

  scan: () => {
    scanning ||= scan({
      onProgress: (done, total) => send('scan', { done, total }),
      onFound: found => send('scan', { found })
    }).finally(() => { scanning = null; });
    return scanning;
  },

  connect: async ({ host, port, user, pass, remember }) => {
    host = String(host || '').trim(); port = +port || 21;
    if (!/^[\w.-]+$/.test(host)) throw new Error('Enter the IP address of your Xbox');
    if (busy()) throw new Error('A transfer is running. Cancel it before connecting to another Xbox.');
    disconnect();
    login = { host, port, user: user || 'xbox', pass: pass ?? 'xbox' };
    try { browse = await openBrowse(); } catch (e) { login = null; throw e; }
    settings.sites = settings.sites.filter(s => s.host !== host);
    if (remember) settings.sites.unshift({ host, port, user: login.user, pass: seal(login.pass) });
    saveSettings();
    return { banner: tidy(browse.banner), host };
  },
  disconnect: () => {
    if (busy()) throw new Error('A transfer is running. Cancel it first.');
    disconnect();
  },

  remoteList: async dir => (await remote()).list(dir),
  remoteMkdir: async (dir, name) => {
    if (dir === '/') throw new Error('Open a drive first');
    const n = cleanName(name);
    await (await remote()).mkdir(join(dir, n)); return n;
  },
  remoteRename: async (dir, from, to) => {
    if (dir === '/') throw new Error('Drives cannot be renamed');
    await (await remote()).rename(dir, from, cleanName(to));
  },
  remoteRemove: async (dir, items) => {
    if (dir === '/') throw new Error('Drives cannot be deleted');
    const c = await remote();
    for (const i of items) await c.remove(dir, i.name, i.dir);
  },

  localList: async dir => {
    if (!dir && process.platform === 'win32') {
      const items = [];
      for (const l of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') if (fs.existsSync(`${l}:\\`)) items.push({ name: `${l}:\\`, path: `${l}:\\`, dir: true, size: 0, time: null });
      return { path: '', parent: null, items };
    }
    dir ||= '/';
    const items = [];
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      try {
        const s = await fsp.stat(full);
        items.push({ name: e.name, path: full, dir: s.isDirectory(), size: s.isDirectory() ? 0 : s.size, time: s.mtimeMs });
      } catch { /* unreadable entry: leave it out */ }
    }
    const up = path.dirname(dir);
    return { path: dir, parent: up === dir ? (process.platform === 'win32' ? '' : null) : up, items };
  },
  localMkdir: async (dir, name) => {
    if (!dir) throw new Error('Open a folder first');
    if (/[\\/:*?"<>|]/.test(name)) throw new Error('That name has characters Windows does not allow');
    await fsp.mkdir(path.join(dir, name));
  },
  localOpen: p => shell.showItemInFolder(p),

  upload: async (paths, remoteDir) => {
    needLogin();
    if (remoteDir === '/') throw new Error('Open a drive on the Xbox first');
    for (const p of paths) {
      const isDir = (await fsp.stat(p)).isDirectory(), name = path.basename(p);
      const src = await fromPath(p), target = isDir ? join(remoteDir, cleanName(name)) : remoteDir;
      if (src.renamed) log('status', `${name}: ${src.renamed} name(s) shortened or changed to suit the Xbox drive`);
      if (isDir && !src.files.length && !src.dirs.length) await (await remote()).mkdir(target);
      else queue.add({ type: 'upload', name, target, files: src.files, dirs: src.dirs });
    }
  },
  download: async (dir, items, localDir) => {
    if (!localDir) throw new Error('Open a folder on this PC first');
    const c = await remote();
    for (const i of items) {
      const full = join(dir, i.name);
      if (!i.dir) { queue.add({ type: 'download', name: i.name, target: localDir, files: [{ rel: safeRel(i.name), size: i.size, remote: full }] }); continue; }
      const w = await c.walk(full), target = path.join(localDir, safeRel(i.name));
      await fsp.mkdir(target, { recursive: true });
      queue.add({ type: 'download', name: i.name, target, dirs: w.dirs.map(safeRel), files: w.files.map(f => ({ rel: safeRel(f.rel), size: f.size, remote: join(full, f.rel) })) });
    }
  },

  pickGame: async kind => {
    const r = await dialog.showOpenDialog(win, kind === 'folder'
      ? { title: 'Choose an extracted game folder', properties: ['openDirectory', 'multiSelections'] }
      : { title: 'Choose disc images', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Xbox disc images', extensions: ['iso', 'xiso'] }, { name: 'All files', extensions: ['*'] }] });
    return r.canceled ? [] : r.filePaths;
  },
  inspectGame: async p => {
    const g = await inspectGame(p);
    games.set(p, g);
    const { files, dirs, ...info } = g;
    return info;
  },
  sendGame: async (p, remoteDir, folder) => {
    needLogin();
    const g = games.get(p) || await inspectGame(p);
    games.delete(p);
    queue.add({ type: 'game', name: g.title, target: join(remoteDir, cleanName(folder || g.folder)), files: g.files, dirs: g.dirs });
  },

  folders: async () => findFolders(await remote()),

  queueCancel: id => queue.cancel(id),
  queueRetry: id => queue.retry(id),
  queueClear: () => queue.clear(),

  savesLoad: (side, quiet) => saves.load(side === 'xbox' ? 'xbox' : 'local', quiet),
  savesToPc: items => saves.toPc(items),
  savesToXbox: items => saves.toXbox(items),
  savesInspect: paths => saves.inspect(paths),
  savesImport: items => saves.importLocal(items),
  savesRemove: (side, items) => saves.remove(side === 'xbox' ? 'xbox' : 'local', items),
  savesPath: (t, s) => saves.localPath(t, s),
  savesShow: (t, s) => shell.showItemInFolder(saves.localPath(t, s)),
  savesDrag: items => {
    const files = items.map(i => saves.localPath(i.title, i.save));
    if (files.length) win.webContents.startDrag({ file: files[0], files, icon: nativeImage.createFromPath(path.join(__dirname, '..', 'ui', 'icon.png')).resize({ width: 48 }) });
  },
  savesOpenFolder: async () => {
    const d = settings.savesDir || path.join(app.getPath('documents'), 'XTP Saves');
    await fsp.mkdir(d, { recursive: true }); const err = await shell.openPath(d); if (err) throw new Error(err);
  },

  storeApps: async refresh => { if (!apps || refresh) apps = await store.listApps(); return apps; },
  storeVersions: id => store.getVersions(id),
  storeInstall: async (name, version, remoteDir) => {
    needLogin();
    const tmp = path.join(tmpRoot, Date.now() + Math.random().toString(36).slice(2, 6));
    queue.add({
      type: 'store', name: `${name} ${version.version || ''}`.trim(), target: join(remoteDir, cleanName(version.folder || name)),
      prepare: store.prepareInstall(version, tmp), cleanup: () => fs.rm(tmp, { recursive: true, force: true }, () => {})
    });
  }
};

for (const [name, fn] of Object.entries(handlers)) ipcMain.handle(name, async (e, ...args) => {
  if (e.senderFrame !== win?.webContents.mainFrame) return { error: 'Not allowed' };
  try { return { value: await fn(...args) }; }
  catch (err) { log('error', err.message); return { error: err.message }; }
});

function createWindow() {
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    width: 1360, height: 860, minWidth: 1020, minHeight: 640, backgroundColor: '#0a0d0a', title: 'XTP', show: false,
    icon: path.join(__dirname, '..', 'ui', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.on('close', e => {
    if (!busy() || process.env.XTP_TEST) return;
    const choice = dialog.showMessageBoxSync(win, { type: 'warning', buttons: ['Keep transferring', 'Quit'], cancelId: 0, defaultId: 0, message: 'A transfer is still running. Quit anyway?' });
    if (choice === 0) e.preventDefault();
  });
  win.once('ready-to-show', () => win.show());
  win.loadFile(path.join(__dirname, '..', 'ui', 'index.html'));
}

app.whenReady().then(() => { loadSettings(); createWindow(); });
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => { saves.close(); disconnect(); fs.rmSync(tmpRoot, { recursive: true, force: true }); });
setInterval(() => { if (browse && !browse.closed) browse.noop().catch(() => {}); }, 45000).unref();
