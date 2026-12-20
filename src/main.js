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
const { claim } = require('./drops');
const { findFolders, freeSpace } = require('./folders');
const store = require('./store');
const createSaves = require('./save-service');
const createMusic = require('./music-service');
const createSync = require('./music-sync');
const { Audio } = require('./audio');
const update = require('./update');

let win = null, browse = null, transfer = null, login = null, single = false, scanning = null, settings = null, apps = null;
const games = new Map();
const tmpRoot = path.join(os.tmpdir(), `xtp-${process.pid}`);
const send = (ch, v) => { if (win && !win.isDestroyed()) win.webContents.send(ch, v); };
const log = (kind, text) => send('log', { kind, text, time: Date.now() });

// ---- settings ----
const DEFAULTS = { gameDir: 'Games', appDir: 'Apps', drive: 'E', localDir: '', savesDir: '', musicDir: '', updateCheck: true, seenVersion: '', sites: [] };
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

const musicDir = () => settings.musicDir || path.join(app.getPath('documents'), 'XTP Music');
const music = createMusic({
  remote, queue, log,
  send: (ch, v) => { send(ch, v); if (v.side === 'local' && v.changed) sync.schedule(); },
  details: () => path.join(app.getPath('userData'), 'music-details.json'),
  tmpRoot, host: () => login?.host, dir: musicDir, audio: new Audio(), trash: p => shell.trashItem(p),
  backups: () => path.join(app.getPath('userData'), 'soundtrack-backups'), safeName: n => safeRel(n.replace(/[\\/]/g, '_')),
  toImage: f => { const i = nativeImage.createFromPath(f); return i.isEmpty() ? null : i.resize({ width: 96 }).toDataURL(); }
});
const sync = createSync({
  host: () => login?.host, dir: musicDir, file: () => path.join(app.getPath('userData'), 'music-sync.json'), music, queue, send, log,
  freeSpace: () => freeSpace(browse?.banner || '').E ?? null
});

// ---- handlers ----
const exe = process.env.XTP_EXE || '', marker = process.env.XTP_UPDATE || ''; // set by the launcher; empty when run from source
let release = null, updating = false;
const handlers = {
  init: () => ({
    updated: justUpdated(), updateFailed: process.argv.includes('--update-failed'),
    settings: publicSettings(), version: app.getVersion(), storeApi: store.API,
    home: settings.localDir && fs.existsSync(settings.localDir) ? settings.localDir : os.homedir()
  }),
  settings: patch => {
    for (const k of ['gameDir', 'appDir', 'drive', 'localDir']) if (typeof patch[k] === 'string') settings[k] = patch[k].slice(0, 300);
    if (typeof patch.updateCheck === 'boolean') settings.updateCheck = patch.updateCheck;
    saveSettings(); return publicSettings();
  },
  updateCheck: async () => { release = await update.check(app.getVersion()); return release && { version: release.version, notes: release.notes, size: release.size }; },
  updateInstall: async () => {
    if (!release) throw new Error('There is no update to install');
    if (!exe || !marker) throw new Error('XTP is running from source, so update it with git');
    if (updating) return;
    const free = () => { if (busy()) throw new Error('A transfer is running. Update XTP when it has finished.'); };
    free(); updating = true; let last = -1;
    try {
      await update.install(release, exe, marker, { ready: free, onProgress: p => { const n = Math.floor(p * 100); if (n !== last) send('update', last = n); } });
      setTimeout(() => app.quit(), 200);
    } finally { updating = false; }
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
    saveSettings(); sync.connected();
    return { banner: tidy(browse.banner), host };
  },
  disconnect: () => {
    if (busy()) throw new Error('A transfer is running. Cancel it first.');
    disconnect(); sync.disconnected();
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
      else queue.add({ type: 'upload', name, target, files: src.files, dirs: src.dirs,
        cleanup: p.startsWith(path.join(tmpRoot, 'drop-')) ? () => fs.rm(p, { recursive: true, force: true }, () => {}) : undefined });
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

  musicLoad: (side, quiet) => music.load(side === 'xbox' ? 'xbox' : 'local', quiet),
  musicToXbox: group => music.toXbox(group),
  musicToPc: picks => music.toPc(picks),
  musicBetter: picks => music.better(picks),
  musicInspect: paths => music.inspect(paths),
  musicImport: groups => music.importLocal(groups),
  musicRemove: (side, picks) => music.remove(side === 'xbox' ? 'xbox' : 'local', picks),
  musicRename: (id, song, name) => music.rename(id, song, name),
  musicShow: p => shell.showItemInFolder(music.inside(p)),
  musicDrag: paths => {
    const files = paths.map(p => music.inside(p));
    if (files.length) win.webContents.startDrag({ file: files[0], files, icon: nativeImage.createFromPath(path.join(__dirname, '..', 'ui', 'icon.png')).resize({ width: 48 }) });
  },
  musicSync: () => sync.state(),
  musicSyncPreview: () => sync.preview(),
  musicSyncSet: on => sync.set(on),
  musicSyncNow: () => sync.now(),
  musicChoose: async () => {
    if (queue.jobs.some(j => j.sync && ['queued', 'active'].includes(j.state))) throw new Error('Music is being sent. Wait for it to finish, or cancel it first.');
    const r = await dialog.showOpenDialog(win, { title: 'Choose your music folder', defaultPath: musicDir(), properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    settings.musicDir = r.filePaths[0]; saveSettings(); music.watch(); return sync.state();
  },
  musicOpenFolder: async () => { await fsp.mkdir(musicDir(), { recursive: true }); const err = await shell.openPath(musicDir()); if (err) throw new Error(err); },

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

function dropPaths(e, paths, since) {
  if (e.senderFrame !== win?.webContents.mainFrame) return [];
  try {
    const r = claim(paths, { tmp: os.tmpdir(), keep: tmpRoot, since });
    if (r.missing.length) send('dropfail', r.missing);
    return r.paths;
  } catch (err) { log('error', err.message); send('dropfail', paths); return []; }
}
// Setting returnValue sends the answer, so it must happen exactly once.
ipcMain.on('drop-paths', (e, ...args) => { e.returnValue = dropPaths(e, ...args); });

function justUpdated() {
  const now = app.getVersion(), was = settings.seenVersion;
  if (was !== now) { settings.seenVersion = now; saveSettings(); }
  return !!was && update.newer(now, was);
}

// Working folders are normally removed on exit; this catches any left by a crash.
async function tidyTemp() {
  for (const n of await fsp.readdir(os.tmpdir()).catch(() => [])) {
    const pid = +(/^xtp-(\d+)$/.exec(n)?.[1] || 0);
    if (!pid || pid === process.pid) continue;
    try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') await fsp.rm(path.join(os.tmpdir(), n), { recursive: true, force: true }).catch(() => {}); }
  }
}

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
  win.once('ready-to-show', () => {
    win.show();
    if (process.env.XTP_READY) fs.writeFile(process.env.XTP_READY, '', () => {}); // closes the launcher's loading screen
  });
  win.loadFile(path.join(__dirname, '..', 'ui', 'index.html'));
}

app.whenReady().then(() => { loadSettings(); createWindow(); tidyTemp(); if (exe) update.clean(exe, process.argv.includes('--update-failed')); });
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => { saves.close(); sync.close(); music.close(); disconnect(); fs.rmSync(tmpRoot, { recursive: true, force: true }); });
setInterval(() => { if (browse && !browse.closed) browse.noop().catch(() => {}); }, 45000).unref();
