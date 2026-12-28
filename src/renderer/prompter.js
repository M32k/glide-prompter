'use strict';
/* global api, I18N */
// ─────────────────────────────────────────────────────────────
// 프롬프터 스크롤 엔진
//  · 위치 이동은 transform(translate3d)만 사용 → 레이아웃·페인트 없이 GPU 합성만 일어남
//  · 모니터 주사율을 실측해 프레임 간격을 일정하게 보정 → 60Hz에서도 매 프레임 같은 거리 이동
//  · 속도는 지수 완화로 바뀜 → 속도를 올리고 내릴 때 덜컥거리지 않음
// ─────────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);
const stage = $('stage');
const scroller = $('scroller');
const textEl = $('text');
const marker = $('marker');
const hud = $('hud');
const countEl = $('countdown');
const progressBar = $('progress-bar');

const MAX_STEP = 40;
const STEP_LINES_PER_SEC = 0.075;   // 1단계 = 초당 0.075줄

let S = null;            // 설정
let T = I18N.ko;
let lineH = 100;         // 줄 높이(px)
let viewH = window.innerHeight;
let maxY = 0;
let lastPainted = NaN;
let lastAnchor = null;     // 마지막으로 확인한 읽던 위치
let layoutDirty = false;

const eng = {
  y: 0,            // 현재 스크롤 위치(px)
  v: 0,            // 현재 속도(px/s)
  step: 10,        // 목표 속도 단계
  playing: false,
  nudge: 0,        // 휠·페이지 이동 남은 거리(부드럽게 소진)
  lastTs: 0,
  interval: 1000 / 60,   // 추정 프레임 간격(ms)
  deltas: [],
  countdownLeft: 0,
  ended: false,
  resumed: false,  // 이어 읽기로 연 뒤 아직 재생하지 않음(첫 재생에 카운트다운)
};
let curId = null, curBench = false, lastSentResume = '';

// 성능 측정
const perf = { frames: 0, drops: 0, since: performance.now(), fps: 0, dropsPerSec: 0, maxGap: 0, lastMaxGap: 0 };

// ── 대본 그리기 ────────────────────────────────────────────────
const HANGUL = /[\uac00-\ud7a3\u3131-\u318e]/;
const KANA = /[\u3040-\u30ff]/;

function renderScript(paras) {
  const frag = document.createDocumentFragment();
  for (const para of paras) {
    const div = document.createElement('div');
    div.className = 'p';
    const plain = para.runs.map((r) => r.text).join('');
    if (!plain.length) {
      div.textContent = '\u00a0';
    } else {
      // 한국어는 어절 단위 줄바꿈, 일본어·중국어는 글자 단위 줄바꿈
      if (HANGUL.test(plain)) div.classList.add('ko');
      if (KANA.test(plain)) div.lang = 'ja';
      for (const r of para.runs) {
        const span = document.createElement('span');
        span.textContent = r.text;
        if (r.color) span.style.color = r.color;
        if (r.b) span.style.fontWeight = '800';
        if (r.i) span.style.fontStyle = 'italic';
        if (r.u) span.style.textDecoration = 'underline';
        div.appendChild(span);
      }
    }
    frag.appendChild(div);
  }
  textEl.replaceChildren(frag);
}

// ── 설정 적용 ──────────────────────────────────────────────────
// 글자 배치에 영향을 주는 항목 — 이 값이 바뀔 때만 레이아웃을 다시 계산한다.
// (속도·색처럼 배치와 무관한 변경 때문에 재생 중 레이아웃 계산이 끼어들면 프레임이 밀린다)
const applied = {};
const LAYOUT_KEYS = ['fontFamily', 'fontSize', 'lineHeight', 'bold', 'margin', 'align', 'markerPos'];

// 표시선에 걸린 문단과 그 안의 위치를 기억 → 글자 크기·여백이 바뀌어도 읽던 곳이 표시선에 그대로 남는다
function captureAnchor() {
  const ps = textEl.children;
  if (!ps.length) return null;
  const base = ps[0].offsetTop;
  let lo = 0, hi = ps.length - 1;
  while (lo < hi) {               // 이진 탐색: offsetTop <= y 인 마지막 문단
    const mid = (lo + hi + 1) >> 1;
    if (ps[mid].offsetTop - base <= eng.y) lo = mid; else hi = mid - 1;
  }
  const el = ps[lo];
  const h = el.offsetHeight || 1;
  return { idx: lo, frac: clamp((eng.y - (el.offsetTop - base)) / h, 0, 1) };
}
function rememberAnchor() {
  if (!layoutDirty && maxY > 0) lastAnchor = captureAnchor();
}
function restoreAnchor(a) {
  const ps = textEl.children;
  if (!a || !ps[a.idx]) return;
  const base = ps[0].offsetTop;
  const el = ps[a.idx];
  eng.y = clamp(el.offsetTop - base + a.frac * el.offsetHeight, 0, maxY);
}

