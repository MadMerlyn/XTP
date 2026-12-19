'use strict';
// Reads the Xbox saved-game layout, on the console or in a folder on the PC:
//   UDATA/<title id>/TitleMeta.xbx, TitleImage.xbx
//   UDATA/<title id>/<save id>/SaveMeta.xbx, SaveImage.xbx, game files
const fsp = require('fs/promises');
const path = require('path');

const TITLE = /^[0-9a-f]{8}$/i, SAVE = /^[0-9a-f]{12}$/i;
const MAX_META = 256 * 1024, MAX_IMAGE = 2 * 1024 * 1024;

// ---- names ----
function parseMeta(buf) {
  let text;
  if (buf[0] === 0xFF && buf[1] === 0xFE) text = buf.toString('utf16le', 2);
  else if (buf.length > 3 && buf[1] === 0 && buf[3] === 0) text = buf.toString('utf16le');
  else text = buf.toString('utf8');
  const out = {};
  for (const line of text.split(/[\r\n\0]+/)) {
    const i = line.indexOf('=');
    if (i < 1) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    if (!(k in out)) out[k] = line.slice(i + 1).trim(); // the default language comes first
  }
  return { title: out.titlename || '', name: out.name || '', noCopy: out.nocopy === '1' };
}

// ---- images: an XPR0 file wraps one GPU texture ----
const rgb565 = c => [(c >> 11 & 31) * 255 / 31 | 0, (c >> 5 & 63) * 255 / 63 | 0, (c & 31) * 255 / 31 | 0];

function decodeDxt(src, w, h, kind, out) {
  const step = kind === 1 ? 8 : 16; let p = 0;
  for (let by = 0; by < h; by += 4) for (let bx = 0; bx < w; bx += 4, p += step) {
    const c = p + step - 8, c0 = src.readUInt16LE(c), c1 = src.readUInt16LE(c + 2), bits = src.readUInt32LE(c + 4);
    const a = rgb565(c0), b = rgb565(c1), mix = (x, y, n) => a.map((v, i) => (v * x + b[i] * y) / n | 0);
    const four = kind !== 1 || c0 > c1;
    const pal = [[...a, 255], [...b, 255], four ? [...mix(2, 1, 3), 255] : [...mix(1, 1, 2), 255], four ? [...mix(1, 2, 3), 255] : [0, 0, 0, 0]];
    let al = null;
    if (kind === 5) {
      const a0 = src[p], a1 = src[p + 1]; al = [a0, a1];
      for (let i = 1; i < (a0 > a1 ? 7 : 5); i++) al.push(a0 > a1 ? ((7 - i) * a0 + i * a1) / 7 | 0 : ((5 - i) * a0 + i * a1) / 5 | 0);
      if (a0 <= a1) al.push(0, 255);
    }
    for (let i = 0; i < 16; i++) {
      const x = bx + (i & 3), y = by + (i >> 2);
      if (x >= w || y >= h) continue;
      const px = pal[bits >>> (i * 2) & 3], o = (y * w + x) * 4;
      out[o] = px[0]; out[o + 1] = px[1]; out[o + 2] = px[2]; out[o + 3] = px[3];
      if (kind === 3) out[o + 3] = (src[p + (i >> 1)] >> ((i & 1) * 4) & 15) * 17;
      if (kind === 5) {
        const bit = i * 3, at = p + 2 + (bit >> 3);
        out[o + 3] = al[((src[at] | (bit >> 3 < 5 ? src[at + 1] << 8 : 0)) >> (bit & 7)) & 7];
      }
    }
  }
}

// Position of a pixel in the GPU's swizzled (Morton) order.
function swizzle(x, y, w, h) {
  let o = 0, shift = 0;
  for (let bit = 1; bit < w || bit < h; bit <<= 1) {
    if (bit < w) { if (x & bit) o |= 1 << shift; shift++; }
    if (bit < h) { if (y & bit) o |= 1 << shift; shift++; }
  }
  return o;
}

