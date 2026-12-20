'use strict';
// Connects the soundtrack list to the app: the console's music, a music folder
// on the PC, conversion, copying and the folder watcher.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { Readable } = require('stream');
const { join } = require('./ftp');
const stdb = require('./stdb');
const { AUDIO, readWma, plays } = require('./audio');
const { group: sort, original, kbps, LOOSE } = require('./albums');

const NUMBERED = /^\d{1,3}\s*[-._ ]\s*(?=\S)/;
const sizeOf = f => fsp.stat(f).then(s => s.size, () => null);
// Never replaces a different file: returns a free name, or null if the same song is already there.
async function place(file, size) {
  const ext = path.extname(file), stem = file.slice(0, -ext.length);
  for (let n = 1; ; n++) { const f = n === 1 ? file : `${stem} (${n})${ext}`, have = await sizeOf(f); if (have === null) return f; if (have === size) return null; }
}

module.exports = function createMusic({ remote, host, dir, backups, queue, send, log, audio, tmpRoot, trash, safeName, toImage, details: known }) {
  const runs = { local: 0, xbox: 0 }, info = new Map(), art = new Map(), held = { songs: new Set(), soundtracks: new Set() };
  let heldFor = null, watcher = null, watched = null, timer = null, chain = Promise.resolve();
  const lock = fn => { const r = chain.then(fn); chain = r.catch(() => {}); return r; };
  const hold = () => { if (heldFor !== host()) { heldFor = host(); held.songs.clear(); held.soundtracks.clear(); } return held; };

  // ---- the console ----
  async function locate() {
    const c = await remote();
    let at = '';
    for (const want of [/^E:?$/i, /^TDATA$/i, /^fffe0000$/i, /^music$/i]) {
      const hit = (await c.list(at || '/', true)).find(e => (e.dir || !at) && want.test(e.name));
      if (!hit) { if (!at) throw new Error('This Xbox did not list an E drive, where music is kept'); return { at: `/${at.split('/')[1]}/TDATA/fffe0000/music`, items: [] }; }
      at += `/${hit.name}`;
    }
    return { at, items: await c.list(at, true) };
  }
  async function readDb(c, where) {
    const named = n => where.items.find(i => !i.dir && i.name.toUpperCase() === n);
    // ST.OLD without ST.DB means an earlier change was cut off between two renames.
    const file = named('ST.DB') || named('ST.OLD');
    if (!file) return { db: stdb.empty(), raw: null, name: '' };
    const raw = await c.read(`${where.at}/${file.name}`, true);
    return { db: stdb.parse(raw), raw, name: file.name };
  }
  // The list is written beside the old one, read back, then swapped in, so a dropped
  // connection cannot leave half a list. The old one is also kept on this PC.
  const change = fn => lock(async () => {
    const c = await remote(), where = await locate(), { db, raw, name } = await readDb(c, where);
    const result = await fn(db), next = stdb.build(db);
    if (raw) {
      await fsp.mkdir(backups(), { recursive: true });
      await fsp.writeFile(path.join(backups(), `${host()} ${new Date().toISOString().replace(/[:.]/g, '-')} ST.DB`), raw);
      const mine = (await fsp.readdir(backups())).filter(f => f.startsWith(`${host()} `)).sort();
      for (const f of mine.slice(0, -20)) await fsp.rm(path.join(backups(), f), { force: true });
    }
    await c.upload(() => Readable.from([next]), `${where.at}/ST.NEW`, { size: next.length });
    if (!(await c.read(`${where.at}/ST.NEW`, true)).equals(next)) throw new Error('The new soundtrack list did not arrive intact, so the old one was kept');
    if (name.toUpperCase() === 'ST.DB') {
      if (where.items.some(i => i.name.toUpperCase() === 'ST.OLD')) await c.remove(where.at, 'ST.OLD', false);
      await c.rename(where.at, name, 'ST.OLD');
    }
    try { await c.rename(where.at, 'ST.NEW', 'ST.DB'); }
    catch (e) { if (name.toUpperCase() === 'ST.DB') await c.rename(where.at, 'ST.OLD', name).catch(() => {}); throw e; }
    if (raw) await c.remove(where.at, 'ST.OLD', false).catch(() => {});
    send('music', { side: 'xbox', changed: true });
    return result;
  });

  async function loadXbox() {
    return lock(async () => {
      const c = await remote(), where = await locate(), { db } = await readDb(c, where), sizes = new Map();
      const folders = new Set(db.soundtracks.flatMap(s => s.songs.map(x => stdb.songPath(x.id).split('/')[0])));
      for (const f of where.items) if (f.dir && folders.has(f.name.toLowerCase()))
        for (const x of await c.list(`${where.at}/${f.name}`, true)) sizes.set(`${f.name}/${x.name}`.toLowerCase(), x.size);
      return db.soundtracks.map(s => ({ id: s.id, name: s.name, songs: s.songs.map(x => ({ id: x.id, name: x.name, artist: '', ms: x.ms, size: sizes.get(stdb.songPath(x.id)) || 0, missing: !sizes.has(stdb.songPath(x.id)) })) }));
    });
  }

  // ---- the PC folder ----
  // What was read from each song is kept between runs, so a large folder opens quickly.
  let dirty = false;
  try { for (const [k, v] of JSON.parse(fs.readFileSync(known(), 'utf8'))) info.set(k, v); } catch { /* first run */ }
  async function keep() {
    if (!dirty || !known) return; dirty = false;
    await fsp.mkdir(path.dirname(known()), { recursive: true }); await fsp.writeFile(known(), JSON.stringify([...info])).catch(() => {});
  }
  async function details(file, st) {
    const sig = `2:${st.size}:${st.mtimeMs}`, was = info.get(file);
    if (was?.sig === sig) return was;
    const base = path.basename(file).replace(/\.\w+$/, ''), wma = /\.wma$/i.test(file) ? await readWma(file).catch(() => null) : null;
    const d = { sig, title: '', artist: '', album: '', albumArtist: '', disc: 0, track: 0, ms: wma?.ms || 0, locked: !!wma?.locked };
    try { const i = await audio.info(file); Object.assign(d, { title: i.title.trim(), artist: i.artist.trim(), album: i.album.trim(), albumArtist: i.albumArtist.trim(), disc: parseInt(i.disc, 10) || 0, track: i.track, ms: i.ms || d.ms }); } catch { /* the file name will do */ }
    // Songs copied from the Xbox are named "01 - Title", which is newer than any tag inside.
    if (wma && /^\d\d\d? - /.test(base)) d.title = d.album = '';
    d.track ||= +(/^\d{1,3}(?=\s*[-._ ])/.exec(base)?.[0] || 0);
    d.title ||= base.replace(NUMBERED, '') || base;
    info.set(file, d); dirty = true; return d;
  }
  async function cover(folder, names) {
    const n = ['cover', 'folder', 'front', 'album'].map(w => names.find(x => new RegExp(`^${w}\\.(jpe?g|png)$`, 'i').test(x))).find(Boolean);
    if (!n) return null;
    const f = path.join(folder, n), st = await fsp.stat(f).catch(() => null); if (!st || st.size > 2 ** 24) return null;
    const key = `${st.size}:${st.mtimeMs}`;
    if (art.get(f)?.key !== key) art.set(f, { key, image: toImage(f) });
    return art.get(f).image;
  }
  // Reads every song below a folder, then sorts them into albums.
  async function albums(root, { onCount, cancelled = () => false, pictures } = {}) {
    const songs = [], listed = new Map(), visit = async (folder, depth) => {
      if (cancelled()) return;
      const items = await fsp.readdir(folder, { withFileTypes: true }).catch(() => []); listed.set(folder, items.map(i => i.name));
      for (const i of items) if (i.isFile() && AUDIO.test(i.name)) {
        if (cancelled()) return;
        const p = path.join(folder, i.name), st = await fsp.stat(p).catch(() => null); if (!st) continue;
        const d = await details(p, st);
        songs.push({ id: p, path: p, name: d.title, artist: d.artist, album: d.album, albumArtist: d.albumArtist, disc: d.disc, track: d.track, ms: d.ms, size: st.size, locked: d.locked, stamp: `${st.size}:${st.mtimeMs}:${st.ctimeMs}`, touched: st.ctimeMs });
        if (songs.length % 25 === 0) onCount?.(songs.length);
      }
      if (depth < 12) for (const i of items) if (i.isDirectory()) await visit(path.join(folder, i.name), depth + 1);
    };
    await visit(root, 0); await keep();
    const out = sort(songs, root, path.resolve(root) === path.resolve(dir()) ? LOOSE : path.basename(root));
    for (const a of out) { const at = path.dirname(a.songs[0].path); a.image = pictures ? await cover(at, listed.get(at)) || (a.folder !== at && listed.has(a.folder) ? await cover(a.folder, listed.get(a.folder)) : null) : null; }
    return out;
  }
  function watch() {
    if (watcher && watched === dir()) return;
    watcher?.close(); watched = dir();
    try {
      watcher = fs.watch(watched, { recursive: true }, () => { clearTimeout(timer); timer = setTimeout(() => send('music', { side: 'local', changed: true }), 900); });
      watcher.on('error', () => { watcher?.close(); watcher = null; });
    } catch (e) { watcher = null; log('error', `Cannot watch the music folder: ${e.message}`); }
  }

  async function load(side, quiet) {
    const run = ++runs[side];
    if (side === 'xbox') return { titles: await loadXbox() };
    if (!await fsp.stat(dir()).catch(() => null)) await fsp.mkdir(dir(), { recursive: true }).catch(() => { throw new Error('The music folder is not available. Reconnect its drive or choose another folder.'); });
    watch();
    const titles = await albums(dir(), { pictures: true, cancelled: () => run !== runs.local, onCount: quiet ? null : count => send('music', { side, count }) });
    if (run !== runs.local) return { stale: true };
    for (const f of info.keys()) if (f.startsWith(dir() + path.sep) && !titles.some(t => t.songs.some(s => s.path === f))) info.delete(f);
    return { titles };
  }

  // ---- copying ----
  // group: { name, to: soundtrack id or null for a new one, songs: [{ path, name }] }
  // opts.done: told what was sent. With it, songs that cannot be converted are left out instead of stopping the rest.
  async function toXbox(group, opts = {}) {
    await remote(); hold();
    const songs = group.songs.filter(s => AUDIO.test(s.path)), tmp = path.join(tmpRoot, `music-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`), forHost = host();
    if (!songs.length) throw new Error('No songs to send');
    const { at } = await locate();
    let plan = null; const skipped = [];
    queue.add({
      type: 'music', sync: !!opts.sync, name: `Music: ${stdb.fitName(group.name)}`, target: at,
      prepare: async ctx => {
        // Numbers are chosen once, so a retry sends the same files to the same places.
        plan ||= await lock(async () => {
          const { db } = await readDb(await remote(), await locate()), there = group.to == null ? null : stdb.find(db, group.to);
          if (group.to == null && db.soundtracks.length >= stdb.MAX_SOUNDTRACKS) throw new Error(`The Xbox holds at most ${stdb.MAX_SOUNDTRACKS} soundtracks`);
          if ((there?.songs.length || 0) + songs.length > stdb.MAX_SONGS) throw new Error(`A soundtrack can hold at most ${stdb.MAX_SONGS} songs`);
          const id = group.to ?? stdb.newSoundtrackId(db, held.soundtracks);
          held.soundtracks.add(id);
          const nums = stdb.newSongNumbers(db, songs.length, held.songs); nums.forEach(n => held.songs.add(n));
          return { id, name: there?.name || group.name, songs: songs.map((s, i) => ({ ...s, id: (id << 16 | nums[i]) >>> 0 })) };
        });
        await fsp.mkdir(tmp, { recursive: true });
        const files = [], ready = [];
        const one = async (i, s) => {
          if (ctx.signal.aborted) throw new Error('Cancelled');
          ctx.phase(`Preparing song ${i + 1} of ${plan.songs.length}`);
          let file = s.path, w = await readWma(file).catch(() => null);
          if (w?.locked) throw new Error(`${s.name} is copy-protected, so it cannot be used on the Xbox`);
          if (!plays(w)) {
            file = path.join(tmp, `${i}.wma`);
            try { await audio.convert(s.path, file, ctx.signal); } catch (e) { throw new Error(`${path.basename(s.path)}: ${e.message}`); }
            w = await readWma(file);
            if (!plays(w)) throw new Error(`${path.basename(s.path)} did not convert to a format the Xbox plays`);
          }
          const size = (await fsp.stat(file)).size;
          s.ms = w.ms; ready.push(s); files.push({ rel: stdb.songPath(s.id), size, open: () => fs.createReadStream(file) });
        };
        for (const [i, s] of plan.songs.entries()) {
          try { await one(i, s); }
          catch (e) { if (!opts.done || ctx.signal.aborted) throw e; skipped.push({ song: s, why: e.message }); }
        }
        plan.songs = ready;
        return { files };
      },
      finish: async () => {
        if (host() !== forHost) throw new Error('Connected to a different Xbox');
        if (plan.songs.length) await change(db => stdb.add(db, plan, plan.songs));
        opts.done?.(plan, skipped);
      },
      cleanup: () => fs.rm(tmp, { recursive: true, force: true }, () => {})
    });
  }

  // Songs about to be copied from the Xbox that this PC already has in the same or better quality.
  async function better(picks) {
    const own = (await albums(dir())).flatMap(a => a.songs), out = [];
    for (const t of await loadXbox()) for (const s of t.songs) if (picks.some(p => p.id === t.id && p.songs.includes(s.id)) && !s.missing) {
      const o = original(own, s); if (o) out.push({ id: s.id, name: s.name, kind: path.extname(o.path).slice(1).toUpperCase(), pc: Math.round(kbps(o)), xbox: Math.round(kbps(s)) });
    }
    return out;
  }

  // picks: [{ id, songs: [ids] }]
  async function toPc(picks) {
    let already = 0;
    const c = await remote(), where = await locate(), { db } = await lock(() => readDb(c, where));
    for (const p of picks) {
      const s = stdb.find(db, p.id); if (!s) continue;
      const target = path.join(dir(), safeName(s.name)), items = new Map(), wanted = s.songs.map((x, i) => [x, i]).filter(([x]) => p.songs.includes(x.id)), files = []; let missing = 0;
      for (const [x, i] of wanted) {
        const [folder, file] = stdb.songPath(x.id).split('/');
        if (!items.has(folder)) items.set(folder, where.items.some(d => d.dir && d.name.toLowerCase() === folder) ? await c.list(`${where.at}/${folder}`, true) : []);
        const f = items.get(folder).find(e => e.name.toLowerCase() === file);
        if (!f) { missing++; log('error', `${x.name}: its file is missing on the Xbox`); continue; }
        const to = await place(path.join(target, `${safeName(`${String(i + 1).padStart(2, '0')} - ${x.name}`)}.wma`), f.size);
        if (!to) { already++; continue; }
        files.push({ rel: path.basename(to), size: f.size, remote: `${where.at}/${folder}/${f.name}` });
      }
      if (missing && missing === wanted.length) throw new Error(`The files for ${s.name} are missing on the Xbox`);
      if (files.length) queue.add({ type: 'download', name: `Music: ${s.name}`, target, files });
    }
    return already;
  }

  // Sorts dropped files and folders into soundtracks.
  async function inspect(paths) {
    const out = [], loose = new Map();
    for (const p of paths) {
      const st = await fsp.stat(p);
      if (st.isDirectory()) { out.push(...await albums(p)); continue; }
      if (!AUDIO.test(p)) continue;
      const d = await details(p, st), up = path.dirname(p);
      if (!loose.has(up)) loose.set(up, { id: up, name: path.resolve(up) === path.resolve(dir()) ? '' : path.basename(up), songs: [] });
      loose.get(up).songs.push({ id: p, path: p, name: d.title, artist: d.artist, ms: d.ms, size: st.size });
    }
    return [...out, ...loose.values()];
  }
  async function importLocal(groups) {
    for (const g of groups) {
      const to = g.name ? path.join(dir(), safeName(g.name)) : dir(); await fsp.mkdir(to, { recursive: true });
      for (const s of g.songs) { const f = await place(path.join(to, path.basename(s.path)), await sizeOf(s.path)); if (f) await fsp.copyFile(s.path, f, fs.constants.COPYFILE_EXCL); }
    }
  }

  const inside = p => { const r = path.resolve(p); if (!r.startsWith(path.resolve(dir()) + path.sep) || !AUDIO.test(r)) throw new Error('That song is not in the music folder'); return r; };
  async function remove(side, picks) {
    if (side === 'local') {
      for (const p of picks) for (const s of p.songs) await trash(inside(s));
      return;
    }
    const gone = await change(db => picks.flatMap(p => stdb.remove(db, p.id, p.songs)));
    const c = await remote(), where = await locate(); // the list no longer mentions these files
    for (const folder of new Set(gone.map(id => stdb.songPath(id).split('/')[0]))) {
      const real = where.items.find(d => d.dir && d.name.toLowerCase() === folder); if (!real) continue;
      const names = gone.map(id => stdb.songPath(id).split('/')).filter(([f]) => f === folder).map(([, n]) => n), files = await c.list(`${where.at}/${real.name}`, true);
      for (const f of files) if (!f.dir && names.includes(f.name.toLowerCase())) await c.remove(`${where.at}/${real.name}`, f.name, false);
      if (files.every(f => names.includes(f.name.toLowerCase()))) await c.remove(where.at, real.name, true).catch(() => {});
    }
  }
  const rename = (id, song, name) => change(db => stdb.rename(db, id, song, name));

  return { load, albums, watch, toXbox, toPc, better, inspect, importLocal, remove, rename, inside, close: () => { clearTimeout(timer); watcher?.close(); audio.close(); } };
};
