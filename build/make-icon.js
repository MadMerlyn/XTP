'use strict';
// Draws XTP's own icon (two opposed transfer arrows on a cut-corner tile).
// Run: npx electron build/make-icon.js
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const draw = `(() => {
  const c = document.createElement('canvas'); c.width = c.height = 256; const g = c.getContext('2d');
  const poly = (pts, fill) => { g.beginPath(); pts.forEach(([x, y], i) => i ? g.lineTo(x, y) : g.moveTo(x, y)); g.closePath(); g.fillStyle = fill; g.fill(); };
  poly([[0,0],[196,0],[256,60],[256,256],[60,256],[0,196]], '#93d82c');
  poly([[14,14],[190,14],[242,66],[242,242],[66,242],[14,190]], '#0f170c');
  poly([[84,48],[134,104],[104,104],[104,208],[64,208],[64,104],[34,104]], '#93d82c');
  poly([[172,208],[122,152],[152,152],[152,48],[192,48],[192,152],[222,152]], '#e0e9db');
  return c.toDataURL('image/png');
})()`;

app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: false });
  await w.loadURL('data:text/html,<p>');
  const png = Buffer.from((await w.webContents.executeJavaScript(draw)).split(',')[1], 'base64');
  fs.writeFileSync(path.join(__dirname, '..', 'ui', 'icon.png'), png);
  const h = Buffer.alloc(22); // one 256px PNG entry in an ICO wrapper
  h.writeUInt16LE(1, 2); h.writeUInt16LE(1, 4); h.writeUInt16LE(1, 10); h.writeUInt16LE(32, 12); h.writeUInt32LE(png.length, 14); h.writeUInt32LE(22, 18);
  fs.writeFileSync(path.join(__dirname, 'icon.ico'), Buffer.concat([h, png]));
  app.quit();
});