const PIXELS = {
  argb8: [4, v => [v >>> 16 & 255, v >>> 8 & 255, v & 255, v >>> 24]],
  xrgb8: [4, v => [v >>> 16 & 255, v >>> 8 & 255, v & 255, 255]],
  rgb565: [2, v => [...rgb565(v), 255]],
  argb1555: [2, v => [(v >> 10 & 31) * 255 / 31 | 0, (v >> 5 & 31) * 255 / 31 | 0, (v & 31) * 255 / 31 | 0, v & 0x8000 ? 255 : 0]],
  xrgb1555: [2, v => [(v >> 10 & 31) * 255 / 31 | 0, (v >> 5 & 31) * 255 / 31 | 0, (v & 31) * 255 / 31 | 0, 255]],
  argb4: [2, v => [(v >> 8 & 15) * 17, (v >> 4 & 15) * 17, (v & 15) * 17, (v >> 12) * 17]]
};
const FORMATS = {
  0x02: ['argb1555', true], 0x03: ['xrgb1555', true], 0x04: ['argb4', true], 0x05: ['rgb565', true], 0x06: ['argb8', true], 0x07: ['xrgb8', true],
  0x10: ['argb1555', false], 0x11: ['rgb565', false], 0x12: ['argb8', false], 0x1C: ['xrgb1555', false], 0x1D: ['argb4', false], 0x1E: ['xrgb8', false]
};
const DXT = { 0x0C: 1, 0x0E: 3, 0x0F: 5 };

// Returns { width, height, rgba }, or null for anything it cannot read.
function decodeXpr(buf) {
  if (buf.length < 32 || buf.toString('latin1', 0, 4) !== 'XPR0') return null;
  const start = buf.readUInt32LE(8) + buf.readUInt32LE(16), format = buf.readUInt32LE(24), size = buf.readUInt32LE(28);
  const code = format >>> 8 & 255, linear = FORMATS[code] && !FORMATS[code][1];
  let w = 1 << (format >>> 20 & 15), h = 1 << (format >>> 24 & 15), pitch = 0;
  if (linear) { w = (size & 0xFFF) + 1; h = (size >>> 12 & 0xFFF) + 1; pitch = ((size >>> 24) + 1) * 64; }
  if (w > 1024 || h > 1024) return null;
  const src = buf.subarray(start), rgba = Buffer.alloc(w * h * 4);
  if (DXT[code]) {
    const need = Math.ceil(w / 4) * Math.ceil(h / 4) * (code === 0x0C ? 8 : 16);
    if (src.length < need) return null;
    decodeDxt(src, w, h, DXT[code], rgba);
  } else if (FORMATS[code]) {
    const [bytes, unpack] = PIXELS[FORMATS[code][0]];
    if (src.length < (linear ? pitch * (h - 1) + w * bytes : w * h * bytes) || (linear && pitch < w * bytes)) return null;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const at = linear ? y * pitch + x * bytes : swizzle(x, y, w, h) * bytes;
      rgba.set(unpack(bytes === 4 ? src.readUInt32LE(at) : src.readUInt16LE(at)), (y * w + x) * 4);
    }
  } else return null;
  return { width: w, height: h, rgba };
}

// ---- where saves live: both sides offer list(dir) and read(dir, name) ----
const localSource = root => ({
  list: async rel => {
    const dir = path.join(root, rel), out = [];
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      const s = await fsp.stat(path.join(dir, e.name)).catch(() => null);
      if (s) out.push({ name: e.name, dir: s.isDirectory(), size: s.isDirectory() ? 0 : s.size, time: s.mtimeMs });
    }
    return out;
  },
  read: (rel, name) => fsp.readFile(path.join(root, rel, name))
});
const remoteSource = (getClient, root) => {
  const at = rel => (rel ? `${root}/${rel}` : root);
  return {
    list: async rel => (await getClient()).list(at(rel), true),
    read: async (rel, name) => (await getClient()).read(`${at(rel)}/${name}`, true)
  };
};

