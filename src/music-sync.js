'use strict';
// Keeps an Xbox up to date with the PC music folder. One album becomes one
// soundtrack. It only ever adds: nothing is deleted from either side.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { MAX_SONGS, MAX_SOUNDTRACKS } = require('./stdb');

const BATCH = 25; // songs per transfer, so progress is kept if one is interrupted
const BYTES_PER_MS = 16.4; // 128 kbps plus the file's own overhead
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

// Works out what is missing. The ledger remembers what was sent before, so a song renamed
// or deleted on the Xbox is not sent again. Returns groups of songs and songs found there already.
function plan(root, albums, titles, ledger, skip = () => false) {
  const groups = [], found = [];
  for (const a of albums) {
    const key = a.id, name = a.xbox;
    let there = titles.find(t => t.id === ledger.albums[key]) || titles.find(t => same(t.name, name));
    const look = there && there.songs.length >= MAX_SONGS ? titles.filter(t => t === there || t.name.toLowerCase().startsWith(`${name.slice(0, 27).trim().toLowerCase()} `)) : there ? [there] : [];
    const have = new Set(look.flatMap(t => t.songs.map(s => s.name.toLowerCase()))), songs = [];
    for (const s of a.songs) {
      const rel = path.relative(root, s.path);
      if (rel in ledger.songs || s.locked || s.copyOf || skip(s)) continue;
      if (have.has(s.xbox.toLowerCase())) { found.push({ rel, key, to: there.id }); continue; }
      songs.push({ path: s.path, name: s.xbox, rel, ms: s.ms, size: s.size, stamp: s.stamp, touched: s.touched });
    }
    if (!songs.length) continue;
    let to = there ? there.id : null, room = MAX_SONGS - (there ? there.songs.length : 0), title = name;
    if (room <= 0) { // full: carry on in "Name 2", "Name 3"...
      for (let n = 2; room <= 0; n++) {
        title = `${name.slice(0, 27).trim()} ${n}`; const t = titles.find(x => same(x.name, title));
        to = t ? t.id : null; room = MAX_SONGS - (t ? t.songs.length : 0);
      }
    }
    groups.push({ key, name: title, to, room, songs });
  }
  return { groups, found };
}

// A song still being copied into the folder is changing, or locked by the program writing it.
async function unfinished(s) {
  if (Math.abs(Date.now() - s.touched) < 2000) return true;
  try { await (await fsp.open(s.path, 'r+')).close(); return false; } catch (e) { return e.code === 'EBUSY'; }
}

