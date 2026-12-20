'use strict';
// Sorts songs into albums by their tags, wherever the files are. Songs without an
// album tag go by folder. Names are then fitted to the Xbox without clashes.
const path = require('path');
const { fitName } = require('./stdb');

const LOOSE = 'Loose songs';
const DISC = /^(cd|dis[ck])\s*[-_.]?\s*(\d{1,2})$/i;
const tidy = s => s.replace(/\s*\[[^\]]*\]/g, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim() || s;
const low = s => String(s || '').trim().toLowerCase();

// rootName: what to call songs that sit directly in the folder.
function group(songs, root, rootName = LOOSE) {
  const home = s => { const d = path.dirname(s.path); return d !== root && DISC.test(path.basename(d)) ? path.dirname(d) : d; };
  const byFolder = new Map();
  for (const s of songs) { const f = home(s); if (!byFolder.has(f)) byFolder.set(f, []); byFolder.get(f).push(s); }
  const keyOf = (s, f) => low(s.album) && (low(s.albumArtist) ? `tag|${low(s.album)}|${low(s.albumArtist)}` : `tag|${low(s.album)}|@${low(path.relative(root, f))}`);
  const size = new Map(); for (const s of songs) { const k = keyOf(s, home(s)); size.set(k, (size.get(k) || 0) + 1); }

  const out = new Map();
  for (const [f, list] of byFolder) {
    const tags = [...new Set(list.map(s => keyOf(s, f)).filter(Boolean))];
    const odd = list.filter(s => !keyOf(s, f) || size.get(keyOf(s, f)) === 1).length;
    for (const s of list) {
      let k = keyOf(s, f);
      if (!k && tags.length === 1) k = tags[0]; // a few untagged songs in an album's folder
      else if (k && size.get(k) === 1 && odd > 1) k = ''; // singles share a soundtrack instead of filling the list
      const id = k || `dir|${path.relative(root, f)}`;
      if (!out.has(id)) out.set(id, { id, name: '', artist: '', folder: f, songs: [], byTag: !!k });
      const a = out.get(id); a.songs.push(s);
      if (k && !a.name && s.album) { a.name = s.album.trim(); a.artist = (s.albumArtist || '').trim(); }
      if (!k) a.name = f === root ? rootName : tidy(path.basename(f));
    }
  }
  const disc = s => s.disc || +(DISC.exec(path.basename(path.dirname(s.path)))?.[2] || 0);
  for (const a of out.values()) {
    a.songs.sort((x, y) => disc(x) - disc(y) || (a.byTag ? 0 : path.dirname(x.path).localeCompare(path.dirname(y.path))) || (x.track || 999) - (y.track || 999) || x.path.localeCompare(y.path, undefined, { numeric: true }));
    const artists = new Set(a.songs.map(s => low(s.artist)).filter(Boolean)); if (!a.artist && artists.size === 1) a.artist = a.songs.find(s => s.artist).artist;
  }
  const list = [...out.values()].sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true }));
  nameAlbums(list); list.forEach(a => nameSongs(a.songs)); return list;
}

function unique(want, used) {
  let name = want; for (let n = 2; used.has(low(name)); n++) name = `${want.slice(0, 27).trim()} ${n}`;
  used.add(low(name)); return name;
}
// Two albums called "Greatest Hits" become "Queen - Greatest Hits" and "ABBA - Greatest Hits".
function nameAlbums(list) {
  const count = new Map(), used = new Set(); for (const a of list) { const k = low(fitName(a.name)); count.set(k, (count.get(k) || 0) + 1); }
  for (const a of list) a.xbox = unique(count.get(low(fitName(a.name))) > 1 && a.artist ? fitName(`${a.artist.slice(0, 14).trim()} - ${a.name}`) : fitName(a.name), used);
}
function nameSongs(songs) {
  const count = new Map(), used = new Set(); for (const s of songs) { const k = low(fitName(s.name)); count.set(k, (count.get(k) || 0) + 1); }
  for (const s of songs) s.xbox = unique(count.get(low(fitName(s.name))) > 1 && s.artist && fitName(s.name).length < 22 ? fitName(`${s.name} - ${s.artist}`) : fitName(s.name), used);
}

module.exports = { group, LOOSE };
