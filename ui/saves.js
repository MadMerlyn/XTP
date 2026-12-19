'use strict';
// The Saves tab: the console's saves beside a saves folder on this PC.
class SaveShelf {
  constructor(side, heading, copyLabel) {
    this.side = side; this.titles = []; this.sel = new Set(); this.loaded = false; this.loading = false; this.again = false;
    this.count = el('span', { className: 'hint' }); this.bar = el('progress', { max: 1, hidden: true });
    this.copy = el('button', { onclick: () => this.send(this.picked()) }, copyLabel);
    this.del = el('button', { className: 'danger', onclick: () => this.remove() }, 'Delete');
    this.body = el('div', { className: 'shelf' });
    this.root = $(side === 'xbox' ? 'saves-xbox' : 'saves-pc');
    this.root.append(el('div', { className: 'tools' }, ...[el('h2', {}, heading), this.count, side === 'local' ? el('button', { id: 'savesfolder', title: 'Open the PC saves folder in Explorer', onclick: () => attempt(() => xtp.savesOpenFolder()) }, 'Open folder') : null, this.copy, this.del, el('button', { onclick: () => this.load() }, 'Refresh')].filter(Boolean)), this.bar, this.body);
    this.bindDrop(); this.draw();
  }
  key(t, s) { return `${t.id}/${s.id}`; }
  all() { return this.titles.flatMap(t => t.saves.map(s => ({ title: t.id, save: s.id, name: s.name, game: t.name, key: this.key(t, s) }))); }
  picked() { return this.all().filter(s => this.sel.has(s.key)); }

  // Quiet loads are the automatic checks: they only redraw if something changed.
  async load(quiet) {
    if (this.side === 'xbox' && !connected) { this.titles = []; this.loaded = false; return this.draw(); }
    if (this.loading) { this.again = true; return; }
    this.loading = true;
    const who = connected, partial = [];
    if (!quiet) { this.bar.hidden = false; this.bar.value = 0; }
    this.progress = m => { this.bar.value = m.done / m.total; if (!this.loaded && m.title.saves.length) { partial.push(m.title); this.titles = [...partial]; this.draw(); } };
    try {
      const r = await xtp.savesLoad(this.side, !!quiet);
      this.loading = false;
      if (!r.stale && (this.side === 'local' || who === connected)) {
        const next = JSON.stringify(r.titles);
        if (next !== this.last || !this.loaded) this.compare(r.titles);
        this.last = next; this.loaded = true;
      }
    } catch (e) { if (!quiet) toast(e.message, true); }
    if (this.loading) { this.loading = false; this.draw(); }
    this.bar.hidden = true;
    if (this.again) { this.again = false; this.load(true); }
  }
  compare(titles) {
    const before = new Set(this.all().map(s => s.key)), was = this.loaded;
    this.titles = titles;
    const now = this.all(), keys = new Set(now.map(s => s.key));
    this.fresh = new Set(was ? now.filter(s => !before.has(s.key)).map(s => s.key) : []);
    if (was) {
      const gone = [...before].filter(k => !keys.has(k)).length, place = this.side === 'xbox' ? 'on the Xbox' : 'in the PC saves folder', n = this.fresh.size;
      if (n) toast(`${n} new ${n === 1 ? 'save' : 'saves'} ${place}`);
      if (gone) toast(`${gone} ${gone === 1 ? 'save is' : 'saves are'} no longer ${place}`);
    }
    this.sel = new Set([...this.sel].filter(k => keys.has(k)));
    this.draw();
  }