function applySettings(next, { keepPosition = true, force = false } = {}) {
  const layoutChanged = force || !S || LAYOUT_KEYS.some((k) => k in next && next[k] !== S[k]);
  // 새 스타일을 적용하기 전에(=지금 화면 기준으로) 읽던 위치를 기억해야 한다
  const anchor = layoutChanged && keepPosition && maxY > 0 ? captureAnchor() : null;
  S = { ...S, ...next };
  T = I18N[S.lang] || I18N.ko;
  // 바뀐 값만 다시 쓴다(같은 값이라도 다시 쓰면 긴 대본 전체 스타일 재계산이 생길 수 있음)
  const set = (k, v) => { if (applied[k] !== v) { applied[k] = v; document.documentElement.style.setProperty(k, v); } };
  const root = { setProperty: set };
  root.setProperty('--font', S.fontFamily ? `"${S.fontFamily.replace(/"/g, '')}", var(--fallback)` : 'var(--fallback)');
  root.setProperty('--size', S.fontSize + 'px');
  root.setProperty('--lh', String(S.lineHeight));
  root.setProperty('--fg', S.textColor);
  root.setProperty('--bg', S.bgColor);
  root.setProperty('--margin', S.margin + 'vw');
  root.setProperty('--weight', S.bold ? '700' : '400');
  root.setProperty('--align', S.align);
  root.setProperty('--marker', S.markerColor);
  root.setProperty('--marker-pos', S.markerPos + 'vh');
  if (document.body.style.background !== S.bgColor) document.body.style.background = S.bgColor;
  if (marker.hidden !== !S.showMarker) marker.hidden = !S.showMarker;
  const mcls = S.markerStyle === 'band' ? 'band' : 'tally';
  if (marker.className !== mcls) marker.className = mcls;
  const sx = S.mirrorH ? -1 : 1, sy = S.mirrorV ? -1 : 1;
  const tf = (sx === 1 && sy === 1) ? 'none' : `scale(${sx}, ${sy})`;
  if (applied.mirror !== tf) { applied.mirror = tf; stage.style.transform = tf; }
  if (typeof next.speed === 'number') eng.step = clampStep(next.speed);
  if (layoutChanged) {
    relayout(0);
    if (anchor) { restoreAnchor(anchor); lastPainted = NaN; paint(); }
    rememberAnchor();
  }
}

function relayout(ratio = 0) {
  viewH = window.innerHeight;
  lineH = S.fontSize * S.lineHeight;
  // 첫 줄이 표시선에 오도록 위 여백, 마지막 줄도 표시선까지 올라오도록 아래 여백
  const top = viewH * S.markerPos / 100;
  scroller.style.paddingTop = top + 'px';
  scroller.style.paddingBottom = Math.max(0, viewH - top - lineH) + 'px';
  marker.style.height = lineH + 'px';
  maxY = Math.max(0, scroller.offsetHeight - viewH);
  eng.y = clamp(ratio * maxY, 0, maxY);
  eng.ended = false;
  lastPainted = NaN;   // 높이가 바뀌었으니 진행 막대도 다시 그린다
  paint();
}

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const clampStep = (s) => clamp(Math.round(s), -MAX_STEP, MAX_STEP);

// ── 프레임 루프 ────────────────────────────────────────────────
function estimateInterval(delta) {
  // 비정상 값(창 이동, 일시 정지)은 제외하고 최근 간격의 중앙값으로 주사율 추정
  if (delta < 4 || delta > 60) return;
  const d = eng.deltas;
  d.push(delta);
  if (d.length > 90) d.shift();
  if (d.length >= 15) {
    const sorted = [...d].sort((a, b) => a - b);
    eng.interval = sorted[sorted.length >> 1];
  }
}

