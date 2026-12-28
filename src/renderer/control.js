'use strict';
/* global api, I18N */
const $ = (id) => document.getElementById(id);
const editor = $('editor');
const titleEl = $('title');

let S = {};              // 설정
let T = I18N.ko;
let library = [];
let currentId = null;
let dirty = false;
let saveTimer = 0;
let prompterOpen = false;
let prompterPlaying = false;
let speedTouchedAt = 0;

// ── 공통 ───────────────────────────────────────────────────────
const fmt = (s, o) => s.replace(/\{(\w+)\}/g, (m, k) => (k in o ? o[k] : m));
let toastTimer = 0;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}
async function guard(fn) {
  try { return await fn(); } catch (e) { toast(String(e.message || e)); return undefined; }
}

function applyLang() {
  T = I18N[S.lang] || I18N.ko;
  document.documentElement.lang = S.lang || 'ko';
  document.querySelectorAll('[data-t]').forEach((el) => { el.textContent = T[el.dataset.t] ?? el.dataset.t; });
  titleEl.placeholder = T.titlePlaceholder;
  $('keys').replaceChildren(...T.keys.map(([k, d]) => {
    const tr = document.createElement('tr');
    const a = document.createElement('td'); a.textContent = k;
    const b = document.createElement('td'); b.textContent = d;
    tr.append(a, b);
    return tr;
  }));
  const cd = $('countdown');
  cd.replaceChildren(...[0, 3, 5].map((n) => {
    const o = document.createElement('option');
    o.value = String(n); o.textContent = n ? `${n}${T.seconds}` : T.off;
    return o;
  }));
  cd.value = String(S.countdown ?? 3);
  updateSaveState();
  updateStartButton();
  updatePlayButton();
  renderFontOptions();
  renderDisplays();
  renderLibrary();   // 카드의 글자 수·읽기 시간·날짜도 새 언어로
}

// ── 대본 ↔ 편집기 변환 ─────────────────────────────────────────
function parasToEditor(paras) {
  const frag = document.createDocumentFragment();
  for (const para of paras) {
    const div = document.createElement('div');
    if (!para.runs.length || !para.runs.some((r) => r.text.length)) {
      div.appendChild(document.createElement('br'));
    } else {
      for (const r of para.runs) {
        if (!r.color && !r.b && !r.i && !r.u) { div.appendChild(document.createTextNode(r.text)); continue; }
        const span = document.createElement('span');
        span.textContent = r.text;
        if (r.color) span.style.color = r.color;
        if (r.b) span.style.fontWeight = 'bold';
        if (r.i) span.style.fontStyle = 'italic';
        if (r.u) span.style.textDecoration = 'underline';
        div.appendChild(span);
      }
    }
    frag.appendChild(div);
  }
  editor.replaceChildren(frag);
}

