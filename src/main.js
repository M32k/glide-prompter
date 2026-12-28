'use strict';
const { app, BrowserWindow, ipcMain, dialog, screen, Menu, shell, session } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const rtf = require('./rtf');

// ── 부드러운 스크롤을 위한 렌더링 옵션 ─────────────────────────
// 창이 가려지거나 포커스가 없어도 프레임 속도를 낮추지 않게 한다.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('enable-gpu-rasterization');

const isMac = process.platform === 'darwin';
const os = require('os');

// ── 저장소 ─────────────────────────────────────────────────────
const dataDir = () => app.getPath('userData');
const scriptsDir = () => path.join(dataDir(), 'scripts');
const libFile = () => path.join(dataDir(), 'library.json');
const settingsFile = () => path.join(dataDir(), 'settings.json');

const DEFAULT_SETTINGS = {
  lang: 'ko',
  fontFamily: '',
  fontSize: 96,          // px
  lineHeight: 1.35,
  bold: false,
  textColor: '#ffffff',
  bgColor: '#000000',
  align: 'left',
  margin: 8,             // 좌우 여백 %
  markerPos: 33,         // 읽기 위치 표시선(화면 위에서 %)
  markerColor: '#ff3b30',
  markerStyle: 'tally',  // 표시선 모양: tally(왼쪽 빨간 막대) | band(띠 + 화살표)
  showMarker: true,
  mirrorH: false,
  mirrorV: false,
  speed: 10,             // 단계(-40..40)
  smooth: 0.25,          // 속도 변화 완화 시간(초)
  countdown: 3,
  displayId: null,       // 프롬프터를 띄울 모니터
  fullscreen: true,
  pixelSnap: true,       // 픽셀 단위 이동(글자 떨림 방지)
  evenSteps: false,      // 픽셀 단위 이동일 때 걸음 반복을 2프레임 이하로(박자 떨림 줄임, 속도는 0.5px/프레임 단위)
  window: null,          // 메인 창 위치·크기
};