function frame(ts) {
  const frameStart = performance.now();
  requestAnimationFrame(frame);
  if (!S) return;   // 대본·설정을 받기 전(창이 막 열린 순간)
  if (!eng.lastTs) { eng.lastTs = ts; return; }
  let delta = ts - eng.lastTs;
  eng.lastTs = ts;
  estimateInterval(delta);

  // 프레임 시각 흔들림 보정: 간격의 정수배에 가까우면 정확히 정수배로 맞춘다.
  // 60Hz에서 16.4ms, 16.9ms처럼 흔들리는 값 대신 매번 16.67ms만큼 이동 → 이동 거리가 일정해 떨림이 없다.
  const k = delta / eng.interval;
  const n = Math.round(k);
  if (n >= 1 && Math.abs(k - n) < 0.3) delta = n * eng.interval;
  if (n >= 2) perf.drops += n - 1;
  delta = Math.min(delta, 100);  // 오래 멈췄다 돌아와도 크게 튀지 않게
  const dt = delta / 1000;

  perf.frames++;
  perf.maxGap = Math.max(perf.maxGap, ts - (perf.prevTs || ts));
  perf.prevTs = ts;

  // 카운트다운
  if (eng.countdownLeft > 0) {
    eng.countdownLeft -= dt;
    const shown = Math.ceil(eng.countdownLeft);
    if (eng.countdownLeft <= 0) { countEl.hidden = true; eng.playing = true; }
    else if (countEl.textContent !== String(shown)) countEl.textContent = String(shown);
  }

  // 속도 완화
  const target = eng.playing ? eng.step * STEP_LINES_PER_SEC * lineH : 0;
  const tau = Math.max(0.01, S.smooth);
  eng.v += (target - eng.v) * (1 - Math.exp(-dt / tau));
  if (!eng.playing && Math.abs(eng.v) < 0.5) eng.v = 0;

  let dy;
  if (S.pixelSnap) {
    // 픽셀 단위 이동: 매 프레임 정수 픽셀만큼만, 짧은 주기로 정확히 반복되는 걸음으로 움직인다
    const frames = Math.max(1, Math.min(6, n));
    dy = Math.sign(eng.v) * snapSteps(Math.abs(eng.v), frames) / dpr();
    if (!eng.playing && dy === 0 && Math.abs(eng.v) < 2) eng.v = 0;
  } else {
    dy = eng.v * dt;
  }
  // 휠·페이지 이동은 짧게 미끄러지듯 소진
  if (eng.nudge !== 0) {
    const part = eng.nudge * (1 - Math.exp(-dt / 0.09));
    const take = Math.abs(eng.nudge) < 0.5 ? eng.nudge : part;
    eng.nudge -= take;
    dy += take;
  }
  if (dy !== 0) {
    const before = eng.y;
    eng.y = clamp(eng.y + dy, 0, maxY);
    if (eng.y !== before + dy) eng.nudge = 0;   // 끝에 닿으면 남은 이동 취소
    if (eng.playing && eng.step > 0 && eng.y >= maxY) { eng.playing = false; eng.ended = true; showHud(T.end); }
    if (eng.playing && eng.step < 0 && eng.y <= 0) { eng.playing = false; showHud(T.start2); }
    paint();
    rememberAnchor();
  }
  if (benchRec) benchRec.push(ts, S.pixelSnap ? Math.round(eng.y * dpr()) / dpr() : eng.y, performance.now() - frameStart);
}

// ── 픽셀 단위 이동 ─────────────────────────────────────────────
// 글자를 소수점 위치에 두면 GPU가 두 픽셀 사이를 섞어 그려 글자 가장자리가 흐려진다.
// 스크롤 중에는 위치가 계속 바뀌므로 '또렷 ↔ 흐림'이 초당 수십 번 반복되어 글자가 떨려 보인다.
// 그래서 위치를 항상 화면 픽셀 경계에 맞추고, 속도는 '분자/분모' 꼴의 걸음으로 바꿔
// 예) 프레임당 4/3픽셀 → 1,1,2 / 1,1,2 … 처럼 짧은 주기로 정확히 반복되게 한다(불규칙한 덜컥임 방지).
const dpr = () => window.devicePixelRatio || 1;
const snap = { num: 0, den: 1, acc: 0 };

function quantizeRate(p, hz) {
  // p: 프레임당 이동(화면 픽셀). 걸음 반복 주기가 0.1초 이하가 되도록 분모 제한
  // (한 주기 안에서 이상적인 위치와의 차이는 1픽셀 미만 → 눈에 보이지 않음, 속도 오차 3% 이내)
  if (p < 1e-3) return { num: 0, den: 1 };
  // '고른 걸음'이 켜져 있으면 걸음 반복을 2프레임 이하로 묶는다(60Hz에서 30Hz 이상).
  // 1,2,1,2,2 처럼 12Hz로 반복되는 박자는 눈에 '툭툭'으로 보이지만, 30Hz 교대는 거의 보이지 않는다.
  // 대신 속도가 0.5픽셀/프레임 단위로 맞춰져 이웃 속도 단계가 같은 속도가 될 수 있다.
  const maxDen = S && S.evenSteps ? 2 : Math.max(2, Math.min(16, Math.round(hz / 10)));   // 60Hz→6, 120Hz→12, 144Hz→14
  let best = null;
  const consider = (num, den) => {
    if (num < 1) return;
    const err = Math.abs(num / den - p) / p;
    if (!best || err < best.err - 1e-9 || (Math.abs(err - best.err) <= 1e-9 && den < best.den)) best = { num, den, err };
  };
  for (let den = 1; den <= maxDen; den++) consider(Math.round(p * den), den);
  // 아주 느린 속도: N프레임마다 1픽셀(규칙적)
  if (p < 1 / maxDen) consider(1, Math.max(maxDen, Math.min(240, Math.round(1 / p))));
  return best || { num: 0, den: 1 };
}

function snapSteps(v, frames) {
  const hz = 1000 / eng.interval;
  const q = quantizeRate(v / hz * dpr(), hz);
  if (q.num !== snap.num || q.den !== snap.den) {
    // 걸음이 바뀌어도 진행 중이던 위상은 비율대로 이어 간다
    snap.acc = snap.den ? Math.floor(snap.acc * q.den / snap.den) : 0;
    snap.num = q.num; snap.den = q.den;
  }
  if (!snap.num) { snap.acc = 0; return 0; }
  let steps = 0;
  for (let i = 0; i < frames; i++) {
    snap.acc += snap.num;
    const s = Math.floor(snap.acc / snap.den);
    snap.acc -= s * snap.den;
    steps += s;
  }
  return steps;
}

