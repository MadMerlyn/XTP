'use strict';
const $ = id => document.getElementById(id);
// Builds elements with text nodes only: names from servers are never parsed as HTML.
function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) k.startsWith('on') ? n.addEventListener(k.slice(2), v) : k in n ? (n[k] = v) : n.setAttribute(k, v);
  n.append(...kids.filter(x => x != null)); return n;
}
const fmt = n => { if (n < 1024) return `${Math.round(n)} B`; const u = ['KB', 'MB', 'GB', 'TB']; let i = -1; do { n /= 1024; i++; } while (n >= 1024 && i < 3); return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`; };
const when = t => t ? new Date(t).toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric' }) : '';
const left = s => s < 60 ? `${Math.ceil(s)} s left` : s < 3600 ? `${Math.ceil(s / 60)} min left` : `${Math.floor(s / 3600)} h ${Math.round(s % 3600 / 60)} min left`;
const rjoin = (d, n) => (d.endsWith('/') ? d : d + '/') + n;

let settings, connected = null, drives = [], api;

function toast(text, bad) { const t = el('div', { className: bad ? 'bad' : '' }, text); $('toasts').append(t); setTimeout(() => t.remove(), bad ? 8000 : 4000); }
const attempt = async fn => { try { return await fn(); } catch (e) { toast(e.message, true); return undefined; } };

function ask({ title, body = [], ok, danger, onOpen }) {
  return new Promise(res => {
    const d = $('dialog');
    const form = el('form', { method: 'dialog' }, el('h2', {}, title), ...body,
      el('div', { className: 'actions' }, el('button', { type: 'button', onclick: () => d.close('') }, 'Cancel'), el('button', { className: danger ? 'danger' : 'primary', value: 'ok' }, ok)));
    d.replaceChildren(form); d.returnValue = '';
    d.onclose = () => res(d.returnValue === 'ok');
    d.showModal(); onOpen?.(form);
  });
}
async function askName(title, value, ok) {
  const input = el('input', { value, required: true, maxLength: 42, spellcheck: false });
  const yes = await ask({ title, ok, body: [el('label', {}, 'Name', input)], onOpen: () => { input.focus(); input.select(); } });
  return yes ? input.value.trim() : '';
}

function tabs(ids) {
  for (const id of ids) $('tab-' + id).onclick = () => {
    for (const x of ids) { $(x).hidden = x !== id; $('tab-' + x).setAttribute('aria-selected', x === id); }
    if (id === 'store') loadStore();
    if (id === 'music') { if (!pcMusic.loaded) pcMusic.load(); if (!xboxMusic.loaded) xboxMusic.load(); }
    if (id === 'saves') { if (!pcSaves.loaded) pcSaves.load(); if (!xboxSaves.loaded) xboxSaves.load(); }
  };
}

function showMenu(x, y, items) {
  const m = $('menu');
  m.replaceChildren(...items.map(([label, fn, off, danger]) => el('button', { role: 'menuitem', disabled: !!off, className: danger ? 'danger' : '', onclick: () => { m.hidden = true; fn(); } }, label)));
  m.hidden = false;
  m.style.left = Math.min(x, innerWidth - m.offsetWidth - 4) + 'px'; m.style.top = Math.min(y, innerHeight - m.offsetHeight - 4) + 'px';
  m.querySelector('button:not(:disabled)')?.focus();
}
addEventListener('mousedown', e => { if (!$('menu').contains(e.target)) $('menu').hidden = true; });
addEventListener('keydown', e => { if (e.key === 'Escape') $('menu').hidden = true; });

// ---- file panes ----
class Pane {
  constructor(id, title, opts) {
    this.opts = opts; this.path = ''; this.items = []; this.sel = new Set(); this.anchor = 0; this.sort = ['name', 1]; this.token = 0;
    this.root = $(id);
    this.input = el('input', { spellcheck: false, 'aria-label': `${title} path`, onkeydown: e => { if (e.key === 'Enter') this.open(this.input.value.trim()); } });
    this.drives = el('div', { className: 'drives' });
    this.rows = el('div', { className: 'rows', tabIndex: 0, role: 'listbox', 'aria-label': title, 'aria-multiselectable': 'true' });
    this.action = el('button', { onclick: () => opts.send(this.selected()) }, opts.sendLabel);
    this.root.append(
      el('div', { className: 'tools' }, el('h2', {}, title), this.action, el('button', { onclick: () => this.mkdir() }, 'New folder'), el('button', { onclick: () => this.open(this.path) }, 'Refresh')),
      el('div', { className: 'path' }, el('button', { onclick: () => this.up(), 'aria-label': 'Up one folder' }, 'Up'), this.input), this.drives,
      el('div', { className: 'cols' }, ...[['name', 'Name'], ['size', 'Size'], ['time', 'Modified']].map(([k, l]) => el('button', { onclick: () => { this.sort = [k, this.sort[0] === k ? -this.sort[1] : 1]; this.draw(); } }, l))), this.rows);
    this.bind(); this.draw();
  }
  selected() { return [...this.sel].sort((a, b) => a - b).map(i => this.items[i]); }

  async open(path) {
    const token = ++this.token;
    const r = await attempt(() => this.opts.list(path));
    if (!r || token !== this.token) return false;
    Object.assign(this, { path: r.path, parent: r.parent, items: r.items, error: '' });
    this.sel.clear(); this.input.value = r.path; this.draw(); this.rows.scrollTop = 0; this.opts.opened?.(r);
    return true;
  }
  up() { if (this.parent != null) this.open(this.parent); }

  draw() {
    const picked = new Set(this.selected()), [k, dir] = this.sort;
    this.items.sort((a, b) => (b.dir - a.dir) || dir * (k === 'name' ? a.name.localeCompare(b.name, undefined, { numeric: true }) : (a[k] || 0) - (b[k] || 0)));
    this.sel = new Set(this.items.flatMap((x, i) => picked.has(x) ? [i] : []));
    const empty = this.opts.empty();
    this.rows.replaceChildren(...(this.items.length ? this.items.map((f, i) => el('div', { className: `row${f.dir ? ' dir' : ''}`, role: 'option', draggable: true, title: f.name },
      el('span', {}, f.name), el('span', {}, f.dir ? '' : fmt(f.size)), el('span', {}, when(f.time)))).map((n, i) => { n.dataset.i = i; return n; }) : [el('div', { className: 'empty' }, empty)]));
    this.mark();
  }
  mark() {
    for (const n of this.rows.children) if (n.dataset.i) { const on = this.sel.has(+n.dataset.i); n.classList.toggle('sel', on); n.setAttribute('aria-selected', on); }
    this.action.disabled = !this.sel.size || !connected;
  }
  pick(i, e) {
    if (e.shiftKey) { this.sel.clear(); for (let x = Math.min(i, this.anchor); x <= Math.max(i, this.anchor); x++) this.sel.add(x); }
    else if (e.ctrlKey) { this.sel.has(i) ? this.sel.delete(i) : this.sel.add(i); this.anchor = i; }
    else { this.sel = new Set([i]); this.anchor = i; }
    this.cursor = i; this.mark();
  }
  enter(i) { const f = this.items[i]; if (f?.dir) this.open(this.opts.child(this.path, f)); else if (f) this.opts.send([f]); }

  bind() {
    const at = e => { const n = e.target.closest('.row'); return n ? +n.dataset.i : -1; };
    this.rows.onclick = e => { const i = at(e); if (i >= 0) this.pick(i, e); else { this.sel.clear(); this.mark(); } };
    this.rows.ondblclick = e => { const i = at(e); if (i >= 0) this.enter(i); };
    this.rows.oncontextmenu = e => {
      e.preventDefault(); const i = at(e);
      if (i >= 0 && !this.sel.has(i)) this.pick(i, {});
      if (i < 0) { this.sel.clear(); this.mark(); }
      showMenu(e.clientX, e.clientY, this.opts.menu(this.selected()));
    };
    this.rows.onkeydown = e => {
      const n = this.items.length;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); if (!n) return;
        this.pick(Math.max(0, Math.min(n - 1, (this.cursor ?? -1) + (e.key === 'ArrowDown' ? 1 : -1))), { shiftKey: e.shiftKey });
        this.rows.children[this.cursor].scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter' && this.sel.size) this.enter([...this.sel][0]);
      else if (e.key === 'Backspace') this.up();
      else if (e.key === 'a' && e.ctrlKey) { e.preventDefault(); this.sel = new Set(this.items.keys()); this.mark(); }
      else if (e.key === 'F5') this.open(this.path);
      else if (e.key === 'Delete') this.opts.remove?.(this.selected());
      else if (e.key === 'F2') this.opts.rename?.(this.selected());
    };
    this.rows.ondragstart = e => {
      const i = at(e); if (i < 0) return;
      if (!this.sel.has(i)) this.pick(i, {});
      e.dataTransfer.setData('text/xtp', this.root.id); e.dataTransfer.effectAllowed = 'copy';
    };
    this.root.ondragover = e => {
      const t = e.dataTransfer.types, ours = t.includes('text/xtp');
      if (!ours && !(t.includes('Files') && this.opts.dropFiles)) return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; this.root.classList.add('drop');
    };
    this.root.ondragleave = e => { if (!this.root.contains(e.relatedTarget)) this.root.classList.remove('drop'); };
    this.root.ondrop = e => {
      e.preventDefault(); this.root.classList.remove('drop');
      const from = e.dataTransfer.getData('text/xtp');
      if (from) { if (from !== this.root.id) { const p = from === 'local' ? local : remote; p.opts.send(p.selected()); } }
      else this.opts.dropFiles?.(xtp.dropPaths([...e.dataTransfer.files]));
    };
  }
  async mkdir() {
    const name = await askName('New folder', '', 'Create folder');
    if (name) { await attempt(() => this.opts.mkdir(this.path, name)); this.open(this.path); }
  }
}
for (const t of ['dragover', 'drop']) addEventListener(t, e => e.preventDefault());

xtp.on('dropfail', names => toast(`${names.slice(0, 3).join(', ')} could not be read. If you dragged from an archive, extract it to a folder first and drag from there.`, true));
async function sendPaths(paths) {
  if (!paths.length) return;
  if (!connected) return toast('Connect to an Xbox first', true);
  if (remote.path === '/') return toast('Open a drive on the Xbox first', true);
  const names = new Set(remote.items.map(i => i.name.toLowerCase()));
  const clash = paths.map(p => p.split(/[\\/]/).pop()).filter(n => names.has(n.toLowerCase()));
  if (clash.length && !await ask({ title: 'Replace files on the Xbox?', ok: 'Replace', body: [el('p', {}, `${remote.path} already has ${clash.slice(0, 4).join(', ')}${clash.length > 4 ? ` and ${clash.length - 4} more` : ''}. Files with the same name will be replaced.`)] })) return;
  attempt(() => xtp.upload(paths, remote.path));
}

const local = new Pane('local', 'This PC', {
  sendLabel: 'Upload', empty: () => 'This folder is empty.',
  list: p => xtp.localList(p), child: (_p, f) => f.path, mkdir: (p, n) => xtp.localMkdir(p, n),
  opened: r => { if (r.path) xtp.settings({ localDir: r.path }); },
  send: items => items.length && sendPaths(items.map(i => i.path)),
  menu: s => [['Upload to Xbox', () => local.opts.send(s), !s.length || !connected], ['Show in Explorer', () => xtp.localOpen(s[0].path), s.length !== 1], ['New folder', () => local.mkdir()], ['Refresh', () => local.open(local.path)]]
});

const SYSTEM = /^\/(C|X|Y|Z):?(\/|$)/i;
const remote = new Pane('remote', 'Xbox', {
  sendLabel: 'Download',
  empty: () => connected ? 'This folder is empty. Drop files here to upload them.' : 'Pick a console on the left, or type its address above. Your Xbox must be on with its dashboard showing and FTP turned on.',
  list: async p => {
    if (!connected) throw new Error('Connect to an Xbox first');
    p = '/' + p.split('/').filter(Boolean).join('/');
    const items = await xtp.remoteList(p);
    return { path: p, parent: p === '/' ? null : p.slice(0, p.lastIndexOf('/')) || '/', items };
  },
  child: (p, f) => rjoin(p, f.name), mkdir: (p, n) => xtp.remoteMkdir(p, n),
  opened: r => { if (r.path === '/') drives = r.items.filter(i => i.dir).map(i => i.name); drawDrives(); },
  send: async items => {
    if (!items.length) return;
    const names = new Set(local.items.map(i => i.name.toLowerCase())), clash = items.filter(i => names.has(i.name.toLowerCase()));
    if (clash.length && !await ask({ title: 'Replace files on this PC?', ok: 'Replace', body: [el('p', {}, `${local.path} already has ${clash.slice(0, 4).map(c => c.name).join(', ')}. Files with the same name will be replaced.`)] })) return;
    attempt(() => xtp.download(remote.path, items.map(({ name, dir, size }) => ({ name, dir, size })), local.path));
  },
  dropFiles: sendPaths,
  remove: async s => {
    if (!s.length || remote.path === '/') return;
    const body = [el('p', {}, `${s.length === 1 ? s[0].name : `${s.length} items`} will be deleted from ${remote.path}. This cannot be undone.`)];
    if (SYSTEM.test(remote.path)) body.push(el('p', {}, 'This is a system drive. Deleting the wrong file here can stop the Xbox from starting.'));
    if (!await ask({ title: 'Delete from the Xbox?', ok: 'Delete', danger: true, body })) return;
    await attempt(() => xtp.remoteRemove(remote.path, s.map(({ name, dir }) => ({ name, dir })))); remote.open(remote.path);
  },
  rename: async s => {
    if (s.length !== 1 || remote.path === '/') return;
    const n = await askName('Rename', s[0].name, 'Rename');
    if (n && n !== s[0].name) { await attempt(() => xtp.remoteRename(remote.path, s[0].name, n)); remote.open(remote.path); }
  },
  menu: s => {
    const root = !connected || remote.path === '/';
    return [['Download to this PC', () => remote.opts.send(s), !s.length], ['Rename', () => remote.opts.rename(s), root || s.length !== 1], ['New folder', () => remote.mkdir(), root], ['Refresh', () => remote.open(remote.path), !connected], ['Delete', () => remote.opts.remove(s), root || !s.length, true]];
  }
});
function drawDrives() {
  const cur = remote.path.split('/')[1] || '';
  remote.drives.replaceChildren(...(connected ? drives : []).map(d => el('button', { className: d === cur ? 'on' : '', onclick: () => remote.open('/' + d) }, d.replace(/:?$/, ':'))));
}

// ---- consoles and connection ----
let found = [];
function drawConsoles() {
  const sites = settings.sites.filter(s => !found.some(f => f.host === s.host)).map(s => ({ host: s.host, port: s.port, kind: 'saved', banner: s.host === connected ? 'Connected' : 'Saved, not seen on the last scan' }));
  $('consoles').replaceChildren(...[...found, ...sites].map(f => el('li', {}, el('button', { className: `${f.kind}${connected === f.host ? ' on' : ''}`, onclick: () => choose(f) },
    el('b', {}, f.host), el('span', {}, f.host === connected ? 'Connected' : f.busy ? 'Busy: all FTP slots are in use. Close other FTP programs or restart the dashboard.' : f.kind === 'ftp' ? `FTP server, may not be an Xbox. ${f.banner}` : f.banner || 'Xbox')))));
}
async function rescan() {
  $('rescan').disabled = true; $('scanbar').hidden = false; $('scanbar').value = 0; $('scanmsg').textContent = 'Looking for consoles on your network';
  const r = await attempt(() => xtp.scan());
  if (r) found = r;
  const n = found.filter(f => f.kind === 'xbox').length;
  $('scanmsg').textContent = n ? `${n} Xbox ${n === 1 ? 'console' : 'consoles'} found` : 'No Xbox found. Turn it on, leave it at the dashboard and check that FTP is enabled.';
  $('rescan').disabled = false; $('scanbar').hidden = true; drawConsoles();
}
xtp.on('scan', m => {
  if (m.found) { if (!found.some(f => f.host === m.found.host)) found.push(m.found); drawConsoles(); } else $('scanbar').value = m.done / m.total;
});
function choose(f) {
  const s = settings.sites.find(x => x.host === f.host);
  $('host').value = f.host; $('port').value = f.port; $('user').value = s?.user || 'xbox'; $('pass').value = s ? s.pass : 'xbox';
  if (connected !== f.host) connect();
}
function setConnected(host, banner) {
  connected = host; $('status').textContent = host ? `Connected to ${host}${banner ? ` (${banner.split('\n')[0]})` : ''}` : 'Not connected';
  $('status').className = host ? 'on' : ''; $('go').textContent = host ? 'Disconnect' : 'Connect';
  if (!host) { remote.items = []; remote.path = ''; remote.parent = null; remote.input.value = ''; drives = []; remote.draw(); drawDrives(); }
  local.mark(); drawConsoles();
  xboxSaves.titles = []; xboxSaves.sel.clear(); xboxSaves.loaded = false; xboxSaves.last = ''; xboxSaves.draw(); pcSaves.mark(); xboxMusic.reset(); pcMusic.mark(); drawSync();
}
async function connect() {
  $('go').disabled = true; $('status').className = ''; $('status').textContent = `Connecting to ${$('host').value}`;
  const r = await attempt(() => xtp.connect({ host: $('host').value, port: $('port').value, user: $('user').value, pass: $('pass').value, remember: $('remember').checked }));
  $('go').disabled = false;
  if (!r) return setConnected(null);
  settings = (await xtp.init()).settings;
  setConnected(r.host, r.banner);
  await remote.open('/');
  if (chosenApp) showApp(chosenApp); // its folder list belongs to this console
  xboxSaves.load(); if (!$('music').hidden) xboxMusic.load();
}
$('connect').onsubmit = async e => {
  e.preventDefault();
  if (!connected) return connect();
  try { await xtp.disconnect(); setConnected(null); } catch (err) { toast(err.message, true); }
};

// ---- destinations, games ----
function defaultDir(folder) {
  const want = settings.drive.toUpperCase(), name = d => d.replace(':', '').toUpperCase();
  const d = drives.find(x => name(x) === want) || drives.find(x => name(x) === 'E') || drives[0] || 'E';
  return `/${d}/${folder}`;
}
function remember(dir, key) {
  const [d, ...rest] = dir.split('/').filter(Boolean);
  if (rest.length) { settings.drive = d.replace(':', ''); settings[key] = rest.join('/'); xtp.settings({ drive: settings.drive, [key]: settings[key] }); }
}
// A list of the folders found on the console, with a box for any other path.
async function destination(kind, size = 0) {
  const folders = connected ? await attempt(() => xtp.folders()) || [] : [];
  const usual = defaultDir(kind === 'games' ? settings.gameDir : settings.appDir), same = p => p.toLowerCase() === usual.toLowerCase();
  const pick = folders.find(f => f.exists && same(f.path)) || folders.find(f => f.exists && f.kind === kind && f.path[1] === usual[1]) || folders.find(f => f.exists && f.kind === kind) || folders.find(f => same(f.path));
  const other = el('input', { value: usual, spellcheck: false, 'aria-label': 'Folder path on the Xbox' }), note = el('p', { className: 'hint' });
  const label = f => `${f.path}${f.exists ? '' : ', new folder'}${f.free != null ? ` (${fmt(f.free)} free)` : ''}`;
  const rank = f => (f.kind === kind ? 0 : 2) + (f.exists ? 0 : 1);
  const sel = el('select', { onchange: () => update() }, ...[...folders].sort((a, b) => rank(a) - rank(b)).map(f => el('option', { value: f.path }, label(f))), el('option', { value: '' }, 'Another folder'));
  sel.value = pick ? pick.path : '';
  const update = () => {
    other.hidden = !!sel.value;
    const f = folders.find(x => x.path === sel.value);
    note.textContent = f?.free != null && size > f.free ? `This needs ${fmt(size)}, but the drive had ${fmt(f.free)} free when you connected.` : '';
    note.hidden = !note.textContent;
  };
  update();
  return { nodes: [el('label', {}, 'Save in', sel, other), note], value: () => tidyDir(sel.value || other.value), resize: n => { size = n; update(); } };
}
const tidyDir = v => '/' + v.split('/').map(s => s.trim()).filter(Boolean).join('/');

$('sendgame').onclick = async () => {
  if (!connected) return toast('Connect to an Xbox first', true);
  let kind = '';
  const pick = k => el('button', { type: 'button', onclick: () => { kind = k; $('dialog').close('ok'); } }, k === 'image' ? 'Disc image' : 'Extracted folder');
  const d = ask({ title: 'Send game to Xbox', ok: 'Disc image', body: [el('p', {}, 'Choose a dump of a disc you own. Files inside a disc image are sent straight to the Xbox, with no unpacking on this PC.'), pick('folder')] });
  if (!await d) return;
  for (const p of await attempt(() => xtp.pickGame(kind || 'image')) || []) await offerGame(p);
};
async function offerGame(p) {
  const g = await attempt(() => xtp.inspectGame(p));
  if (!g) return;
  const dest = await destination('games', g.size), folder = el('input', { value: g.folder, maxLength: 42, required: true, spellcheck: false });
  const body = [el('p', { className: 'hint' }, `${g.count} files, ${fmt(g.size)}${g.titleId ? `, title ID ${g.titleId}` : ''}`), ...dest.nodes, el('label', {}, 'Folder name', folder)];
  if (g.renamed) body.push(el('p', { className: 'hint' }, `${g.renamed} names are too long for the Xbox drive and will be shortened. The game may not find those files.`));
  if (!await ask({ title: g.title, ok: 'Send to Xbox', body })) return;
  const to = dest.value(); remember(to, 'gameDir');
  attempt(() => xtp.sendGame(p, to, folder.value));
}

// ---- store ----
let apps = null, cat = 'All', chosen = null, chosenApp = null;
async function loadStore(refresh) {
  if (apps && !refresh) return;
  $('grid').replaceChildren(el('div', { className: 'empty' }, 'Loading the store'));
  apps = await attempt(() => xtp.storeApps(!!refresh)) || null;
  if (!apps) return $('grid').replaceChildren(el('div', { className: 'empty' }, 'The store could not be reached. Check your internet connection, then press Refresh.'));
  const cats = ['All', ...new Set(apps.map(a => a.category).sort())];
  $('cats').replaceChildren(...cats.map(c => el('button', { className: c === cat ? 'on' : '', onclick: e => { cat = c; for (const b of $('cats').children) b.className = b === e.target ? 'on' : ''; drawStore(); } }, c)));
  drawStore();
}
function drawStore() {
  if (!apps) return;
  const q = $('search').value.trim().toLowerCase();
  const list = apps.filter(a => (cat === 'All' || a.category === cat) && `${a.name} ${a.author}`.toLowerCase().includes(q)).sort((a, b) => a.name.localeCompare(b.name));
  $('grid').replaceChildren(...(list.length ? list.map(a => el('button', { className: `card${chosen === a.id ? ' on' : ''}`, onclick: e => { for (const c of $('grid').querySelectorAll('.on')) c.classList.remove('on'); e.currentTarget.classList.add('on'); showApp(a); } },
    el('img', { loading: 'lazy', alt: '', src: `${api}/api/Cover/${encodeURIComponent(a.id)}?width=144&height=204` }), el('b', {}, a.name), el('span', {}, a.author))) : [el('div', { className: 'empty' }, 'No apps match your search.')]));
}
async function showApp(a) {
  chosen = a.id; chosenApp = a; const d = $('detail'); d.hidden = false;
  const head = [el('h2', {}, a.name), el('p', { className: 'hint' }, `${a.author}, ${a.category}`)];
  d.replaceChildren(...head, el('p', { className: 'hint' }, 'Loading versions'));
  const vs = await attempt(() => xtp.storeVersions(a.id));
  if (chosen !== a.id) return;
  if (!vs?.length) return d.replaceChildren(...head, el('p', {}, 'No downloads are listed for this app.'));
  const sel = el('select', { onchange: () => info() }, ...vs.map((v, i) => el('option', { value: i }, `${v.version} (${fmt(v.size)})`)));
  const dest = await destination(a.category === 'Games' ? 'games' : 'apps');
  if (chosen !== a.id) return;
  const notes = el('p', { className: 'hint' }), info = () => { const v = vs[sel.value]; dest.resize(v.size); notes.textContent = `${v.date ? `Released ${v.date}. ` : ''}${v.changelog} Installs to a folder named ${v.folder}.`; };
  const go = el('button', { className: 'primary', onclick: async () => {
    if (!connected) return toast('Connect to an Xbox first', true);
    const to = dest.value(); remember(to, a.category === 'Games' ? 'gameDir' : 'appDir');
    if (await attempt(async () => { await xtp.storeInstall(a.name, vs[sel.value], to); return true; })) toast(`${a.name} added to transfers`);
  } }, 'Install on Xbox');
  const body = [...head, el('img', { alt: `${a.name} screenshot`, src: `${api}/api/Screenshot/${encodeURIComponent(a.id)}?width=576&height=408`, onerror: e => e.target.remove() }),
    el('label', {}, 'Version', sel), ...dest.nodes, go, notes, el('p', {}, a.description || '')];
  if (a.category === 'Firmware') body.splice(body.indexOf(go), 0, el('p', {}, 'XTP only copies these files. Flashing a BIOS is done on the Xbox, and a bad flash can stop it from starting.'));
  d.replaceChildren(...body); info();
}
$('search').oninput = drawStore;
$('refresh').onclick = () => loadStore(true);

// ---- transfers and log ----
const jobs = new Map();
function drawJob(j) {
  let n = jobs.get(j.id);
  if (!n) {
    n = { row: el('div'), name: el('b'), target: el('small'), file: el('small'), bar: el('progress', { max: 1 }), state: el('small', { className: 'state' }), btn: el('button') };
    n.row.append(el('div', {}, n.name, n.target), el('div', {}, n.file), el('div', {}, n.bar, n.state), n.btn);
    jobs.set(j.id, n); $('queue').append(n.row);
  }
  const live = j.state === 'active', can = live || j.state === 'queued', again = ['failed', 'cancelled'].includes(j.state);
  n.row.className = `job ${j.state}`; n.name.textContent = j.name; n.target.textContent = `${j.type === 'download' ? 'From Xbox to' : 'To'} ${j.target}`;
  n.file.textContent = live && j.current ? `${j.current} (${Math.min(j.index + 1, j.count)} of ${j.count})` : j.count ? `${j.count} ${j.count === 1 ? 'file' : 'files'}` : '';
  n.bar.value = j.total ? j.done / j.total : j.state === 'done' ? 1 : 0;
  n.state.textContent = live ? [j.phase || 'Starting', j.total && `${fmt(j.done)} of ${fmt(j.total)}`, j.speed && `${fmt(j.speed)}/s`, j.speed && j.total && left((j.total - j.done) / j.speed)].filter(Boolean).join(', ')
    : { queued: 'Waiting', done: `Done, ${fmt(j.total)}`, cancelled: 'Cancelled', failed: j.error }[j.state];
  n.btn.hidden = !can && !again; n.btn.textContent = can ? 'Cancel' : 'Retry';
  n.btn.onclick = () => can ? xtp.queueCancel(j.id) : xtp.queueRetry(j.id);
}
const idle = el('div', { className: 'empty' }, 'No transfers yet. Drag files between the panes, send a game or install from the store.');
$('queue').append(idle);
xtp.on('queue', list => {
  const ids = new Set(list.map(j => j.id));
  for (const [id, n] of jobs) if (!ids.has(id)) { n.row.remove(); jobs.delete(id); }
  list.forEach(drawJob); idle.hidden = list.length > 0;
  const live = list.filter(j => ['active', 'queued'].includes(j.state)).length, bad = list.filter(j => j.state === 'failed').length;
  $('summary').textContent = [live && `${live} in progress`, bad && `${bad} failed`].filter(Boolean).join(', ');
});
xtp.on('finished', j => {
  if (j.state === 'failed') toast(`${j.name} failed. ${j.error}`, true);
  if (j.state === 'done') {
    if (j.type === 'download') { if (local.path) local.open(local.path); }
    else { if (!['upload', 'save', 'music'].includes(j.type)) toast(`${j.name} is on your Xbox in ${j.target}`); if (connected && remote.path && j.target.startsWith(remote.path)) remote.open(remote.path); }
  }
});
$('clear').onclick = () => xtp.queueClear();
xtp.on('log', l => {
  const box = $('log'), end = box.scrollHeight - box.scrollTop - box.clientHeight < 30;
  box.append(el('div', { className: l.kind }, `${new Date(l.time).toLocaleTimeString()}  ${l.text}`));
  while (box.childElementCount > 1500) box.firstChild.remove();
  if (end) box.scrollTop = box.scrollHeight;
});

tabs(['files', 'saves', 'music', 'store']); tabs(['queue', 'log']);
addEventListener('DOMContentLoaded', async () => { // once the other scripts have loaded
  const s = await xtp.init(); settings = s.settings; api = s.storeApi;
  $('version').textContent = `XTP ${s.version}`; if (s.updated) toast(`XTP was updated to ${s.version}`);
  if (s.updateFailed) toast('XTP could not replace its own file, so the old version was kept. Close any other XTP windows and try again.', true);
  if (settings.updateCheck) lookForUpdate(true);
  if (settings.sites[0]) { const x = settings.sites[0]; $('host').value = x.host; $('port').value = x.port; $('user').value = x.user; $('pass').value = x.pass; }
  drawConsoles(); local.open(s.home); rescan();
  // Keep looking until a console turns up, so one switched on later appears by itself.
  setInterval(() => { if (!connected && !$('rescan').disabled && !found.some(f => f.kind === 'xbox')) rescan(); }, 60000);
});
