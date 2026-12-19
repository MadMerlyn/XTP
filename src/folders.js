'use strict';
// Finds folders on the console where games and apps live: well-known names, plus
// any top-level folder whose subfolders hold a default.xbe.
const GAMES = /^(xbox\s?)?games?(\s?\d+)?$/i;
const APPS = /^(apps?|applications?|homebrew|emulators?|emus?)$/i;
const SYSTEM = /^(udata|tdata|cache|backups?|saves|screenshots)$/i;
const DATA_DRIVE = /^[E-W]:?$/i; // C holds the system, X to Z are scratch space

// Some greetings list "Drive E  Used: 1.0MB  Free: 3,850.02MB  Total: ...".
function freeSpace(greeting) {
  const out = {};
  for (const m of greeting.matchAll(/Drive\s+([A-Z]):?\s.*?Free:\s*([\d.,]+)\s*([KMGT])B/gi))
    out[m[1].toUpperCase()] = Math.round(parseFloat(m[2].replace(/,/g, '')) * 1024 ** ('KMGT'.indexOf(m[3].toUpperCase()) + 1));
  return out;
}

async function findFolders(client) {
  const space = freeSpace(client.banner || ''), out = [];
  for (const d of (await client.list('/', true)).filter(x => x.dir && DATA_DRIVE.test(x.name))) {
    const letter = d.name[0].toUpperCase(), base = `/${d.name}`, free = space[letter] ?? null;
    let tops;
    try { tops = (await client.list(base, true)).filter(x => x.dir && !SYSTEM.test(x.name)); }
    catch (e) { if (client.closed) throw e; continue; } // a drive that is listed but not fitted
    for (const t of tops) {
      let kind = GAMES.test(t.name) ? 'games' : APPS.test(t.name) ? 'apps' : null;
      if (!kind) {
        const path = `${base}/${t.name}`, subs = (await client.list(path, true).catch(() => [])).filter(x => x.dir).slice(0, 3);
        for (const s of subs) if ((await client.list(`${path}/${s.name}`, true).catch(() => [])).some(f => /^default\.xbe$/i.test(f.name))) { kind = 'other'; break; }
      }
      if (kind) out.push({ path: `${base}/${t.name}`, kind, free, exists: true });
    }
    if (!out.some(f => f.kind === 'games' && f.path.startsWith(base + '/'))) out.push({ path: `${base}/Games`, kind: 'games', free, exists: false });
  }
  return out;
}

module.exports = { findFolders, freeSpace };