function paint() {
  if (eng.y === lastPainted) return;
  lastPainted = eng.y;
  // 픽셀 단위 이동이 켜져 있으면 화면 픽셀 경계에 맞춰 그린다(휠 이동 등으로 생긴 소수점 정리)
  const shown = S && S.pixelSnap ? Math.round(eng.y * dpr()) / dpr() : eng.y;
  scroller.style.transform = `translate3d(0, ${-shown.toFixed(3)}px, 0)`;
  progressBar.style.transform = `scaleX(${maxY ? eng.y / maxY : 0})`;
}

// ── 조작 ───────────────────────────────────────────────────────
function togglePlay(force) {
  const want = typeof force === 'boolean' ? force : !(eng.playing || eng.countdownLeft > 0);
  if (!want) {
    eng.playing = false;
    eng.countdownLeft = 0;
    countEl.hidden = true;
    showHud(T.paused);
    saveResume();
    return;
  }
  if (eng.ended || eng.y >= maxY) { eng.y = 0; eng.ended = false; paint(); }
  if (eng.step === 0) eng.step = 1;
  const fromStart = eng.y === 0 || eng.resumed;
  eng.resumed = false;
  if (S.countdown > 0 && fromStart && eng.step > 0) {
    eng.countdownLeft = S.countdown;
    countEl.textContent = String(S.countdown);
    countEl.hidden = false;
  } else {
    eng.playing = true;
    showHud(speedLabel());
  }
}

function setStep(s, persist = true) {
  eng.step = clampStep(s);
  showHud(speedLabel());
  if (persist) persistSoon({ speed: eng.step });
}
const speedLabel = () => `${T.speed} ${eng.step > 0 ? '▼' : eng.step < 0 ? '▲' : '■'} ${Math.abs(eng.step)}`;

function setFontSize(px) {
  applySettings({ fontSize: clamp(Math.round(px), 24, 300) });
  showHud(`${T.fontSize} ${S.fontSize}px`);
  persistSoon({ fontSize: S.fontSize });
}

function jump(px) { eng.nudge += px; }
function goTo(y) { eng.nudge = 0; eng.y = clamp(y, 0, maxY); eng.ended = false; paint(); rememberAnchor(); }

let persistTimer = 0, persistPatch = {};
function persistSoon(patch) {
  Object.assign(persistPatch, patch);
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => { api.prompter.persist(persistPatch); persistPatch = {}; }, 400);
}

// ── 이어 읽기: 멈출 때 · 다른 대본을 열 때 · 창을 닫을 때 · 재생 중 15초마다 위치를 보낸다 ──
function currentResume() {
  // 창이 닫히거나 숨는 도중(크기 0 등)에는 배치 값이 틀릴 수 있다 → 판단하지 않음(undefined)
  if (!(maxY > 0) || layoutDirty || window.innerHeight < 50 || window.innerWidth < 50 || !textEl.offsetHeight) return undefined;
  const pct = eng.y / maxY * 100;
  const nearEnd = eng.ended || pct >= 99.5 || maxY - eng.y < lineH * 2;   // 마지막 두 줄 안이면 다 읽은 것으로
  const a = pct > 0.5 && !nearEnd ? captureAnchor() : null;
  return a ? { idx: a.idx, frac: Math.round(a.frac * 1e4) / 1e4, pct: Math.round(pct * 10) / 10 } : null;
}
function saveResume(sync = false) {
  if (!curId || curBench || benchRunning) return;
  const r = currentResume();
  if (r === undefined) return;
  const key = curId + JSON.stringify(r);
  if (key === lastSentResume) return;
  lastSentResume = key;
  if (sync) api.prompter.resumeSync(curId, r); else api.prompter.resume(curId, r);
}
setInterval(() => { if (eng.playing) saveResume(); }, 15000);

// 창을 닫을 때 아직 보내지 않은 설정 변경과 읽던 위치를 바로 보낸다
window.addEventListener('beforeunload', () => {
  saveResume(true);
  if (!Object.keys(persistPatch).length) return;
  clearTimeout(persistTimer);
  api.prompter.persist(persistPatch);
  persistPatch = {};
});

let hudTimer = 0;
function showHud(text) {
  hud.textContent = text;
  hud.classList.add('show');
  clearTimeout(hudTimer);
  hudTimer = setTimeout(() => hud.classList.remove('show'), 1400);
}

function command(c) {
  if (!S || (benchRunning && c?.type !== 'bench')) return;
  switch (c?.type) {
    case 'toggle': togglePlay(); break;
    case 'play': togglePlay(true); break;
    case 'pause': togglePlay(false); break;
    case 'speed': setStep(c.value); break;
    case 'speedDelta': setStep(eng.step + c.value); break;
    case 'top': goTo(0); break;
    case 'end': goTo(maxY); break;
    case 'pageDown': jump(viewH * 0.8); break;
    case 'pageUp': jump(-viewH * 0.8); break;
    case 'seek': goTo(clamp(+c.value || 0, 0, 1) * maxY); break;
    case 'fontDelta': setFontSize(S.fontSize + c.value); break;
    case 'bench': runBench(); break;
  }
}

