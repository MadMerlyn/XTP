'use strict';
const { EventEmitter } = require('events');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { join } = require('./ftp');

const LIVE = ['queued', 'active'];

// One job is one thing the user asked for: a file, a folder, a game or a store app.
// Jobs run in order over a transfer connection separate from the browsing one.
class Queue extends EventEmitter {
  constructor(getClient) {
    super();
    this.getClient = getClient; this.jobs = []; this.running = false; this.seq = 1; this.last = 0;
  }

  add(job) {
    const j = { id: this.seq++, state: 'queued', phase: '', done: 0, total: 0, index: 0, count: 0, speed: 0, current: '', error: '', files: null, dirs: [], ...job };
    if (j.files) this._measure(j);
    this.jobs.push(j); this._changed(true); this._run();
    return j.id;
  }

  _measure(j) { j.count = j.files.length; j.total = j.files.reduce((n, f) => n + f.size, 0); }

  snapshot() {
    return this.jobs.map(({ id, type, name, target, state, phase, done, total, index, count, speed, current, error }) =>
      ({ id, type, name, target, state, phase, done, total, index, count, speed, current, error }));
  }

  _changed(force) {
    const now = Date.now();
    if (!force && now - this.last < 150) return;
    this.last = now; this.emit('change', this.snapshot());
  }

  cancel(id) {
    const j = this.jobs.find(x => x.id === id);
    if (!j || !LIVE.includes(j.state)) return;
    if (j.state === 'queued') { j.state = 'cancelled'; this._changed(true); } else j.abort.abort();
  }

  // Files that already arrived are kept, so a retry carries on from the one that failed.
  retry(id) {
    const j = this.jobs.find(x => x.id === id);
    if (!j || !['failed', 'cancelled'].includes(j.state)) return;
    j.state = 'queued'; j.error = ''; this._changed(true); this._run();
  }

  clear() {
    this.jobs = this.jobs.filter(j => {
      if (LIVE.includes(j.state)) return true;
      j.cleanup?.(); return false;
    });
    this._changed(true);
  }

  async _run() {
    if (this.running) return;
    this.running = true;
    let j;
    while ((j = this.jobs.find(x => x.state === 'queued'))) {
      j.state = 'active'; j.abort = new AbortController(); this._changed(true);
      try {
        await this._job(j);
        j.state = 'done'; j.done = j.total; j.cleanup?.();
      } catch (e) {
        j.state = j.abort.signal.aborted ? 'cancelled' : 'failed';
        j.error = j.state === 'failed' ? e.message : '';
      }
      j.speed = 0; j.phase = ''; this._changed(true); this.emit('finished', j);
    }
    this.running = false;
  }

  _meter(j) {
    let t0 = Date.now(), n = 0;
    return len => {
      j.done += len; n += len;
      const dt = Date.now() - t0;
      if (dt > 800) {
        const v = n / dt * 1000;
        j.speed = j.speed ? j.speed * 0.6 + v * 0.4 : v; n = 0; t0 = Date.now();
      }
      this._changed();
    };
  }

  async _job(j) {
    const signal = j.abort.signal;
    const check = () => { if (signal.aborted) throw new Error('Cancelled'); };
    if (!j.files) {
      const r = await j.prepare({
        signal, onBytes: this._meter(j),
        phase: p => { j.phase = p; j.done = 0; j.total = 0; j.speed = 0; this._changed(true); },
        total: n => { j.total = n; }
      });
      check();
      j.files = r.files; j.dirs = r.dirs || []; this._measure(j);
    }
    const up = j.type !== 'download';
    j.phase = up ? 'Sending' : 'Receiving';
    j.done = j.files.slice(0, j.index).reduce((n, f) => n + f.size, 0);
    this._changed(true);
    for (const d of j.dirs) {
      check();
      if (up) await (await this.getClient()).mkdir(join(j.target, d));
      else await fsp.mkdir(path.join(j.target, d), { recursive: true });
    }
    for (; j.index < j.files.length; j.index++) {
      const f = j.files[j.index], start = j.done;
      j.current = f.rel; this._changed();
      for (let attempt = 1; ; attempt++) {
        check();
        try { await (up ? this._up(j, f, signal) : this._down(j, f, signal)); break; }
        catch (e) {
          j.done = start;
          // 5xx means the server said no for good, so trying again will not help.
          if (signal.aborted || attempt >= 3 || (e.code >= 500 && e.code < 600)) throw new Error(`${f.rel}: ${e.message}`);
          await new Promise(r => setTimeout(r, 800 * attempt));
        }
      }
      j.done = start + f.size;
    }
    if (j.finish) { check(); j.phase = 'Finishing'; this._changed(true); await j.finish(); }
  }

  async _up(j, f, signal) {
    const c = await this.getClient();
    await c.upload(f.open, join(j.target, f.rel), { size: f.size, signal, onBytes: this._meter(j) });
  }

  async _down(j, f, signal) {
    const c = await this.getClient();
    const dest = path.join(j.target, f.rel), part = dest + '.xtp-part';
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    let got = 0; const meter = this._meter(j);
    try {
      await c.download(f.remote, () => fs.createWriteStream(part), { signal, onBytes: n => { got += n; meter(n); } });
      if (f.size && got !== f.size) throw new Error(`Incomplete: got ${got} of ${f.size} bytes`);
      await fsp.rename(part, dest);
    } catch (e) { await fsp.rm(part, { force: true }).catch(() => {}); throw e; }
  }
}

module.exports = { Queue };
