'use strict';
// A stand-in for an Xbox dashboard's FTP server, for tests and for trying XTP
// without a console. Run directly: node test/mock-xbox.js [port]
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DRIVES = ['C', 'E', 'F', 'X', 'Y', 'Z'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function start({ root = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-xbox-')), port = 0, host = '127.0.0.1', maxSessions = 9, rawBanner, noDates = false, banner = 'Mock Xbox Dashboard FTP ready', throttle = 0 } = {}) {
  for (const d of DRIVES) fs.mkdirSync(path.join(root, d), { recursive: true });
  const state = { root, log: [], sessions: 0, dropNextStor: false, failNextStor: 0 };
  const server = net.createServer(sock => {
    const say = t => { if (!sock.destroyed) sock.write(t + '\r\n', 'latin1'); };
    if (state.sessions >= maxSessions) { state.refused = (state.refused || 0) + 1; say('421 Too many users'); return sock.end(); }
    state.sessions++;
    let cwd = '/', user = '', authed = false, pasv = null, from = null, buf = '';
    sock.setEncoding('latin1');
    sock.on('error', () => {});
    sock.on('close', () => { state.sessions--; pasv?.server.close(); });
    say(rawBanner || `220 ${banner}`);

    const virt = a => path.posix.normalize(a.startsWith('/') ? a : path.posix.join(cwd, a));
    const real = v => path.join(root, ...v.split('/').filter(Boolean));
    const stat = v => { try { return fs.statSync(real(v)); } catch { return null; } };
    const legal = v => v.split('/').every(p => p.length <= 42 && !/[<>=?:;"*+,\\|]/.test(p));
    const data = fn => {
      const p = pasv; pasv = null;
      if (!p) return say('425 Use PASV first');
      say('150 Opening data connection');
      const go = s => { p.server.close(); fn(s); };
      if (p.sock) go(p.sock); else p.wait = go;
    };

    const run = (cmd, arg) => {
      state.log.push(`${cmd} ${arg}`.trim());
      if (cmd === 'USER') { user = arg; return say('331 Password required'); }
      if (cmd === 'PASS') { authed = user === 'xbox' && arg === 'xbox'; return say(authed ? '230 Logged in' : '530 Login incorrect'); }
      if (cmd === 'QUIT') { say('221 Bye'); return sock.end(); }
      if (!authed) return say('530 Please log in');
      switch (cmd) {
        case 'TYPE': case 'NOOP': return say('200 OK');
        case 'CWD': { const v = virt(arg), s = stat(v); if (!s?.isDirectory()) return say('550 No such directory'); cwd = v; return say('250 OK'); }
        case 'PASV': {
          pasv?.server.close(); pasv?.sock?.destroy();
          const srv = net.createServer(s => { s.on('error', () => {}); pasvState.sock = s; pasvState.wait?.(s); });
          const pasvState = { server: srv, sock: null, wait: null }; pasv = pasvState;
          // Advertise a wrong address on purpose: some dashboards do.
          return srv.listen(0, host, () => { const n = srv.address().port; say(`227 Entering Passive Mode (0,0,0,0,${n >> 8},${n & 255})`); });
        }
        case 'LIST': return data(s => {
          const lines = fs.readdirSync(real(cwd), { withFileTypes: true }).map(e => {
            const st = fs.statSync(path.join(real(cwd), e.name)), t = st.mtime;
            return `${e.isDirectory() ? 'd' : '-'}rwxrwxrwx   1 xbox     xbox  ${String(e.isDirectory() ? 0 : st.size).padStart(12)} ${noDates ? 'Jan 01 00:00' : `${MON[t.getMonth()]} ${String(t.getDate()).padStart(2, '0')} ${t.getFullYear()}`} ${e.name}`;
          });
          s.end(lines.map(l => l + '\r\n').join(''), 'latin1', () => say('226 Transfer complete'));
        });
        case 'STOR': {
          const v = virt(arg);
          if (!legal(v)) return say('553 Illegal FATX name');
          if (state.failNextStor-- > 0) return say('451 Temporary failure');
          return data(s => {
            const f = fs.createWriteStream(real(v)); let n = 0;
            if (state.dropNextStor) { state.dropNextStor = false; s.once('data', () => { s.destroy(); sock.destroy(); f.destroy(); }); return; }
            s.on('data', c => { n += c.length; if (throttle) { s.pause(); setTimeout(() => s.resume(), c.length / throttle * 1000); } f.write(c); });
            s.on('end', () => f.end(() => say('226 Transfer complete')));
          });
        }
        case 'RETR': { const v = virt(arg); if (!stat(v)?.isFile()) return say('550 No such file'); return data(s => { fs.createReadStream(real(v)).pipe(s); s.on('finish', () => say('226 Transfer complete')); }); }
        case 'SIZE': { const s = stat(virt(arg)); return say(s ? `213 ${s.size}` : '550 No such file'); }
        case 'MKD': { const v = virt(arg); if (!legal(v)) return say('553 Illegal FATX name'); try { fs.mkdirSync(real(v)); return say('257 Created'); } catch { return say('550 Cannot create'); } }
        case 'RMD': try { fs.rmdirSync(real(virt(arg))); return say('250 Removed'); } catch { return say('550 Cannot remove'); }
        case 'DELE': try { fs.unlinkSync(real(virt(arg))); return say('250 Deleted'); } catch { return say('550 Cannot delete'); }
        case 'RNFR': from = virt(arg); return say(stat(from) ? '350 Ready' : '550 No such file');
        case 'RNTO': try { fs.renameSync(real(from), real(virt(arg))); return say('250 Renamed'); } catch { return say('550 Cannot rename'); }
        default: return say('500 Unknown command');
      }
    };
    sock.on('data', d => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
        const sp = line.indexOf(' ');
        run((sp < 0 ? line : line.slice(0, sp)).toUpperCase(), sp < 0 ? '' : line.slice(sp + 1));
      }
    });
  });
  return new Promise(res => server.listen(port, host, () => res({ ...state, state, port: server.address().port, host, close: () => server.close() })));
}

// Builds a small valid disc image and XBE so tests need no real game.
function makeXbe(title, id = 0x58545001) {
  const b = Buffer.alloc(0x400);
  b.write('XBEH', 0); b.writeUInt32LE(0x10000, 0x104); b.writeUInt32LE(0x10000 + 0x178, 0x118);
  b.writeUInt32LE(id, 0x178 + 8); b.write(title, 0x178 + 0x0C, 80, 'utf16le');
  return b;
}
function makeXiso(tree, base = 0) {
  const S = 2048, chunks = []; let next = 33;
  const alloc = buf => { const at = next; next += Math.max(1, Math.ceil(buf.length / S)); chunks.push([at, buf]); return at; };
  const build = node => {
    const names = Object.keys(node).sort(), recs = []; let off = 0;
    for (const n of names) {
      const len = (14 + n.length + 3) & ~3;
      if (Math.floor(off / S) !== Math.floor((off + len - 1) / S)) off = Math.ceil(off / S) * S;
      recs.push({ n, off }); off += len;
    }
    const tbl = Buffer.alloc(Math.max(S, Math.ceil(off / S) * S), 0xFF);
    recs.forEach((r, i) => {
      const v = node[r.n], dir = !Buffer.isBuffer(v), sub = dir ? build(v) : null;
      tbl.writeUInt16LE(0, r.off); tbl.writeUInt16LE(recs[i + 1] ? recs[i + 1].off / 4 : 0, r.off + 2);
      tbl.writeUInt32LE(dir ? sub.sector : alloc(v), r.off + 4); tbl.writeUInt32LE(dir ? sub.size : v.length, r.off + 8);
      tbl[r.off + 12] = dir ? 0x10 : 0x80; tbl[r.off + 13] = r.n.length; tbl.write(r.n, r.off + 14, 'latin1');
    });
    return { sector: alloc(tbl), size: tbl.length };
  };
  const root = build(tree), img = Buffer.alloc(base + next * S);
  for (const [at, b] of chunks) b.copy(img, base + at * S);
  img.write('MICROSOFT*XBOX*MEDIA', base + 0x10000, 'latin1');
  img.writeUInt32LE(root.sector, base + 0x10014); img.writeUInt32LE(root.size, base + 0x10018);
  return img;
}

// Wraps texture data the way TitleImage.xbx and SaveImage.xbx do.
function makeXpr(format, w, h, data, pitch) {
  const b = Buffer.alloc(2048 + data.length);
  b.write('XPR0', 0); b.writeUInt32LE(b.length, 4); b.writeUInt32LE(2048, 8); b.writeUInt32LE(0x00040001, 12);
  const size = pitch ? 0 : (Math.log2(w) << 20 | Math.log2(h) << 24);
  b.writeUInt32LE((format << 8 | 0x10029 | size) >>> 0, 24);
  if (pitch) b.writeUInt32LE(((w - 1) | (h - 1) << 12 | (pitch / 64 - 1) << 24) >>> 0, 28);
  data.copy(b, 2048); return b;
}
// Writes an invented save with a two-tone picture.
function makeSave(root, title, titleName, save, name, colour) {
  const dir = path.join(root, title, save), text = t => Buffer.from('\ufeff' + t, 'utf16le');
  const pic = (a, b) => { const d = Buffer.alloc(64 * 64 / 2); for (let i = 0; i < d.length; i += 8) { d.writeUInt16LE(a, i); d.writeUInt16LE(b, i + 2); d.writeUInt32LE((i / 8 % 16) + (i / 128 | 0) > 15 ? 0x55555555 : 0, i + 4); } return makeXpr(0x0C, 64, 64, d); };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, title, 'TitleMeta.xbx'), text(`TitleName=${titleName}\r\n`)); fs.writeFileSync(path.join(root, title, 'TitleImage.xbx'), pic(colour, 0xFFFF));
  fs.writeFileSync(path.join(dir, 'SaveMeta.xbx'), text(`Name=${name}\r\n`)); fs.writeFileSync(path.join(dir, 'SaveImage.xbx'), pic(colour, 0x2104));
  fs.writeFileSync(path.join(dir, 'game.sav'), Buffer.alloc(40000, 1));
}