  pic(src, cls) { return src ? el('img', { className: cls, src, alt: '', draggable: false }) : el('span', { className: `${cls} blank` }); }
  draw() {
    const top = this.body.scrollTop, total = this.all().length;
    this.count.textContent = total ? `${total} ${total === 1 ? 'save' : 'saves'}` : '';
    const empty = this.side === 'xbox' ? (connected ? 'No saves were found in E:\\UDATA. Drop a save here to copy it to the Xbox.' : 'Connect to an Xbox to see its saves.')
      : 'No saves here yet. Drag them from the Xbox side, or drop save folders or zips from Explorer.';
    this.body.replaceChildren(...(this.titles.length ? this.titles.map(t => el('div', { className: 'game' },
      el('button', { className: 'gamehead', title: 'Select all saves for this game', onclick: e => { if (!e.ctrlKey) this.sel.clear(); t.saves.forEach(s => this.sel.add(this.key(t, s))); this.mark(); } },
        this.pic(t.image, 'gamepic'), el('span', {}, el('b', {}, t.name), el('small', {}, `${t.saves.length} ${t.saves.length === 1 ? 'save' : 'saves'}, ${fmt(t.saves.reduce((n, s) => n + s.size, 0))}`))),
      el('div', { className: 'tiles' }, ...t.saves.map(s => this.tile(t, s))))) : [el('div', { className: 'empty' }, this.loading ? 'Reading saves' : empty)]));
    this.body.scrollTop = top; this.mark();
  }
  tile(t, s) {
    const key = this.key(t, s);
    const n = el('button', { className: `tile${this.fresh?.has(key) ? ' fresh' : ''}`, draggable: true, title: `${s.name}\n${[fmt(s.size), when(s.time)].filter(Boolean).join(', ')}${s.noCopy ? '\nThe game marks this save as not for copying, so it may not load on another Xbox.' : ''}`,
      onclick: e => { if (e.ctrlKey) this.sel.has(key) ? this.sel.delete(key) : this.sel.add(key); else this.sel = new Set([key]); this.mark(); },
      ondblclick: () => this.send(this.picked()),
      oncontextmenu: e => { e.preventDefault(); if (!this.sel.has(key)) { this.sel = new Set([key]); this.mark(); } this.menu(e); },
      ondragstart: e => {
        if (!this.sel.has(key)) { this.sel = new Set([key]); this.mark(); }
        if (this.side === 'local') { e.preventDefault(); xtp.savesDrag(this.picked()); } // real files, so Explorer accepts them too
        else { e.dataTransfer.setData('text/xtp-saves', 'xbox'); e.dataTransfer.effectAllowed = 'copy'; }
      } }, this.pic(s.image, 'savepic'), el('b', {}, s.name), el('small', {}, when(s.time) || fmt(s.size)));
    n.dataset.key = key; return n;
  }
  mark() {
    for (const n of this.body.querySelectorAll('.tile')) { const on = this.sel.has(n.dataset.key); n.classList.toggle('sel', on); n.setAttribute('aria-pressed', on); }
    this.copy.disabled = !this.sel.size || !connected; this.del.disabled = !this.sel.size;
  }
  menu(e) {
    const p = this.picked();
    showMenu(e.clientX, e.clientY, [[this.side === 'xbox' ? 'Copy to this PC' : 'Copy to Xbox', () => this.send(p), !connected],
      ...(this.side === 'local' ? [['Show in Explorer', () => xtp.savesShow(p[0].title, p[0].save), p.length !== 1]] : []), ['Delete', () => this.remove(), false, true]]);
  }

  async send(items) {
    const other = this.side === 'xbox' ? pcSaves : xboxSaves;
    if (!items.length || !connected) return;
    if (!await other.confirmReplace(items)) return;
    attempt(() => this.side === 'xbox' ? xtp.savesToPc(items) : xtp.savesToXbox(items));
  }
  async confirmReplace(items) {
    const here = new Set(this.all().map(s => s.key.toUpperCase())), clash = items.filter(i => here.has(`${i.title}/${i.save}`.toUpperCase()));
    return !clash.length || ask({ title: this.side === 'xbox' ? 'Replace saves on the Xbox?' : 'Replace saves on this PC?', ok: 'Replace',
      body: [el('p', {}, `${clash.slice(0, 4).map(c => c.name).join(', ')}${clash.length > 4 ? ` and ${clash.length - 4} more` : ''} already ${clash.length === 1 ? 'exists' : 'exist'} there. Your progress in the older copy will be lost.`)] });
  }
  async remove() {
    const p = this.picked(); if (!p.length) return;
    const what = p.length === 1 ? `${p[0].name} (${p[0].game})` : `${p.length} saves`;
    if (!await ask({ title: 'Delete saves?', ok: 'Delete', danger: true, body: [el('p', {}, this.side === 'xbox' ? `${what} will be deleted from the Xbox. This cannot be undone.` : `${what} will be moved to the Recycle Bin.`)] })) return;
    await attempt(() => xtp.savesRemove(this.side, p)); this.load(true);
  }

