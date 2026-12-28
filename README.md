# Glide Prompter

60Hz 모니터에서도 끊김 없이 흐르는 텔레프롬프터입니다.
PC판(윈도우·맥, Electron)과, 폰을 프롬프터 화면으로 쓰는 모바일판(단일 HTML 파일)이 있습니다.

| | 버전 | 위치 |
|---|---|---|
| PC판 (윈도우·맥) | 1.0.4 | 저장소 루트 (`src/`) |
| 모바일판 | 1.0.3 | [`mobile/Glide Prompter Mobile.html`](mobile/Glide%20Prompter%20Mobile.html) |

## 주요 기능

- **부드러운 스크롤**: `transform`만으로 움직이고, 모니터 주사율을 실측해 프레임 간격 흔들림을 보정합니다.
- **글자 선명하게**: 글자를 화면 픽셀 경계에 맞춰 움직여 흐려졌다 또렷해지는 떨림을 없앱니다. "고른 걸음"으로 느린 속도의 박자 떨림도 줄일 수 있습니다.
- **속도 테스트**: 속도 5→40을 단계별로 6초씩 재서 fps·놓친 프레임·걸음 크기를 판정하고 결과 파일로 저장합니다.
- **이어 읽기**: 닫거나 멈추면 대본마다 읽던 위치(문단 기준)를 기억하고, 다음에 그 자리부터 엽니다.
- **RTF·TXT**: 한국어(CP949)·일본어(Shift-JIS)·영어 RTF와 글자색을 그대로 읽고, RTF·TXT로 내보냅니다.
- **반사판용**: 좌우·상하 반전, 읽기 표시선(탤리 막대 / 띠 + 화살표), 카운트다운.
- **3개 언어 화면**: 한국어 · English · 日本語.

## 폴더 구조

```
├── package.json          # PC판 (Electron 45, electron-builder 26)
├── build/icon.png
├── src/
│   ├── main.js           # 창·대본 저장소·설정·IPC·속도 테스트 결과 저장
│   ├── preload.js        # 화면 쪽에 여는 API (contextIsolation, sandbox)
│   ├── rtf.js            # RTF ⇄ 대본 변환
│   ├── sample-ko.txt     # 첫 실행 안내 대본
│   └── renderer/
│       ├── control.*     # 조작 창 (목록·편집기·설정)
│       ├── prompter.*    # 프롬프터 창 (스크롤 엔진·속도 테스트)
│       ├── i18n.js       # 화면 문구 (ko/en/ja)
│       └── fonts/        # IBM Plex Sans KR · Mono (SIL OFL 1.1)
├── mobile/
│   └── Glide Prompter Mobile.html   # 모바일판: 파일 하나로 동작
└── docs/
    ├── 사용-설명서.md
    └── design/모바일-디자인-시안.html  # 디자인 시안 10개 + 조합 A·B
```

## PC판 실행·빌드

```bash
npm install
npm start                                   # 개발 실행

npx electron-builder --win portable --x64   # 윈도우 포터블 exe
npx electron-builder --win nsis --x64       # 윈도우 설치 파일 (윈도우에서 빌드)
npx electron-builder --mac dir --arm64 --x64  # 맥 (애플 실리콘·인텔)
```

결과물은 `dist/`에 생깁니다. 코드 서명 인증서가 없어서 처음 실행할 때 윈도우는 "추가 정보 → 실행", 맥은 "우클릭 → 열기"가 필요합니다. 자세한 내용은 [사용 설명서](docs/사용-설명서.md)를 보세요.

## 모바일판

`mobile/Glide Prompter Mobile.html`을 폰에서 열면 됩니다(설치 없음). 대본·설정은 브라우저 저장소에 남고, 설정의 **백업**으로 파일 하나에 저장했다가 다른 폰으로 옮길 수 있습니다.

## 디자인

조합 A "방송 벤토": 흑연색 바탕(`#17191c`), 빨간 탤리 강조(`#de2f2a`, 흰 글자 대비 4.6:1), 숫자·라벨은 고정폭 글꼴, 대본 목록은 칸 나눔 카드.

## 글꼴 라이선스

`src/renderer/fonts/`의 IBM Plex Sans KR · IBM Plex Mono는 SIL Open Font License 1.1을 따릅니다. 라이선스 전문은 같은 폴더의 `OFL-*.txt`에 있습니다. 모바일판에는 IBM Plex Mono 영문·숫자 부분만 들어 있습니다.

## 변경 기록

- **PC 1.0.4 · 모바일 1.0.3** — 방송 벤토 디자인, 이어 읽기, 목록에 글자 수·예상 읽기 시간, 표시선 모양 선택. 모바일 설정 스위치가 늘어나던 문제, 화면 언어로 읽기 시간을 계산하던 문제, 창을 닫는 순간 위치가 지워지던 문제, 프롬프터 창이 열리는 순간의 오류 수정.
- **PC 1.0.3 · 모바일 1.0.2** — 놓친 프레임이 있어도 걸음 주기를 찾도록 속도 테스트 판정 수정, 고른 걸음 옵션. 모바일판 추가(상하 반전, 백업·복원 포함).
- **PC 1.0.2** — 첫 공개본.
