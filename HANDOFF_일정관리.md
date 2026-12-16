# 일정 & 할일 — 인수인계 메모 (2026-12-16 기준, 1.0.108)

> 새 대화(프로젝트)에서 이 프로그램을 이어서 수정할 때 참고하는 문서입니다.
> **소스 원본은 GitHub 저장소**이고, 이 메모 + 저장소만 있으면 설치 파일 없이 이어갈 수 있습니다.

## 1. 개요
- **일정 & 할일**: 개인용 일정관리 + 할 일 관리 Windows 프로그램(Electron) 과 휴대폰용 PWA.
- 제작자: 양하승 (GitHub: `yangah11-cpa`).
- 전부 **개인/오프라인 중심**. 팀 데이터·메일·문자·통화·명함은 기본적으로 내 PC/폰에서만 처리.

## 2. 저장소 (소스 원본)
- GitHub: **`yangah11-cpa/schedule-todo-releases`**
- 새 대화에서: 이 저장소를 불러와(add_repo) 작업. 로컬 작업 경로는 보통 `/home/claude/schedule-todo-releases`.
- 구성:
  - `src/` — **PC 앱(Electron)**
    - `main.js`(메인 프로세스·IPC), `preload.js`(API 브리지), `ai.js`(AI 요약), `google.js`/`outlook.js`(캘린더·메일 연동), `phonelink.js`/`calls.js`(휴대폰 연결 문자·통화), `diarize.js`(통화 화자 구분), `sheetfile.js`/`xlsx.js`(엑셀 읽기), `xlsxwrite.js`(엑셀 쓰기), `icon.png`
    - `renderer/app.js` — **화면 로직 전체(가장 큰 파일, 핵심)**
    - `renderer/index.html`, `renderer/styles.css`
    - `renderer/lib/` — `audit.js`(감사시간), `mailparse.js`/`mailsum.js`(메일), `team.js`, `recur.js`(반복), `lunar.js`/`holidays.js`(음력·공휴일), `dates.js`, `gsync.js`
    - `vendor/` — 번들 라이브러리(용량 큼, 빌드에만 필요 / GitHub에 있음)
  - `docs/` — **휴대폰 PWA** (`app.js`, `index.html`, `styles.css`, `sw.js`, `config.js`, `manifest.webmanifest`, `icons/`). GitHub Pages로 배포됨: https://yangah11-cpa.github.io/schedule-todo-releases/
- `RELEASE_NOTES.md` — 버전별 변경 기록.

## 3. 현재 버전
- **PC 앱: 1.0.108** (`package.json`의 version)
- **PWA: 1.6.6** (`docs/config.js`의 VERSION, `docs/sw.js`의 CACHE=`st-pwa-v28`)

