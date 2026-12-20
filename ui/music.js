'use strict';
// The Music tab: the console's soundtracks beside a music folder on this PC.
const clock = ms => { const s = Math.round(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), p = n => String(n).padStart(2, '0'); return h ? `${h}:${p(m)}:${p(s % 60)}` : `${m}:${p(s % 60)}`; };
const many = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

class MusicShelf {
  constructor(side, heading, copyLabel) {
    this.side = side; this.titles = []; this.sel = new Set(); this.fresh = new Set(); this.loaded = this.loading = this.again = false; this.anchor = null; this.error = '';
    this.count = el('span', { className: 'hint' });
    this.copy = el('button', { onclick: () => this.send(this.picked()) }, copyLabel);
    this.name = side === 'xbox' ? el('button', { onclick: () => this.rename() }, 'Rename') : null;
    this.del = el('button', { className: 'danger', onclick: () => this.remove() }, 'Delete');
    this.body = el('div', { className: 'shelf' });
    this.root = $(side === 'xbox' ? 'music-xbox' : 'music-pc');
    this.root.append(el('div', { className: 'tools' }, el('h2', {}, heading), this.count,
      ...[side === 'local' ? el('button', { id: 'musicfolder', title: 'Open the PC music folder in Explorer', onclick: () => attempt(() => xtp.musicOpenFolder()) }, 'Open folder') : null, this.copy, this.name, this.del, el('button', { onclick: () => this.load() }, 'Refresh')].filter(Boolean)), ...(side === 'local' ? [this.syncBar()] : []), this.body);
    this.bindDrop(); this.draw();
  }
  syncBar() {
    return el('div', { className: 'syncbar' }, el('div', {}, el('span', { id: 'syncpath', className: 'hint' }), el('button', { id: 'choosemusic', onclick: chooseMusic }, 'Choose folder')),
      el('div', {}, el('label', { className: 'check' }, el('input', { type: 'checkbox', id: 'syncon', onchange: toggleSync }), ' Send new music to this Xbox automatically'), el('button', { id: 'syncnow', hidden: true, onclick: () => attempt(() => xtp.musicSyncNow()) }, 'Try again')),
      el('p', { id: 'syncstate', className: 'hint', role: 'status', hidden: true }));
  }
  key(t, s) { return `${t.id}|${s.id}`; }
  all() { return this.titles.flatMap(t => t.songs.map(s => this.key(t, s))); }
  // The selection as soundtracks, each with only its chosen songs.
  picked() { return this.titles.map(t => ({ ...t, whole: t.songs.every(s => this.sel.has(this.key(t, s))), songs: t.songs.filter(s => this.sel.has(this.key(t, s))) })).filter(t => t.songs.length); }
  reset() { this.titles = []; this.sel.clear(); this.loaded = false; this.last = ''; this.error = ''; this.draw(); }

  async load(quiet) {
    if (this.side === 'xbox' && !connected) return this.reset();
    if (this.loading) { this.again = true; return; }
    this.loading = true; const who = connected;
    if (!this.loaded) { this.error = ''; this.draw(); }
    this.progress = n => { if (!this.loaded) this.body.replaceChildren(el('div', { className: 'empty' }, `Reading music, ${n} songs so far`)); };
    try {
      const r = await xtp.musicLoad(this.side, !!quiet), next = JSON.stringify(r.titles);
      this.loading = false;
      if (!r.stale && (this.side === 'local' || who === connected)) {
        if (next !== this.last || !this.loaded) this.compare(r.titles);
        this.last = next; this.loaded = true;
      }
    } catch (e) { if (!quiet) toast(e.message, true); if (!this.loaded) this.error = e.message; }
    if (this.loading) { this.loading = false; this.draw(); }
    if (this.again) { this.again = false; this.load(true); }
  }
  compare(titles) {
    const before = new Set(this.all()), was = this.loaded;
    this.titles = titles; const now = new Set(this.all());
    this.fresh = new Set(was ? [...now].filter(k => !before.has(k)) : []);
    if (was) {
      const gone = [...before].filter(k => !now.has(k)).length, place = this.side === 'xbox' ? 'on the Xbox' : 'in the PC music folder';
      if (this.fresh.size) toast(`${many(this.fresh.size, 'new song')} ${place}`);
      if (gone) toast(`${many(gone, 'song')} no longer ${place}`);
    }
    this.sel = new Set([...this.sel].filter(k => now.has(k)));
    this.draw();
  }

