'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const stdb = require('../src/stdb');
const { FtpClient } = require('../src/ftp');
const { Queue } = require('../src/queue');
const { Audio, readWma, plays } = require('../src/audio');
const createMusic = require('../src/music-service');
const { start, makeWav, makeMusic } = require('./mock-xbox');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'xtp-music-'));
const seven = [1, 2, 3, 4, 5, 6, 7].map(n => [`Song ${n}`, n * 1000]);

async function rig() {
  const srv = await start(), work = tmp(), root = path.join(srv.root, 'E/TDATA/fffe0000/music');
  const c = new FtpClient({ host: srv.host, port: srv.port }); await c.connect();
  const queue = new Queue(async () => c), audio = new Audio();
  const m = createMusic({ remote: async () => c, host: () => 'box', dir: () => path.join(work, 'pc'), backups: () => path.join(work, 'backups'), queue, send() {}, log() {}, audio, tmpRoot: path.join(work, 'tmp'), trash: p => fs.promises.rm(p), safeName: n => n.replace(/[<>:"\\/|?*]/g, '_'), toImage: () => null });
  const done = () => new Promise(r => queue.once('finished', r));
  return { srv, work, root, c, queue, m, done, db: () => stdb.parse(fs.readFileSync(path.join(root, 'ST.DB'))), close: () => { m.close(); c.close(); srv.close(); } };
}

test('a soundtrack list survives a round trip unchanged', () => {
  const dir = tmp(); makeMusic(dir, [['Mix', seven], ['Second', [['Solo', 4321]]]]);
  const raw = fs.readFileSync(path.join(dir, 'ST.DB')), db = stdb.parse(raw);
  assert.deepEqual(db.soundtracks.map(s => [s.id, s.name, s.songs.length]), [[0, 'Mix', 7], [1, 'Second', 1]]);
  assert.equal(stdb.songPath(db.soundtracks[1].songs[0].id), '0001/00010007.wma');
  assert.ok(stdb.build(db).equals(raw));
  const broken = Buffer.from(raw); broken.writeUInt32LE(9, 51712); // a group with the wrong marker
  assert.throws(() => stdb.parse(broken), /song group/); assert.throws(() => stdb.parse(Buffer.alloc(100)), /unknown format/);
});

test('songs can be added, renamed and removed within the limits', () => {
  const db = stdb.empty(), none = new Set();
  const id = stdb.newSoundtrackId(db, none), nums = stdb.newSongNumbers(db, 8, none);
  stdb.add(db, { id, name: 'A name that is much longer than the Xbox can show' }, nums.map(n => ({ id: n, name: `S${n}`, ms: 500 })));
  assert.equal(db.soundtracks[0].name.length, 31);
  assert.deepEqual(stdb.remove(db, id, [2]), [2]);
  stdb.rename(db, id, 3, 'New'); let back = stdb.parse(stdb.build(db));
  assert.deepEqual(back.soundtracks[0].songs.map(s => s.name), ['S0', 'S1', 'New', 'S4', 'S5', 'S6', 'S7']);
  assert.deepEqual(stdb.newSongNumbers(back, 2, new Set([8])), [9, 10]);
  assert.throws(() => stdb.add(db, { id, name: '' }, stdb.newSongNumbers(db, 494, none).map(n => ({ id: n, name: 'x', ms: 1 }))), /500 songs/);
  stdb.remove(db, id); assert.equal(stdb.parse(stdb.build(db)).soundtracks.length, 0);
});

test('music is converted, sent, listed, copied back and deleted', async () => {
  const r = await rig(), drop = path.join(r.work, 'Road Trip'); fs.mkdirSync(drop);
  fs.writeFileSync(path.join(drop, '2 Béta.wav'), makeWav(2)); fs.writeFileSync(path.join(drop, '1 Alpha.wav'), makeWav(1)); fs.writeFileSync(path.join(drop, 'notes.txt'), 'x');
  const [g] = await r.m.inspect([drop]);
  assert.deepEqual([g.name, g.songs.map(s => s.name)], ['Road Trip', ['Alpha', 'Béta']]);
  let end = r.done(); await r.m.toXbox({ name: g.name, to: null, songs: g.songs }); let j = await end;
  assert.equal(j.state, 'done', j.error); // an Xbox with no music at all gets its first list
  let [t] = (await r.m.load('xbox')).titles;
  assert.deepEqual([t.name, t.songs.map(s => [s.name, s.missing])], ['Road Trip', [['Alpha', false], ['Béta', false]]]);
  const sent = path.join(r.root, '0000', '00000000.wma'), w = await readWma(sent);
  assert.ok(plays(w)); assert.ok(Math.abs(t.songs[0].ms - 1000) < 150);
  assert.deepEqual(fs.readdirSync(r.root).sort(), ['0000', 'ST.DB'], 'no working files are left');

  end = r.done(); assert.equal(await r.m.toPc([{ id: t.id, songs: t.songs.map(s => s.id) }]), 0); await end;
  const copy = path.join(r.work, 'pc', 'Road Trip', '01 - Alpha.wma');
  assert.ok(fs.readFileSync(copy).equals(fs.readFileSync(sent)));
  assert.equal(await r.m.toPc([{ id: t.id, songs: t.songs.map(s => s.id) }]), 2, 'nothing is copied twice');
  assert.deepEqual((await r.m.load('local')).titles.map(a => [a.name, a.songs.map(s => s.name)]), [['Road Trip', ['Alpha', 'Béta']]]);

  end = r.done(); await r.m.toXbox({ name: 'x', to: t.id, songs: [{ path: copy, name: 'Alpha again' }] }); await end;
  assert.ok(fs.readFileSync(path.join(r.root, '0000', '00000002.wma')).equals(fs.readFileSync(copy)), 'a ready-made WMA is sent as it is');
  await r.m.rename(t.id, null, 'Longer Trip'); await r.m.remove('xbox', [{ id: t.id, songs: [0] }]);
  assert.deepEqual([r.db().soundtracks[0].name, r.db().soundtracks[0].songs.map(s => s.name)], ['Longer Trip', ['Béta', 'Alpha again']]);
  assert.ok(!fs.existsSync(sent)); assert.equal(fs.readdirSync(path.join(r.work, 'backups')).length, 3);
  r.close();
});

test('a failed change keeps the old soundtrack list', async () => {
  const r = await rig(); makeMusic(r.root, [['Mix', seven]]); const raw = fs.readFileSync(path.join(r.root, 'ST.DB'));
  r.srv.state.failNextStor = 1; await assert.rejects(r.m.rename(0, null, 'Other'));
  assert.ok(fs.readFileSync(path.join(r.root, 'ST.DB')).equals(raw));
  fs.renameSync(path.join(r.root, 'ST.DB'), path.join(r.root, 'ST.OLD')); // cut off between the two renames
  assert.equal((await r.m.load('xbox')).titles[0].name, 'Mix');
  await r.m.rename(0, null, 'Other'); assert.equal(r.db().soundtracks[0].name, 'Other'); assert.ok(!fs.existsSync(path.join(r.root, 'ST.OLD')));
  fs.writeFileSync(path.join(r.root, 'ST.DB'), 'garbage'); await assert.rejects(r.m.rename(0, null, 'X'), /could not be read/);
  assert.equal(fs.readFileSync(path.join(r.root, 'ST.DB'), 'utf8'), 'garbage');
  const bad = path.join(r.work, 'bad.mp3'); fs.writeFileSync(bad, 'nope'); fs.rmSync(path.join(r.root, 'ST.DB'));
  const end = r.done(); await r.m.toXbox({ name: 'B', to: null, songs: [{ path: bad, name: 'bad' }] });
  assert.match((await end).error, /bad\.mp3/); assert.ok(!fs.existsSync(path.join(r.root, 'ST.DB')));
  r.close();
});

test('songs are sorted into albums by their tags', () => {
  const { group } = require('../src/albums'), root = path.resolve('/m');
  const s = (p, name, o = {}) => ({ path: path.join(root, ...p.split('/')), name, artist: '', album: '', albumArtist: '', disc: 0, track: 0, ...o });
  const hits = (who, n) => s(`${who}/hits/${n}.mp3`, `Song ${n}`, { artist: who, albumArtist: who, album: 'Greatest Hits', track: n });
  const r = group([hits('Queen', 2), hits('Queen', 1), hits('ABBA', 1), hits('ABBA', 2),
    s('Opera/CD2/01.mp3', 'Act two', { album: 'Opera', track: 1 }), s('Opera/CD1/02.mp3', 'Aria', { album: 'Opera', track: 2 }), s('Opera/CD1/01.mp3', 'Act one', { album: 'Opera', track: 1 }), s('Opera/CD1/bonus.mp3', 'Bonus'),
    s('dump/a/deep/x.mp3', 'Far', { album: 'Scattered', albumArtist: 'Z', track: 2 }), s('y.mp3', 'Near', { album: 'Scattered', albumArtist: 'Z', track: 1 }),
    s('one.mp3', 'Intro', { artist: 'A', album: 'Single A' }), s('two.mp3', 'Intro', { artist: 'B', album: 'Single B' }), s('Old Demos [FLAC]/z.wav', 'Demo')], root);
  const got = Object.fromEntries(r.map(a => [a.xbox, a.songs.map(x => x.xbox)]));
  assert.deepEqual(got, { 'ABBA - Greatest Hits': ['Song 1', 'Song 2'], 'Queen - Greatest Hits': ['Song 1', 'Song 2'], 'Loose songs': ['Intro - A', 'Intro - B'], 'Old Demos': ['Demo'], Opera: ['Act one', 'Aria', 'Bonus', 'Act two'], Scattered: ['Near', 'Far'] });
  const long = group([1, 2].map(n => s(`L/${n}.mp3`, `A very long title that ends in part ${n}`, { album: 'L', track: n })), root)[0].songs.map(x => x.xbox);
  assert.equal(new Set(long).size, 2); assert.ok(long.every(x => x.length <= 31));
});

test('the music folder keeps an Xbox up to date', async () => {
  const createSync = require('../src/music-sync'), r = await rig(), pc = path.join(r.work, 'pc'); let host = 'box', free = null, change = () => {}; const said = [];
  const put = (p, hz) => { const f = path.join(pc, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, makeWav(1, hz)); };
  const sync = createSync({ host: () => host, dir: () => pc, file: () => path.join(r.work, 'sync.json'), music: r.m, queue: r.queue, send: (c, v) => { if (c === 'musicsync') { said.push(v.state); change(); } }, log() {}, freeSpace: () => free });
  const settled = () => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('sync did not settle: ' + JSON.stringify(sync.state()))), 30000); change = () => { if (['ok', 'paused'].includes(sync.state().state)) { clearTimeout(t); change = () => {}; setImmediate(res); } }; });
  const list = () => Object.fromEntries(r.db().soundtracks.map(s => [s.name, s.songs.map(x => x.name)]));
  const again = async () => { const p = settled(); sync.schedule(1); await p; };

  put('Rock/Band/First/02 Two.wav', 300); put('Rock/Band/First/01 One.wav', 400); put('single.wav', 500); fs.writeFileSync(path.join(pc, 'Rock/Band/First/03 Broken.wav'), 'nope');
  const p = await sync.preview(); assert.equal(p.songs, 4); assert.equal(p.fresh, 2); assert.ok(!fs.existsSync(path.join(r.root, 'ST.DB')), 'a preview sends nothing');
  sync.set(true); await new Promise(res => { const t = setInterval(() => { if (said.includes('sending') && sync.state().state === 'ok') { clearInterval(t); res(); } }, 20); });
  assert.deepEqual(list(), { First: ['One', 'Two'], 'Loose songs': ['single'] }, 'a broken file does not hold up the rest');

  put('Rock/Band/First/04 Four.wav', 350); const jobs = r.queue.jobs.length; let wait = new Promise(res => r.queue.once('finished', res)); sync.schedule(1); await wait; await settled();
  assert.deepEqual(list().First, ['One', 'Two', 'Four']); assert.equal(r.queue.jobs.length, jobs + 1);
  const first = r.db().soundtracks.find(s => s.name === 'First');
  await r.m.rename(first.id, first.songs[0].id, 'Uno'); await r.m.remove('xbox', [{ id: first.id, songs: [first.songs[1].id] }]); await r.m.rename(first.id, null, 'Premier');
  await again(); assert.deepEqual(list().Premier, ['Uno', 'Four'], 'changes made on the Xbox are respected');
  fs.rmSync(path.join(pc, 'single.wav')); await again(); assert.deepEqual(list()['Loose songs'], ['single'], 'nothing is deleted from the Xbox');

  host = 'other'; assert.equal(sync.state().on, false, 'another Xbox is never filled without asking'); host = 'box';
  put('Big/a.wav', 200); free = 10; await again(); assert.equal(sync.state().state, 'paused'); assert.match(sync.state().text, /free space/); assert.ok(!('Big' in list()));
  sync.close(); r.close();
});