window.addEventListener('keydown', (e) => {
  if (e.isComposing || !S) return;
  if (benchRunning) {           // 측정 중에는 다른 키를 막아 결과가 흐트러지지 않게
    if (e.code === 'Escape') { benchCancel = true; api.prompter.closeSelf(); }
    e.preventDefault();
    return;
  }
  const benchBox = document.getElementById('bench');
  if (!benchBox.hidden) { benchBox.hidden = true; e.preventDefault(); if (e.code === 'Escape') api.prompter.closeSelf(); return; }
  const big = e.shiftKey ? 5 : 1;
  let handled = true;
  switch (e.code) {
    case 'Space': case 'Enter': case 'NumpadEnter': if (!e.repeat) togglePlay(); break;
    case 'ArrowDown': case 'ArrowRight': setStep(eng.step + big); break;
    case 'ArrowUp': case 'ArrowLeft': setStep(eng.step - big); break;
    case 'PageDown': jump(viewH * 0.8); break;
    case 'PageUp': jump(-viewH * 0.8); break;
    case 'Home': goTo(0); break;
    case 'End': goTo(maxY); break;
    case 'Equal': case 'NumpadAdd': setFontSize(S.fontSize + 4); break;
    case 'Minus': case 'NumpadSubtract': setFontSize(S.fontSize - 4); break;
    case 'KeyM': applySettings({ mirrorH: !S.mirrorH }); persistSoon({ mirrorH: S.mirrorH }); showHud(T.mirrorH); break;
    case 'KeyV': applySettings({ mirrorV: !S.mirrorV }); persistSoon({ mirrorV: S.mirrorV }); showHud(T.mirrorV); break;
    case 'KeyF': case 'F11': api.prompter.toggleFullscreen(); break;
    case 'Escape': api.prompter.closeSelf(); break;
    default:
      if (/^(Digit|Numpad)[0-9]$/.test(e.code)) {
        const d = +e.code.slice(-1);
        if (d === 0) togglePlay(false); else setStep(d * 3);
      } else handled = false;
  }
  if (handled) e.preventDefault();
});

window.addEventListener('wheel', (e) => {
  if (benchRunning || !S) { e.preventDefault(); return; }
  const unit = e.deltaMode === 1 ? lineH / 3 : e.deltaMode === 2 ? viewH : 1;
  jump(e.deltaY * unit * (S.mirrorV ? -1 : 1));
  e.preventDefault();
}, { passive: false });

// 클릭으로 재생·정지. 다른 창에서 막 넘어온 클릭(창 선택용)은 무시한다.
let focusedAt = 0;
window.addEventListener('focus', () => { focusedAt = performance.now(); });
window.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || benchRunning || !S) return;
  const benchBox = document.getElementById('bench');
  if (!benchBox.hidden) { benchBox.hidden = true; return; }
  if (performance.now() - focusedAt < 250) return;
  togglePlay();
});

// 마우스를 움직이지 않으면 커서 숨김
let cursorTimer = 0;
window.addEventListener('mousemove', () => {
  document.body.classList.remove('hide-cursor');
  clearTimeout(cursorTimer);
  cursorTimer = setTimeout(() => document.body.classList.add('hide-cursor'), 1500);
});

// 창 크기가 바뀌면 resize 이벤트가 오기 전에 이미 글자가 새 폭으로 다시 배치돼 있다.
// 그래서 크기가 바뀌기 전에 기억해 둔 위치(lastAnchor)로 되돌린다.
let resizeRaf = 0;
window.addEventListener('resize', () => {
  if (!S) return;   // 대본을 받기 전에는 다시 배치할 것이 없음
  if (window.innerHeight < 50 || window.innerWidth < 50) return;   // 닫히는 중·최소화: 읽던 위치를 건드리지 않음
  layoutDirty = true;
  cancelAnimationFrame(resizeRaf);
  resizeRaf = requestAnimationFrame(() => {
    const a = lastAnchor;
    relayout(0);
    if (a) { restoreAnchor(a); lastPainted = NaN; paint(); }
    layoutDirty = false;
    rememberAnchor();
  });
});

// ── 상태 보고(초당 10회) ──────────────────────────────────────
setInterval(() => {
  const now = performance.now();
  const sec = (now - perf.since) / 1000;
  if (sec >= 1) {
    perf.fps = perf.frames / sec;
    perf.dropsPerSec = perf.drops / sec;
    perf.lastMaxGap = perf.maxGap;
    perf.frames = 0; perf.drops = 0; perf.maxGap = 0; perf.since = now;
  }
  api.prompter.status({
    playing: eng.playing || eng.countdownLeft > 0,
    step: eng.step,
    progress: maxY ? eng.y / maxY : 0,
    fps: Math.round(perf.fps * 10) / 10,
    hz: Math.round(10000 / eng.interval) / 10,
    drops: Math.round(perf.dropsPerSec * 10) / 10,
    maxGap: Math.round(perf.lastMaxGap * 10) / 10,
    ended: eng.ended,
  });
}, 100);