  draw() {
    const top = this.body.scrollTop, n = this.all().length;
    this.count.textContent = n ? `${many(this.titles.length, 'soundtrack')}, ${many(n, 'song')}` : '';
    const empty = this.error || (this.side === 'xbox' ? (connected ? 'No soundtracks on this Xbox yet. Drop music files or folders here to add some.' : 'Connect to an Xbox to see its soundtracks.')
      : 'No music here yet. Drop songs or album folders here, or copy soundtracks from the Xbox side.');
    this.body.replaceChildren(...(this.titles.length ? this.titles.map(t => this.album(t)) : [el('div', { className: 'empty' }, this.loading ? 'Reading music' : empty)]));
    this.body.scrollTop = top; this.mark();
  }
  album(t) {
    const a = el('div', { className: 'album' },
      el('button', { className: 'gamehead', draggable: true, title: 'Select every song in this soundtrack', onclick: e => { if (!e.ctrlKey) this.sel.clear(); t.songs.forEach(s => this.sel.add(this.key(t, s))); this.mark(); },
        ondragstart: e => this.drag(e, t, t.songs), oncontextmenu: e => { e.preventDefault(); this.sel = new Set(t.songs.map(s => this.key(t, s))); this.mark(); this.menu(e); } },
        t.image ? el('img', { className: 'gamepic', src: t.image, alt: '', draggable: false }) : el('span', { className: 'disc' }),
        el('span', {}, el('b', {}, t.name), el('small', {}, `${t.artist ? `${t.artist}, ` : ''}${many(t.songs.length, 'song')}, ${clock(t.songs.reduce((n, s) => n + s.ms, 0))}`))),
      ...t.songs.map((s, i) => this.row(t, s, i)));
    a.dataset.id = t.id; return a;
  }
  row(t, s, i) {
    const key = this.key(t, s);
    const n = el('button', { className: `song${this.fresh.has(key) ? ' fresh' : ''}${s.missing || s.locked ? ' bad' : ''}`, draggable: true, title: s.missing ? `${s.name}\nThe list names this song, but its file is missing on the Xbox.` : s.locked ? `${s.name}\nCopy-protected, so it cannot be sent to the Xbox.` : `${s.name}\n${fmt(s.size)}`,
      onclick: e => this.pick(key, e), ondblclick: () => this.send(this.picked()), ondragstart: e => this.drag(e, t, [s]),
      oncontextmenu: e => { e.preventDefault(); if (!this.sel.has(key)) this.pick(key, {}); this.menu(e); } },
      el('span', {}, String(i + 1)), el('span', {}, s.name), el('span', {}, s.copyOf ? 'Copy from Xbox' : s.artist), el('span', {}, s.ms ? clock(s.ms) : ''));
    n.dataset.key = key; return n;
  }
  pick(key, e) {
    const all = this.all(), from = all.indexOf(this.anchor), to = all.indexOf(key);
    if (e.shiftKey && from >= 0) this.sel = new Set(all.slice(Math.min(from, to), Math.max(from, to) + 1));
    else { if (e.ctrlKey) this.sel.has(key) ? this.sel.delete(key) : this.sel.add(key); else this.sel = new Set([key]); this.anchor = key; }
    this.mark();
  }
  mark() {
    for (const n of this.body.querySelectorAll('.song')) { const on = this.sel.has(n.dataset.key); n.classList.toggle('sel', on); n.setAttribute('aria-pressed', on); }
    this.copy.disabled = !this.sel.size || !connected; this.del.disabled = !this.sel.size;
    if (this.name) { const p = this.picked(); this.name.disabled = p.length !== 1 || !(p[0].whole || p[0].songs.length === 1); }
  }
  menu(e) {
    const p = this.picked(), songs = p.flatMap(t => t.songs);
    showMenu(e.clientX, e.clientY, [[this.side === 'xbox' ? 'Copy to this PC' : 'Copy to Xbox', () => this.send(p), !connected],
      this.side === 'xbox' ? ['Rename', () => this.rename(), this.name.disabled] : ['Show in Explorer', () => attempt(() => xtp.musicShow(songs[0].path))], ['Delete', () => this.remove(), false, true]]);
  }
  drag(e, t, songs) {
    if (!songs.every(s => this.sel.has(this.key(t, s)))) { this.sel = new Set(songs.map(s => this.key(t, s))); this.mark(); }
    if (this.side === 'local') { e.preventDefault(); xtp.musicDrag(this.picked().flatMap(p => p.songs.map(s => s.path))); } // real files, so Explorer accepts them too
    else { e.dataTransfer.setData('text/xtp-music', 'xbox'); e.dataTransfer.effectAllowed = 'copy'; }
  }

