'use strict';
// Reads XDVDFS, the file system on original Xbox discs, so files inside an
// image can be streamed to the console without unpacking it first.
const fsp = require('fs/promises');
const fs = require('fs');

const SECTOR = 2048, MAGIC = Buffer.from('MICROSOFT*XBOX*MEDIA');
// Game partition offsets: a plain XISO, then a full-disc image of an
// original Xbox game.
const BASES = [0, 0x18300000];
// Limits for a damaged or hostile image. Folder tables can overlap, so a
// size limit on each one is not a limit on all of them together.
const MAX_TABLE = 16 << 20, MAX_TABLES_TOTAL = 64 << 20, MAX_ENTRIES = 200000;

async function readAt(fh, pos, len) {
  const b = Buffer.alloc(len); let got = 0;
  while (got < len) {
    const { bytesRead } = await fh.read(b, got, len - got, pos + got);
    if (!bytesRead) break; got += bytesRead;
  }
  return b.subarray(0, got);
}

async function openXiso(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const total = (await fh.stat()).size;
    let base = -1, vd;
    for (const b of BASES) {
      if (b + 0x10000 + SECTOR > total) continue;
      vd = await readAt(fh, b + 0x10000, SECTOR);
      if (vd.subarray(0, 20).equals(MAGIC)) { base = b; break; }
    }
    if (base < 0) throw new Error('This is not an original Xbox disc image');
    const files = [], dirs = [], seenDirs = new Set(); let tables = 0;
    const stack = [{ path: '', sector: vd.readUInt32LE(20), size: vd.readUInt32LE(24) }];
    while (stack.length) {
      const d = stack.pop();
      if (!d.size || seenDirs.has(d.sector)) continue;
      seenDirs.add(d.sector);
      if (d.size > MAX_TABLE || (tables += d.size) > MAX_TABLES_TOTAL) throw new Error('Disc image has a damaged directory');
      const tbl = await readAt(fh, base + d.sector * SECTOR, d.size);
      if (tbl.length < d.size) throw new Error('Disc image is incomplete: a directory runs past the end');
      const todo = [0], seen = new Set();
      while (todo.length) {
        const off = todo.pop();
        if (seen.has(off) || off + 14 > tbl.length) continue;
        seen.add(off);
        const left = tbl.readUInt16LE(off), right = tbl.readUInt16LE(off + 2);
        // An empty folder is a table filled with 0xFF; no other entry has this.
        if (off === 0 && left === 0xFFFF && right === 0xFFFF) continue;
        const sector = tbl.readUInt32LE(off + 4), size = tbl.readUInt32LE(off + 8);
        const attr = tbl[off + 12], len = tbl[off + 13];
        const name = tbl.toString('latin1', off + 14, off + 14 + len);
        if (left && left !== 0xFFFF) todo.push(left * 4);
        if (right && right !== 0xFFFF) todo.push(right * 4);
        if (!len || name === '.' || name === '..' || /[\\/\0]/.test(name)) continue;
        const rel = d.path ? `${d.path}/${name}` : name;
        if (files.length + dirs.length >= MAX_ENTRIES) throw new Error('Disc image has too many files');
        if (attr & 0x10) { dirs.push(rel); stack.push({ path: rel, sector, size }); }
        else {
          const offset = base + sector * SECTOR;
          // (A file with no bytes may start anywhere, even past the end.)
          if (size && offset + size > total) throw new Error(`Disc image is incomplete: ${rel} runs past the end`);
          files.push({ rel, size, offset });
        }
      }
    }
    files.sort((a, b) => a.rel.localeCompare(b.rel));
    return { files, dirs, base };
  } finally { await fh.close(); }
}

function rangeStream(file, offset, size) {
  if (!size) return require('stream').Readable.from([]);
  return fs.createReadStream(file, { start: offset, end: offset + size - 1, highWaterMark: 256 * 1024 });
}

// Reads the title name and ID from an XBE's certificate.
async function readXbe(file, offset = 0) {
  const fh = await fsp.open(file, 'r');
  try {
    const h = await readAt(fh, offset, 0x178);
    if (h.length < 0x178 || h.toString('latin1', 0, 4) !== 'XBEH') return null;
    const cert = h.readUInt32LE(0x118) - h.readUInt32LE(0x104);
    if (cert < 0 || cert > 1 << 20) return null;
    const c = await readAt(fh, offset + cert, 0x5C);
    if (c.length < 0x5C) return null;
    const title = c.toString('utf16le', 0x0C, 0x5C).split('\0')[0].trim();
    return { title, titleId: c.readUInt32LE(8).toString(16).toUpperCase().padStart(8, '0') };
  } finally { await fh.close(); }
}

module.exports = { openXiso, rangeStream, readXbe, SECTOR, MAGIC };