  bindDrop() {
    const ours = e => e.dataTransfer.types.includes('text/xtp-saves');
    this.root.ondragover = e => {
      if (!(ours(e) ? this.side === 'local' : e.dataTransfer.types.includes('Files'))) return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; this.root.classList.add('drop');
    };
    this.root.ondragleave = e => { if (!this.root.contains(e.relatedTarget)) this.root.classList.remove('drop'); };
    this.root.ondrop = e => {
      e.preventDefault(); this.root.classList.remove('drop');
      if (ours(e)) { if (this.side === 'local') xboxSaves.send(xboxSaves.picked()); return; }
      this.receive([...e.dataTransfer.files].map(f => xtp.pathFor(f)).filter(Boolean));
    };
  }
  async receive(paths) {
    if (!paths.length) return;
    if (this.side === 'xbox' && !connected) return toast('Connect to an Xbox first', true);
    const found = await attempt(() => xtp.savesInspect(paths));
    if (!found) return;
    if (!found.length) return toast('No Xbox saves were found in what you dropped', true);
    if (found.some(s => !s.titleId)) {
      // A lone save folder does not say which game it belongs to.
      const games = new Map([...xboxSaves.titles, ...pcSaves.titles].map(t => [t.id.toUpperCase(), t.name]));
      const input = el('input', { required: true, pattern: '[0-9A-Fa-f]{8}', placeholder: 'For example 58545001', spellcheck: false });
      const pick = el('select', { onchange: () => { input.value = pick.value; } }, el('option', { value: '' }, 'Choose a game'), ...[...games].map(([id, n]) => el('option', { value: id }, n)));
      if (!await ask({ title: 'Which game is this save for?', ok: 'Use this game', body: [el('label', {}, 'Games you have saves for', pick), el('label', {}, 'Title ID', input)] })) return;
      found.forEach(s => { s.titleId ||= input.value.toUpperCase(); });
    }
    let items = found.map(s => ({ title: s.titleId, save: s.saveId, name: s.name, from: s.path }));
    if (this.side === 'local') { // dropping a PC save back on its own shelf does nothing
      const mine = await Promise.all(items.map(i => xtp.savesPath(i.title, i.save)));
      items = items.filter((i, n) => i.from.toLowerCase() !== mine[n].toLowerCase());
    }
    if (!items.length || !await this.confirmReplace(items)) return;
    if (this.side === 'xbox') attempt(() => xtp.savesToXbox(items));
    else { await attempt(() => xtp.savesImport(items)); this.load(true); }
  }
}

const xboxSaves = new SaveShelf('xbox', 'Saves on Xbox', 'Copy to PC'), pcSaves = new SaveShelf('local', 'Saves on this PC', 'Copy to Xbox');
xtp.on('saves', m => {
  const shelf = m.side === 'xbox' ? xboxSaves : pcSaves;
  if (m.changed) shelf.load(true); else shelf.progress?.(m);
});
let transfersLive = false;
xtp.on('queue', list => { transfersLive = list.some(j => ['active', 'queued'].includes(j.state)); });
xtp.on('finished', j => { if (j.state === 'done' && /\/udata(\/|$)/i.test(j.target) && j.type !== 'download') xboxSaves.load(true); });
// The console cannot announce changes, so look again now and then while the tab is open.
setInterval(() => { if (connected && !$('saves').hidden && !transfersLive && !document.hidden) xboxSaves.load(true); }, 15000);