// ─────────────────────────────────────────────────────────────
// 자동 속도 테스트: 속도를 단계별로 올리며 프레임을 측정하고 결과를 파일로 저장
// ─────────────────────────────────────────────────────────────
const BENCH_STEPS = [5, 10, 20, 30, 40];
const BENCH_SETTLE = 1.5;   // 속도가 안정될 때까지 기다리는 시간(초)
const BENCH_MEASURE = 6;    // 단계별 측정 시간(초)
let benchRec = null;
let benchRunning = false;
let benchCancel = false;

class FrameRecorder {
  constructor(max = 4000) { this.ts = new Float64Array(max); this.y = new Float64Array(max); this.js = new Float64Array(max); this.n = 0; }
  push(ts, y, js) { if (this.n < this.ts.length) { this.ts[this.n] = ts; this.y[this.n] = y; this.js[this.n] = js; this.n++; } }
}

const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (a) => { const b = [...a].sort((x, y) => x - y); return b.length ? b[b.length >> 1] : 0; };
const mean = (a) => a.reduce((x, y) => x + y, 0) / (a.length || 1);
const sd = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };
const pct = (a, p) => { const b = [...a].sort((x, y) => x - y); return b.length ? b[Math.min(b.length - 1, Math.floor(b.length * p))] : 0; };

function analyse(rec, step) {
  const n = rec.n;
  const gaps = [], moves = [], js = [];
  for (let i = 1; i < n; i++) {
    gaps.push(rec.ts[i] - rec.ts[i - 1]);
    moves.push(rec.y[i] - rec.y[i - 1]);
    js.push(rec.js[i]);
  }
  const interval = median(gaps);
  let missed = 0, longGaps = 0;
  for (const g of gaps) {
    const k = Math.round(g / interval);
    if (g > interval * 1.5) { missed += Math.max(1, k - 1); longGaps++; }
  }
  // 이동 거리 고르기: 정상 간격 프레임만 비교(놓친 프레임은 따로 셈)
  const okMoves = moves.filter((m, i) => gaps[i] <= interval * 1.5);
  const mv = mean(okMoves);
  let unevenPct = mv ? (sd(okMoves) / mv) * 100 : 0;
  // 픽셀 단위 이동: 화면 픽셀 경계를 벗어난 프레임 수, 걸음 반복 주기
  const d = dpr();
  let offGrid = 0;
  for (let i = 0; i < n; i++) if (Math.abs(rec.y[i] * d - Math.round(rec.y[i] * d)) > 1e-6) offGrid++;
  let period = 0;
  if (S.pixelSnap) {
    // 놓친 프레임이 있으면 그 앞뒤로 구간을 나눠 각 구간에서 주기를 확인한다
    // (1.0.2까지는 놓친 프레임이 1개만 있어도 주기 계산을 건너뛰어, 기준상 합격인데 '불규칙·불합격'으로 나왔다)
    const segs = [];
    let cur = [];
    moves.forEach((m, i) => {
      if (gaps[i] > interval * 1.5) { if (cur.length) segs.push(cur); cur = []; return; }
      cur.push(Math.round(m * d));
    });
    if (cur.length) segs.push(cur);
    const longest = Math.max(0, ...segs.map((x) => x.length));
    const periodic = (st, P) => {
      let sum = 0; for (let i = 0; i < P; i++) sum += st[i];
      let w = sum;
      for (let i = P; i < st.length; i++) { w += st[i] - st[i - P]; if (w !== sum) return false; }
      return true;
    };
    for (let P = 1; P <= 240 && !period; P++) {
      if (longest < P * 3) break;
      // 주기를 판단할 만큼 긴 구간(주기의 3배 이상)이 모두 같은 주기로 반복되어야 한다
      if (segs.filter((x) => x.length >= P * 3).every((x) => periodic(x, P))) period = P;
    }
    // 주기 단위로 보면 이동이 완전히 일정해야 한다 → 주기 묶음 기준 차이
    if (period) unevenPct = 0;
  }
  // 프레임마다 실제로 움직인 픽셀 수(화면 픽셀) — 주기가 규칙적이어도 1,2,1,2,2 처럼 걸음 크기가 다르면 떨려 보인다.
  // (1.0.2까지는 주기가 규칙적이면 차이를 0으로 적어 이 떨림이 결과에 드러나지 않았다)
  const stepPx = okMoves.map((m) => Math.round(Math.abs(m) * d));
  const stepMin = stepPx.length ? Math.min(...stepPx) : 0;
  const stepMax = stepPx.length ? Math.max(...stepPx) : 0;
  const stepMean = mean(stepPx);
  const stepSpreadPct = S.pixelSnap && stepMean ? ((stepMax - stepMin) / stepMean) * 100 : 0;
  const cadenceHz = period ? 1000 / (period * interval) : 0;
  const secs = (rec.ts[n - 1] - rec.ts[0]) / 1000;
  return {
    mode: S.pixelSnap ? 'pixel' : 'subpixel',
    offGridFrames: offGrid,
    stepPeriod: period,
    periodMs: period ? +(period * interval).toFixed(1) : 0,
    stepMinPx: stepMin,
    stepMaxPx: stepMax,
    stepSpreadPct: +stepSpreadPct.toFixed(1),
    cadenceHz: +cadenceHz.toFixed(1),
    step,
    pxPerSec: Math.round(step * STEP_LINES_PER_SEC * lineH),
    actualPxPerSec: Math.round((rec.y[n - 1] - rec.y[0]) / ((rec.ts[n - 1] - rec.ts[0]) / 1000)),
    frames: n,
    seconds: +secs.toFixed(2),
    fps: +((n - 1) / secs).toFixed(2),
    hz: +(1000 / interval).toFixed(2),
    intervalMs: +interval.toFixed(3),
    jitterMs: +sd(gaps).toFixed(3),
    maxGapMs: +Math.max(...gaps).toFixed(2),
    missedFrames: missed,
    longGaps,
    movePerFrame: +mv.toFixed(3),
    unevenPct: +unevenPct.toFixed(2),
    jsMsP99: +pct(js, 0.99).toFixed(3),
  };
}

