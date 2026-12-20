'use strict';
// RTF ⇄ 대본 변환기 (외부 의존: iconv-lite)
// 대본 내부 표현: 문단 배열 [{ runs: [{ text, color, b, i, u }] }]
const iconv = require('iconv-lite');

// \fcharsetN → 코드페이지
const CHARSET_CP = {
  0: 'cp1252', 1: 'cp1252', 2: 'cp1252', 77: 'macroman',
  128: 'shift_jis', 129: 'cp949', 130: 'cp1361', 134: 'gbk', 136: 'big5',
  161: 'cp1253', 162: 'cp1254', 163: 'cp1258', 177: 'cp1255', 178: 'cp1256',
  186: 'cp1257', 204: 'cp1251', 222: 'cp874', 238: 'cp1250',
};

// 출력 문자가 없는 그룹(목적지)
const SKIP_DEST = new Set([
  'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer',
  'headerl', 'headerr', 'footerl', 'footerr', 'footnote', 'listtable', 'listoverridetable',
  'rsidtbl', 'generator', 'xmlnstbl', 'themedata', 'colorschememapping', 'latentstyles',
  'datastore', 'filetbl', 'revtbl', 'pgdsctbl', 'fldinst', 'bkmkstart', 'bkmkend',
  'mmathPr', 'wgrffmtfilter', 'pnseclvl', 'shppict', 'nonshppict', 'operator', 'author',
]);

function decodeBytes(bytes, cp) {
  if (!bytes.length) return '';
  const enc = iconv.encodingExists(cp) ? cp : 'cp1252';
  return iconv.decode(Buffer.from(bytes), enc);
}

/**
 * RTF 문자열(바이트를 latin1로 읽은 것)을 문단 배열로 변환
 * @param {Buffer|string} input
 */