const BLOCK = new Set(['DIV', 'P', 'LI', 'UL', 'OL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'PRE', 'SECTION', 'ARTICLE', 'TR']);

function cssColorToHex(c) {
  if (!c) return null;
  if (/^#[0-9a-f]{6}$/i.test(c)) return c.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(c)) return '#' + [...c.slice(1)].map((x) => x + x).join('').toLowerCase();
  const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/i.exec(c);
  if (m) return '#' + [m[1], m[2], m[3]].map((v) => (+v).toString(16).padStart(2, '0')).join('');
  return null;
}

function formatOf(el, f) {
  const n = { ...f };
  const tag = el.tagName;
  if (tag === 'B' || tag === 'STRONG') n.b = true;
  if (tag === 'I' || tag === 'EM') n.i = true;
  if (tag === 'U') n.u = true;
  if (tag === 'FONT' && el.getAttribute('color')) n.color = cssColorToHex(el.getAttribute('color')) || n.color;
  const st = el.style;
  if (st) {
    if (st.color) n.color = cssColorToHex(st.color) || n.color;
    if (st.fontWeight) n.b = st.fontWeight === 'bold' || +st.fontWeight >= 600;
    if (st.fontStyle) n.i = st.fontStyle === 'italic';
    if (st.textDecorationLine || st.textDecoration) n.u = /underline/.test(st.textDecorationLine || st.textDecoration);
  }
  return n;
}

function editorToParas() {
  const paras = [];
  let cur = null;
  const ensure = () => { if (!cur) { cur = { runs: [] }; paras.push(cur); } };
  const add = (text, f) => {
    ensure();
    const color = f.color && f.color !== '#ffffff' ? f.color : null;
    const last = cur.runs[cur.runs.length - 1];
    if (last && last.color === color && last.b === !!f.b && last.i === !!f.i && last.u === !!f.u) last.text += text;
    else cur.runs.push({ text, color, b: !!f.b, i: !!f.i, u: !!f.u });
  };
  const walk = (node, f) => {
    for (const ch of node.childNodes) {
      if (ch.nodeType === Node.TEXT_NODE) {
        const text = ch.data.replace(/\u200b/g, '');
        if (text) add(text, f);
      } else if (ch.nodeType === Node.ELEMENT_NODE) {
        if (ch.tagName === 'BR') { ensure(); cur = null; continue; }
        const block = BLOCK.has(ch.tagName);
        if (block) cur = null;
        walk(ch, formatOf(ch, f));
        if (block) cur = null;
      }
    }
  };
  walk(editor, {});
  if (!paras.length) paras.push({ runs: [] });
  return paras;
}

// ── 대본 목록 ──────────────────────────────────────────────────
function fmtDate(ms) {
  try { return new Date(ms).toLocaleString(S.lang === 'en' ? 'en-US' : S.lang === 'ja' ? 'ja-JP' : 'ko-KR', { dateStyle: 'short', timeStyle: 'short' }); } catch { return ''; }
}

let dragId = null;
function renderLibrary() {
  const ul = $('lib');
  ul.replaceChildren(...library.map((s) => {
    const li = document.createElement('li');
    li.dataset.id = s.id;
    li.draggable = true;
    li.setAttribute('role', 'option');
    if (s.id === currentId) li.classList.add('active');
    const t = document.createElement('span'); t.className = 't'; t.textContent = s.title || T.untitled;
    const d = document.createElement('span'); d.className = 'd mono';
    const mins = Number(s.mins) || 0;
    d.textContent = `${fmt(T.chars, { n: (Number(s.chars) || 0).toLocaleString() })} · ${mins < 1 ? T.readTimeShort : fmt(T.readTime, { m: Math.round(mins).toLocaleString() })}`;
    const w = document.createElement('span'); w.className = 'd when'; w.textContent = fmtDate(Math.max(s.updated || 0, s.used || 0));
    li.append(t, d, w);
    const p = s.resume && s.resume.pct > 0 && s.resume.pct < 100 ? Math.max(1, Math.round(s.resume.pct)) : 0;
    if (p) {
      const rd = document.createElement('span'); rd.className = 'rd'; const bar = document.createElement('span'); bar.style.width = p + '%'; rd.append(bar);
      const rl = document.createElement('span'); rl.className = 'd mono rl'; rl.textContent = fmt(T.resumeLabel, { p });
      li.append(rd, rl);
    }
    li.addEventListener('click', () => selectScript(s.id));
    li.addEventListener('dblclick', () => startPrompter());
    li.addEventListener('dragstart', (e) => { dragId = s.id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/x-script', s.id); });
    li.addEventListener('dragover', (e) => { if (dragId) { e.preventDefault(); li.classList.add('drag-over'); } });
    li.addEventListener('dragleave', () => li.classList.remove('drag-over'));
    li.addEventListener('drop', async (e) => {
      li.classList.remove('drag-over');
      if (!dragId || dragId === s.id) return;
      e.preventDefault();
      e.stopPropagation();
      const ids = library.map((x) => x.id).filter((x) => x !== dragId);
      ids.splice(ids.indexOf(s.id), 0, dragId);
      dragId = null;
      const next = await guard(() => api.lib.reorder(ids));
      if (next) { library = next; renderLibrary(); }
    });
    li.addEventListener('dragend', () => { dragId = null; });
    return li;
  }));
  $('lib-empty').hidden = library.length > 0;
  const has = !!currentId;
  $('btn-export').disabled = !has;
  $('btn-delete').disabled = !has;
  $('btn-start').disabled = !has && !prompterOpen;
  $('btn-bench').disabled = !has;
  editor.contentEditable = has ? 'true' : 'false';
  titleEl.disabled = !has;
}

async function selectScript(id) {
  if (id === currentId) return;
  await flushSave();
  const r = await guard(() => api.lib.get(id));
  if (!r) return;
  currentId = id;
  titleEl.value = r.item?.title || '';
  parasToEditor(r.paras);
  editor.scrollTop = 0;
  dirty = false;
  updateSaveState();
  renderLibrary();
}

function markDirty() {
  dirty = true;
  updateSaveState();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 700);
}

let saving = null;
async function flushSave() {
  clearTimeout(saveTimer);
  if (saving) await saving;
  if (!dirty || !currentId) return;
  const id = currentId;
  const title = titleEl.value.trim() || T.untitled;
  const paras = editorToParas();
  dirty = false;
  updateSaveState(true);
  saving = api.lib.save(id, title, paras).then((item) => {
    const i = library.findIndex((s) => s.id === id);
    if (i >= 0) library[i] = item;
    renderLibrary();
  }).catch((e) => { dirty = true; toast(String(e.message || e)); }).finally(() => { saving = null; updateSaveState(); });
  await saving;
}

function updateSaveState(isSaving = false) {
  $('save-state').textContent = !currentId ? '' : isSaving ? T.saving : dirty ? T.unsaved : T.saved;
}

// ── 버튼 ───────────────────────────────────────────────────────
$('btn-new').addEventListener('click', async () => {
  await flushSave();
  const item = await guard(() => api.lib.create(T.untitled));
  if (!item) return;
  library.push(item);
  await selectScript(item.id);
  titleEl.focus();
  titleEl.select();
});

async function afterImport(r) {
  if (!r) return;
  library = await api.lib.list();
  if (r.added.length) { toast(fmt(T.imported, { n: r.added.length })); await selectScript(r.added[0].id); }
  renderLibrary();
  if (r.failed.length) toast(fmt(T.importFailed, { f: r.failed.map((x) => x.path.split(/[\\/]/).pop()).join(', ') }));
}
$('btn-import').addEventListener('click', async () => { await flushSave(); afterImport(await guard(() => api.lib.importDialog())); });

$('btn-export').addEventListener('click', async () => {
  if (!currentId) return;
  await flushSave();
  const p = await guard(() => api.lib.exportScript(currentId));
  if (p) toast(fmt(T.exported, { f: p }));
});

$('btn-delete').addEventListener('click', async () => {
  if (!currentId) return;
  const item = library.find((s) => s.id === currentId);
  if (!confirm(fmt(T.deleteConfirm, { t: item?.title || T.untitled }))) return;
  clearTimeout(saveTimer);
  dirty = false;
  const id = currentId;
  if (!(await guard(() => api.lib.remove(id)))) return;
  const idx = library.findIndex((s) => s.id === id);
  library.splice(idx, 1);
  currentId = null;
  editor.replaceChildren();
  titleEl.value = '';
  const next = library[Math.min(idx, library.length - 1)];
  if (next) await selectScript(next.id); else { updateSaveState(); renderLibrary(); }
});

// 파일 끌어 놓기
let dropDepth = 0;
window.addEventListener('dragenter', (e) => { if (e.dataTransfer.types.includes('Files')) { dropDepth++; document.body.classList.add('dropping'); } });
window.addEventListener('dragleave', (e) => { if (e.dataTransfer.types.includes('Files') && --dropDepth <= 0) { dropDepth = 0; document.body.classList.remove('dropping'); } });
window.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); });
window.addEventListener('drop', async (e) => {
  if (!e.dataTransfer.files.length) return;
  e.preventDefault();
  dropDepth = 0;
  document.body.classList.remove('dropping');
  await flushSave();
  afterImport(await guard(() => api.lib.importFiles(e.dataTransfer.files)));
});

// ── 편집기 ─────────────────────────────────────────────────────
editor.addEventListener('input', markDirty);
titleEl.addEventListener('input', markDirty);
titleEl.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); editor.focus(); } });
editor.addEventListener('paste', (e) => {
  // 외부 서식 없이 글자만 붙여 넣기
  e.preventDefault();
  const text = e.clipboardData.getData('text/plain');
  document.execCommand('insertText', false, text);
});
editor.addEventListener('drop', (e) => { if (e.dataTransfer.files.length) return; });
document.querySelectorAll('.tool').forEach((b) => b.addEventListener('mousedown', (e) => {
  e.preventDefault();  // 선택 영역 유지
  document.execCommand('styleWithCSS', false, true);
  document.execCommand(b.dataset.cmd, false, null);
  markDirty();
}));
document.querySelectorAll('.swatch').forEach((b) => b.addEventListener('mousedown', (e) => {
  e.preventDefault();
  document.execCommand('styleWithCSS', false, true);
  document.execCommand('foreColor', false, b.dataset.color);
  markDirty();
}));
window.addEventListener('keydown', (e) => {
  const mod = api.platform === 'darwin' ? e.metaKey : e.ctrlKey;
  if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); flushSave(); }
  if (mod && e.key === 'Enter') { e.preventDefault(); startPrompter(); }
});
window.addEventListener('beforeunload', () => {
  if (!dirty || !currentId) return;
  clearTimeout(saveTimer);
  dirty = false;
  api.lib.saveSync(currentId, titleEl.value.trim() || T.untitled, editorToParas());
});