// 걸음 크기 차이가 이 비율 이상이면서 반복 박자가 이 주파수보다 느리면 '주의' (눈에 툭툭 끊겨 보일 수 있음)
const WARN_SPREAD_PCT = 20;
const WARN_CADENCE_HZ = 25;
function benchVerdict(r) {
  // 놓친 프레임 1개 이하 + (픽셀 단위 이동: 소수점 위치 0프레임·걸음이 규칙적으로 반복 / 기존 방식: 이동 차이 3% 미만)
  if (r.missedFrames > 1) return false;
  if (r.mode === 'pixel') return r.offGridFrames === 0 && r.stepPeriod > 0;
  return r.unevenPct < 3;
}
function benchWarn(r) {
  return benchVerdict(r) && r.mode === 'pixel' && r.stepSpreadPct >= WARN_SPREAD_PCT && r.cadenceHz > 0 && r.cadenceHz < WARN_CADENCE_HZ;
}
const verdictCell = (r) => benchWarn(r) ? `<td class="warn">${T.benchWarn}</td>`
  : `<td class="${benchVerdict(r) ? 'ok' : 'bad'}">${benchVerdict(r) ? T.benchPass : T.benchFail}</td>`;

// 전체 화면 전환이 끝나 창이 모니터를 정확히 덮을 때까지 기다린다(최대 3초).
// 1.0.2에서는 전환 도중에 측정을 시작해 화면 높이가 1079px로 기록되고 작업 표시줄이 보이는 경우가 있었다.
async function waitFullscreen() {
  if (!S.fullscreen) return true;
  const full = () => window.innerWidth === screen.width && window.innerHeight === screen.height;
  for (let i = 0; i < 30 && !full(); i++) await waitMs(100);
  if (full()) await waitMs(300);   // 전환 직후 한두 프레임은 흔들릴 수 있다
  return full();
}

async function runBench() {
  if (benchRunning) return;
  benchRunning = true;
  benchCancel = false;
  const saved = { step: eng.step, smooth: S.smooth };
  eng.countdownLeft = 0; countEl.hidden = true;
  // 대본이 짧으면 측정 중 끝에 닿지 않도록 반복해서 늘린다
  const need = BENCH_STEPS.reduce((a, s) => a + s * STEP_LINES_PER_SEC * lineH * (BENCH_SETTLE + BENCH_MEASURE), 0) + window.innerHeight;
  const orig = [...textEl.children];
  let guard = 0;
  while (maxY < need && orig.length && guard++ < 200) {
    for (const el of orig) textEl.appendChild(el.cloneNode(true));
    relayout(0);
  }
  goTo(0);
  const fullscreenOk = await waitFullscreen();
  if (fullscreenOk) relayout(0);   // 화면 크기가 바뀌었으면 여백·끝 위치 다시 계산
  goTo(0);
  await waitMs(1200);  // 처음 레이아웃·래스터가 끝날 때까지
  const viewport = { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio,
    screenW: screen.width, screenH: screen.height, fullscreenOk };
  const results = [];
  for (let i = 0; i < BENCH_STEPS.length && !benchCancel; i++) {
    const step = BENCH_STEPS[i];
    hud.textContent = `${T.benchRunning} ${i + 1}/${BENCH_STEPS.length} · ${T.speed} ${step}`;
    hud.classList.add('show');
    clearTimeout(hudTimer);
    eng.step = step;
    eng.playing = true;
    await waitMs(BENCH_SETTLE * 1000);
    benchRec = new FrameRecorder();
    await waitMs(BENCH_MEASURE * 1000);
    const rec = benchRec; benchRec = null;
    if (rec.n > 10) results.push(analyse(rec, step));
  }
  eng.playing = false;
  eng.step = saved.step;
  hud.classList.remove('show');
  // 늘린 대본 되돌리기
  while (textEl.children.length > orig.length) textEl.lastElementChild.remove();
  relayout(0);
  benchRunning = false;
  if (benchCancel) return;
  const report = { results, pass: results.length === BENCH_STEPS.length && results.every(benchVerdict),
    warn: results.some(benchWarn), warnRule: { spreadPct: WARN_SPREAD_PCT, cadenceHz: WARN_CADENCE_HZ },
    viewport, fontSize: S.fontSize, lineHeightPx: lineH,
    mirror: { h: S.mirrorH, v: S.mirrorV }, pixelSnap: !!S.pixelSnap, evenSteps: !!S.evenSteps, userAgent: navigator.userAgent };
  const savedTo = await api.prompter.saveBench(report).catch((e) => ({ error: String(e.message || e) }));
  showBenchResult(report, savedTo);
}