// 설정값 형식·범위 검사 (잘못된 값은 버림)
const NUM_RANGE = {
  fontSize: [24, 300], lineHeight: [1, 3], margin: [0, 40], markerPos: [5, 90],
  speed: [-40, 40], smooth: [0.01, 2], countdown: [0, 10],
};
const COLOR_KEYS = ['textColor', 'bgColor', 'markerColor'];
function sanitizeSettings(patch) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in DEFAULT_SETTINGS) || k === 'window') continue;
    if (k in NUM_RANGE) {
      const n = Number(v);
      if (Number.isFinite(n)) out[k] = Math.min(NUM_RANGE[k][1], Math.max(NUM_RANGE[k][0], n));
    } else if (COLOR_KEYS.includes(k)) {
      if (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)) out[k] = v.toLowerCase();
    } else if (typeof DEFAULT_SETTINGS[k] === 'boolean') {
      out[k] = !!v;
    } else if (k === 'lang') {
      if (['ko', 'en', 'ja'].includes(v)) out[k] = v;
    } else if (k === 'align') {
      if (['left', 'center'].includes(v)) out[k] = v;
    } else if (k === 'markerStyle') {
      if (['tally', 'band'].includes(v)) out[k] = v;
    } else if (k === 'fontFamily') {
      if (typeof v === 'string') out[k] = v.slice(0, 120);
    } else if (k === 'displayId') {
      out[k] = v == null ? null : Number.isFinite(Number(v)) ? Number(v) : null;
    }
  }
  return out;
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
// 쓰는 도중 꺼져도 파일이 깨지지 않게 임시 파일에 쓴 뒤 교체
function writeJsonAtomic(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}
function writeFileAtomic(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

let settings = { ...DEFAULT_SETTINGS };
let library = [];  // [{ id, title, updated }]

const newId = () => crypto.randomBytes(8).toString('hex');
const scriptPath = (id) => {
  if (!/^[a-f0-9]{16}$/.test(id)) throw new Error('잘못된 대본 ID');
  return path.join(scriptsDir(), id + '.rtf');
};

function saveLibrary() { writeJsonAtomic(libFile(), library); }

// 목록에 보여 줄 글자 수·예상 읽기 시간(분)
// 소리 내어 읽는 빠르기(대략, 1분에): 한글 280자 · 한자·가나 300자 · 영문 등 900자(약 150단어)
function statsOf(paras) {
  const text = rtf.toText(paras);
  const all = text.replace(/\s/g, '').length;
  const ko = (text.match(/[\uac00-\ud7a3\u3131-\u318e]/g) || []).length;
  const cj = (text.match(/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
  return { chars: text.length, mins: Math.round((ko / 280 + cj / 300 + Math.max(0, all - ko - cj) / 900) * 100) / 100 };
}
// 이어 읽기 위치 검사: { idx: 문단 번호, frac: 문단 안 비율, pct: 전체 진행률 } — 이상하면 버림
function cleanResume(r) {
  if (!r || typeof r !== 'object') return null;
  const idx = Math.floor(Number(r.idx)), frac = Number(r.frac), pct = Number(r.pct);
  if (!Number.isFinite(idx) || idx < 0 || idx > 1e6 || !Number.isFinite(frac) || !Number.isFinite(pct) || pct <= 0 || pct >= 100) return null;
  return { idx, frac: Math.min(1, Math.max(0, frac)), pct: Math.round(pct * 10) / 10 };
}
function setResume(id, r) {
  const item = library.find((s) => s.id === id);
  if (!item) return false;
  const clean = cleanResume(r);
  const before = JSON.stringify(item.resume || null);
  if (clean) item.resume = clean; else delete item.resume;
  if (JSON.stringify(item.resume || null) === before) return false;
  saveLibrary();
  sendMain('lib:changed', library);
  return true;
}
function saveSettings() { writeJsonAtomic(settingsFile(), settings); }

function initStore() {
  fs.mkdirSync(scriptsDir(), { recursive: true });
  const saved = readJson(settingsFile(), {});
  settings = { ...DEFAULT_SETTINGS, ...sanitizeSettings(saved), window: saved?.window || null };
  library = readJson(libFile(), null);
  if (!Array.isArray(library)) {
    library = [];
    // 첫 실행: 사용 안내 대본 하나를 만든다
    const sample = fs.readFileSync(path.join(__dirname, 'sample-ko.txt'));
    addScript('사용 안내', rtf.parseText(sample));
  }
  // 파일이 사라진 항목 정리
  library = library.filter((s) => s && typeof s.id === 'string' && (() => { try { return fs.existsSync(scriptPath(s.id)); } catch { return false; } })());
  // 1.0.3 이전 목록: 글자 수·읽기 시간 채우기, 이어 읽기 값 검사
  for (const s of library) {
    if (!Number.isFinite(s.chars) || !Number.isFinite(s.mins)) { try { Object.assign(s, statsOf(loadScript(s.id))); } catch { s.chars = 0; s.mins = 0; } }
    const r = cleanResume(s.resume); if (r) s.resume = r; else delete s.resume;
    if (!(Number(s.used) > 0)) delete s.used;
  }
  saveLibrary();
}

function addScript(title, paras) {
  const id = newId();
  writeFileAtomic(scriptPath(id), rtf.toRtf(paras));
  const item = { id, title: String(title || '제목 없음').slice(0, 200), updated: Date.now(), ...statsOf(paras) };
  library.push(item);
  saveLibrary();
  return item;
}

function loadScript(id) {
  return rtf.parseRtf(fs.readFileSync(scriptPath(id)));
}

// ── 창 ─────────────────────────────────────────────────────────
let mainWin = null;
let prompterWin = null;

function webPrefs() {
  return {
    preload: path.join(__dirname, 'preload.js'),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    backgroundThrottling: false,
    spellcheck: false,
  };
}

function createMainWindow() {
  const b = settings.window;
  mainWin = new BrowserWindow({
    width: b?.width || 1200,
    height: b?.height || 780,
    x: b?.x, y: b?.y,
    minWidth: 900, minHeight: 600,
    backgroundColor: '#16181d',
    title: 'Glide Prompter',
    show: false,
    webPreferences: webPrefs(),
  });
  // 저장된 위치가 지금 연결된 모니터 밖이면 가운데로
  if (b && !screen.getAllDisplays().some((d) => rectInside(b, d.workArea))) mainWin.center();
  mainWin.once('ready-to-show', () => mainWin.show());
  mainWin.loadFile(path.join(__dirname, 'renderer', 'control.html'));
  const remember = () => {
    if (!mainWin || mainWin.isDestroyed() || mainWin.isMinimized() || mainWin.isFullScreen()) return;
    settings.window = mainWin.getBounds();
    saveSettings();
  };
  mainWin.on('resized', remember);
  mainWin.on('moved', remember);
  mainWin.on('closed', () => {
    mainWin = null;
    if (prompterWin && !prompterWin.isDestroyed()) prompterWin.close();
  });
  guardNavigation(mainWin);
}

function rectInside(r, area) {
  const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
  return cx >= area.x && cx <= area.x + area.width && cy >= area.y && cy <= area.y + area.height;
}

function targetDisplay() {
  const all = screen.getAllDisplays();
  return all.find((d) => d.id === settings.displayId) || screen.getPrimaryDisplay();
}

function openPrompter(id, opts = {}) {
  const paras = loadScript(id);
  const item = library.find((s) => s.id === id);
  const payload = { id, paras, title: item?.title || '', settings, bench: !!opts.bench, resume: opts.bench ? null : cleanResume(item?.resume) };
  if (item && !opts.bench) { item.used = Date.now(); saveLibrary(); sendMain('lib:changed', library); }

  if (prompterWin && !prompterWin.isDestroyed()) {
    prompterWin.webContents.send('prompter:load', payload);
    prompterWin.show();
    prompterWin.focus();
    return;
  }
  const d = targetDisplay();
  const area = d.bounds;
  prompterWin = new BrowserWindow({
    x: area.x + Math.round(area.width * 0.1),
    y: area.y + Math.round(area.height * 0.1),
    width: Math.round(area.width * 0.8),
    height: Math.round(area.height * 0.8),
    backgroundColor: settings.bgColor || '#000000',
    title: 'Glide Prompter',
    show: false,
    autoHideMenuBar: true,
    webPreferences: webPrefs(),
  });
  prompterWin.setMenuBarVisibility(false);
  prompterWin.once('ready-to-show', () => {
    if (settings.fullscreen) {
      // 대상 모니터 전체를 덮는다
      prompterWin.setBounds(area);
      prompterWin.setFullScreen(true);
    }
    prompterWin.show();
    prompterWin.focus();
  });
  prompterWin.webContents.once('did-finish-load', () => prompterWin.webContents.send('prompter:load', payload));
  prompterWin.loadFile(path.join(__dirname, 'renderer', 'prompter.html'));
  prompterWin.on('closed', () => {
    prompterWin = null;
    sendMain('prompter:closed');
  });
  guardNavigation(prompterWin);
}

function sendMain(ch, ...args) {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(ch, ...args);
}

// 외부 링크로 이동하거나 새 창이 열리지 않게 막는다
function guardNavigation(win) {
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

// ── IPC ────────────────────────────────────────────────────────
function handle(ch, fn) {
  ipcMain.handle(ch, async (e, ...args) => {
    try { return { ok: true, value: await fn(e, ...args) }; } catch (err) { return { ok: false, error: String(err?.message || err) }; }
  });
}

function validParas(paras) {
  if (!Array.isArray(paras)) throw new Error('잘못된 대본 형식');
  return paras.map((p) => ({
    runs: (Array.isArray(p?.runs) ? p.runs : []).map((r) => ({
      text: String(r?.text ?? ''),
      color: typeof r?.color === 'string' && /^#[0-9a-f]{6}$/i.test(r.color) ? r.color.toLowerCase() : null,
      b: !!r?.b, i: !!r?.i, u: !!r?.u,
    })).filter((r) => r.text.length),
  }));
}

function registerIpc() {
  handle('lib:list', () => library);
  handle('lib:get', (e, id) => ({ item: library.find((s) => s.id === id), paras: loadScript(id) }));
  handle('lib:create', (e, title) => addScript(title, [{ runs: [] }]));
  handle('lib:save', (e, id, title, paras) => {
    const item = library.find((s) => s.id === id);
    if (!item) throw new Error('대본을 찾을 수 없습니다');
    const clean = validParas(paras);
    writeFileAtomic(scriptPath(id), rtf.toRtf(clean));
    if (typeof title === 'string' && title.trim()) item.title = title.trim().slice(0, 200);
    item.updated = Date.now();
    Object.assign(item, statsOf(clean));
    saveLibrary();
    return item;
  });
  handle('lib:delete', (e, id) => {
    const idx = library.findIndex((s) => s.id === id);
    if (idx < 0) return false;
    try { fs.unlinkSync(scriptPath(id)); } catch {}
    library.splice(idx, 1);
    saveLibrary();
    return true;
  });
  handle('lib:reorder', (e, ids) => {
    if (!Array.isArray(ids)) throw new Error('잘못된 순서');
    const map = new Map(library.map((s) => [s.id, s]));
    const next = ids.map((id) => map.get(id)).filter(Boolean);
    for (const s of library) if (!next.includes(s)) next.push(s);
    library = next;
    saveLibrary();
    return library;
  });
  handle('lib:import', async () => {
    const r = await dialog.showOpenDialog(mainWin, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Script', extensions: ['rtf', 'txt', 'RTF', 'TXT'] }, { name: 'All', extensions: ['*'] }],
    });
    if (r.canceled) return { added: [], failed: [] };
    return importFiles(r.filePaths);
  });
  handle('lib:importPaths', (e, paths) => importFiles(Array.isArray(paths) ? paths.map(String) : []));
  handle('lib:export', async (e, id) => {
    const item = library.find((s) => s.id === id);
    if (!item) throw new Error('대본을 찾을 수 없습니다');
    const safe = item.title.replace(/[\\/:*?"<>|]/g, '_');
    const r = await dialog.showSaveDialog(mainWin, {
      defaultPath: safe + '.rtf',
      filters: [{ name: 'RTF', extensions: ['rtf'] }, { name: 'Text', extensions: ['txt'] }],
    });
    if (r.canceled || !r.filePath) return null;
    const paras = loadScript(id);
    if (/\.txt$/i.test(r.filePath)) fs.writeFileSync(r.filePath, '\ufeff' + rtf.toText(paras), 'utf8');
    else fs.writeFileSync(r.filePath, rtf.toRtf(paras), 'latin1');
    return r.filePath;
  });

  // 창을 닫는 순간의 마지막 편집 저장(동기)
  ipcMain.on('lib:saveSync', (e, id, title, paras) => {
    try {
      const item = library.find((s) => s.id === id);
      if (item) {
        const clean = validParas(paras);
        writeFileAtomic(scriptPath(id), rtf.toRtf(clean));
        if (typeof title === 'string' && title.trim()) item.title = title.trim().slice(0, 200);
        item.updated = Date.now();
        Object.assign(item, statsOf(clean));
        saveLibrary();
      }
      e.returnValue = true;
    } catch { e.returnValue = false; }
  });

  handle('settings:get', () => settings);
  handle('settings:set', (e, patch) => {
    const clean = sanitizeSettings(patch);
    const langChanged = 'lang' in clean && clean.lang !== settings.lang;
    for (const k of Object.keys(clean)) settings[k] = clean[k];
    if (langChanged) buildMenu();
    saveSettings();
    if (prompterWin && !prompterWin.isDestroyed()) prompterWin.webContents.send('prompter:settings', settings);
    return settings;
  });
  handle('settings:reset', () => {
    const keep = { window: settings.window, lang: settings.lang };
    settings = { ...DEFAULT_SETTINGS, ...keep };
    saveSettings();
    if (prompterWin && !prompterWin.isDestroyed()) prompterWin.webContents.send('prompter:settings', settings);
    return settings;
  });

  handle('displays:list', () => {
    const primary = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().map((d, i) => ({
      id: d.id, index: i + 1, label: d.label || '', primary: d.id === primary,
      width: d.size.width, height: d.size.height, scale: d.scaleFactor,
      hz: d.displayFrequency || null,
    }));
  });

  handle('prompter:open', (e, id, opts) => { openPrompter(id, { bench: !!opts?.bench }); return true; });
  handle('bench:save', (e, report) => saveBench(report));
  ipcMain.on('bench:done', (e, r) => sendMain('bench:done', r));
  handle('prompter:close', () => { if (prompterWin && !prompterWin.isDestroyed()) prompterWin.close(); return true; });
  handle('app:info', () => ({ version: app.getVersion(), platform: process.platform, electron: process.versions.electron }));

  // 조작 창 → 프롬프터 명령 전달
  ipcMain.on('prompter:cmd', (e, cmd) => {
    if (prompterWin && !prompterWin.isDestroyed()) prompterWin.webContents.send('prompter:cmd', cmd);
  });
  // 프롬프터 → 조작 창 상태 전달
  ipcMain.on('prompter:status', (e, status) => sendMain('prompter:status', status));
  ipcMain.on('prompter:toggleFullscreen', () => {
    if (prompterWin && !prompterWin.isDestroyed()) prompterWin.setFullScreen(!prompterWin.isFullScreen());
  });
  // 프롬프터 → 이어 읽기 위치 저장(닫힐 때는 동기로)
  ipcMain.on('prompter:resume', (e, id, r) => { try { setResume(String(id), r); } catch {} });
  ipcMain.on('prompter:resumeSync', (e, id, r) => { try { setResume(String(id), r); } catch {} e.returnValue = true; });
  ipcMain.on('prompter:closeSelf', () => { if (prompterWin && !prompterWin.isDestroyed()) prompterWin.close(); });
  // 프롬프터에서 바뀐 속도·글자 크기를 설정에 반영
  ipcMain.on('prompter:persist', (e, patch) => {
    const clean = sanitizeSettings(patch);
    for (const k of ['speed', 'fontSize', 'mirrorH', 'mirrorV']) if (k in clean) settings[k] = clean[k];
    saveSettings();
    sendMain('settings:changed', settings);
  });
}


// ── 속도 테스트 결과 저장 ──────────────────────────────────────
// 저장 위치: 포터블 exe가 있는 폴더 → 실패하면 바탕화면 → 사용자 데이터 폴더
async function saveBench(report) {
  if (!report || !Array.isArray(report.results)) throw new Error('잘못된 결과');
  let display = null;
  if (prompterWin && !prompterWin.isDestroyed()) {
    const d = screen.getDisplayMatching(prompterWin.getBounds());
    display = { id: d.id, size: d.size, scaleFactor: d.scaleFactor, hz: d.displayFrequency, fullscreen: prompterWin.isFullScreen() };
  }
  let gpu = null;
  try {
    const info = await app.getGPUInfo('basic');
    gpu = { devices: (info.gpuDevice || []).map((g) => ({ active: !!g.active, vendorId: g.vendorId, deviceId: g.deviceId, driver: g.driverVersion })), feature: app.getGPUFeatureStatus() };
  } catch { gpu = { feature: app.getGPUFeatureStatus() }; }
  const env = {
    app: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome,
    os: `${os.type()} ${os.release()} ${os.arch()}`, cpu: os.cpus()[0]?.model, cores: os.cpus().length,
    memoryGB: Math.round(os.totalmem() / 1073741824), host: os.hostname(), display, gpu,
    displays: screen.getAllDisplays().map((d) => ({ size: d.size, scale: d.scaleFactor, hz: d.displayFrequency })),
  };
  const full = { time: new Date().toISOString(), env, ...report };
  const p2 = (n) => String(n).padStart(2, '0');
  const t = new Date();
  const stamp = `${t.getFullYear()}${p2(t.getMonth() + 1)}${p2(t.getDate())}_${p2(t.getHours())}${p2(t.getMinutes())}${p2(t.getSeconds())}`;
  const base = `speedtest_${stamp}_${os.hostname().replace(/[^\w-]/g, '')}`;
  const text = benchText(full);
  // 포터블 exe는 임시 폴더에 풀려 실행되므로 exe 위치는 PORTABLE_EXECUTABLE_DIR로만 알 수 있다.
  // 설치판(NSIS)·맥에서는 이 값이 없어 처음부터 바탕화면에 저장한다.
  const dirs = [process.env.PORTABLE_EXECUTABLE_DIR, app.getPath('desktop'), path.join(dataDir(), 'speedtests')].filter(Boolean);
  // 앞 위치에 못 쓰고 다음 위치로 넘어간 경우, 그 이유를 결과 파일과 화면에 남긴다
  // (1.0.2는 NAS 폴더에 쓰기가 실패해도 아무 표시 없이 바탕화면에 저장했다)
  const failed = [];
  for (const dir of dirs) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const withLog = failed.length ? { ...full, saveFallback: failed } : full;
      const txt = failed.length ? text + '\r\n\r\n' + fallbackText(failed) : text;
      fs.writeFileSync(path.join(dir, base + '.json'), JSON.stringify(withLog, null, 2), 'utf8');
      fs.writeFileSync(path.join(dir, base + '.txt'), '\ufeff' + txt, 'utf8');
      return { path: path.join(dir, base + '.txt'), failed };
    } catch (err) { failed.push({ dir, error: `${err.code || ''} ${err.message || err}`.trim() }); }
  }
  throw new Error(fallbackText(failed));
}

function fallbackText(failed) {
  return ['아래 위치에는 저장하지 못해 다음 위치로 넘어갔습니다:', ...failed.map((f) => `  ${f.dir} — ${f.error}`)].join('\r\n');
}

function benchText(r) {
  const L = [];
  L.push('Glide Prompter 속도 테스트 결과');
  L.push(`시각: ${new Date(r.time).toLocaleString('ko-KR')}`);
  L.push(`판정: ${!r.pass ? '불합격 (끊김 있음)' : r.warn ? '주의 (끊김은 없으나 일부 속도에서 걸음 크기가 고르지 않음)' : '합격 (끊김 없음)'}`);
  L.push('');
  L.push(`컴퓨터: ${r.env.host} / ${r.env.os} / ${r.env.cpu} (${r.env.cores}코어) / ${r.env.memoryGB}GB`);
  if (r.env.display) L.push(`프롬프터 모니터: ${r.env.display.size.width}×${r.env.display.size.height} @${r.env.display.scaleFactor}x / ${r.env.display.hz ? r.env.display.hz + 'Hz' : '주사율 알 수 없음'} / 전체화면 ${r.env.display.fullscreen ? '예' : '아니오'}`);
  const f = r.env.gpu?.feature || {};
  L.push(`GPU 가속: 합성 ${f.gpu_compositing || '-'} / 래스터 ${f.rasterization || '-'}`);
  L.push(`글자 크기 ${r.fontSize}px, 줄 높이 ${Math.round(r.lineHeightPx)}px, 화면 ${r.viewport.w}×${r.viewport.h}` +
    (r.viewport.screenW ? ` (모니터 ${r.viewport.screenW}×${r.viewport.screenH}${r.viewport.fullscreenOk === false ? ', 창이 모니터를 다 덮지 못한 채 측정' : ''})` : ''));
  L.push(`이동 방식: ${r.pixelSnap ? '픽셀 단위 이동(글자 선명)' + (r.evenSteps ? ' + 고른 걸음' : '') : '소수점 이동(기존 방식)'}`);
  L.push('');
  const pix = !!r.pixelSnap;
  const rule = r.warnRule || { spreadPct: 20, cadenceHz: 25 };
  L.push(`속도 | 초당 이동(목표→실제 px) | fps  | 측정 주사율 | 간격 흔들림(ms) | 최대 간격(ms) | 놓친 프레임 | ${pix ? '소수점 위치 프레임 | 걸음 반복 주기 | 프레임당 걸음(차이%)' : '이동 고르기(차이%)'} | 판정`);
  for (const x of r.results) {
    const ok = x.missedFrames <= 1 && (pix ? x.offGridFrames === 0 && x.stepPeriod > 0 : x.unevenPct < 3);
    const warn = ok && pix && x.stepSpreadPct >= rule.spreadPct && x.cadenceHz > 0 && x.cadenceHz < rule.cadenceHz;
    const tail = pix
      ? [String(x.offGridFrames).padStart(16), (x.stepPeriod ? `${x.stepPeriod}프레임(${x.periodMs}ms)` : '불규칙').padStart(14),
        (x.stepMaxPx != null ? `${x.stepMinPx}~${x.stepMaxPx}px(${x.stepSpreadPct}%)` : '-').padStart(18)]
      : [(x.unevenPct.toFixed(2) + '%').padStart(16)];
    L.push([String(x.step).padStart(4), `${x.pxPerSec}→${x.actualPxPerSec ?? '-'}`.padStart(18), x.fps.toFixed(1).padStart(5), (x.hz.toFixed(1) + 'Hz').padStart(10),
      x.jitterMs.toFixed(3).padStart(14), x.maxGapMs.toFixed(1).padStart(12), String(x.missedFrames).padStart(10), ...tail, !ok ? '불합격' : warn ? '주의' : '합격'].join(' | '));
  }
  L.push('');
  L.push(pix
    ? '합격 기준: 단계마다 6초 동안 놓친 프레임 1개 이하, 글자가 소수점 위치에 놓인 프레임 0개, 걸음이 일정한 주기로 정확히 반복'
    : '합격 기준: 단계마다 6초 동안 놓친 프레임 1개 이하, 프레임당 이동 거리 차이 3% 미만');
  if (pix) L.push(`주의 기준: 합격이지만 프레임당 걸음 크기 차이가 ${rule.spreadPct}% 이상이고 걸음 반복이 초당 ${rule.cadenceHz}회보다 느림 → 글자가 '툭툭' 끊겨 보일 수 있음 ("고른 걸음"을 켜면 줄어듦)`);
  return L.join('\r\n');
}

function importFiles(paths) {
  const added = [], failed = [];
  for (const p of paths) {
    try {
      const st = fs.statSync(p);
      if (!st.isFile() || st.size > 20 * 1024 * 1024) throw new Error('파일이 너무 크거나 올바르지 않습니다');
      const paras = rtf.parseFile(fs.readFileSync(p), p);
      added.push(addScript(path.basename(p).replace(/\.(rtf|txt)$/i, ''), paras));
    } catch (err) {
      failed.push({ path: p, error: String(err?.message || err) });
    }
  }
  return { added, failed };
}

// ── 메뉴 (맥에서 복사·붙여넣기 단축키가 동작하려면 Edit 메뉴가 필요) ──
function buildMenu() {
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    {
      label: ({ ko: '보기', ja: '表示' })[settings.lang] || 'View',
      submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' },
        ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' }])],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ── 시작 ───────────────────────────────────────────────────────
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWin) { if (mainWin.isMinimized()) mainWin.restore(); mainWin.focus(); }
  });
  app.whenReady().then(() => {
    initStore();
    registerIpc();
    buildMenu();
    // 글꼴 목록 읽기(Local Font Access) 허용, 그 밖의 권한은 거부
    session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(perm === 'local-fonts'));
    session.defaultSession.setPermissionCheckHandler((wc, perm) => perm === 'local-fonts');
    createMainWindow();
    screen.on('display-added', () => sendMain('displays:changed'));
    screen.on('display-removed', () => sendMain('displays:changed'));
    app.on('activate', () => { if (!mainWin) createMainWindow(); });
  });
  app.on('window-all-closed', () => { if (!isMac) app.quit(); });
}