// A plain tone, so music tests need no real songs.
function makeWav(seconds = 1, hz = 440) {
  const n = 44100 * seconds, b = Buffer.alloc(44 + n * 4);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 4, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22);
  b.writeUInt32LE(44100, 24); b.writeUInt32LE(176400, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) { const v = Math.sin(i * hz * 2 * Math.PI / 44100) * 8000 | 0; b.writeInt16LE(v, 44 + i * 4); b.writeInt16LE(v, 46 + i * 4); }
  return b;
}
// Writes ST.DB by hand from the published layout, apart from the code under test.
function makeMusic(root, list) {
  const u = (b, at, v) => b.writeUInt32LE(v, at), header = Buffer.alloc(512), tracks = Buffer.alloc(512 * 100), groups = []; let song = 0;
  u(header, 0, 1); u(header, 4, list.length); u(header, 8, list.length);
  list.forEach(([name, songs], id) => {
    const at = id * 512; u(header, 12 + id * 4, id); u(tracks, at, 136049); u(tracks, at + 4, id); u(tracks, at + 8, songs.length); tracks.write(name, at + 352, 'utf16le');
    const dir = path.join(root, id.toString(16).padStart(4, '0')); fs.mkdirSync(dir, { recursive: true }); let g, total = 0;
    songs.forEach(([title, ms], i) => {
      if (i % 6 === 0) { g = Buffer.alloc(512); u(tracks, at + 12 + i / 6 * 4, groups.length); groups.push(g); u(g, 0, 200819); u(g, 4, id); u(g, 8, i / 6); u(g, 12, 1); }
      const n = id * 65536 + song++; u(g, 16 + i % 6 * 4, n); u(g, 40 + i % 6 * 4, ms); g.write(title, 64 + i % 6 * 64, 'utf16le'); total += ms;
      fs.writeFileSync(path.join(dir, n.toString(16).padStart(8, '0') + '.wma'), Buffer.alloc(5000 + i, i));
    });
    u(tracks, at + 348, total);
  });
  u(header, 412, song); fs.writeFileSync(path.join(root, 'ST.DB'), Buffer.concat([header, tracks, ...groups]));
}

module.exports = { start, makeXbe, makeXiso, makeXpr, makeSave, makeWav, makeMusic };
if (require.main === module) start({ port: +process.argv[2] || 21, host: '0.0.0.0' }).then(s => console.log(`Mock Xbox on port ${s.port} (user xbox, password xbox)\nFiles: ${s.root}`));
