'use strict';
// Small FTP client tuned for the servers found on original Xbox dashboards:
// plain FTP, PASV only, no reliance on MLSD/EPSV/REST, Latin-1 file names.
const net = require('net');
const { EventEmitter } = require('events');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

class FtpError extends Error {
  constructor(message, code = 0) { super(message); this.name = 'FtpError'; this.code = code; }
}

function parseUnixDate(text, now) {
  // UnleashX sends this placeholder for every entry: better no date than a wrong one.
  if (/^jan\s+0?1\s+00:00$/i.test(text)) return null;
  const m = /^(\w{3})\s+(\d{1,2})\s+(?:(\d{1,2}):(\d{2})|(\d{4}))$/.exec(text);
  if (!m || !(m[1].toLowerCase() in MONTHS)) return null;
  const mon = MONTHS[m[1].toLowerCase()];
  if (m[5]) return new Date(+m[5], mon, +m[2]).getTime();
  const d = new Date(now.getFullYear(), mon, +m[2], +m[3], +m[4]);
  if (d.getTime() > now.getTime() + 864e5) d.setFullYear(d.getFullYear() - 1);
  return d.getTime();
}

function parseList(text, now = new Date()) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || /^total\s+\d+/i.test(line)) continue;
    let e = null;
    // drwxr-xr-x 1 owner group 0 Jan 01 2005 Name   (owner or group may be missing)
    let m = /^([dl-])[rwxsStT-]{9}\S*\s+(?:\S+\s+){0,3}?(\d+)\s+(\w{3}\s+\d{1,2}\s+(?:\d{1,2}:\d{2}|\d{4}))\s(.+)$/.exec(line);
    if (m) e = { name: m[4], dir: m[1] === 'd', size: +m[2], time: parseUnixDate(m[3], now) };
    // 01-31-05  10:22PM  <DIR>  Name
    if (!e && (m = /^(\d{2})-(\d{2})-(\d{2,4})\s+(\d{1,2}):(\d{2})\s*([AP]M)?\s+(<DIR>|\d+)\s+(.+)$/i.exec(line))) {
      let year = +m[3]; if (year < 100) year += year < 70 ? 2000 : 1900;
      let hour = +m[4]; if (m[6]) hour = (hour % 12) + (/pm/i.test(m[6]) ? 12 : 0);
      const dir = /dir/i.test(m[7]);
      e = { name: m[8], dir, size: dir ? 0 : +m[7], time: new Date(year, m[1] - 1, +m[2], hour, +m[5]).getTime() };
    }
    if (!e || e.name === '.' || e.name === '..' || /[\\/]/.test(e.name.replace(/[\\/]$/, ''))) continue;
    e.name = e.name.replace(/[\\/]$/, '');
    if (e.name) out.push(e);
  }
  return out;
}

const join = (dir, name) => (dir.endsWith('/') ? dir : dir + '/') + name;

