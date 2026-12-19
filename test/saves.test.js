'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { FtpClient } = require('../src/ftp');
const { parseMeta, decodeXpr, loadSaves, findSaves, localSource, remoteSource } = require('../src/saves');
const { start, makeXpr, makeSave } = require('./mock-xbox');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'xtp-saves-'));
const px = (d, x, y) => [...d.rgba.subarray((y * d.width + x) * 4, (y * d.width + x) * 4 + 4)];

test('names are read in the encodings the Xbox uses', () => {
  const t = '[Default]\r\nTitleName=Jeu: \u00e9t\u00e9\r\n[FR]\r\nTitleName=Autre\r\n';
  assert.equal(parseMeta(Buffer.from('\ufeff' + t, 'utf16le')).title, 'Jeu: \u00e9t\u00e9');
  assert.equal(parseMeta(Buffer.from(t, 'utf16le')).title, 'Jeu: \u00e9t\u00e9');
  assert.deepEqual(parseMeta(Buffer.from('Name=Level 3\r\nNoCopy=1')), { title: '', name: 'Level 3', noCopy: true });
});

test('textures decode to the right pixels', () => {
  const block = Buffer.alloc(8); block.writeUInt16LE(0xF800, 0); block.writeUInt16LE(0x001F, 2); block.writeUInt32LE(0b11100100, 4);
  const d1 = decodeXpr(makeXpr(0x0C, 4, 4, block)); // red, blue, then two blends across the first row
  assert.deepEqual([0, 1, 2, 3].map(x => px(d1, x, 0)), [[255, 0, 0, 255], [0, 0, 255, 255], [170, 0, 85, 255], [85, 0, 170, 255]]);
  const alpha3 = Buffer.alloc(8); alpha3[0] = 0x8F;
  const d3 = decodeXpr(makeXpr(0x0E, 4, 4, Buffer.concat([alpha3, block])));
  assert.deepEqual([px(d3, 0, 0)[3], px(d3, 1, 0)[3], px(d3, 2, 0)[3]], [255, 136, 0]);
  const alpha5 = Buffer.from([255, 0, 0b10001000, 0, 0, 0, 0, 0x20]);
  const d5 = decodeXpr(makeXpr(0x0F, 4, 4, Buffer.concat([alpha5, block])));
  assert.deepEqual([px(d5, 0, 0)[3], px(d5, 1, 0)[3], px(d5, 2, 0)[3], px(d5, 3, 3)[3]], [255, 0, 218, 0]);
  // Swizzled order for 4x2 is x0 y0 x1: pixel (2,0) is stored at index 4.
  const raw = Buffer.alloc(32); raw.writeUInt32LE(0x80112233, 4 * 4);
  assert.deepEqual(px(decodeXpr(makeXpr(0x06, 4, 2, raw)), 2, 0), [0x11, 0x22, 0x33, 0x80]);
  const lin = Buffer.alloc(128); lin.writeUInt32LE(0x00AABBCC, 64 + 8);
  assert.deepEqual(px(decodeXpr(makeXpr(0x1E, 3, 2, lin, 64)), 2, 1), [0xAA, 0xBB, 0xCC, 255]);
  assert.equal(decodeXpr(Buffer.from('not a texture, just some text here')), null);
  assert.equal(decodeXpr(makeXpr(0x0C, 128, 128, block)), null, 'a cut-off texture is refused');
});

test('saves are read over FTP and from a folder, and later checks are cheap', async () => {
  const srv = await start(), root = path.join(srv.root, 'E', 'UDATA');
  makeSave(root, '58545001', 'Alpha Game', '0123456789AB', 'Slot one', 0xF800);
  makeSave(root, '58545001', 'Alpha Game', '0123456789AC', 'Slot two', 0x07E0);
  makeSave(root, '58545002', 'Beta Game', 'ABCDEFABCDEF', 'Garage', 0x001F);
  fs.writeFileSync(path.join(root, '58545002', 'ABCDEFABCDEF', 'SaveMeta.xbx'), ''); // damaged
  fs.mkdirSync(path.join(root, 'not-a-title'));
  const c = new FtpClient({ host: srv.host, port: srv.port }); await c.connect();
  const logged = []; c.on('log', (_k, t) => logged.push(t));
  const src = remoteSource(async () => c, '/E/UDATA'), cache = new Map(), seen = [];
  const r = await loadSaves(src, { cache, onTitle: t => seen.push(t.name) });
  assert.deepEqual(r.map(t => [t.name, t.saves.map(s => s.name).sort()]), [['Alpha Game', ['Slot one', 'Slot two']], ['Beta Game', ['ABCDEFABCDEF']]]);
  assert.deepEqual(px(r[0].saves.find(s => s.name === 'Slot one').image, 0, 0), [255, 0, 0, 255]);
  assert.equal(seen.length, 2); assert.equal(logged.length, 0, 'background reads stay out of the log');
  srv.state.log.length = 0;
  fs.rmSync(path.join(root, '58545001', '0123456789AC'), { recursive: true });
  const again = await loadSaves(src, { cache });
  assert.equal(again[0].saves.length, 1); assert.ok(!srv.state.log.some(l => l.startsWith('RETR')), 'nothing is fetched twice');
  assert.deepEqual((await loadSaves(localSource(root))).map(t => t.id), ['58545001', '58545002']);
  c.close(); srv.close();
});

test('saves are found in whatever is dropped', async () => {
  const dir = tmp(), root = path.join(dir, 'stuff', 'UDATA');
  makeSave(root, '58545001', 'Alpha', '0123456789AB', 'One', 0xF800);
  for (const p of [dir, root, path.join(root, '58545001'), path.join(root, '58545001', '0123456789AB')])
    assert.deepEqual((await findSaves(p)).map(s => [s.titleId, s.saveId]), [['58545001', '0123456789AB']]);
  fs.cpSync(path.join(root, '58545001', '0123456789AB'), path.join(dir, 'loose', 'ABABABABABAB'), { recursive: true });
  assert.equal((await findSaves(path.join(dir, 'loose')))[0].titleId, null);
  fs.mkdirSync(path.join(dir, 'none')); assert.deepEqual(await findSaves(path.join(dir, 'none')), []);
});
