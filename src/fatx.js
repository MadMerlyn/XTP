'use strict';
// FATX limits: 42-character names, a restricted character set, files below 4 GiB.
const MAX_NAME = 42, MAX_FILE = 0xFFFFFFFF;
const BAD = /[<>=?:;"*+,\/\\|\x00-\x1f\x7f]/g;

function cleanName(name) {
  let n = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(BAD, '_').replace(/[^\x20-\x7e]/g, '_').trim().replace(/\.+$/, '');
  if (!n) n = '_';
  if (n.length > MAX_NAME) {
    const dot = n.lastIndexOf('.'), ext = dot > 0 && n.length - dot <= 8 ? n.slice(dot) : '';
    n = n.slice(0, MAX_NAME - ext.length).trimEnd() + ext;
  }
  return n;
}

// Maps relative paths to FATX-safe ones. Two names that collapse to one get a number.
function mapPaths(rels) {
  const seen = new Map(), used = new Set(), result = new Map();
  for (const rel of rels) {
    let from = '', to = '';
    for (const part of rel.split('/')) {
      const key = `${from}/${part}`;
      if (!seen.has(key)) {
        const base = cleanName(part); let name = base, i = 1;
        while (used.has(`${to}/${name}`.toLowerCase())) {
          const dot = base.lastIndexOf('.'), ext = dot > 0 ? base.slice(dot) : '', tag = `~${i++}`;
          name = base.slice(0, base.length - ext.length).slice(0, MAX_NAME - ext.length - tag.length) + tag + ext;
        }
        used.add(`${to}/${name}`.toLowerCase()); seen.set(key, name);
      }
      to += '/' + seen.get(key); from = key;
    }
    result.set(rel, to.slice(1));
  }
  return result;
}

module.exports = { cleanName, mapPaths, MAX_NAME, MAX_FILE };
