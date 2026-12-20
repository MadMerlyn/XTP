'use strict';
// Keeps the portable XTP.exe up to date from the project's GitHub releases.
// The launcher keeps XTP.exe locked while XTP runs, so it makes the swap after XTP closes
// (see build/launcher.nsi) and then opens the new version.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');

const REPO = 'husky3g/XTP';
const LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
const FILES = `https://github.com/${REPO}/releases/download/`;

const parts = v => { const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/.exec(v || ''); return m && [+m[1], +m[2], +(m[3] || 0)]; };
function newer(a, b) {
  const x = parts(a), y = parts(b); if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

async function check(version, get = fetch) {
  let r;
  try { r = await get(LATEST, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'XTP' }, signal: AbortSignal.timeout(15000) }); }
  catch { throw new Error('Could not reach GitHub to check for updates'); }
  if (!r.ok) throw new Error(`GitHub replied ${r.status} to the update check`);
  const rel = await r.json();
  if (!newer(rel.tag_name, version)) return null;
  const a = (rel.assets || []).find(x => x.name === 'XTP.exe'), sha = /^sha256:([0-9a-f]{64})$/i.exec(a?.digest || '')?.[1].toLowerCase();
  if (!a || !sha || !a.browser_download_url.startsWith(FILES)) return null; // still being published, or not something XTP can verify
  return { version: rel.tag_name.replace(/^v/, ''), notes: String(rel.body || '').slice(0, 5000), url: a.browser_download_url, size: a.size, sha };
}

// Downloads beside the old file and only returns once the contents match the release.
async function fetchNew(release, exe, { onProgress, signal, get = fetch } = {}) {
  const file = `${exe}.new`, hash = crypto.createHash('sha256'); let got = 0;
  try {
    await fsp.writeFile(file, '').catch(() => { throw new Error(`XTP cannot write to its own folder, ${path.dirname(exe)}. Move XTP.exe somewhere else, or download the new version from GitHub.`); });
    const r = await get(release.url, { signal });
    if (!r.ok) throw new Error(`The download failed: GitHub replied ${r.status}`);
    const count = new Transform({ transform(c, _e, cb) { got += c.length; if (got > release.size) return cb(new Error('The download is larger than expected')); hash.update(c); onProgress?.(got / release.size); cb(null, c); } });
    await pipeline(Readable.fromWeb(r.body), count, fs.createWriteStream(file), { signal });
    if (got !== release.size) throw new Error('The download was cut short. Try again.');
    if (hash.digest('hex') !== release.sha) throw new Error('The download does not match the release, so it was not installed');
    return file;
  } catch (e) { await fsp.rm(file, { force: true }).catch(() => {}); throw e; }
}

// Leaves the new file beside the old one and asks the launcher to swap them once XTP has closed.
async function install(release, exe, marker, { ready = () => {}, ...opts } = {}) {
  const file = await fetchNew(release, exe, opts);
  try { ready(); await fsp.writeFile(marker, release.version); } catch (e) { await fsp.rm(file, { force: true }).catch(() => {}); throw e; }
}

// Removes a download that was never put in place.
async function clean(exe, failed) {
  const file = `${exe}.new`, st = await fsp.stat(file).catch(() => null);
  if (st && (failed || Date.now() - st.mtimeMs > 864e5)) await fsp.rm(file, { force: true }).catch(() => {});
}

module.exports = { check, install, clean, newer };
