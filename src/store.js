'use strict';
// Client for the Xbox Homebrew Store service used by Team Resurgent's console app.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const yauzl = require('yauzl');
const { walkLocal, toXbox } = require('./sources');

const API = 'https://api.xboxhomebrew.store';
const PAGE = 100;

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`The store replied ${r.status}`);
  return r.json();
}

async function listApps(api = API) {
  const all = new Map();
  for (let offset = 0; offset < 10000; offset += PAGE) {
    const page = await getJson(`${api}/api/apps?offset=${offset}&count=${PAGE}`);
    if (!Array.isArray(page)) throw new Error('The store sent an unexpected reply');
    page.forEach(a => all.set(a.id, a));
    if (page.length < PAGE) break;
  }
  return [...all.values()].map(({ id, name, author, category, description }) => ({ id, name, author, category, description }));
}

async function getVersions(id, api = API) {
  const r = await getJson(`${api}/api/apps/${encodeURIComponent(id)}/versions`);
  return (r.versions || []).map(v => ({
    id: v.id, version: v.version || v.label, size: v.size || 0, date: v.release_date || '', changelog: v.changelog || '',
    titleId: v.title_id || '', folder: v.folder_name || r.name, files: v.download_files || []
  }));
}

async function download(url, dest, { signal, onBytes, onTotal }) {
  const r = await fetch(url, { signal });
  if (!r.ok) throw new Error(`Download failed: the store replied ${r.status}`);
  if (/text\/html/i.test(r.headers.get('content-type') || '')) throw new Error('Download failed: the link returned a web page, not a file');
  const total = +r.headers.get('content-length') || 0;
  onTotal?.(total);
  let got = 0;
  const count = new Transform({ transform(c, _e, cb) { got += c.length; onBytes?.(c.length); cb(null, c); } });
  await pipeline(Readable.fromWeb(r.body), count, fs.createWriteStream(dest), { signal });
  if (total && got !== total) throw new Error('Download was cut short');
}

function unzip(file, dest, { signal, maxBytes = 12 * 2 ** 30 } = {}) {
  const root = path.resolve(dest);
  return new Promise((resolve, reject) => yauzl.open(file, { lazyEntries: true, autoClose: true }, (err, zip) => {
    if (err) return reject(new Error(`Could not read the zip: ${err.message}`));
    let written = 0, failed = false;
    const fail = e => { if (!failed) { failed = true; zip.close(); reject(e); } };
    zip.on('error', fail);
    zip.on('end', () => { if (!failed) resolve(); });
    zip.on('entry', async entry => {
      try {
        if (signal?.aborted) throw new Error('Cancelled');
        // yauzl rejects absolute and ".." names; this check is a second guard.
        const out = path.resolve(root, entry.fileName);
        if (out !== root && !out.startsWith(root + path.sep)) throw new Error(`Unsafe path in zip: ${entry.fileName}`);
        if (entry.fileName.endsWith('/')) await fsp.mkdir(out, { recursive: true });
        else {
          if ((written += entry.uncompressedSize) > maxBytes) throw new Error('Zip expands to too much data');
          await fsp.mkdir(path.dirname(out), { recursive: true });
          const s = await new Promise((res, rej) => zip.openReadStream(entry, (e, x) => e ? rej(e) : res(x)));
          await pipeline(s, fs.createWriteStream(out), { signal });
        }
        zip.readEntry();
      } catch (e) { fail(e); }
    });
    zip.readEntry();
  }));
}

// Returns the queue's "prepare" step: fetch, unpack, then list files to send.
function prepareInstall(version, tmp, api = API) {
  return async ({ signal, phase, total, onBytes }) => {
    await fsp.rm(tmp, { recursive: true, force: true });
    const out = path.join(tmp, 'files');
    await fsp.mkdir(out, { recursive: true });
    for (let i = 0; i < version.files.length; i++) {
      const name = version.files[i], isUrl = /^https?:\/\//i.test(name);
      const url = isUrl ? name : `${api}/api/Download/${encodeURIComponent(version.id)}?fileIndex=${i}`;
      const base = (isUrl ? decodeURIComponent(new URL(name).pathname.split('/').pop()) || 'download' : name)
        .replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '_');
      const saved = path.join(tmp, `dl-${i}`);
      phase('Downloading');
      await download(url, saved, { signal, onBytes, onTotal: total });
      if (/\.zip$/i.test(base)) {
        phase('Unpacking');
        await unzip(saved, out, { signal });
        await fsp.rm(saved, { force: true });
      } else await fsp.rename(saved, path.join(out, base));
    }
    const { files, dirs } = await walkLocal(out);
    if (!files.length) throw new Error('The package was empty');
    return toXbox(files, dirs);
  };
}

module.exports = { API, listApps, getVersions, download, unzip, prepareInstall };
