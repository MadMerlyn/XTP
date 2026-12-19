'use strict';
// Connects the save reader to the app: both libraries, the folder watcher and copying.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { nativeImage } = require('electron');
const { join } = require('./ftp');
const { fromPath } = require('./sources');
const { unzip } = require('./store');
const { loadSaves, findSaves, localSource, remoteSource, TITLE, SAVE } = require('./saves');

const TITLE_FILES = ['titlemeta.xbx', 'titleimage.xbx', 'saveimage.xbx'];

function toImage({ width, height, rgba }) {
  const b = Buffer.from(rgba); // nativeImage wants premultiplied BGRA
  for (let i = 0; i < b.length; i += 4) {
    const a = b[i + 3] / 255, r = b[i];
    b[i] = b[i + 2] * a; b[i + 1] *= a; b[i + 2] = r * a;
  }
  return nativeImage.createFromBitmap(b, { width, height }).toDataURL();
}
const checkIds = (t, s) => { if (!TITLE.test(t) || !SAVE.test(s)) throw new Error('That is not a valid save'); };

module.exports = function createSaves({ remote, host, dir, queue, send, log, tmpRoot, trash }) {
  const caches = { local: new Map(), xbox: new Map() }, runs = { local: 0, xbox: 0 };
  let cacheHost = null, udata = null, watcher = null, watched = null, timer = null;

  async function root() {
    const c = await remote();
    if (cacheHost !== host()) { cacheHost = host(); caches.xbox.clear(); udata = null; }
    if (!udata) {
      const e = (await c.list('/', true)).find(d => /^E:?$/i.test(d.name));
      if (!e) throw new Error('This Xbox did not list an E drive, where saves are kept');
      const folder = (await c.list(`/${e.name}`, true)).find(d => d.dir && /^udata$/i.test(d.name));
      udata = `/${e.name}/${folder ? folder.name : 'UDATA'}`;
      if (!folder) { const at = udata; udata = null; return { path: at, missing: true }; }
    }
    return { path: udata, missing: false };
  }

  async function load(side, quiet) {
    const run = ++runs[side];
    // Dashboards may not report dates, so a manual refresh reads everything again.
    if (!quiet) caches[side].clear();
    let src;
    if (side === 'local') { await fsp.mkdir(dir(), { recursive: true }); watch(); src = localSource(dir()); }
    else {
      const r = await root();
      if (r.missing) return { titles: [] };
      src = remoteSource(remote, r.path);
    }
    const titles = await loadSaves(src, {
      cache: caches[side], toImage, cancelled: () => run !== runs[side],
      onTitle: quiet ? null : (title, done, total) => send('saves', { side, title, done, total })
    });
    return titles ? { titles } : { stale: true };
  }

  // Tells the window when saves are moved in or out of the PC folder by any program.
  function watch() {
    if (watcher && watched === dir()) return;
    watcher?.close(); watched = dir();
    try {
      watcher = fs.watch(watched, { recursive: true }, () => { clearTimeout(timer); timer = setTimeout(() => send('saves', { side: 'local', changed: true }), 700); });
      watcher.on('error', () => { watcher?.close(); watcher = null; });
    } catch (e) { watcher = null; log('error', `Cannot watch the saves folder: ${e.message}`); }
  }

  async function toPc(items) {
    const c = await remote(), { path: from } = await root();
    for (const { title, save, name } of items) {
      checkIds(title, save);
      const w = await c.walk(`${from}/${title}/${save}`), files = w.files.map(f => ({ rel: `${save}/${f.rel}`, size: f.size, remote: `${from}/${title}/${save}/${f.rel}` }));
      for (const f of await c.list(`${from}/${title}`, true)) if (!f.dir && TITLE_FILES.includes(f.name.toLowerCase())) files.unshift({ rel: f.name, size: f.size, remote: `${from}/${title}/${f.name}` });
      if (files.some(f => /[<>:"\\|?*\x00-\x1f]|(^|\/)\.\.?(\/|$)/.test(f.rel))) throw new Error(`${name} has file names Windows cannot store`);
      queue.add({ type: 'download', name: `Save: ${name}`, target: path.join(dir(), title), files, dirs: [save, ...w.dirs.map(d => `${save}/${d}`)] });
    }
  }

  async function toXbox(items) {
    const c = await remote(), { path: to, missing } = await root();
    const present = missing ? [] : await c.list(to, true);
    for (const { title, save, name, from } of items) {
      checkIds(title, save);
      const src = from || path.join(dir(), title, save), up = path.dirname(src), known = present.find(p => p.name.toUpperCase() === title.toUpperCase());
      const game = await fromPath(src), files = game.files.map(f => ({ ...f, rel: `${save}/${f.rel}` }));
      // Send the game's own name and picture only if the Xbox lacks them.
      const have = known ? (await c.list(`${to}/${known.name}`, true)).map(f => f.name.toLowerCase()) : [];
      if (TITLE.test(path.basename(up))) for (const n of await fsp.readdir(up)) if (TITLE_FILES.includes(n.toLowerCase()) && !have.includes(n.toLowerCase())) files.unshift(...(await fromPath(path.join(up, n))).files);
      queue.add({ type: 'save', name: `Save: ${name || save}`, target: join(to, known ? known.name : title), files, dirs: [save, ...game.dirs.map(d => `${save}/${d}`)] });
    }
  }

  // Looks through dropped files, folders and zips for saves.
  async function inspect(paths) {
    const out = [];
    for (const p of paths) {
      let at = p;
      if ((await fsp.stat(p)).isFile()) {
        if (!/\.zip$/i.test(p)) continue;
        at = path.join(tmpRoot, `saves-${Date.now()}-${out.length}`, 'files');
        await fsp.mkdir(at, { recursive: true }); await unzip(p, at, { maxBytes: 2 ** 31 });
      }
      for (const s of await findSaves(at)) {
        const meta = await fsp.readFile(path.join(s.path, 'SaveMeta.xbx')).catch(() => null);
        out.push({ ...s, name: (meta && require('./saves').parseMeta(meta).name) || s.saveId });
      }
    }
    return out;
  }

  async function importLocal(items) {
    for (const { title, save, from } of items) {
      checkIds(title, save);
      const dest = path.join(dir(), title, save);
      if (path.resolve(from) === path.resolve(dest)) continue;
      await fsp.cp(from, dest, { recursive: true });
      const up = path.dirname(from);
      if (TITLE.test(path.basename(up))) for (const n of await fsp.readdir(up)) if (TITLE_FILES.includes(n.toLowerCase())) await fsp.copyFile(path.join(up, n), path.join(dir(), title, n));
    }
  }

  async function remove(side, items) {
    for (const { title, save } of items) {
      checkIds(title, save);
      if (side === 'local') await trash(path.join(dir(), title, save));
      else await (await remote()).remove(`${(await root()).path}/${title}`, save, true);
    }
  }

  return { load, toPc, toXbox, inspect, importLocal, remove, localPath: (t, s) => { checkIds(t, s); return path.join(dir(), t, s); }, close: () => { clearTimeout(timer); watcher?.close(); } };
};