const pickFile = (items, name, max) => items.find(i => !i.dir && i.name.toLowerCase() === name && i.size > 0 && i.size <= max);
async function tryRead(src, rel, file) {
  if (!file) return null;
  // A missing or odd file should cost its picture, not the whole list.
  try { return await src.read(rel, file.name); } catch { return null; }
}

// Loads every title and save. The cache keeps names and pictures between
// refreshes, so a later check only fetches what is new or changed.
async function loadSaves(src, { cache = new Map(), toImage = x => x, onTitle, cancelled = () => false } = {}) {
  const image = buf => { try { const d = buf && decodeXpr(buf); return d ? toImage(d) : null; } catch { return null; } };
  const stamp = items => items.filter(i => !i.dir).map(i => `${i.name}:${i.size}:${i.time}`).sort().join('|');
  const ids = (await src.list('')).filter(e => e.dir && TITLE.test(e.name)), titles = [];
  for (const [n, t] of ids.entries()) {
    if (cancelled()) return null;
    const items = await src.list(t.name), sig = stamp(items);
    let info = cache.get(t.name);
    if (!info || info.sig !== sig) {
      const meta = await tryRead(src, t.name, pickFile(items, 'titlemeta.xbx', MAX_META));
      info = {
        sig, name: (meta && parseMeta(meta).title) || t.name,
        image: image(await tryRead(src, t.name, pickFile(items, 'titleimage.xbx', MAX_IMAGE))),
        fallback: image(await tryRead(src, t.name, pickFile(items, 'saveimage.xbx', MAX_IMAGE)))
      };
      cache.set(t.name, info);
    }
    const saves = [];
    for (const s of items.filter(e => e.dir && SAVE.test(e.name))) {
      if (cancelled()) return null;
      const key = `${t.name}/${s.name}`, inside = await src.list(key), ssig = `${s.time}#${stamp(inside)}`;
      let save = cache.get(key);
      if (!save || save.sig !== ssig) {
        const raw = await tryRead(src, key, pickFile(inside, 'savemeta.xbx', MAX_META)), meta = raw ? parseMeta(raw) : {};
        save = {
          sig: ssig, name: meta.name || s.name, noCopy: !!meta.noCopy, image: image(await tryRead(src, key, pickFile(inside, 'saveimage.xbx', MAX_IMAGE))),
          size: inside.reduce((a, f) => a + f.size, 0), time: Math.max(0, ...inside.filter(f => !f.dir).map(f => f.time || 0)) || s.time
        };
        cache.set(key, save);
      }
      saves.push({ id: s.name, name: save.name, noCopy: save.noCopy, size: save.size, time: save.time, image: save.image || info.fallback || info.image });
    }
    const title = { id: t.name, name: info.name, image: info.image || info.fallback, saves: saves.sort((a, b) => b.time - a.time) };
    titles.push(title); onTitle?.(title, n + 1, ids.length);
  }
  return titles.filter(t => t.saves.length).sort((a, b) => a.name.localeCompare(b.name));
}

// Finds saves in whatever was dropped: a save, a game folder, UDATA, or a
// folder that holds any of those. Saves with no known game are returned with
// titleId null so the app can ask.
async function findSaves(root) {
  const found = [];
  const visit = async (dir, depth) => {
    const name = path.basename(dir), items = await fsp.readdir(dir, { withFileTypes: true });
    if (SAVE.test(name) || (depth === 0 && items.some(i => i.name.toLowerCase() === 'savemeta.xbx'))) {
      const parent = path.basename(path.dirname(dir));
      if (SAVE.test(name)) found.push({ saveId: name.toUpperCase(), titleId: TITLE.test(parent) ? parent.toUpperCase() : null, path: dir });
      return;
    }
    if (depth < 5) for (const i of items) if (i.isDirectory()) await visit(path.join(dir, i.name), depth + 1);
  };
  await visit(root, 0);
  return found;
}

module.exports = { parseMeta, decodeXpr, swizzle, loadSaves, findSaves, localSource, remoteSource, TITLE, SAVE };