module.exports = function createSync({ host, dir, file, music, queue, send, log, freeSpace }) {
  let data = null, timer = null, running = false, again = false, paused = '', status = { state: 'off', text: '' }, sent = 0;
  const bad = new Map(), sig = s => s.stamp;
  const store = () => { if (!data) { try { data = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch { data = {}; } } return data; };
  const save = () => { fs.mkdirSync(path.dirname(file()), { recursive: true }); fs.writeFileSync(file(), JSON.stringify(store())); };
  // Tied to one Xbox and one folder, so connecting to another console never fills it with music.
  const entry = () => { const e = host() && store()[host()]; return e && same(e.folder, dir()) ? e : null; };
  const active = () => !!entry()?.on;
  const live = () => queue.jobs.some(j => j.sync && ['queued', 'active'].includes(j.state));

  function state() { return { on: active(), folder: dir(), ...status }; }
  function say(s, text) { status = { state: s, text }; send('musicsync', state()); }
  function idle() { say(...(!host() ? ['off', ''] : !active() ? ['off', ''] : paused ? ['paused', paused] : ['ok', 'Up to date'])); }

  async function survey(ledger) {
    const root = dir();
    if (!(await fsp.stat(root).catch(() => null))?.isDirectory()) throw new Error('The music folder is not available');
    const albums = await music.albums(root), { titles } = await music.load('xbox');
    const p = plan(root, albums, titles, ledger, s => bad.get(s.path) === sig(s)), songs = p.groups.flatMap(g => g.songs);
    const bytes = songs.reduce((n, s) => n + (s.ms ? s.ms * BYTES_PER_MS : s.size), 0), free = freeSpace() == null ? null : Math.max(0, freeSpace() - sent);
    const fresh = p.groups.reduce((n, g) => n + (g.to == null ? 1 : 0) + Math.max(0, Math.ceil((g.songs.length - g.room) / MAX_SONGS)), 0);
    let problem = '';
    if (titles.length + fresh > MAX_SOUNDTRACKS) problem = `This folder would make ${titles.length + fresh} soundtracks, but the Xbox holds at most ${MAX_SOUNDTRACKS}. Choose a smaller folder.`;
    else if (free != null && bytes > free) problem = 'There is not enough free space on the Xbox for this folder. Choose a smaller one.';
    return { ...p, songs: songs.length, bytes, free, fresh, problem };
  }

  async function run() {
    if (!active() || paused) return idle();
    if (running || live()) { again = true; return; } // looked at again when the transfers end
    running = true; again = false; const forHost = host(), e = entry();
    try {
      if (status.state !== 'sending') say('checking', 'Looking for new music');
      const p = await survey(e);
      if (host() !== forHost || entry() !== e || !e.on) return;
      for (const f of p.found) { e.songs[f.rel] = 1; e.albums[f.key] = f.to; }
      if (p.found.length) save();
      if (p.problem) { paused = p.problem; return idle(); }
      if (!p.songs) return idle();
      for (const g of p.groups) for (const s of g.songs) if (await unfinished(s)) { say('checking', 'Waiting for files to finish copying'); return schedule(2500); }
      say('sending', `Sending ${p.songs} new ${p.songs === 1 ? 'song' : 'songs'}`);
      for (const g of p.groups) {
        const part = g.songs.slice(0, Math.min(BATCH, g.room));
        await music.toXbox({ name: g.name, to: g.to, songs: part }, {
          sync: true,
          done: (made, skipped) => {
            if (made.songs.length) e.albums[g.key] = made.id;
            for (const s of made.songs) { e.songs[s.rel] = 1; sent += s.ms * BYTES_PER_MS; }
            for (const { song, why } of skipped) { bad.set(song.path, sig(song)); log('error', `Not sent: ${why}`); }
            if (skipped.length) send('musicskip', skipped.map(x => x.why));
            save();
          }
        });
      }
    } catch (err) { if (active()) { paused = err.message; log('error', `Music sync: ${err.message}`); } idle(); }
    finally { running = false; if (again && !live()) schedule(300); }
  }
  function schedule(ms = 3000) { if (!active()) return; clearTimeout(timer); timer = setTimeout(() => run().catch(() => {}), ms); }

  queue.on('finished', j => { if (j.sync && j.state === 'done') { paused = ''; if (!live()) schedule(300); } });
  queue.on('change', () => {
    for (const j of queue.jobs) if (j.sync && !j.noted && ['failed', 'cancelled'].includes(j.state)) {
      j.noted = true; paused = j.state === 'failed' ? j.error : 'Stopped because a transfer was cancelled'; if (!live()) idle();
    } else if (j.sync && j.noted && j.state === 'queued') j.noted = false;
  });

  return {
    state, schedule,
    connected() { sent = 0; paused = ''; bad.clear(); idle(); music.watch(); schedule(500); },
    disconnected() { clearTimeout(timer); say('off', ''); },
    async preview() {
      if (!host()) throw new Error('Connect to an Xbox first');
      const { groups, songs, bytes, free, fresh, problem, found } = await survey(entry() || { albums: {}, songs: {} });
      return { groups: groups.map(g => ({ name: g.name, songs: g.songs.length, isNew: g.to == null })), songs, bytes, free, fresh, problem, already: found.length };
    },
    set(on) {
      if (!host()) throw new Error('Connect to an Xbox first');
      const e = entry() || (store()[host()] = { folder: dir(), albums: {}, songs: {} });
      e.on = !!on; save(); paused = ''; clearTimeout(timer); idle();
      if (on) { music.watch(); schedule(10); }
      return state();
    },
    now() { paused = ''; bad.clear(); if (status.state !== 'sending') schedule(10); },
    close() { clearTimeout(timer); }
  };
};
Object.assign(module.exports, { plan });