  async send(groups, onto) {
    if (!groups.length || !connected) return;
    if (this.side === 'local') return xboxMusic.take(groups, onto);
    let picks = groups.map(g => ({ id: g.id, songs: g.songs.map(s => s.id) }));
    const better = await attempt(() => xtp.musicBetter(picks)); if (!better) return;
    if (better.length) {
      const total = picks.reduce((n, p) => n + p.songs.length, 0), too = el('input', { type: 'checkbox', id: 'copyworse' }), rest = total - better.length;
      const go = await ask({ title: 'You already have better copies', ok: 'Continue', body: [
        el('p', {}, `${better.length === total ? (total === 1 ? 'This song is' : `All ${total} songs are`) : `${better.length} of ${total} songs are`} already in your PC music folder in the same or better quality. ${rest ? `Only the other ${rest} will be copied.` : 'Nothing needs to be copied.'}`),
        el('p', { className: 'hint lines' }, better.slice(0, 5).map(b => `${b.name}: ${b.kind} ${b.pc} kbps on this PC, ${b.xbox} kbps on the Xbox`).join('\n') + (better.length > 5 ? `\nand ${better.length - 5} more` : '')),
        el('label', { className: 'check' }, too, ' Copy the Xbox versions too, as separate files'), el('p', { className: 'hint' }, 'Your own files are never replaced.')] });
      if (!go) return;
      if (!too.checked) { const skip = new Set(better.map(b => b.id)); picks = picks.map(p => ({ ...p, songs: p.songs.filter(id => !skip.has(id)) })).filter(p => p.songs.length); }
      if (!picks.length) return;
    }
    const had = await attempt(() => xtp.musicToPc(picks));
    if (had) toast(`${many(had, 'song')} already in the PC music folder`);
  }
  // Puts songs from the PC onto the Xbox, asking where when there is a choice.
  async take(groups, onto) {
    if (!this.loaded) await this.load();
    if (!this.loaded) return;
    groups = groups.map(g => ({ ...g, songs: g.songs.filter(s => !s.locked && !g.songs.some(o => o.path === s.copyOf)) })).filter(g => g.songs.length);
    if (!groups.length) return toast('Those songs are copy-protected, so they cannot be used on the Xbox', true);
    groups = groups.map(g => ({ ...g, name: g.xbox || g.name, songs: g.songs.map(s => ({ ...s, name: s.xbox || s.name })) }));
    const called = n => this.titles.find(t => t.name.toLowerCase() === n.slice(0, 31).trim().toLowerCase());
    let plans = groups.map(g => ({ name: g.name, to: called(g.name)?.id ?? null, songs: g.songs }));
    if (plans.length === 1) {
      const p = plans[0], input = el('input', { value: p.name.slice(0, 31) || 'My soundtrack', maxLength: 31, required: true, spellcheck: false }), label = el('label', {}, 'Name on the Xbox', input);
      const sel = el('select', { onchange: () => { label.hidden = sel.value !== ''; input.required = !label.hidden; } }, el('option', { value: '' }, 'New soundtrack'), ...this.titles.map(t => el('option', { value: t.id }, `${t.name} (${many(t.songs.length, 'song')})`)));
      sel.value = String(onto ?? p.to ?? ''); sel.onchange?.(); label.hidden = sel.value !== ''; input.required = !label.hidden;
      if (!await ask({ title: `Send ${many(p.songs.length, 'song')} to the Xbox`, ok: 'Send to Xbox', body: [el('label', {}, 'Add to', sel), label, el('p', { className: 'hint' }, 'Songs in other formats are converted first. Your own files are not changed.')] })) return;
      p.to = sel.value === '' ? null : +sel.value; if (p.to == null) p.name = input.value.trim();
    }
    for (const p of plans) {
      const have = new Set((this.titles.find(t => t.id === p.to)?.songs || []).map(s => s.name.toLowerCase())), songs = p.songs.filter(s => !have.has(s.name.slice(0, 31).trim().toLowerCase()));
      if (songs.length < p.songs.length) toast(`${many(p.songs.length - songs.length, 'song')} skipped, already in ${p.name}`);
      if (songs.length) await attempt(() => xtp.musicToXbox({ name: p.name || 'My soundtrack', to: p.to, songs: songs.map(s => ({ path: s.path, name: s.name })) }));
    }
  }
  async rename() {
    const p = this.picked()[0]; if (!p || this.name.disabled) return;
    const song = p.whole && p.songs.length > 1 ? null : p.songs[0];
    let target = song;
    if (song && p.whole) { // one song that is also the whole soundtrack
      const which = el('select', {}, el('option', { value: 'list' }, `The soundtrack: ${p.name}`), el('option', { value: 'song' }, `The song: ${song.name}`));
      if (!await ask({ title: 'What do you want to rename?', ok: 'Next', body: [el('label', {}, 'Rename', which)] })) return;
      if (which.value === 'list') target = null;
    }
    const old = target ? target.name : p.name, input = el('input', { value: old, maxLength: 31, required: true, spellcheck: false });
    if (!await ask({ title: target ? 'Rename song' : 'Rename soundtrack', ok: 'Rename', body: [el('label', {}, 'Name', input)], onOpen: () => { input.focus(); input.select(); } })) return;
    if (input.value.trim() && input.value.trim() !== old) { await attempt(() => xtp.musicRename(p.id, target ? target.id : null, input.value)); this.load(true); }
  }
  async remove() {
    const p = this.picked(); if (!p.length) return;
    const n = p.reduce((a, t) => a + t.songs.length, 0), what = n === 1 ? p[0].songs[0].name : p.length === 1 && p[0].whole ? `${p[0].name} (${many(n, 'song')})` : many(n, 'song');
    if (!await ask({ title: 'Delete music?', ok: 'Delete', danger: true, body: [el('p', {}, this.side === 'xbox' ? `${what} will be deleted from the Xbox. This cannot be undone.` : `${what} will be moved to the Recycle Bin.`)] })) return;
    await attempt(() => xtp.musicRemove(this.side, p.map(t => ({ id: t.id, songs: t.songs.map(s => s.id) })))); this.load(true);
  }