test('reads album, artist and disc tags', { skip: process.platform !== 'win32' }, async () => {
  const frame = (id, t) => { const b = Buffer.concat([Buffer.from([1]), Buffer.from('\ufeff' + t, 'utf16le')]), h = Buffer.alloc(10); h.write(id); h.writeUInt32BE(b.length, 4); return Buffer.concat([h, b]); };
  const f = Buffer.concat([frame('TIT2', 'Título'), frame('TPE1', 'Singer'), frame('TPE2', 'Various'), frame('TALB', 'Big Album'), frame('TRCK', '7/12'), frame('TPOS', '2/3')]);
  const silent = Buffer.alloc(417); silent.set([0xff, 0xfb, 0x90, 0x00]);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xtp-tags-')), 'a.mp3');
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, f.length >> 7 & 127, f.length & 127]), f, ...Array(80).fill(silent)]));
  const { Audio } = require('../src/audio'), a = new Audio(), i = await a.info(file); a.close();
  assert.deepEqual([i.title, i.artist, i.albumArtist, i.album, i.track, i.disc], ['Título', 'Singer', 'Various', 'Big Album', 7, '2/3']);
});

test('songs still being copied in are waited for', { skip: process.platform !== 'win32' }, async () => {
  const createSync = require('../src/music-sync'), r = await rig(), pc = path.join(r.work, 'pc'), f = path.join(pc, 'Album', 'a.wav'), texts = [];
  fs.mkdirSync(path.dirname(f), { recursive: true }); const wav = makeWav(2, 300), h = fs.openSync(f, 'w'); fs.writeSync(h, wav.subarray(0, 60000));
  const sync = createSync({ host: () => 'box', dir: () => pc, file: () => path.join(r.work, 'sync.json'), music: r.m, queue: r.queue, send: (c, v) => c === 'musicsync' && texts.push(v.text), log() {}, freeSpace: () => null });
  sync.set(true); await new Promise(res => setTimeout(res, 1000)); assert.equal(r.queue.jobs.length, 0); assert.ok(texts.includes('Waiting for files to finish copying'));
  fs.writeSync(h, wav.subarray(60000)); fs.closeSync(h); const j = await new Promise(res => r.queue.once('finished', res));
  assert.equal(j.state, 'done'); assert.ok(r.db().soundtracks[0].songs[0].ms >= 1900, 'the whole song was sent'); sync.close(); r.close();
});

