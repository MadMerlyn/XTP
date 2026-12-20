'use strict';
// Retakes the README pictures with invented content on a simulated console.
// Run: npx electron docs/make-screenshots.js
process.env.XTP_TEST = '1';
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { start, makeXbe, makeSave, makeWav, makeMusic } = require('../test/mock-xbox');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'xtp-pictures-'));
app.setPath('userData', path.join(work, 'profile'));
app.setVersion(require('../package.json').version);
app.commandLine.appendSwitch('force-device-scale-factor', '1');
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const srv = await start({ maxSessions: 1, throttle: 9e6, rawBanner: '220 UnleashX FTP Server ready.' }), E = path.join(srv.root, 'E'), pc = path.join(work, 'pc');
  // The real network is never scanned, so no private address can end up in a picture.
  const found = { host: '127.0.0.1', port: srv.port, kind: 'xbox', banner: 'UnleashX FTP Server ready.' }, scanner = require('../src/scan');
  scanner.scan = async o => { o?.onFound?.(found); return [found]; };
  const file = (p, size) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(size, 1)); };
  for (const d of ['Apps', 'Games', 'Homebrew', 'Dashboards', 'Emulators', 'Trainers', 'CACHE']) fs.mkdirSync(path.join(E, d), { recursive: true });
  fs.writeFileSync(path.join(E, 'default.xbe'), makeXbe('Dashboard')); file(path.join(E, 'config.xml'), 18200);
  for (const d of ['Backups', 'Covers', 'Homebrew', 'Skins', 'XTP Music', 'XTP Saves']) fs.mkdirSync(path.join(pc, d), { recursive: true });
  file(path.join(pc, 'Circuit Nomads', 'media', 'tracks.bin'), 60e6); fs.writeFileSync(path.join(pc, 'Circuit Nomads', 'default.xbe'), makeXbe('Circuit Nomads'));
  file(path.join(pc, 'skin-pack.zip'), 3.4e6); file(path.join(pc, 'readme.txt'), 2100);
  const U = path.join(E, 'UDATA'), S = path.join(pc, 'XTP Saves'), M = path.join(pc, 'XTP Music');
  [['58545001', 'Circuit Nomads', [['Career, 42 percent', 0xF9A0], ['Garage backup', 0x07FF], ['Ghost laps', 0xFD20]]], ['58545002', 'Deep Hollow', [['Chapter 3: The Lift', 0x7BEF], ['Autosave', 0x4A1F]]], ['58545003', 'Puck Society', [['Season two', 0x26DF]]]]
    .forEach(([id, t, l]) => l.forEach(([n, c], i) => makeSave(U, id, t, '0000000000A' + i, n, c)));
  makeSave(S, '58545004', 'Tin Harbour', 'ABCDEF012345', 'Dock level', 0x9E60); makeSave(S, '58545001', 'Circuit Nomads', '0000000000A0', 'Career, 42 percent', 0xF9A0);
  makeMusic(path.join(E, 'TDATA/fffe0000/music'), [['Night Drive', [['Low Beams', 201000], ['Exit 14', 187000], ['Toll Road', 243000], ['Wet Asphalt', 222000], ['Home by Four', 301000]]], ['Skate Session', [['Kickturn', 154000], ['Grip Tape', 178000]]]]);
  const wav = (p, s, hz) => { const f = path.join(M, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, makeWav(s, hz)); };
  wav('Copper Kites/Long Way Down/01 Harbour.wav', 14, 300); wav('Copper Kites/Long Way Down/02 Signal Fires.wav', 19, 350); wav('Copper Kites/Long Way Down/03 Last Ferry.wav', 11, 400); wav('Nell Varga/Paper Moons/01 Lantern.wav', 16, 420); wav('Nell Varga/Paper Moons/02 Tidewater.wav', 12, 220);
  fs.mkdirSync(path.join(work, 'profile'), { recursive: true }); fs.writeFileSync(path.join(work, 'profile', 'settings.json'), JSON.stringify({ savesDir: S, musicDir: M, localDir: pc }));

  const realFetch = globalThis.fetch; globalThis.fetch = (url, o) => String(url).startsWith('https://api.github.com/') ? Promise.resolve(Response.json({})) : realFetch(url, o); // no update notice in the pictures
  require('../src/main'); await app.whenReady();
  while (!BrowserWindow.getAllWindows()[0]) await sleep(50);
  const w = BrowserWindow.getAllWindows()[0], js = c => w.webContents.executeJavaScript(c, true);
  const until = async c => { for (let t = 0; t < 400; t++) { if (await js(`!!(${c})`)) return; await sleep(100); } throw new Error('Timed out: ' + c); };
  if (w.webContents.isLoading()) await new Promise(r => w.webContents.once('did-finish-load', r));
  w.setContentSize(1280, 760);
  // Shows example addresses and folders in place of this PC's own.
  const tidy = `(() => { const swap = s => s.replaceAll(${JSON.stringify(pc)}, 'D:\\\\Xbox').replaceAll('127.0.0.1', '192.168.1.50').replaceAll('${srv.port}', '21');
    const t = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); while (t.nextNode()) { const v = swap(t.currentNode.data); if (v !== t.currentNode.data) t.currentNode.data = v; }
    const old = []; document.querySelectorAll('input').forEach(i => { if (i.type !== 'password' && i.value !== swap(i.value)) { old.push([i, i.value]); i.value = swap(i.value); } }); window.untidy = () => old.forEach(([i, v]) => { i.value = v; }); document.activeElement?.blur(); document.getElementById('toasts')?.replaceChildren(); })()`;
  const shot = async n => { await js(tidy); await sleep(150); fs.writeFileSync(path.join(__dirname, n + '.png'), (await w.webContents.capturePage()).toPNG()); await js('untidy()'); };

  await until('settings && found.length'); await js(`$('host').value='127.0.0.1'; $('port').value='${srv.port}'; $('go').click()`); await until('drives.length === 6');
  await js(`local.open(${JSON.stringify(pc)})`); await js(`remote.open('/E')`); await sleep(600);
  await js(`local.sel = new Set([local.items.findIndex(f => f.name === 'skin-pack.zip')]); local.mark(); local.action.click()`); await until(`document.querySelectorAll('.job.done').length === 1`);
  await js(`local.sel = new Set([local.items.findIndex(f => f.name === 'Circuit Nomads')]); local.mark(); local.action.click()`); await sleep(4200); await shot('files');
  await until(`document.querySelectorAll('.job.done').length === 2`);
  await js(`$('tab-saves').click()`); await until(`xboxSaves.loaded && pcSaves.loaded`); await sleep(6500); await shot('saves');
  await js(`$('tab-music').click()`); await until(`xboxMusic.loaded && pcMusic.loaded`); await sleep(6500); await shot('music');
  app.exit(0);
})().catch(e => { console.error(e); app.exit(1); });