  bindDrop() {
    const ours = e => e.dataTransfer.types.includes('text/xtp-music');
    const over = e => this.side === 'xbox' ? e.target.closest?.('.album') : null;
    const clear = () => { this.root.classList.remove('drop'); this.body.querySelectorAll('.album.drop').forEach(a => a.classList.remove('drop')); };
    this.root.ondragover = e => {
      if (!(ours(e) ? this.side === 'local' : e.dataTransfer.types.includes('Files'))) return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; clear(); (over(e) || this.root).classList.add('drop');
    };
    this.root.ondragleave = e => { if (!this.root.contains(e.relatedTarget)) clear(); };
    this.root.ondrop = e => {
      e.preventDefault(); clear();
      if (ours(e)) { if (this.side === 'local') xboxMusic.send(xboxMusic.picked()); return; }
      const on = over(e);
      this.receive(xtp.dropPaths([...e.dataTransfer.files]), on ? +on.dataset.id : undefined);
    };
  }
  async receive(paths, onto) {
    if (!paths.length) return;
    if (this.side === 'xbox' && !connected) return toast('Connect to an Xbox first', true);
    const groups = await attempt(() => xtp.musicInspect(paths));
    if (!groups) return;
    if (!groups.length) return toast('No songs were found in what you dropped. XTP reads MP3, WMA, M4A, AAC, FLAC and WAV.', true);
    if (this.side === 'xbox') return this.take(groups, onto);
    const mine = new Set(pcMusic.titles.flatMap(t => t.songs.map(s => s.path.toLowerCase()))); // dropping a song back where it came from does nothing
    const add = groups.map(g => ({ name: g.name, songs: g.songs.filter(s => !mine.has(s.path.toLowerCase())).map(s => ({ path: s.path })) })).filter(g => g.songs.length);
    if (add.length) { await attempt(() => xtp.musicImport(add)); this.load(true); }
  }
}

