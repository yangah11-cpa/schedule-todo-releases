# 일정 & 할일 프로그램 — 작업 인수인계

이 프로그램 수정은 어느 채팅에서든 아래 저장소를 불러오면 이어서 할 수 있습니다.

## 저장소
- GitHub: `yangah11-cpa/schedule-todo-releases`
- 작업 시작: 저장소를 세션에 추가(add_repo)하고 clone → 그 안에서 수정

## 구성 (한 저장소에 두 앱)
- **PC 앱** (Windows, Electron): `src/` 폴더
  - 메인: `src/main.js`, 프리로드: `src/preload.js`
  - 화면: `src/renderer/app.js`, `src/renderer/index.html`, `src/renderer/styles.css`
  - 기능 모듈: `src/calls.js`(통화 텍스트 변환), `src/ai.js`(AI 요약), `src/outlook.js`, `src/phonelink.js`(문자), `src/xlsx.js`·`src/sheetfile.js`·`src/xlsxwrite.js`(엑셀), `src/foreground.js`(Ctrl+Shift+E 일정 등록), `src/diarize.js`(화자 구분)
  - 공용 로직: `src/renderer/lib/*.js` (mailparse, audit, team, recur, lunar, dates 등)
- **휴대폰 앱** (PWA): `docs/` 폴더 (`docs/app.js`, `docs/index.html`, `docs/styles.css`, `docs/lib/*`)

## 현재 버전
- PC: **1.0.86** (`package.json`의 version)
- PWA: **1.6.5** (`docs/config.js`의 VERSION), 캐시 `st-pwa-v27` (`docs/sw.js`의 CACHE)

## 배포 방법
- **PC 앱**: 앱이 설치 폴더 대신 패치 폴더를 먼저 읽는 구조. 배포 =
  1. `src/`에서 코드 수정, `package.json`의 version 올림
  2. `src/`의 모든 파일 + `package.json`을 이 PC의 패치 폴더에 복사
     (desktop bridge의 device_commit_files 사용, 대상: `C:\Users\yanga\AppData\Roaming\일정할일\patch`)
  3. 사용자가 앱을 다시 켜면 반영 (main 프로세스가 바뀌면 완전히 껐다 켜야 함)
  4. GitHub에도 commit/push
- **휴대폰 앱(PWA)**: `docs/` 수정 → `docs/config.js`의 VERSION과 `docs/sw.js`의 CACHE 숫자 올림 → git push (GitHub Pages가 자동 배포, https://yangah11-cpa.github.io/schedule-todo-releases/)

## 주요 기능 (현재까지)
- 일정/할일, 구글 캘린더 연동, 음력 연간 반복, 반복 투두
- 메일(Outlook)·문자(Phone Link)·통화 녹음 요약 (업무/비업무 구분, AI 요약 선택)
- 통화 녹음 텍스트 변환(whisper) + 화자 구분, 같은 번호 기록 묶어 보기
- 팀 일정(엑셀 가져오기), 일정 참여자를 팀 일정에 반영
- 감사시간 탭 (계약목록·투입시간·담당이사 붙여넣기 → 프로젝트별 계산, 엑셀 내보내기)
- 메모 탭 (원노트식: 회사별 노트, 자유 글상자, 그림·첨부파일, 순서 변경)
- 테라코타→청록 테마

## 꼭 지킬 제약 (개인정보·보안)
- 내가 참여하지 않는 일정은 구글 캘린더에 등록하지 않음. 팀 데이터는 PC 로컬 + 드라이브 appDataFolder만.
- 메일·문자·통화·첨부는 PC/폰 안에서만 처리. 예외는 사용자가 켠 AI 요약(켠 이후 받은 것만, 개인정보 마스킹 기본 ON).
- 통화 텍스트·메모 첨부는 프로그램 데이터 폴더에만 저장(OneDrive 아님).
- API 키는 저장/기억하지 않음.
- 카카오톡 DB 복호화하지 않음.
