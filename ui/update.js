'use strict';
// The version line under the consoles: looks for updates and installs them.
let newVersion = null;
function drawUpdate(text) {
  const b = $('update'); b.textContent = text || (newVersion ? `Update to ${newVersion.version}` : 'Check for updates');
  b.className = newVersion ? 'primary' : 'link'; b.disabled = !!text;
}
async function lookForUpdate(quiet) {
  drawUpdate('Checking');
  try {
    newVersion = await xtp.updateCheck();
    if (newVersion && quiet) toast(`XTP ${newVersion.version} is available`); else if (!newVersion && !quiet) toast('You have the latest version of XTP');
  } catch (e) { if (!quiet) toast(e.message, true); }
  drawUpdate();
}
// Release notes are written in Markdown; this shows them as plain text.
const plain = md => md.split(/^## Download/m)[0].replace(/^#+\s*/gm, '').replace(/^\s*[-*]\s+/gm, '\u2022 ').replace(/\*\*|`/g, '').trim();
async function offerUpdate() {
  const auto = el('input', { type: 'checkbox', checked: settings.updateCheck });
  const yes = await ask({ title: `Update to XTP ${newVersion.version}?`, ok: 'Update and restart', body: [
    el('p', { className: 'lines notes' }, plain(newVersion.notes) || 'No release notes.'), el('p', { className: 'hint' }, `Downloads ${fmt(newVersion.size)} from GitHub, then XTP closes and opens again. Your settings are kept.`),
    el('label', { className: 'check' }, auto, ' Check for updates when XTP starts')] });
  if (auto.checked !== settings.updateCheck) settings = await attempt(() => xtp.settings({ updateCheck: auto.checked })) || settings;
  if (!yes) return;
  drawUpdate('Downloading 0%');
  try { await xtp.updateInstall(); drawUpdate('Restarting'); } catch (e) { toast(e.message, true); drawUpdate(); }
}
$('update').onclick = () => newVersion ? offerUpdate() : lookForUpdate();
xtp.on('update', n => drawUpdate(`Downloading ${n}%`));