function parseRtf(input) {
  const src = Buffer.isBuffer(input) ? input.toString('latin1') : String(input);
  if (!src.startsWith('{\\rtf')) throw new Error('RTF 형식이 아닙니다');

  const fonts = {};        // 글꼴 번호 → 코드페이지
  const colors = [null];   // 색 표 (0번 = 기본색)
  let ansiCp = 'cp1252';
  let defFont = 0;

  const paras = [];
  let runs = [];
  let pending = [];        // 디코딩 대기 중인 \'hh 바이트
  let pendingCp = 'cp1252';

  // 상태 스택
  let st = { font: null, color: 0, b: false, i: false, u: false, uc: 1, dest: null, skip: false };
  const stack = [];
  let ucSkip = 0;          // \uN 다음에 건너뛸 대체 문자 수

  const curCp = () => {
    const f = st.font ?? defFont;
    return fonts[f] || ansiCp;
  };
  const pushText = (raw) => {
    // 탭을 뺀 제어 문자(NUL 등)는 버린다
    const text = raw && raw.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
    if (!text) return;
    const color = st.color > 0 ? colors[st.color] || null : null;
    const last = runs[runs.length - 1];
    if (last && last.color === color && last.b === st.b && last.i === st.i && last.u === st.u) {
      last.text += text;
    } else {
      runs.push({ text, color, b: st.b, i: st.i, u: st.u });
    }
  };
  const flush = () => {
    if (pending.length) {
      pushText(decodeBytes(pending, pendingCp));
      pending = [];
    }
  };
  const endPara = () => {
    flush();
    paras.push({ runs });
    runs = [];
  };

  // 글꼴표·색표 파싱용 임시 상태
  let fontNo = null;
  let colorAcc = null;

  const n = src.length;
  let p = 0;
  while (p < n) {
    const c = src[p];
    if (c === '{') {
      flush();
      stack.push(st);
      st = { ...st };
      p++;
      // {\*\dest ...} 무시 가능한 목적지
      if (src.startsWith('\\*', p)) { st.skip = true; st.dest = '*'; p += 2; }
      continue;
    }
    if (c === '}') {
      flush();
      if (st.dest === 'fonttblentry' && fontNo != null) fontNo = null;
      p++;
      if (!stack.length) break;      // 최상위 그룹이 끝나면 문서 끝(뒤에 붙은 쓰레기 바이트 무시)
      st = stack.pop();
      if (!stack.length) break;
      continue;
    }
    if (c === '\\') {
      const nx = src[p + 1];
      if (nx === '\'') {
        const hex = src.substr(p + 2, 2);
        p += 4;
        if (ucSkip > 0) { ucSkip--; continue; }
        if (st.skip) continue;
        const cp = curCp();
        if (pending.length && pendingCp !== cp) flush();
        pendingCp = cp;
        pending.push(parseInt(hex, 16));
        continue;
      }
      if (nx === '\\' || nx === '{' || nx === '}') {
        p += 2;
        if (ucSkip > 0) { ucSkip--; continue; }
        if (!st.skip) { flush(); pushText(nx); }
        continue;
      }
      if (nx === '~') { p += 2; if (!st.skip) { flush(); pushText('\u00a0'); } continue; }
      if (nx === '-' || nx === '_') { p += 2; continue; }
      if (nx === '\r' || nx === '\n') { p += 2; if (!st.skip) endPara(); continue; }
      // 제어어
      const m = /^([a-zA-Z]{1,32})(-?\d{1,10})? ?/.exec(src.substr(p + 1, 48));
      if (!m) { p += 2; continue; }
      p += 1 + m[0].length;
      const word = m[1];
      const hasArg = m[2] !== undefined;
      const arg = hasArg ? parseInt(m[2], 10) : null;

      if (word === 'u') {
        // 유니코드 문자
        if (!st.skip) {
          flush();
          let code = arg < 0 ? arg + 65536 : arg;
          pushText(String.fromCharCode(code));
        }
        ucSkip = st.uc;
        continue;
      }
      ucSkip = 0;
      switch (word) {
        case 'ansicpg': ansiCp = 'cp' + arg; if (!iconv.encodingExists(ansiCp)) ansiCp = 'cp1252'; break;
        case 'mac': ansiCp = 'macroman'; break;
        case 'deff': defFont = arg; break;
        case 'uc': st.uc = arg; break;
        case 'fonttbl': st.dest = 'fonttbl'; st.skip = true; break;
        case 'colortbl': st.dest = 'colortbl'; st.skip = true; colorAcc = null; break;
        case 'f':
          if (st.dest === 'fonttbl' || st.dest === 'fonttblentry') { fontNo = arg; st.dest = 'fonttblentry'; }
          else { flush(); st.font = arg; }
          break;
        case 'fcharset':
          if (fontNo != null && CHARSET_CP[arg]) fonts[fontNo] = CHARSET_CP[arg];
          break;
        case 'red': case 'green': case 'blue':
          if (st.dest === 'colortbl') { colorAcc = colorAcc || { red: 0, green: 0, blue: 0 }; colorAcc[word] = arg; }
          break;
        case 'cf': flush(); st.color = arg || 0; break;
        case 'b': flush(); st.b = !hasArg || arg !== 0; break;
        case 'i': flush(); st.i = !hasArg || arg !== 0; break;
        case 'ul': flush(); st.u = !hasArg || arg !== 0; break;
        case 'ulnone': flush(); st.u = false; break;
        case 'plain': flush(); st.b = st.i = st.u = false; st.color = 0; break;
        case 'par': case 'line': if (!st.skip) endPara(); break;
        case 'tab': if (!st.skip) { flush(); pushText('\t'); } break;
        case 'emdash': if (!st.skip) { flush(); pushText('\u2014'); } break;
        case 'endash': if (!st.skip) { flush(); pushText('\u2013'); } break;
        case 'lquote': if (!st.skip) { flush(); pushText('\u2018'); } break;
        case 'rquote': if (!st.skip) { flush(); pushText('\u2019'); } break;
        case 'ldblquote': if (!st.skip) { flush(); pushText('\u201c'); } break;
        case 'rdblquote': if (!st.skip) { flush(); pushText('\u201d'); } break;
        case 'bullet': if (!st.skip) { flush(); pushText('\u2022'); } break;
        default:
          if (SKIP_DEST.has(word)) { st.skip = true; st.dest = word; }
      }
      continue;
    }
    if (c === '\r' || c === '\n') { p++; continue; }
    // 일반 텍스트
    if (st.dest === 'colortbl') {
      if (c === ';') {
        if (colorAcc) {
          const h = (v) => v.toString(16).padStart(2, '0');
          colors.push('#' + h(colorAcc.red) + h(colorAcc.green) + h(colorAcc.blue));
        } else if (colors.length > 1 || src.lastIndexOf('colortbl', p) > -1) {
          if (colors.length > 1) colors.push(null);
        }
        colorAcc = null;
      }
      p++;
      continue;
    }
    if (ucSkip > 0) { ucSkip--; p++; continue; }
    // 일반 텍스트 덩어리
    let q = p;
    while (q < n && src[q] !== '\\' && src[q] !== '{' && src[q] !== '}' && src[q] !== '\r' && src[q] !== '\n') q++;
    if (!st.skip) {
      const cp = curCp();
      if (pending.length && pendingCp !== cp) flush();
      pendingCp = cp;
      for (let k = p; k < q; k++) pending.push(src.charCodeAt(k) & 0xff);
    }
    p = q;
  }
  flush();
  if (runs.length) paras.push({ runs });

  // 첫 문단이 비어 있으면(문서가 \par로 시작) 유지, 끝 공백 문단만 정리
  while (paras.length > 1 && isEmptyPara(paras[paras.length - 1])) paras.pop();
  // 흰 글자색(기존 프롬프터용 기본색)은 "기본색"으로 취급
  for (const para of paras) {
    for (const r of para.runs) {
      if (r.color && /^#(ffffff|000000)$/i.test(r.color)) r.color = null;
    }
  }
  return paras;
}

function isEmptyPara(para) {
  return !para.runs.some((r) => r.text.trim());
}

/** 일반 텍스트 → 문단 배열 */
function parseText(input) {
  let text;
  if (Buffer.isBuffer(input)) {
    if (input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) text = input.slice(3).toString('utf8');
    else if (input[0] === 0xff && input[1] === 0xfe) text = iconv.decode(input.slice(2), 'utf16le');
    else if (input[0] === 0xfe && input[1] === 0xff) text = iconv.decode(input.slice(2), 'utf16be');
    else {
      text = input.toString('utf8');
      // UTF-8이 아니면 한국어 윈도우 기본 인코딩(CP949)으로 시도
      if (text.includes('\ufffd')) text = iconv.decode(input, 'cp949');
    }
  } else text = String(input);
  return text.replace(/\r\n?/g, '\n').split('\n').map((line) => ({
    runs: line ? [{ text: line, color: null, b: false, i: false, u: false }] : [],
  }));
}

/** 문단 배열 → RTF (모든 비 ASCII 문자는 \uN으로 저장하여 어떤 OS에서도 깨지지 않음) */
function toRtf(paras) {
  const colorList = [];
  for (const para of paras) for (const r of para.runs) {
    if (r.color && !colorList.includes(r.color.toLowerCase())) colorList.push(r.color.toLowerCase());
  }
  const esc = (s) => {
    let out = '';
    for (const ch of s) {
      const code = ch.codePointAt(0);
      if (ch === '\\' || ch === '{' || ch === '}') out += '\\' + ch;
      else if (ch === '\t') out += '\\tab ';
      else if (code < 0x80) out += ch;
      else if (code <= 0xffff) out += '\\u' + (code > 32767 ? code - 65536 : code) + '?';
      else {
        // 서로게이트 쌍
        const hi = 0xd800 + ((code - 0x10000) >> 10);
        const lo = 0xdc00 + ((code - 0x10000) & 0x3ff);
        out += '\\u' + (hi - 65536) + '?\\u' + (lo - 65536) + '?';
      }
    }
    return out;
  };
  let body = '';
  paras.forEach((para, idx) => {
    for (const r of para.runs) {
      const ci = r.color ? colorList.indexOf(r.color.toLowerCase()) + 1 : 0;
      const ctl = (ci ? '\\cf' + ci : '') + (r.b ? '\\b' : '') + (r.i ? '\\i' : '') + (r.u ? '\\ul' : '');
      // 제어어 뒤 구분용 공백은 제어어가 있을 때만 넣는다(없으면 본문 공백이 됨)
      body += '{' + (ctl ? ctl + ' ' : '') + esc(r.text) + '}';
    }
    if (idx < paras.length - 1) body += '\\par\n';
  });
  const ctbl = '{\\colortbl ;' + colorList.map((c) => {
    const v = parseInt(c.slice(1), 16);
    return `\\red${(v >> 16) & 255}\\green${(v >> 8) & 255}\\blue${v & 255};`;
  }).join('') + '}';
  return '{\\rtf1\\ansi\\ansicpg1252\\deff0\\uc1{\\fonttbl{\\f0\\fnil Arial;}}\n' + ctbl + '\n\\pard\\f0 ' + body + '\n}';
}

/** 문단 배열 → 일반 텍스트 */
function toText(paras) {
  return paras.map((p) => p.runs.map((r) => r.text).join('')).join('\n');
}

/** 파일 버퍼 → 문단 배열 (확장자/내용으로 판별) */
function parseFile(buf, name = '') {
  const head = buf.slice(0, 6).toString('latin1');
  if (head.startsWith('{\\rtf') || /\.rtf$/i.test(name)) return parseRtf(buf);
  return parseText(buf);
}

module.exports = { parseRtf, parseText, parseFile, toRtf, toText };
