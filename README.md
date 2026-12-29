# ChatSweep

Windows와 macOS에서 오래된 Codex, Claude, OpenCode, Antigravity 대화와 캐시를 검사하는 Electron 앱입니다.

## 실행

Node.js 22.15 이상과 npm을 사용합니다. Codex 대화를 정리하려면 `codex delete --force <UUID>`를 지원하는 공식 CLI가 필요합니다.

```sh
npm install
npm start
npm test
npm run scan
npx electron . --cli scan --days 14 --keep 10 --json
npx electron . --capture capture.png
```

## 정리 기준

- 기본 보존 기간은 7일이며 도구별 최신 대화 3개를 항상 보존합니다. 고른 값은 다음 실행에도 유지됩니다. Claude는 파일 수정 시각과 마지막 메시지 중 최근 시각을 사용합니다.
- Codex는 `state_5.sqlite`의 대화 목록을 읽기 전용으로 열고 `recency_at_ms`와 업데이트 시각 중 최근 값을 사용합니다. 보관 대화도 함께 순위를 매깁니다. 고정, 쓰기 잠금, 최근 진행 중인 대화와 그 상위 대화는 보호합니다. DB를 확인할 수 없으면 파일 기반 추정치만 표시하고 Codex 대화 삭제를 차단합니다.
- 정리 버튼을 누르고 수량과 용량을 확인하면 다시 검사합니다. 링크, 변경된 항목, 인증 정보, 설정, 메모리는 건너뜁니다. 일반 파일은 휴지통으로 이동합니다. "휴지통을 거치지 않고 바로 삭제"를 켜면 사본 없이 지우며, 이 선택은 매번 새로 합니다.
- `codex exec`가 임시 폴더에서 실행하고 그 폴더가 이미 없어진 기록(이미지 생성 등 끝난 1회성 작업)은 "Codex 임시 작업 기록"으로 따로 묶어 1일이 지나면 정리합니다. 이 기록은 최신 대화 보존 순위에 넣지 않습니다.
- "앱 목록에 열려 있는 대화는 남기기"가 켜져 있으면 Claude, Codex, OpenCode 앱에서 보관하지 않은 대화는 기간이 지나도 남깁니다. 열린 Claude 대화에서는 오래된 보조 작업 기록만 정리합니다. 실행 중인 Claude 대화는 항상 남기고, 앱의 대화 목록을 읽지 못하면 Claude 대화를 정리하지 않습니다.
- OpenCode 터미널 대화는 `opencode session delete`로 지웁니다. 앱 대화는 삭제 명령이 없어 앱을 종료한 상태에서 DB의 대화를 지웁니다. 마지막에 DB를 압축합니다. 사본에는 대화 내용만 넣고 로그인 정보는 넣지 않습니다.
- Antigravity는 앱을 종료한 상태에서 대화 파일과 목록 항목을 함께 지웁니다. 목록 형식을 모르면 파일도 지우지 않습니다.
- Codex 하위 대화부터 각각 사본을 휴지통에 보낸 뒤 DB의 ID로 Codex에 삭제를 요청하고(`codex app-server` 하나로 이어서 처리하며, 지원하지 않는 버전에서는 `codex delete`) 삭제를 확인합니다. 다른 Codex 작업이 DB를 쓰는 중이면 삭제가 몇 분 걸릴 수 있어 5분까지 기다리고, 그 뒤에도 실제로 사라졌는지 다시 확인합니다. Codex 앱에 열려 있는 대화는 Codex가 삭제를 거부합니다. 사본에서 대화 내용을 복구할 수 있습니다. 앱 목록과 인덱스는 자동 복원되지 않습니다. 연결된 생성 이미지는 항목별로 제외할 수 있습니다.
- DB 추정치는 롤아웃 크기 비율로 나눈 기록 DB 사용량이며 정리 용량에 더하지 않습니다. 파티션 CacheStorage와 DB 압축은 기본 해제됩니다. 캐시와 압축은 해당 앱을 종료한 후에만 사용할 수 있습니다.
- 압축은 대화 정리 후 `state_5.sqlite`와 `thread_history_1.sqlite` 중 선택한 DB에만 실행합니다. 무결성 검사 후 여유 페이지를 단계적으로 반환하고 WAL을 체크포인트합니다.
- 결과는 다시 검사한 파일의 감소량입니다. 디스크 여유 공간은 휴지통을 비운 후에 달라질 수 있습니다. 로그는 Electron 사용자 데이터 폴더의 `cleanup.jsonl`에 기록됩니다.

## 테스트용 정리

실제 홈에서는 CLI 정리를 거부합니다. 아래 PowerShell 예제는 임시 홈, 가짜 CLI와 테스트용 SQLite DB를 사용합니다. 필요한 경우 `--compact`와 `--partition-cache`를 명시할 수 있습니다.

```powershell
$fixture = node scripts/fixture.js | ConvertFrom-Json
$oldPath = $env:Path
$oldHome = $env:CHATSWEEP_HOME
try {
  $env:CHATSWEEP_HOME = $fixture.home
  $env:Path = $fixture.bin + ';' + $oldPath
  npx electron . --cli clean --trash-dir $fixture.trashDir --json
} finally {
  $env:Path = $oldPath
  $env:CHATSWEEP_HOME = $oldHome
}
```

화면은 `npm run check:ui -- <임시 홈>`로 창을 띄우지 않고 확인합니다. `OUT` 환경 변수에 저장할 파일을 적으면 화면을 남깁니다.

## 빌드

- Windows에서 `npm run dist:win`을 실행하면 x64 NSIS 설치 파일과 포터블 실행 파일을 만듭니다.
- macOS에서 `npm run dist:mac`을 실행하면 arm64와 x64용 DMG 및 ZIP을 만듭니다.
- 서명과 배포 없이 `dist/`에 저장합니다. 아이콘은 `npm run icon`으로 SVG에서 다시 생성할 수 있습니다.
