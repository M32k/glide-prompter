'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const call = async (ch, ...args) => {
  const r = await ipcRenderer.invoke(ch, ...args);
  if (!r.ok) throw new Error(r.error);
  return r.value;
};
const on = (ch, fn) => {
  const h = (e, ...a) => fn(...a);
  ipcRenderer.on(ch, h);
  return () => ipcRenderer.removeListener(ch, h);
};

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  lib: {
    list: () => call('lib:list'),
    get: (id) => call('lib:get', id),
    create: (title) => call('lib:create', title),
    save: (id, title, paras) => call('lib:save', id, title, paras),
    saveSync: (id, title, paras) => ipcRenderer.sendSync('lib:saveSync', id, title, paras),
    remove: (id) => call('lib:delete', id),
    reorder: (ids) => call('lib:reorder', ids),
    importDialog: () => call('lib:import'),
    importFiles: (files) => call('lib:importPaths', Array.from(files).map((f) => webUtils.getPathForFile(f)).filter(Boolean)),
    exportScript: (id) => call('lib:export', id),
    onChanged: (fn) => on('lib:changed', fn),
  },
  settings: {
    get: () => call('settings:get'),
    set: (patch) => call('settings:set', patch),
    reset: () => call('settings:reset'),
    onChanged: (fn) => on('settings:changed', fn),
  },
  displays: {
    list: () => call('displays:list'),
    onChanged: (fn) => on('displays:changed', fn),
  },
  appInfo: () => call('app:info'),
  prompter: {
    open: (id, opts) => call('prompter:open', id, opts),
    close: () => call('prompter:close'),
    cmd: (c) => ipcRenderer.send('prompter:cmd', c),
    onStatus: (fn) => on('prompter:status', fn),
    onClosed: (fn) => on('prompter:closed', fn),
    // 프롬프터 창 전용
    onLoad: (fn) => on('prompter:load', fn),
    onCmd: (fn) => on('prompter:cmd', fn),
    onSettings: (fn) => on('prompter:settings', fn),
    status: (s) => ipcRenderer.send('prompter:status', s),
    persist: (p) => ipcRenderer.send('prompter:persist', p),
    resume: (id, r) => ipcRenderer.send('prompter:resume', id, r),
    resumeSync: (id, r) => ipcRenderer.sendSync('prompter:resumeSync', id, r),
    toggleFullscreen: () => ipcRenderer.send('prompter:toggleFullscreen'),
    closeSelf: () => ipcRenderer.send('prompter:closeSelf'),
    saveBench: (report) => call('bench:save', report),
    benchDone: (r) => ipcRenderer.send('bench:done', r),
    onBenchDone: (fn) => on('bench:done', fn),
  },
});
