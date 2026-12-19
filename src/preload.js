'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const CALLS = ['init', 'settings', 'scan', 'connect', 'disconnect', 'remoteList', 'remoteMkdir', 'remoteRename', 'remoteRemove',
  'localList', 'localMkdir', 'localOpen', 'upload', 'download', 'pickGame', 'inspectGame', 'sendGame', 'folders',
  'queueCancel', 'queueRetry', 'queueClear', 'storeApps', 'storeVersions', 'storeInstall',
  'savesLoad', 'savesToPc', 'savesToXbox', 'savesInspect', 'savesImport', 'savesRemove', 'savesPath', 'savesShow', 'savesDrag', 'savesOpenFolder'];
const EVENTS = ['log', 'queue', 'finished', 'scan', 'saves'];

const api = {};
for (const c of CALLS) api[c] = async (...a) => {
  const r = await ipcRenderer.invoke(c, ...a);
  if (r.error) throw new Error(r.error);
  return r.value;
};
api.on = (name, fn) => { if (EVENTS.includes(name)) ipcRenderer.on(name, (_e, v) => fn(v)); };
api.pathFor = file => webUtils.getPathForFile(file);
contextBridge.exposeInMainWorld('xtp', api);