test('better copies on the PC are noticed, kept and not sent twice', async () => {
  const r = await rig(), pc = path.join(r.work, 'pc'), f = path.join(pc, 'Band', 'Album', '01 Song.wav'), { plan } = require('../src/music-sync');
  fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, makeWav(6, 300)); fs.writeFileSync(path.join(pc, 'Band', 'Album', '02 Other.wav'), makeWav(6, 350)); const raw = fs.readFileSync(f);
  const [g] = await r.m.albums(pc); let d = r.done(); await r.m.toXbox({ name: g.xbox, to: null, songs: g.songs.map(s => ({ path: s.path, name: s.xbox })) }); await d;
  const t = r.db().soundtracks[0], picks = [{ id: t.id, songs: t.songs.map(s => s.id) }];
  const b = await r.m.better(picks); assert.deepEqual(b.map(x => [x.name, x.kind]), [['Song', 'WAV'], ['Other', 'WAV']]); assert.ok(b[0].pc > 1400 && b[0].xbox < 250);
  d = r.done(); await r.m.toPc(picks); await d; // copied anyway
  assert.ok(raw.equals(fs.readFileSync(f)), 'the original is untouched'); assert.ok(fs.existsSync(path.join(pc, 'Album', '01 - Song.wma')));
  const all = await r.m.albums(pc); assert.deepEqual(all.map(a => [a.xbox, a.songs.map(s => [s.xbox, !!s.copyOf])]), [['Album', [['Song', false], ['Song', true], ['Other', false], ['Other', true]]]]);
  assert.deepEqual(plan(pc, all, (await r.m.load('xbox')).titles, { albums: {}, songs: {} }).groups, [], 'copies are not sent back');
  fs.rmSync(path.join(pc, 'Band'), { recursive: true }); assert.deepEqual(await r.m.better(picks), []); // only the copies are left
  assert.ok((await r.m.albums(pc))[0].songs.every(s => !s.copyOf)); r.close();
});

test('a worse or different PC song is not mistaken for a better one', () => {
  const { original } = require('../src/albums'), x = { name: 'Intro', ms: 200000, size: 3200000 };
  const song = (name, ms, kbps) => ({ name, ms, size: ms * kbps / 8 });
  assert.ok(original([song('Intro', 200400, 320)], x)); assert.ok(original([song('Intro', 200000, 900)], x));
  assert.equal(original([song('Intro', 200000, 64)], x), null); assert.equal(original([song('Intro', 90000, 320)], x), null); assert.equal(original([song('Outro', 200000, 320)], x), null);
});
