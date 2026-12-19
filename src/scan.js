'use strict';
// Finds consoles by probing the FTP port on each local IPv4 network.
// It reads the greeting only: no login is attempted during a scan.
const net = require('net');
const os = require('os');
const { execFile } = require('child_process');

const BANNER = /xbox|xbmc|evolution\s?x|evox|unleash\s?x|avalaunch|nexgen|prometheos|cerbios|xenium|rocky5|lithium|xbins|dvd2xbox|homebrew store/i;
// Network adapter prefixes used in original Xbox consoles.
const OUIS = new Set(['00:50:f2', '00:0d:3a', '00:12:5a']);

const toInt = ip => ip.split('.').reduce((n, p) => n * 256 + +p, 0);
const toIp = n => [24, 16, 8, 0].map(s => Math.floor(n / 2 ** s) % 256).join('.');

function localHosts(ifaces = os.networkInterfaces()) {
  const hosts = new Set(), own = new Set();
  for (const list of Object.values(ifaces)) for (const a of list || []) {
    if ((a.family !== 'IPv4' && a.family !== 4) || a.internal) continue;
    if (!/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(a.address)) continue;
    own.add(a.address);
    const bits = Math.max(24, +(a.cidr || '/24').split('/')[1] || 24); // large subnets: own /24 only
    const size = 2 ** (32 - bits), start = Math.floor(toInt(a.address) / size) * size;
    for (let i = 1; i < size - 1; i++) hosts.add(toIp(start + i));
  }
  own.forEach(h => hosts.delete(h));
  return [...hosts];
}

// Greetings can span lines; prefer the one that names the dashboard.
function tidy(raw) {
  const lines = raw.split(/\r?\n/).map(l => l.replace(/^\d{3}[ -]?/, '').trim()).filter(Boolean);
  return (lines.find(l => BANNER.test(l)) || lines[0] || '').slice(0, 120);
}

function probe(host, port = 21, timeout = 900) {
  return new Promise(resolve => {
    let banner = '', open = false, finished = false, t;
    const s = net.connect({ host, port });
    const end = () => {
      if (finished) return;
      finished = true; clearTimeout(t);
      // Say goodbye so the console frees the slot: many allow only a few sessions.
      if (open && !s.destroyed) { s.end('QUIT\r\n'); setTimeout(() => s.destroy(), 500); } else s.destroy();
      resolve(open ? { host, port, busy: /^421/.test(banner), banner: tidy(banner) } : null);
    };
    t = setTimeout(end, timeout);
    s.on('connect', () => { open = true; clearTimeout(t); t = setTimeout(end, 2500); });
    s.on('data', d => { banner += d.toString('latin1'); if (/^\d{3} .*\n/m.test(banner) || banner.length > 4000) end(); });
    s.on('error', end); s.on('close', end);
  });
}

function arpTable() {
  return new Promise(resolve => execFile('arp', ['-a'], { windowsHide: true, timeout: 4000 }, (err, out) => {
    const map = new Map();
    if (!err) for (const m of out.matchAll(/(\d+\.\d+\.\d+\.\d+)\)?\s+(?:at\s+)?([0-9a-f]{1,2}(?:[:-][0-9a-f]{1,2}){5})/gi))
      map.set(m[1], m[2].toLowerCase().split(/[:-]/).map(x => x.padStart(2, '0')).join(':'));
    resolve(map);
  }));
}

function classify(found, mac) {
  if (BANNER.test(found.banner)) return 'xbox';
  if (mac && OUIS.has(mac.slice(0, 8))) return 'xbox';
  return 'ftp';
}

async function scan({ hosts = localHosts(), port = 21, onProgress, onFound, concurrency = 96 } = {}) {
  const found = []; let i = 0, done = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, hosts.length) }, async () => {
    while (i < hosts.length) {
      const r = await probe(hosts[i++], port);
      done++;
      if (r) { r.mac = (await arpTable()).get(r.host) || null; r.kind = classify(r, r.mac); found.push(r); onFound?.(r); }
      if (done % 16 === 0 || done === hosts.length) onProgress?.(done, hosts.length);
    }
  }));
  return found.sort((a, b) => (b.kind === 'xbox') - (a.kind === 'xbox') || toInt(a.host) - toInt(b.host));
}

module.exports = { tidy, scan, localHosts, classify, probe };
