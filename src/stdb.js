'use strict';
// The dashboard's soundtrack list, E:\TDATA\fffe0000\music\ST.DB. Little-endian, 512-byte records:
//   0x0000  header: 1, count, next soundtrack id, ids[100], next song number
//   0x0200  100 soundtracks: magic, id, song count, group slots[84], total ms, name
//   0xCA00  song groups: magic, soundtrack id, position, 1, song ids[6], ms[6], names[6]
// A song id holds its folder in the high half: 0x0002000a is 0002\0002000a.wma
const REC = 512, GROUPS = REC * 101, SOUNDTRACK = 0x00021371, GROUP = 0x00031073;
const MAX_SOUNDTRACKS = 100, MAX_SONGS = 500, NAME = 31;

const readName = (b, at, chars) => b.toString('utf16le', at, at + chars * 2).split('\0')[0].trim();
const fitName = (s, spare = 'Untitled') => String(s ?? '').replace(/[\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME).replace(/[\ud800-\udbff]$/, '').trim() || spare;
const hex = (n, w) => (n >>> 0).toString(16).padStart(w, '0');
const songPath = id => `${hex(id >>> 16, 4)}/${hex(id, 8)}.wma`;

function empty() { return { nextSoundtrack: 0, nextSong: 0, tail: Buffer.alloc(96), soundtracks: [] }; }

// Throws on anything unexpected, so a list XTP does not understand is never rewritten.
function parse(b) {
  const bad = why => { throw new Error(`The Xbox soundtrack list could not be read (${why})`); };
  if (b.length < GROUPS || b.readUInt32LE(0) !== 1) bad('unknown format');
  const count = b.readUInt32LE(4), slots = new Map(), db = { nextSoundtrack: b.readUInt32LE(8), nextSong: b.readUInt32LE(412), tail: Buffer.from(b.subarray(416, REC)), soundtracks: [] };
  if (count > MAX_SOUNDTRACKS) bad('too many soundtracks');
  for (let i = 0; i < MAX_SOUNDTRACKS; i++) { const at = REC * (i + 1); if (b.readUInt32LE(at) === SOUNDTRACK) slots.set(b.readUInt32LE(at + 4), at); }
  for (let i = 0; i < count; i++) {
    const id = b.readUInt32LE(12 + i * 4), at = slots.get(id);
    if (at == null || db.soundtracks.some(s => s.id === id)) bad('a soundtrack is missing');
    const n = b.readUInt32LE(at + 8), s = { id, name: readName(b, at + 352, 64) || 'Untitled', rawName: Buffer.from(b.subarray(at + 352, at + REC)), songs: [] };
    if (n > 504) bad('too many songs');
    for (let g = 0; g < 84 && s.songs.length < n; g++) {
      const p = GROUPS + b.readUInt32LE(at + 12 + g * 4) * REC;
      if (p + REC > b.length || b.readUInt32LE(p) !== GROUP || b.readUInt32LE(p + 4) !== id) bad('a song group is missing');
      for (let k = 0; k < 6 && s.songs.length < n; k++) {
        const ms = b.readUInt32LE(p + 40 + k * 4), name = readName(b, p + 64 + k * 64, 32);
        if (ms || name) s.songs.push({ id: b.readUInt32LE(p + 16 + k * 4), name: name || 'Untitled', ms });
      }
    }
    if (s.songs.length !== n) bad('song count does not match');
    db.soundtracks.push(s);
  }
  return db;
}

function build(db) {
  const groups = db.soundtracks.reduce((n, s) => n + Math.max(1, Math.ceil(s.songs.length / 6)), 0);
  const b = Buffer.alloc(GROUPS + groups * REC); let slot = 0;
  b.writeUInt32LE(1, 0); b.writeUInt32LE(db.soundtracks.length, 4); b.writeUInt32LE(db.nextSoundtrack, 8); b.writeUInt32LE(db.nextSong, 412); db.tail.copy(b, 416);
  db.soundtracks.forEach((s, i) => {
    const at = REC * (i + 1);
    b.writeUInt32LE(s.id, 12 + i * 4);
    b.writeUInt32LE(SOUNDTRACK, at); b.writeUInt32LE(s.id, at + 4); b.writeUInt32LE(s.songs.length, at + 8);
    b.writeUInt32LE(s.songs.reduce((n, x) => n + x.ms, 0) >>> 0, at + 348);
    if (s.rawName) s.rawName.copy(b, at + 352); else b.write(s.name, at + 352, NAME * 2, 'utf16le');
    for (let g = 0; g < Math.max(1, Math.ceil(s.songs.length / 6)); g++, slot++) {
      const p = GROUPS + slot * REC;
      b.writeUInt32LE(slot, at + 12 + g * 4);
      b.writeUInt32LE(GROUP, p); b.writeUInt32LE(s.id, p + 4); b.writeUInt32LE(g, p + 8); b.writeUInt32LE(1, p + 12);
      s.songs.slice(g * 6, g * 6 + 6).forEach((x, k) => {
        b.writeUInt32LE(x.id, p + 16 + k * 4); b.writeUInt32LE(x.ms, p + 40 + k * 4); b.write(x.name, p + 64 + k * 64, 64, 'utf16le');
      });
    }
  });
  return b;
}

const find = (db, id) => db.soundtracks.find(s => s.id === id);
function rename(db, id, song, name) {
  const s = find(db, id), x = song == null ? s : s?.songs.find(y => y.id === song);
  if (!x) throw new Error('That is no longer on the Xbox. Refresh the list.');
  x.name = fitName(name); if (x === s) s.rawName = null;
}
// Picks numbers nothing else uses, including files still waiting to be sent.
function newSoundtrackId(db, taken) {
  let n = db.nextSoundtrack & 0xFFFF;
  while (find(db, n) || taken.has(n)) n = (n + 1) & 0xFFFF;
  return n;
}
function newSongNumbers(db, count, taken) {
  const used = new Set(db.soundtracks.flatMap(s => s.songs.map(x => x.id & 0xFFFF))), out = [];
  let n = db.nextSong & 0xFFFF;
  for (let tries = 0; out.length < count; n = (n + 1) & 0xFFFF) {
    if (++tries > 0x10000) throw new Error('The Xbox has no song numbers left');
    if (!used.has(n) && !taken.has(n)) out.push(n);
  }
  return out;
}
// Adds songs, creating the soundtrack if it is new or was deleted meanwhile.
function add(db, { id, name }, songs) {
  let s = find(db, id);
  if (!s) {
    if (db.soundtracks.length >= MAX_SOUNDTRACKS) throw new Error(`The Xbox holds at most ${MAX_SOUNDTRACKS} soundtracks`);
    s = { id, name: fitName(name), rawName: null, songs: [] }; db.soundtracks.push(s);
  }
  const fresh = songs.filter(x => !s.songs.some(y => y.id === x.id));
  if (s.songs.length + fresh.length > MAX_SONGS) throw new Error(`${s.name} would have more than ${MAX_SONGS} songs, the most the Xbox allows`);
  s.songs.push(...fresh.map(x => ({ id: x.id, name: fitName(x.name), ms: Math.max(1, Math.round(x.ms)) })));
  db.nextSoundtrack = Math.max(db.nextSoundtrack, id + 1);
  for (const x of fresh) db.nextSong = Math.max(db.nextSong, (x.id & 0xFFFF) + 1);
}
// Returns the song ids taken out. A soundtrack left with no songs goes too.
function remove(db, id, songs) {
  const s = find(db, id); if (!s) return [];
  const gone = songs ? s.songs.filter(x => songs.includes(x.id)) : s.songs;
  s.songs = s.songs.filter(x => !gone.includes(x));
  if (!s.songs.length) db.soundtracks = db.soundtracks.filter(x => x !== s);
  return gone.map(x => x.id);
}

module.exports = { parse, build, empty, find, rename, add, remove, newSoundtrackId, newSongNumbers, songPath, fitName, MAX_SONGS, MAX_SOUNDTRACKS };
