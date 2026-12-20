'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { check, install, clean, newer } = require('../src/update');

const data = crypto.randomBytes(300000), sha = crypto.createHash('sha256').update(data).digest('hex'), base = 'https://github.com/husky3g/XTP/releases/download/';
const reply = (o = {}, body = data) => async url => /api\.github/.test(url)
  ? Response.json({ tag_name: 'v1.3.0', body: 'Notes', assets: [{ name: 'XTP.exe', size: data.length, digest: 'sha256:' + sha, browser_download_url: base + 'v1.3.0/XTP.exe', ...o }] }) : new Response(body);
const rig = () => { const exe = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xtp-update-')), 'My XTP.exe'); fs.writeFileSync(exe, 'old'); return { exe, files: () => fs.readdirSync(path.dirname(exe)).sort(), now: () => fs.readFileSync(exe) }; };

test('only newer, verifiable releases are offered', async () => {
  assert.ok(newer('v1.10.0', '1.9.9')); assert.ok(newer('v1.2', '1.1.9')); assert.ok(!newer('v1.2', '1.2.0')); assert.ok(!newer('v1.1.1', '1.2.0')); assert.ok(!newer('nightly', '1.0.0'));
  assert.equal((await check('1.2.0', reply())).version, '1.3.0'); assert.equal(await check('1.3.0', reply()), null);
  assert.equal(await check('1.2.0', reply({ digest: null })), null); assert.equal(await check('1.2.0', reply({ browser_download_url: 'https://example.com/XTP.exe' })), null);
  await assert.rejects(check('1.2.0', async () => { throw new Error('x'); }), /reach GitHub/); await assert.rejects(check('1.2.0', async () => new Response('', { status: 403 })), /403/);
});

test('an update is checked and left for the launcher', async () => {
  const r = rig(), seen = [], marker = path.join(os.tmpdir(), `xtp-marker-${process.pid}`);
  await install(await check('1.2.0', reply()), r.exe, marker, { get: reply(), onProgress: p => seen.push(p) });
  assert.equal(fs.readFileSync(marker, 'utf8'), '1.3.0'); fs.rmSync(marker); assert.equal(seen.at(-1), 1);
  assert.ok(fs.readFileSync(r.exe + '.new').equals(data)); assert.equal(r.now().toString(), 'old');
  await clean(r.exe, false); assert.equal(r.files().length, 2, 'another copy may still be updating'); await clean(r.exe, true); assert.deepEqual(r.files(), ['My XTP.exe']);
});

test('a failed update leaves the old version in place', async () => {
  const rel = await check('1.2.0', reply()), bad = Buffer.from(data), marker = path.join(os.tmpdir(), `xtp-marker2-${process.pid}`); bad[5] ^= 1;
  for (const [opts, want] of [[{ get: reply({}, bad) }, /does not match/], [{ get: reply({}, data.subarray(0, 100)) }, /cut short/], [{ get: reply({}, Buffer.concat([data, data])) }, /larger/],
    [{ get: async () => new Response('', { status: 404 }) }, /404/], [{ get: reply(), ready: () => { throw new Error('busy'); } }, /busy/]]) {
    const r = rig(); await assert.rejects(install(rel, r.exe, marker, opts), want);
    assert.ok(!fs.existsSync(marker)); assert.equal(r.now().toString(), 'old'); assert.deepEqual(r.files(), ['My XTP.exe']);
  }
});
