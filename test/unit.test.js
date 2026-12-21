'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { FtpClient, parseList, join } = require('../src/ftp');
const { Queue } = require('../src/queue');
const { cleanName, mapPaths } = require('../src/fatx');
const { openXiso } = require('../src/xiso');
const { inspectGame, fromPath } = require('../src/sources');
const { tidy, scan, localHosts, classify } = require('../src/scan');
const store = require('../src/store');
const { findFolders } = require('../src/folders');
const { start, makeXbe, makeXiso } = require('./mock-xbox');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'xtp-test-'));
const client = async (srv, extra) => { const c = new FtpClient({ host: srv.host, port: srv.port, timeout: 4000, ...extra }); await c.connect(); return c; };
const finished = q => new Promise(r => q.once('finished', r));
const until = async f => { for (let i = 0; i < 400 && !f(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(f(), 'timed out'); };

test('listing parser copes with the formats Xbox servers send', () => {
  const now = new Date(2026, 11, 19);
  const r = parseList([
    'total 4', 'drwxr-xr-x   1 root  root    0 Jan 01 2005 Halo Mods', '-rwxrwxrwx 1 xbox 1234 Nov 30 2003 no group.xbe',
    '-rw-r--r-- 1 a b 4294967295 Dec 18 09:15  leading space', '01-31-05  10:22PM  <DIR>  Apps', '01-31-05  12:05AM  55 a b.txt',
    'drw-r--r--   1 XBOX      XBOX        0 Nov 15 08:00 ..', 'drwxr-xr-x 1 a b 0 Jan 01 2005 ../evil', 'nonsense'
  ].join('\r\n'), now);
  assert.deepEqual(r.map(x => [x.name, x.dir, x.size]), [['Halo Mods', true, 0], ['no group.xbe', false, 1234], [' leading space', false, 4294967295], ['Apps', true, 0], ['a b.txt', false, 55]]);
  assert.equal(parseList('drw-r--r--   1 XBOX      XBOX        0 Jan 01 00:00 TDATA')[0].time, null);
  assert.equal(new Date(r[3].time).getHours(), 22);
});

test('names are made safe for FATX without collisions', () => {
  assert.equal(cleanName('Pok\u00e9: a+b?.txt'), 'Poke_ a_b_.txt');
  const long = 'x'.repeat(60);
  assert.equal(cleanName(long + '.bik').length, 42);
  const m = mapPaths([long + '1.bik', long + '2.bik', 'a/b?.x', 'a/b*.x']);
  assert.equal(new Set([...m.values()].map(s => s.toLowerCase())).size, 4);
  for (const v of m.values()) assert.ok(v.split('/').every(p => p.length <= 42));
});

test('connect, browse, upload, download, rename, delete', async () => {
  const srv = await start(), c = await client(srv);
  assert.deepEqual((await c.list('/')).map(e => e.name), ['C', 'E', 'F', 'X', 'Y', 'Z']);
  const body = crypto.randomBytes(3_000_000), src = path.join(tmp(), 'a.bin');
  fs.writeFileSync(src, body);
  await c.upload(() => fs.createReadStream(src), '/E/Games/My Game/a b.bin', { size: body.length });
  assert.deepEqual(fs.readFileSync(path.join(srv.root, 'E/Games/My Game/a b.bin')), body);
  const back = src + '.back';
  await c.download('/E/Games/My Game/a b.bin', () => fs.createWriteStream(back));
  assert.deepEqual(fs.readFileSync(back), body);
  await c.rename('/E/Games', 'My Game', 'Renamed');
  await c.upload(() => fs.createReadStream(src), '/E/Games/Renamed/sub/empty', {});
  await c.remove('/E/Games', 'Renamed', true);
  assert.deepEqual(await c.list('/E/Games'), []);
  await assert.rejects(c.mkdir('/Q/Games'), /Drive Q is not available/);
  await assert.rejects(c.list('/E/x\r\nDELE y'), /line break/);
  c.close(); srv.close();
});

test('wrong password is reported', async () => {
  const srv = await start();
  await assert.rejects(client(srv, { pass: 'nope' }), /Login refused/);
  srv.close();
});

test('disc images: files stream straight from the image', async () => {
  const dir = tmp(), big = crypto.randomBytes(700_001);
  for (const base of [0, 0x18300000]) {
    const iso = path.join(dir, `game${base}.iso`);
    fs.writeFileSync(iso, makeXiso({ 'default.xbe': makeXbe('Test: Title'), media: { 'a.bik': big, deep: { 'z.txt': Buffer.from('hi') } }, 'empty.dat': Buffer.alloc(0) }, base));
    assert.equal((await openXiso(iso)).base, base);
    const g = await inspectGame(iso);
    assert.equal(g.title, 'Test: Title'); assert.equal(g.folder, 'Test_ Title'); assert.equal(g.titleId, '58545001'); assert.equal(g.count, 4);
    const srv = await start(), q = new Queue(() => conn), conn = await client(srv);
    q.add({ type: 'game', name: g.title, target: '/F/Games/' + g.folder, files: g.files, dirs: g.dirs });
    assert.equal((await finished(q)).state, 'done');
    const at = p => fs.readFileSync(path.join(srv.root, 'F/Games/Test_ Title', p));
    assert.deepEqual(at('media/a.bik'), big); assert.equal(at('media/deep/z.txt').toString(), 'hi'); assert.equal(at('empty.dat').length, 0);
    conn.close(); srv.close();
  }
  // The game partitions of Xbox 360 discs are somewhere else, and hold games
  // an original Xbox can't run.
  for (const base of [0xFD90000, 0x2080000]) {
    const x360 = path.join(dir, `x360-${base}.iso`); fs.writeFileSync(x360, makeXiso({ 'default.xbe': makeXbe('A') }, base));
    await assert.rejects(inspectGame(x360), /not an original Xbox disc image/);
  }
  const bad = path.join(dir, 'bad.iso'); fs.writeFileSync(bad, Buffer.alloc(200_000));
  await assert.rejects(inspectGame(bad), /not an original Xbox disc image/);
  const cut = path.join(dir, 'cut.iso'); fs.writeFileSync(cut, makeXiso({ 'default.xbe': makeXbe('A'), 'big.bin': big }).subarray(0, 300_000));
  await assert.rejects(inspectGame(cut), /incomplete|not an original/);
  fs.rmSync(dir, { recursive: true, force: true }); // the full-disc images take up hundreds of MB
});

// Builds an image by hand, for layouts makeXiso never makes. `entries` are
// [name, sector, size, isDir], chained left to right; `left` overrides the
// left pointer of an entry (by index).
function rawXiso(entries, sectors, left = {}) {
  const S = 2048, offs = []; let off = 0;
  for (const [n] of entries) { offs.push(off); off += (14 + n.length + 3) & ~3; }
  const tbl = Buffer.alloc(Math.ceil(off / S) * S, 0xFF), img = Buffer.alloc(sectors * S);
  entries.forEach(([n, sector, size, dir], i) => {
    const at = offs[i];
    tbl.writeUInt16LE(left[i] ?? 0, at); tbl.writeUInt16LE(offs[i + 1] ? offs[i + 1] / 4 : 0, at + 2);
    tbl.writeUInt32LE(sector, at + 4); tbl.writeUInt32LE(size, at + 8);
    tbl[at + 12] = dir ? 0x10 : 0x80; tbl[at + 13] = n.length; tbl.write(n, at + 14, 'latin1');
  });
  tbl.copy(img, 40 * S);
  img.write('MICROSOFT*XBOX*MEDIA', 0x10000, 'latin1');
  img.writeUInt32LE(40, 0x10014); img.writeUInt32LE(tbl.length, 0x10018);
  return img;
}

test('disc images: odd and hostile images', async () => {
  const dir = tmp(), open = (name, img) => { const f = path.join(dir, name); fs.writeFileSync(f, img); return openXiso(f); };
  // A file with no bytes may be listed as starting past the end of the image.
  const empty = await open('empty.iso', rawXiso([['none.txt', 9000, 0, false]], 50));
  assert.deepEqual(empty.files.map(f => f.rel), ['none.txt']);
  // 0xFFFF as a link on an entry that isn't the first means "nothing", and
  // must not drop the entry itself or the ones after it.
  const linked = await open('linked.iso', rawXiso([['a', 41, 1, false], ['b', 41, 1, false], ['c', 41, 1, false]], 50, { 1: 0xFFFF }));
  assert.deepEqual(linked.files.map(f => f.rel), ['a', 'b', 'c']);
  // Folder tables that all lie in the same place are not read 300 times.
  const folders = Array.from({ length: 300 }, (_, i) => ['d' + i, 100 + i, 1 << 20, true]);
  await assert.rejects(open('overlap.iso', rawXiso(folders, 1000)), /damaged directory/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('queue recovers from a dropped connection and a temporary refusal', async () => {
  const srv = await start(), dir = tmp(); let conn = null;
  fs.writeFileSync(path.join(dir, 'one.bin'), crypto.randomBytes(400_000)); fs.writeFileSync(path.join(dir, 'two.bin'), crypto.randomBytes(400_000));
  const q = new Queue(async () => (conn && !conn.closed ? conn : (conn = await client(srv))));
  srv.state.dropNextStor = true; srv.state.failNextStor = 1;
  q.add({ type: 'upload', name: 'set', target: '/E/set', ...(await fromPath(dir)) });
  const j = await finished(q);
  assert.equal(j.state, 'done', j.error);
  for (const f of ['one.bin', 'two.bin']) assert.deepEqual(fs.readFileSync(path.join(srv.root, 'E/set', f)), fs.readFileSync(path.join(dir, f)));
  conn.close(); srv.close();
});

test('cancel stops a transfer and retry finishes it', async () => {
  const srv = await start({ throttle: 4_000_000 }), dir = tmp(); let conn = null;
  const body = crypto.randomBytes(6_000_000); fs.writeFileSync(path.join(dir, 'big.bin'), body);
  const q = new Queue(async () => (conn && !conn.closed ? conn : (conn = await client(srv))));
  const id = q.add({ type: 'upload', name: 'big', target: '/E/c', ...(await fromPath(dir)) });
  await until(() => q.jobs[0].done > 0);
  const p = finished(q); q.cancel(id);
  assert.equal((await p).state, 'cancelled');
  const p2 = finished(q); q.retry(id);
  assert.equal((await p2).state, 'done');
  assert.deepEqual(fs.readFileSync(path.join(srv.root, 'E/c/big.bin')), body);
  conn.close(); srv.close();
});

test('scan finds the console and tells it from other FTP servers', async () => {
  const srv = await start(), seen = [];
  const r = await scan({ hosts: ['127.0.0.2', '127.0.0.1'], port: srv.port, onFound: f => seen.push(f.host) });
  assert.deepEqual(r.map(x => [x.host, x.kind]), [['127.0.0.1', 'xbox']]); assert.deepEqual(seen, ['127.0.0.1']);
  await until(() => srv.state.sessions === 0);
  assert.deepEqual(srv.state.log.filter(c => c !== 'QUIT'), [], 'scan must not log in');
  assert.equal(classify({ banner: 'ProFTPD' }, null), 'ftp'); assert.equal(classify({ banner: 'ready' }, '00:50:f2:01:02:03'), 'xbox');
  const h = localHosts({ a: [{ family: 'IPv4', address: '192.168.1.5', cidr: '192.168.1.5/24' }], b: [{ family: 'IPv4', address: '8.8.8.8', cidr: '8.8.8.8/24' }] });
  assert.equal(h.length, 253); assert.ok(h.includes('192.168.1.254') && !h.includes('192.168.1.5'));
  srv.close();
});

test('a multi-line greeting names the dashboard', async () => {
  const text = 'Client IP: 10.0.0.1\r\n220-\r\n220-Server Stats\r\n220 UnleashX FTP Server ready.';
  assert.equal(tidy('220-' + text), 'UnleashX FTP Server ready.');
  const srv = await start({ banner: null, rawBanner: '220-' + text }), c = await client(srv);
  assert.equal((await scan({ hosts: ['127.0.0.1'], port: srv.port }))[0].banner, 'UnleashX FTP Server ready.');
  assert.equal((await c.list('/')).length, 6); c.close(); srv.close();
});

test('games folders are found on every data drive', async () => {
  const srv = await start({ rawBanner: '220-Drive E\t Used: 1,031.61MB\tFree: 3,850.02MB\tTotal: 4,881.63MB\r\n220 ready' }), mk = p => fs.mkdirSync(path.join(srv.root, p), { recursive: true });
  ['E/Applications', 'E/UDATA/x', 'E/Pictures/cats', 'F/Racing/Demo', 'C/Games'].forEach(mk);
  fs.writeFileSync(path.join(srv.root, 'F/Racing/Demo/default.xbe'), 'x');
  const c = await client(srv), r = await findFolders(c);
  assert.deepEqual(r.map(f => [f.path, f.kind, f.exists]), [['/E/Applications', 'apps', true], ['/E/Games', 'games', false], ['/F/Racing', 'other', true], ['/F/Games', 'games', false]]);
  assert.equal(Math.round(r[0].free / 2 ** 20), 3850); assert.equal(r[2].free, null);
  c.close(); srv.close();
});

test('live homebrew store: list, fetch, unpack, install', { skip: process.env.OFFLINE && 'offline' }, async () => {
  const apps = await store.listApps();
  assert.ok(apps.length > 100);
  const app = apps.find(a => a.name === '2H4Ux'), [v] = await store.getVersions(app.id);
  const srv = await start(), conn = await client(srv), q = new Queue(() => conn), t = path.join(tmp(), 'w'), phases = new Set();
  q.on('change', s => s[0] && phases.add(s[0].phase));
  q.add({ type: 'store', name: app.name, target: join('/E/Apps', v.folder), prepare: store.prepareInstall(v, t) });
  const j = await finished(q);
  assert.equal(j.state, 'done', j.error);
  assert.ok(fs.existsSync(path.join(srv.root, 'E/Apps', v.folder, 'default.xbe')));
  assert.ok(phases.has('Downloading') && phases.has('Sending'));
  conn.close(); srv.close();
});

test('files dragged out of WinRAR and 7-Zip are kept', () => {
  const { claim } = require('../src/drops'), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xtp-drop-')), keep = path.join(tmp, 'keep');
  const put = (p, t) => { const f = path.join(tmp, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); return f; };
  put('Rar$DRa1.1.rartemp/Game/default.xbe', 'old'); const later = Date.now() + 5000;
  assert.deepEqual(claim(['Game'], { tmp, keep, since: later }), { paths: [], missing: ['Game'] }, 'an earlier drag is never used');
  put('Rar$DRa1.2.rartemp/Game/default.xbe', 'new'); put('Rar$DRa1.2.rartemp/readme.txt', 'r');
  fs.mkdirSync(path.join(tmp, 'Rar$DRa1.3.rartemp')); // newer, but without these files
  const w = claim(['Game', 'readme.txt'], { tmp, keep });
  assert.equal(fs.readFileSync(path.join(w.paths[0], 'default.xbe'), 'utf8'), 'new'); assert.equal(w.paths.length, 2);
  assert.ok(!fs.existsSync(path.join(tmp, 'Rar$DRa1.2.rartemp')), 'moved, so WinRAR cannot delete it');
  put('7zEC63B29A6/Game/a.bin', 'z'); put('7zEC63B29A6/b.txt', 'z');
  const z = claim([path.join(tmp, '7zEC63B29A6')], { tmp, keep });
  assert.deepEqual(z.paths.map(p => path.basename(p)).sort(), ['Game', 'b.txt']); assert.ok(z.paths.every(p => fs.existsSync(p)));
  const own = put('Mine/file.txt', 'x'); assert.deepEqual(claim([own], { tmp, keep }), { paths: [own], missing: [] }); assert.ok(fs.existsSync(own));
  assert.deepEqual(claim(['..\\Mine'], { tmp, keep }).missing, ['..\\Mine']);
});
