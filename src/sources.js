'use strict';
// Turns local files, folders and disc images into lists of files to send.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { mapPaths, cleanName, MAX_FILE } = require('./fatx');
const { openXiso, rangeStream, readXbe } = require('./xiso');

async function walkLocal(root) {
  const files = [], dirs = [], stack = [''];
  while (stack.length) {
    const d = stack.pop();
    for (const e of await fsp.readdir(path.join(root, d), { withFileTypes: true })) {
      const rel = d ? `${d}/${e.name}` : e.name, full = path.join(root, rel);
      if (e.isDirectory()) { dirs.push(rel); stack.push(rel); }
      else if (e.isFile()) files.push({ rel, path: full, size: (await fsp.stat(full)).size });
    }
  }
  return { files, dirs };
}

function opener(f) {
  return f.offset == null
    ? () => fs.createReadStream(f.path, { highWaterMark: 256 * 1024 })
    : () => rangeStream(f.path, f.offset, f.size);
}

function toXbox(files, dirs) {
  const big = files.find(f => f.size > MAX_FILE);
  if (big) throw new Error(`${big.rel} is 4 GB or larger, which the Xbox drive cannot store`);
  const map = mapPaths([...dirs, ...files.map(f => f.rel)]);
  return {
    dirs: dirs.map(d => map.get(d)),
    files: files.map(f => ({ rel: map.get(f.rel), size: f.size, open: opener(f) })),
    renamed: files.filter(f => map.get(f.rel) !== f.rel).length
  };
}

async function fromPath(p) {
  const st = await fsp.stat(p);
  if (!st.isDirectory()) return toXbox([{ rel: path.basename(p), path: p, size: st.size }], []);
  const { files, dirs } = await walkLocal(p);
  return toXbox(files, dirs);
}

// Looks inside a dump the user picked: a disc image or an extracted folder.
async function inspectGame(p) {
  const isDir = (await fsp.stat(p)).isDirectory();
  const src = isDir ? await walkLocal(p) : await openXiso(p);
  if (!isDir) src.files.forEach(f => { f.path = p; });
  const xbe = src.files.find(f => f.rel.toLowerCase() === 'default.xbe');
  if (!xbe) throw new Error(isDir ? 'No default.xbe in this folder, so it is not an extracted game' : 'This image has no default.xbe');
  const info = await readXbe(xbe.path, xbe.offset || 0).catch(() => null);
  const title = info?.title || path.basename(p).replace(/(\.xiso)?\.iso$|\.xiso$/i, '');
  const ready = toXbox(src.files, src.dirs);
  return {
    path: p, kind: isDir ? 'folder' : 'image', title, titleId: info?.titleId || '', folder: cleanName(title),
    count: ready.files.length, size: src.files.reduce((n, f) => n + f.size, 0),
    renamed: ready.renamed, files: ready.files, dirs: ready.dirs
  };
}

module.exports = { walkLocal, fromPath, toXbox, inspectGame };
