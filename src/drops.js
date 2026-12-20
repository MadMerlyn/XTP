'use strict';
// Files dragged straight out of an archive program live in its temporary folder.
//   WinRAR unpacks to %TEMP%\Rar$DRa..., but names only "Game", not where it is.
//   7-Zip names its folder, %TEMP%\7zE..., and deletes it as soon as the drop ends.
// So the folder is found and moved out of the way while the drop is being handled.
const fs = require('fs');
const path = require('path');

const ARCHIVER = /^(Rar\$D|7z[A-Z]?[0-9A-F]{6,}$)/i;
const real = p => { try { return fs.realpathSync.native(p); } catch { return p; } };

// since: when the drag reached the window. keep: a folder on the same drive as tmp.
function claim(paths, { tmp, keep, since = 0 }) {
  tmp = real(tmp); const moved = new Map(), gone = [];
  const take = top => {
    if (!moved.has(top)) {
      const from = path.join(tmp, top), to = path.join(keep, `drop-${Date.now()}-${moved.size}`);
      fs.mkdirSync(keep, { recursive: true });
      try { fs.renameSync(from, to); moved.set(top, to); }
      catch { // something inside is open: link or copy instead
        fs.cpSync(from, to, { recursive: true }); moved.set(top, to);
      }
    }
    return moved.get(top);
  };
  const loose = paths.filter(p => !path.isAbsolute(p)); let home = null;
  if (loose.length) {
    const made = fs.readdirSync(tmp, { withFileTypes: true }).filter(d => d.isDirectory() && /^Rar\$D/i.test(d.name))
      .map(d => { try { return { name: d.name, born: fs.statSync(path.join(tmp, d.name)).birthtimeMs }; } catch { return null; } })
      .filter(d => d && d.born >= since - 1000).sort((a, b) => b.born - a.born);
    home = made.find(d => loose.every(p => inside(path.join(tmp, d.name), p)))?.name || null;
  }
  const out = [];
  for (const p of paths) {
    if (!path.isAbsolute(p)) {
      const rel = home && inside(moved.get(home) || path.join(tmp, home), p);
      if (rel) out.push(path.join(take(home), rel)); else gone.push(p);
      continue;
    }
    const parts = path.relative(tmp, real(p)).split(path.sep);
    if (parts[0] === '..' || path.isAbsolute(parts[0]) || !ARCHIVER.test(parts[0])) { out.push(p); continue; }
    try {
      const to = take(parts[0]);
      if (parts.length > 1) out.push(path.join(to, ...parts.slice(1)));
      else for (const n of fs.readdirSync(to)) out.push(path.join(to, n)); // the folder is only a wrapper
    } catch { gone.push(p); }
  }
  return { paths: out, missing: gone };
}
// Items dragged from deeper in an archive may be named with or without their folders.
function inside(dir, p) {
  for (const rel of [path.normalize(p), path.basename(p)]) if (!rel.split(path.sep).includes('..') && fs.existsSync(path.join(dir, rel))) return rel;
  return null;
}

module.exports = { claim };