// 편집 중이 아닐 때는 조작 창에서도 키보드로 프롬프터 조작
window.addEventListener('keydown', (e) => {
  if (!prompterOpen || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
  const t = e.target;
  if (t === editor || editor.contains(t) || t === titleEl || /^(SELECT|TEXTAREA|BUTTON)$/.test(t.tagName) || (t.tagName === 'INPUT' && t.type !== 'checkbox')) return;
  const big = e.shiftKey ? 5 : 1;
  if (e.code === 'Space') api.prompter.cmd({ type: 'toggle' });
  else if (e.code === 'ArrowDown') api.prompter.cmd({ type: 'speedDelta', value: big });
  else if (e.code === 'ArrowUp') api.prompter.cmd({ type: 'speedDelta', value: -big });
  else if (e.code === 'Home') api.prompter.cmd({ type: 'top' });
  else return;
  e.preventDefault();
});

// ── 프롬프터 ───────────────────────────────────────────────────
async function startPrompter() {
  if (prompterOpen && !currentId) { api.prompter.close(); return; }
  if (!currentId) return;
  await flushSave();
  await guard(() => api.prompter.open(currentId));
  prompterOpen = true;
  updateStartButton();
}
$('btn-bench').addEventListener('click', async () => {
  if (!currentId) return;
  await flushSave();
  if (prompterOpen) { await api.prompter.close(); await new Promise((r) => setTimeout(r, 400)); }
  await guard(() => api.prompter.open(currentId, { bench: true }));
  prompterOpen = true;
  updateStartButton();
});
api.prompter.onBenchDone((r) => {
  toast(fmt(T.benchToast, { r: !r.pass ? T.benchFail : r.warn ? T.benchWarn : T.benchPass, f: r.path || '-' }));
});

$('btn-start').addEventListener('click', () => {
  if (prompterOpen) api.prompter.close(); else startPrompter();
});
function updateStartButton() {
  const b = $('btn-start');
  b.textContent = prompterOpen ? T.stop : T.start;
  b.classList.toggle('on', prompterOpen);
  b.disabled = !currentId && !prompterOpen;
  $('btn-play').disabled = !prompterOpen;
  $('btn-top').disabled = !prompterOpen;
  $('seek').disabled = !prompterOpen;
  $('btn-bench').disabled = !currentId;
}
function updatePlayButton() { $('btn-play').textContent = prompterPlaying ? T.pause : T.play; }

$('btn-play').addEventListener('click', () => api.prompter.cmd({ type: 'toggle' }));
$('btn-top').addEventListener('click', () => api.prompter.cmd({ type: 'top' }));
let seeking = false;
$('seek').addEventListener('input', (e) => { seeking = true; api.prompter.cmd({ type: 'seek', value: e.target.value / 1000 }); });
$('seek').addEventListener('change', () => { seeking = false; });

api.prompter.onStatus((st) => {
  if (!prompterOpen) { prompterOpen = true; updateStartButton(); }
  if (st.playing !== prompterPlaying) { prompterPlaying = st.playing; updatePlayButton(); }
  if (!seeking) $('seek').value = String(Math.round(st.progress * 1000));
  // 슬라이더를 직접 움직인 직후에는 늦게 도착한 상태값으로 되돌리지 않는다
  if (st.step !== S.speed && performance.now() - speedTouchedAt > 600) { S.speed = st.step; syncInputs(['speed']); }
  $('perf').textContent = fmt(T.perf, { fps: st.fps.toFixed(1), hz: st.hz.toFixed(1), d: st.drops.toFixed(1) });
});
api.lib.onChanged((next) => {
  if (!Array.isArray(next)) return;
  library = next;   // 이어 읽기 위치·최근 사용 시각이 바뀜
  renderLibrary();
});
api.prompter.onClosed(() => {
  prompterOpen = false; prompterPlaying = false;
  updateStartButton(); updatePlayButton();
  $('perf').textContent = '';
  $('seek').value = '0';
});

// ── 설정 ───────────────────────────────────────────────────────
const RANGE_LABEL = {
  speed: (v) => String(v),
  fontSize: (v) => v + 'px',
  lineHeight: (v) => (+v).toFixed(2),
  margin: (v) => v + '%',
  markerPos: (v) => v + '%',
  smooth: (v) => (+v).toFixed(2) + (T.seconds || 's'),
};
const INPUTS = ['speed', 'fontSize', 'lineHeight', 'margin', 'bold', 'align', 'textColor', 'bgColor', 'fontFamily',
  'displayId', 'fullscreen', 'pixelSnap', 'evenSteps', 'mirrorH', 'mirrorV', 'showMarker', 'markerPos', 'markerColor', 'markerStyle', 'smooth', 'countdown', 'lang'];

function syncInputs(keys = INPUTS) {
  for (const k of keys) {
    const el = $(k);
    if (!el) continue;
    const v = S[k];
    if (el.type === 'checkbox') el.checked = !!v;
    else if (k === 'displayId') el.value = v == null ? '' : String(v);
    else el.value = v ?? '';
    const lab = $(k + '-val');
    if (lab && RANGE_LABEL[k]) lab.textContent = RANGE_LABEL[k](v);
  }
  updatePreview();
}

function readInput(k) {
  const el = $(k);
  if (el.type === 'checkbox') return el.checked;
  if (el.type === 'range') return +el.value;
  if (k === 'countdown') return +el.value;
  if (k === 'displayId') return el.value === '' ? null : +el.value;
  return el.value;
}

let setTimer = 0, setPatch = {};
function pushSetting(k, v) {
  S[k] = v;
  setPatch[k] = v;
  clearTimeout(setTimer);
  // 슬라이더를 끄는 동안 너무 자주 보내지 않도록 묶어서 전송
  setTimer = setTimeout(() => { const p = setPatch; setPatch = {}; guard(() => api.settings.set(p)); }, 60);
}

for (const k of INPUTS) {
  const el = $(k);
  el.addEventListener('input', () => {
    const v = readInput(k);
    if (k === 'speed') { speedTouchedAt = performance.now(); api.prompter.cmd({ type: 'speed', value: v }); }
    pushSetting(k, v);
    const lab = $(k + '-val');
    if (lab && RANGE_LABEL[k]) lab.textContent = RANGE_LABEL[k](v);
    if (k === 'lang') applyLang();
    updatePreview();
  });
}

function updatePreview() {
  const p = $('preview');
  p.style.background = S.bgColor;
  p.style.color = S.textColor;
  p.style.fontFamily = S.fontFamily ? `"${S.fontFamily.replace(/"/g, '')}", var(--ui)` : 'var(--ui)';
  p.style.fontWeight = S.bold ? '700' : '400';
}

$('btn-reset').addEventListener('click', async () => {
  if (!confirm(T.resetConfirm)) return;
  const s = await guard(() => api.settings.reset());
  if (s) { S = s; syncInputs(); applyLang(); }
});

api.settings.onChanged((s) => { S = { ...S, ...s }; syncInputs(['speed', 'fontSize', 'mirrorH', 'mirrorV']); });

// ── 글꼴 목록 ──────────────────────────────────────────────────
const FALLBACK_FONTS = ['Malgun Gothic', 'Apple SD Gothic Neo', 'AppleGothic', 'Nanum Gothic', 'NanumSquare', 'Noto Sans KR',
  'Pretendard', 'Gulim', 'Dotum', 'Batang', 'Arial', 'Helvetica Neue', 'Segoe UI', 'Verdana', 'Georgia',
  'Hiragino Sans', 'Yu Gothic', 'Meiryo', 'MS Gothic'];
let fontFamilies = null;
async function loadFonts() {
  try {
    if (typeof window.queryLocalFonts === 'function') {
      const list = await window.queryLocalFonts();
      const set = new Set(list.map((f) => f.family).filter(Boolean));
      if (set.size) fontFamilies = [...set].sort((a, b) => a.localeCompare(b));
    }
  } catch { /* 권한이 없으면 기본 목록 사용 */ }
  if (!fontFamilies) fontFamilies = FALLBACK_FONTS.filter((f) => document.fonts.check(`16px "${f}"`));
  renderFontOptions();
}
function renderFontOptions() {
  const sel = $('fontFamily');
  const fams = fontFamilies || [];
  const opts = [['', T.fontDefault], ...fams.map((f) => [f, f])];
  if (S.fontFamily && !fams.includes(S.fontFamily)) opts.push([S.fontFamily, S.fontFamily]);
  sel.replaceChildren(...opts.map(([v, t]) => { const o = document.createElement('option'); o.value = v; o.textContent = t; return o; }));
  sel.value = S.fontFamily || '';
}

// ── 모니터 ─────────────────────────────────────────────────────
let displays = [];
async function loadDisplays() { displays = (await guard(() => api.displays.list())) || []; renderDisplays(); }
function renderDisplays() {
  const sel = $('displayId');
  sel.replaceChildren(...displays.map((d) => {
    const o = document.createElement('option');
    o.value = String(d.id);
    o.textContent = `${d.index}: ${d.width}×${d.height}${d.hz ? ` ${Math.round(d.hz)}Hz` : ''}${d.primary ? ` (${T.primary})` : ''}`;
    return o;
  }));
  const found = displays.find((d) => d.id === S.displayId) || displays.find((d) => d.primary);
  if (found) sel.value = String(found.id);
}
api.displays.onChanged(loadDisplays);

// ── 탭 ─────────────────────────────────────────────────────────
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
  document.querySelectorAll('.tabpane').forEach((p) => { p.hidden = p.id !== 'tab-' + t.dataset.tab; });
}));

// ── 시작 ───────────────────────────────────────────────────────
(async () => {
  S = await api.settings.get();
  library = await api.lib.list();
  await loadDisplays();
  applyLang();
  syncInputs();
  renderLibrary();
  if (library.length) await selectScript(library[0].id);
  const info = await guard(() => api.appInfo());
  if (info) $('version').textContent = `v${info.version}`;
  loadFonts();
})();