class FtpClient extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = { port: 21, user: 'xbox', pass: 'xbox', timeout: 20000, ...opts };
    this.sock = null; this.buf = ''; this.multi = null;
    this.replies = []; this.waiters = []; this.chain = Promise.resolve();
    this.known = new Set(); this.closed = true; this.banner = '';
  }

  // Background checks run quietly so they do not flood the log.
  emit(name, ...args) { return name === 'log' && this.quiet ? false : super.emit(name, ...args); }
  _hush(quiet, fn) { return this.lock(async () => { this.quiet = !!quiet; try { return await fn(); } finally { this.quiet = false; } }); }

  // Runs operations one at a time: FTP allows a single command in flight.
  lock(fn) {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => {});
    return run;
  }

  connect() { return this.lock(() => this._connect()); }

  async _connect() {
    const { host, port, user, pass, timeout } = this.opts;
    this.emit('log', 'status', `Connecting to ${host}:${port}`);
    this.sock = net.connect({ host, port: +port });
    this.sock.setEncoding('latin1'); this.sock.setNoDelay(true); this.sock.setKeepAlive(true, 15000);
    this.closed = false;
    this.sock.on('data', d => this._onData(d));
    this.sock.on('error', err => this._fail(new FtpError(err.message)));
    this.sock.on('close', () => this._fail(new FtpError('The Xbox closed the connection')));
    const hello = await this._reply(timeout);
    if (hello.code !== 220) throw this._abort(new FtpError(hello.text, hello.code));
    this.banner = hello.text;
    let r = await this._cmd(`USER ${user}`);
    if (r.code === 331) r = await this._cmd(`PASS ${pass}`);
    if (r.code !== 230 && r.code !== 202) throw this._abort(new FtpError(`Login refused: ${r.text}`, r.code));
    await this._cmd('TYPE I');
  }

  _abort(err) { this.close(); return err; }

  close() {
    if (this.sock && !this.closed) { try { this.sock.write('QUIT\r\n'); } catch {} }
    this._fail(new FtpError('Disconnected'));
  }

  _fail(err) {
    if (this.closed) return;
    this.closed = true; this.sock.destroy();
    const w = this.waiters; this.waiters = []; w.forEach(x => x.reject(err));
    this.emit('close', err);
  }

  _onData(chunk) {
    this.buf += chunk;
    if (this.buf.length > 1 << 20) return this._fail(new FtpError('Server sent an oversized reply'));
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, ''); this.buf = this.buf.slice(i + 1);
      if (this.multi) {
        this.multi.lines.push(line);
        if (line.startsWith(this.multi.code + ' ')) { const m = this.multi; this.multi = null; this._push({ code: +m.code, text: m.lines.join('\n') }); }
      } else {
        const m = /^(\d{3})([ -]?)(.*)$/.exec(line);
        if (!m) continue;
        if (m[2] === '-') this.multi = { code: m[1], lines: [m[3]] };
        else this._push({ code: +m[1], text: m[3] });
      }
    }
  }

  _push(r) {
    this.emit('log', r.code >= 400 ? 'error' : 'reply', `${r.code} ${r.text}`);
    const w = this.waiters.shift();
    if (w) w.resolve(r); else this.replies.push(r);
  }

  _reply(ms = this.opts.timeout) {
    if (this.replies.length) return Promise.resolve(this.replies.shift());
    if (this.closed) return Promise.reject(new FtpError('Not connected'));
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => this._fail(new FtpError('The Xbox stopped responding')), ms);
      this.waiters.push({ resolve: v => { clearTimeout(t); resolve(v); }, reject: e => { clearTimeout(t); reject(e); } });
    });
  }

  _cmd(line, ms) {
    if (/[\r\n\0]/.test(line)) return Promise.reject(new FtpError('Name contains a line break'));
    if (this.closed) return Promise.reject(new FtpError('Not connected'));
    this.emit('log', 'command', line.startsWith('PASS ') ? 'PASS ****' : line);
    this.sock.write(line + '\r\n', 'latin1');
    return this._reply(ms);
  }

  async _ok(line, ms) {
    const r = await this._cmd(line, ms);
    if (r.code >= 400) throw new FtpError(r.text || `Server replied ${r.code}`, r.code);
    return r;
  }

  async _data() {
    const r = await this._ok('PASV');
    const m = /(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/.exec(r.text);
    if (!m) throw new FtpError('Could not read the passive port');
    // Always use the control host: consoles often advertise a wrong address.
    const s = net.connect({ host: this.opts.host, port: +m[5] * 256 + +m[6] });
    s.setTimeout(60000, () => s.destroy(new FtpError('Transfer stalled')));
    await new Promise((res, rej) => {
      const t = setTimeout(() => s.destroy(new FtpError('Data connection timed out')), this.opts.timeout);
      s.once('connect', () => { clearTimeout(t); res(); });
      s.once('error', e => { clearTimeout(t); rej(e); });
    });
    s.on('error', () => {});
    return s;
  }

  async _begin(line) {
    const s = await this._data();
    try {
      const r = await this._ok(line);
      return { s, done: r.code >= 200 };
    } catch (e) { s.destroy(); throw e; }
  }

  async _finish(done) {
    if (done) return;
    const r = await this._reply(120000);
    if (r.code >= 400) throw new FtpError(r.text, r.code);
  }

  list(path, quiet) { return this._hush(quiet, () => this._list(path)); }
  async _list(path) {
    await this._ok(`CWD ${path}`);
    const { s, done } = await this._begin('LIST');
    const parts = []; let n = 0;
    for await (const c of s) { parts.push(c); if ((n += c.length) > 32 << 20) throw this._abort(new FtpError('Listing too large')); }
    await this._finish(done);
    return parseList(Buffer.concat(parts).toString('latin1'));
  }

  // Creates each missing level. Drives themselves are never created.
  async _ensure(path) {
    const parts = path.split('/').filter(Boolean); let cur = '';
    for (let i = 0; i < parts.length; i++) {
      cur += '/' + parts[i];
      if (this.known.has(cur)) continue;
      const r = await this._cmd(`CWD ${cur}`);
      if (r.code >= 400) {
        if (i === 0) throw new FtpError(`Drive ${parts[0]} is not available on this Xbox`, r.code);
        await this._ok(`MKD ${cur}`);
      }
      this.known.add(cur);
    }
  }
  mkdir(path) { return this.lock(() => this._ensure(path)); }

  upload(source, remotePath, { size, onBytes, signal } = {}) {
    return this.lock(async () => {
      const cut = remotePath.lastIndexOf('/');
      const dir = remotePath.slice(0, cut) || '/', name = remotePath.slice(cut + 1);
      const stop = this._abortOn(signal);
      let stream;
      try {
        await this._ensure(dir);
        await this._ok(`CWD ${dir}`);
        const { s, done } = await this._begin(`STOR ${name}`);
        stream = source();
        await this._pump(stream, s, onBytes);
        await this._finish(done);
        if (size != null) {
          const r = await this._cmd(`SIZE ${name}`);
          const got = r.code === 213 ? +r.text.trim() : null;
          if (got != null && Number.isFinite(got) && got !== size) throw new FtpError(`Size check failed: sent ${size} bytes, Xbox has ${got}`);
        }
      } catch (e) { stream?.destroy(); throw signal?.aborted ? new FtpError('Cancelled') : e; }
      finally { stop(); }
    });
  }

  download(remotePath, sink, { onBytes, signal } = {}) {
    return this.lock(async () => {
      const cut = remotePath.lastIndexOf('/');
      const stop = this._abortOn(signal);
      try {
        await this._ok(`CWD ${remotePath.slice(0, cut) || '/'}`);
        const { s, done } = await this._begin(`RETR ${remotePath.slice(cut + 1)}`);
        await this._pump(s, sink(), onBytes);
        await this._finish(done);
      } catch (e) { throw signal?.aborted ? new FtpError('Cancelled') : e; }
      finally { stop(); }
    });
  }

  async _pump(from, to, onBytes) {
    const count = new Transform({ transform(c, _e, cb) { onBytes?.(c.length); cb(null, c); } });
    try { await pipeline(from, count, to); }
    catch (e) {
      // The server normally explains a dropped transfer (disk full, bad name).
      let r = null;
      if (!this.closed) r = await Promise.race([this._reply(5000).catch(() => null), new Promise(x => setTimeout(x, 1500, null))]);
      this._fail(e); // the control channel may be out of step, so start afresh
      throw r && r.code >= 400 ? new FtpError(r.text, r.code) : e;
    }
  }

  _abortOn(signal) {
    if (!signal) return () => {};
    const f = () => this._fail(new FtpError('Cancelled'));
    if (signal.aborted) f(); else signal.addEventListener('abort', f, { once: true });
    return () => signal.removeEventListener('abort', f);
  }

  rename(dir, from, to) {
    return this.lock(async () => { await this._ok(`CWD ${dir}`); await this._ok(`RNFR ${from}`); await this._ok(`RNTO ${to}`); this.known.clear(); });
  }

  remove(dir, name, isDir) {
    return this.lock(async () => { this.known.clear(); await this._remove(dir, name, isDir); });
  }
  async _remove(dir, name, isDir) {
    const full = join(dir, name);
    if (isDir) {
      for (const e of await this._list(full)) await this._remove(full, e.name, e.dir);
      await this._ok(`CWD ${dir}`);
      await this._ok(`RMD ${full}`);
    } else { await this._ok(`CWD ${dir}`); await this._ok(`DELE ${name}`); }
  }

  // Reads a small file into memory.
  read(path, quiet) {
    return this._hush(quiet, async () => {
      const cut = path.lastIndexOf('/'), parts = []; let n = 0;
      await this._ok(`CWD ${path.slice(0, cut) || '/'}`);
      const { s, done } = await this._begin(`RETR ${path.slice(cut + 1)}`);
      for await (const c of s) { parts.push(c); if ((n += c.length) > 8 << 20) throw this._abort(new FtpError('File too large')); }
      await this._finish(done);
      return Buffer.concat(parts);
    });
  }

  async walk(path) {
    const files = [], dirs = [''];
    for (let i = 0; i < dirs.length; i++) {
      for (const e of await this.list(dirs[i] ? join(path, dirs[i]) : path)) {
        const rel = dirs[i] ? `${dirs[i]}/${e.name}` : e.name;
        if (e.dir) dirs.push(rel); else files.push({ rel, size: e.size });
      }
      if (dirs.length > 50000) throw new FtpError('Too many folders');
    }
    return { files, dirs: dirs.slice(1) };
  }

  noop() { return this.lock(() => this._ok('NOOP')); }
}

module.exports = { FtpClient, FtpError, parseList, join };