// ---- automatic sync ----
let syncState = { on: false, folder: '', state: 'off', text: '' };
async function drawSync(s) {
  syncState = s || await attempt(() => xtp.musicSync()) || syncState;
  $('syncpath').textContent = $('syncpath').title = syncState.folder;
  $('syncon').checked = syncState.on; $('syncon').disabled = !connected;
  $('syncstate').hidden = !syncState.text; $('syncstate').textContent = syncState.state === 'paused' ? `Paused: ${syncState.text}` : syncState.text;
  $('syncstate').className = `hint ${syncState.state}`; $('syncnow').hidden = syncState.state !== 'paused';
}
xtp.on('musicsync', s => drawSync(s));
xtp.on('musicskip', why => toast(`${many(why.length, 'song')} could not be sent. ${why[0]}`, true));
async function chooseMusic() {
  const was = syncState.folder, s = await attempt(() => xtp.musicChoose());
  if (!s) return;
  const ask = syncState.on && s.folder !== was; await drawSync(s); pcMusic.reset(); pcMusic.load();
  if (ask) toast('Automatic sending is off for the new folder. Tick the box to turn it on.');
}
// The first send can be large, so it is always shown and agreed to before anything moves.
async function toggleSync() {
  const box = $('syncon');
  if (!box.checked) return drawSync(await attempt(() => xtp.musicSyncSet(false)));
  box.checked = false; box.disabled = true; $('syncstate').hidden = false; $('syncstate').textContent = 'Reading your music folder';
  const p = await attempt(() => xtp.musicSyncPreview());
  await drawSync();
  if (!p) return;
  if (p.problem) return toast(p.problem, true);
  const list = p.groups.slice(0, 6).map(g => `${g.name} (${g.songs})`).join(', ') + (p.groups.length > 6 ? ` and ${p.groups.length - 6} more` : '');
  const body = [el('p', {}, p.songs ? `${many(p.songs, 'song')} will be converted and sent now, about ${fmt(p.bytes)}${p.free != null ? ` of the ${fmt(p.free)} free` : ''}. Each album becomes a soundtrack.` : 'Everything in this folder is already on the Xbox.'),
    ...(p.songs ? [el('p', { className: 'hint' }, list)] : []), el('p', {}, 'Music you add to the folder later is sent whenever XTP is connected to this Xbox. Nothing is deleted from the Xbox when you remove it from the folder.')];
  if (await ask({ title: 'Send music automatically?', ok: p.songs ? 'Send and keep updated' : 'Keep updated', body })) drawSync(await attempt(() => xtp.musicSyncSet(true)));
}

const xboxMusic = new MusicShelf('xbox', 'Music on Xbox', 'Copy to PC'), pcMusic = new MusicShelf('local', 'Music on this PC', 'Copy to Xbox');
xtp.on('music', m => {
  const shelf = m.side === 'xbox' ? xboxMusic : pcMusic;
  if (m.changed) { if (shelf.loaded) shelf.load(true); } else shelf.progress?.(m.count);
});
// The console cannot announce changes, so look again now and then while the tab is open.
setInterval(() => { if (connected && !$('music').hidden && !transfersLive && !document.hidden) xboxMusic.load(true); }, 15000);
drawSync();
