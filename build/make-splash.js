'use strict';
// Draws build/splash.bmp, the loading screen of XTP.exe; launcher.nsi adds the bar. Run: npx electron build/make-splash.js
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');
const W = 380, H = 170;

// 24-bit BMP, the only kind the launcher reads: rows run bottom to top, padded to 4 bytes.
function bmp(bgra) {
  const row = Math.ceil(W * 3 / 4) * 4, b = Buffer.alloc(54 + row * H);
  b.write('BM'); b.writeUInt32LE(b.length, 2); b.writeUInt32LE(54, 10); b.writeUInt32LE(40, 14);
  b.writeInt32LE(W, 18); b.writeInt32LE(H, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(24, 28); b.writeUInt32LE(row * H, 34);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) bgra.copy(b, 54 + (H - 1 - y) * row + x * 3, (y * W + x) * 4, (y * W + x) * 4 + 3);
  return b;
}
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.whenReady().then(async () => {
  const icon = fs.readFileSync(path.join(__dirname, '../ui/icon.png')).toString('base64');
  const w = new BrowserWindow({ width: W, height: H, frame: false, show: false, useContentSize: true, webPreferences: { offscreen: true } });
  await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<style>
    body { margin: 0; height: 100vh; box-sizing: border-box; border: 1px solid #93d82c; background: #0a0d0a; color: #e0e9db; font-family: "Segoe UI", sans-serif; display: grid; place-content: start center; padding-top: 44px; overflow: hidden; }
    div { display: flex; align-items: center; justify-content: center; gap: 16px; font: 600 42px Bahnschrift, "Segoe UI"; } img { width: 56px; } 
  </style><div><img src="data:image/png;base64,${icon}">XTP</div>`));
  await new Promise(r => setTimeout(r, 400));
  const img = await w.webContents.capturePage(), size = img.getSize();
  if (size.width !== W || size.height !== H) throw new Error(`Unexpected size ${size.width}x${size.height}`);
  fs.writeFileSync(path.join(__dirname, 'splash.bmp'), bmp(img.toBitmap()));
  if (process.argv[2]) fs.writeFileSync(process.argv[2], img.toPNG());
  app.quit();
}).catch(e => { console.error(e); app.exit(1); });