function showBenchResult(report, savedTo) {
  const box = document.getElementById('bench');
  const pix = !!report.pixelSnap;
  const rows = report.results.map((r) =>
    `<tr><td>${r.step}</td><td>${r.fps.toFixed(1)}</td><td>${r.jitterMs.toFixed(2)}</td><td>${r.maxGapMs.toFixed(1)}</td><td>${r.missedFrames}</td><td>${r.mode === 'pixel' ? (r.stepPeriod ? `${r.stepPeriod}${T.benchFrames} (${r.periodMs}ms)` : T.benchIrregular) : r.unevenPct.toFixed(2) + '%'}</td>${pix ? `<td>${r.stepMinPx}~${r.stepMaxPx}px (${r.stepSpreadPct}%)</td>` : ''}${verdictCell(r)}</tr>`).join('');
  const where = savedTo?.path ? `${T.benchSaved}<br><span class="path"></span>` : `${T.benchSaveFailed} <span class="err"></span>`;
  const head = !report.pass ? `<span class="bad">${T.benchFail}</span>` : report.warn ? `<span class="warn">${T.benchWarn}</span>` : `<span class="ok">${T.benchPass}</span>`;
  const notes = [];
  if (report.warn) notes.push(`<p class="note">${T.benchWarnNote}</p>`);
  if (!report.viewport.fullscreenOk && S.fullscreen) notes.push(`<p class="note">${T.benchNotFull}</p>`);
  if (savedTo?.failed?.length) notes.push(`<p class="note">${T.benchFallback}<br><span class="fail"></span></p>`);
  box.innerHTML = `<h2>${T.benchTitle} — ${head}</h2>
    <p>${T.benchDisplay}: ${report.results[0]?.hz ?? '-'}Hz · ${report.viewport.w}×${report.viewport.h} @${report.viewport.dpr}x · ${pix ? T.pixelSnap : T.subpixelMode}${pix && report.evenSteps ? ' · ' + T.evenSteps : ''}</p>
    <table><thead><tr><th>${T.speed}</th><th>fps</th><th>${T.benchJitter}</th><th>${T.benchMaxGap}</th><th>${T.benchMissed}</th><th>${pix ? T.benchPeriod : T.benchUneven}</th>${pix ? `<th>${T.benchSpread}</th>` : ''}<th></th></tr></thead><tbody>${rows}</tbody></table>
    ${notes.join('')}<p class="where">${where}</p><p class="hint">${T.benchClose}</p>`;
  const span = box.querySelector('.path');
  if (span) span.textContent = savedTo.path;   // 경로는 글자 그대로 표시
  const err = box.querySelector('.err');
  if (err) err.textContent = savedTo?.error || '';
  const fail = box.querySelector('.fail');
  if (fail) fail.textContent = savedTo.failed.map((f) => `${f.dir} — ${f.error}`).join('\n');
  box.hidden = false;
  api.prompter.benchDone({ pass: report.pass, warn: report.warn, path: savedTo?.path || null });
}

// 검증용 훅(개발 중 자동 테스트에서 사용)
window.__engine = { goTo, runBench, get benchRunning() { return benchRunning; }, eng, perf, captureAnchor: () => captureAnchor(), get maxY() { return maxY; }, get lineH() { return lineH; }, command };

// ── 시작 ───────────────────────────────────────────────────────
api.prompter.onLoad(({ id, paras, title, settings, bench, resume }) => {
  saveResume();   // 열려 있던 대본의 위치부터 저장
  curId = id || null; curBench = !!bench; lastSentResume = '';
  document.title = title ? `${title} — Glide Prompter` : 'Glide Prompter';
  S = settings;
  eng.step = clampStep(settings.speed);
  eng.playing = false; eng.countdownLeft = 0; countEl.hidden = true;
  renderScript(paras);
  applySettings(settings, { keepPosition: false, force: true });
  eng.resumed = false;
  if (resume && !bench && resume.pct > 0 && resume.pct < 100) {
    if (textEl.children[resume.idx]) restoreAnchor(resume); else eng.y = clamp(maxY * resume.pct / 100, 0, maxY);
    eng.resumed = eng.y > 0; lastPainted = NaN; paint(); rememberAnchor();
  }
  // 글꼴이 늦게 로드되면 높이가 바뀌므로 다시 계산
  document.fonts.ready.then(() => { const a = captureAnchor(); relayout(0); if (a) { restoreAnchor(a); lastPainted = NaN; paint(); } });
  document.getElementById('bench').hidden = true;
  if (bench) document.fonts.ready.then(() => setTimeout(runBench, 800));
  else showHud(eng.resumed ? T.resumeHud.replace('{p}', String(Math.max(1, Math.round(resume.pct)))) : T.hintKeys);
});
api.prompter.onSettings((s) => applySettings(s));
api.prompter.onCmd(command);
requestAnimationFrame(frame);
