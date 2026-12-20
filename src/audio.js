'use strict';
// Song details and conversion to the WMA format the Xbox plays. Uses the codecs
// that come with Windows, so XTP does not have to ship any.
const { spawn } = require('child_process');
const fsp = require('fs/promises');
const path = require('path');

const AUDIO = /\.(mp3|wma|m4a|aac|flac|wav)$/i;
const SHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

class Audio {
  constructor() { this.proc = null; this.waiting = new Map(); this.seq = 1; }

  _start() {
    if (this.proc) return this.proc;
    const script = Buffer.from(require('./audio.ps1.js'), 'utf16le').toString('base64');
    const p = spawn(SHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', script], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let buf = '';
    const end = () => {
      if (this.proc === p) this.proc = null;
      for (const [id, w] of this.waiting) if (w.proc === p) { this.waiting.delete(id); w.reject(new Error('The Windows audio converter stopped')); }
    };
    p.on('error', end); p.on('exit', end); p.stdin.on('error', () => {});
    p.stdout.setEncoding('latin1');
    p.stdout.on('data', d => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        let a; try { a = JSON.parse(Buffer.from(line, 'base64').toString('utf8')); } catch { continue; }
        const w = this.waiting.get(a.id); this.waiting.delete(a.id);
        if (a.error) w?.reject(new Error(a.error)); else w?.resolve(a);
      }
    });
    return (this.proc = p);
  }
  _ask(q) {
    return new Promise((resolve, reject) => {
      const proc = this._start(), id = this.seq++;
      this.waiting.set(id, { resolve, reject, proc });
      proc.stdin.write(Buffer.from(JSON.stringify({ ...q, id })).toString('base64') + '\n');
    });
  }

  info(file) { return this._ask({ op: 'info', path: path.resolve(file) }); }
  async convert(file, out, signal) {
    const stop = () => this.close(); // the only way to interrupt Windows' converter
    if (signal?.aborted) throw new Error('Cancelled');
    signal?.addEventListener('abort', stop, { once: true });
    try { await this._ask({ op: 'convert', path: path.resolve(file), out: path.resolve(out) }); }
    finally { signal?.removeEventListener('abort', stop); }
  }
  close() { this.proc?.kill(); }
}

// Reads the header of a WMA file. Returns null when it is not one.
const GUID = { header: '3026b2758e66cf11a6d900aa0062ce6c', file: 'a1dcab8c47a9cf118ee400c00c205365', stream: '9107dcb7b7a9cf118ee600c00c205365', audio: '409e69f84d5bcf11a8fd00805f5c442b' };
const DRM = ['fbb3112223bdd211b4b700a0c955fc6e', '14e68a292226174cb935dae07ee9289c'];
function parseWma(b) {
  if (b.length < 30 || b.toString('hex', 0, 16) !== GUID.header) return null;
  const out = { ms: 0, tag: 0, channels: 0, rate: 0, bitrate: 0, locked: false };
  const end = Math.min(b.length, Number(b.readBigUInt64LE(16)));
  for (let at = 30; at + 24 <= end;) {
    const id = b.toString('hex', at, at + 16), size = Number(b.readBigUInt64LE(at + 16)), d = at + 24;
    if (size < 24 || at + size > b.length) break;
    if (id === GUID.file && size >= 104) out.ms = Math.max(0, Number(b.readBigUInt64LE(d + 40) / 10000n) - Number(b.readBigUInt64LE(d + 56)));
    if (id === GUID.stream && size >= 94 && b.toString('hex', d, d + 16) === GUID.audio) {
      out.tag = b.readUInt16LE(d + 54); out.channels = b.readUInt16LE(d + 56); out.rate = b.readUInt32LE(d + 58); out.bitrate = b.readUInt32LE(d + 62) * 8;
    }
    if (DRM.includes(id)) out.locked = true;
    at += size;
  }
  return out;
}
async function readWma(file) {
  const h = await fsp.open(file);
  try { const b = Buffer.alloc(256 * 1024), { bytesRead } = await h.read(b, 0, b.length, 0); return parseWma(b.subarray(0, bytesRead)); }
  finally { await h.close(); }
}
// Only files shaped like the dashboard's own recordings are sent unconverted.
const plays = w => !!w && !w.locked && w.tag === 0x161 && w.channels === 2 && w.rate === 44100 && w.bitrate <= 192500 && w.ms > 0;

module.exports = { Audio, AUDIO, parseWma, readWma, plays };