## 4. 배포 방법 (중요)
### PC 앱 — 패치 폴더 방식
앱은 설치본 위에 **패치 폴더**의 파일을 덮어써서 갱신됨.
1. `src/` 수정 후 `node --check`로 문법 확인.
2. 바뀐 파일을 `/mnt/user-data/outputs/patch/`로 복사(동일 경로 구조). 버전 올릴 땐 `package.json`의 version도 올리고 `RELEASE_NOTES.md`에 한 줄 추가.
3. `device_commit_files`로 PC의 **`C:\Users\yanga\AppData\Roaming\일정할일\patch\`** 아래 같은 경로로 써넣기(force 사용).
4. `git add -A && git commit && git push`.
- **메인 프로세스 변경**(main.js, preload.js, ai.js 등) → **앱 완전 종료 후 재시작**해야 적용.
- **렌더러만 변경**(renderer/*) → 앱 새로고침이면 적용.
- 배포엔 **PC 데스크톱 앱 연결**(기기 브리지) 필요. 설치 파일/인스톨러는 보관 불필요(소스에서 빌드되는 산출물).

### PWA — GitHub Pages
1. `docs/` 수정.
2. **`docs/config.js`의 VERSION**과 **`docs/sw.js`의 CACHE 이름**을 올림(갱신 반영을 위해 필수).
3. `git push` → GitHub Pages 자동 배포(1~2분). 휴대폰에서 새로고침/재실행하면 적용.

### Git 커밋 서명(끝에 붙임)
```
Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01FHRHQZQbSRJTX9bZ4ogidx
```

## 5. 기능 (탭 구성)
PC 앱 상단 탭: **📅 일정 · 📝 메모 · 👥 팀 일정 · ⏱ 감사시간 · 📇 연락처**
- **일정/할일**: 구글 캘린더 연동, 음력 연간 반복, 반복 투두. 일정 등록 시 제목 첫 단어(회사명)로 **이전 일정 장소 자동 채우기** + **연락처 근무지 주소 자동 채우기**(장소 비었을 때).
- **메일·문자·통화**(요약/일정 후보): 메일(Outlook/Gmail), 휴대폰 연결 문자·통화를 가져와 업무/비업무 분류, 일정 후보 추출. 발신 메일/번호를 **연락처와 대조해 이름·회사 자동 표시**. (휴대폰 PWA에서는 메일·문자·통화 탭 제거됨)
- **메모**(원노트 스타일): 회사별 노트, 글상자 자유 배치, 서식·체크박스·이미지·첨부. **그림 붙여넣기 시 원본 크기로 글상자 자동 확대.**
- **팀 일정**: 팀원 일정 공유(“팀 전체” 입력 시 전원 추가, 같은 회사 중복 제거).
- **감사시간**: 투입시간/담당이사/계약목록을 붙여넣기(머리글 자동 인식)→프로젝트 코드별 집계. 투입시간은 코드별 누적 업데이트. 숫자 열 너비 통일(90px), 합계·비율 행.
- **연락처**(명함첩): 리멤버 명함 엑셀 **불러오기(병합)** + 검색(다중 단어 AND, 강조) + 회사명 정렬(빈 회사 맨 아래) + 한 줄 목록(…) + 행 클릭 상세 + 셀 범위 복사. **Ctrl+F로 검색창 포커스.**
  - **자동화(상태줄 토글)**: ① 다운로드 폴더의 명함 파일(`개인명함첩_*`/`리멤버_명함_*`)을 명함 폴더로 **자동 이동(원본 삭제)**, ② 명함 폴더 지정(기본 `C:\Users\yanga\OneDrive\문서\명함`)의 최신 파일 **자동 반영(병합)**, ③ 반영 후 **최신 3개만 남기고 정리**. 스케줄: **매주 월요일 오후 1시**(앱 켜져 있으면 그때, 아니면 그 주 첫 실행 시).
- **AI 요약 사용량**: 통화/메일 요약은 Anthropic(Claude API) 사용. **API 키는 앱에 저장하지 않고 `%USERPROFILE%\OneDrive\문서\keys\keys.env`의 `ANTHROPIC_API_KEY`(Admin은 `ANTHROPIC_ADMIN_KEY`)를 그때그때 읽음(1.0.105~).** 메일 첨부(PDF·Word·HWP·엑셀) 글도 요약·일정 후보에 포함. 설정에 이번 달·누적 사용량, **충전액 입력 시 남은 잔액** 표시. (선택)Admin 키로 월 1회 실제 사용량 비교.

## 6. 지켜야 할 제약(개인정보·보안)
- **내가 참여하지 않는 일정은 구글 캘린더에 등록하지 않음.**
- 팀 데이터는 **PC 로컬 + 구글 드라이브 appDataFolder**에만.
- 메일/문자/통화/첨부는 **PC/폰에서만 처리**(사용자가 켠 AI 요약 예외 — 켠 이후 항목만, 마스킹 기본 ON).
- 통화 녹취·메모 첨부는 **프로그램 데이터 폴더(userData)**에, OneDrive 아님.
- **API 키는 저장·기억하지 않음.** 카카오톡 DB 복호화 안 함.
- **ERP(더존 iU)**: 인증 가로채기/재생이나 보호 캐시 추출(접근통제 우회) 금지. 공식 내보내기(엑셀) 등 정상 경로만.

## 7. 테스트
- 로컬 Electron 테스트 하네스(`etest/run-rd.js`, xvfb)로 스모크/스크린샷. `node --check`는 항상.
- 로직은 가능하면 순수 함수로 분리해 node 단위 테스트.
