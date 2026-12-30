# AI-AX

AI를 실제 업무와 작업 흐름에 적용하는 AX 토이 프로젝트를 한곳에 모으는 저장소. 답변 교차 검증, 코드 검수 자동화 등

<br/>

## [`cross-check/`](cross-check/)

일반 ChatGPT의 최초 답변을 독립적으로 생성한 GPT 또는 Claude 답변 및 확인 가능한 근거와 비교하는 프로젝트. 두 번째 모델에는 최초 답변을 공유하지 않고 질문 원문과 실행 설정만 전달.

- [`app/`](cross-check/app/) — FastAPI 진입점, 검증 입력·결과 모델, 모델 호출과 타임아웃을 관리하는 오케스트레이터, GPT·Claude 연동 코드.
- [`tests/`](cross-check/tests/) — 입력·결과 검증, 모델 응답 처리, 오류·타임아웃 등 자동화 테스트.
- [`docs/`](cross-check/docs/)와 [`poc/`](cross-check/poc/) — 요구사항, 아키텍처, 평가 계획 및 Sites MCP·Cloudflare D1·Mac Worker 연동 실험 기록.
- [설치·실행 및 개발 현황](cross-check/README.md)

<br/>

## [`review-process/`](review-process/)

Codex 프롬프트를 `[심층]`으로 시작하면 작업 전 상태를 기록하고, 응답 완료 시 Git 변경분을 읽기 전용으로 검수하는 훅.

- **검수 후 처리** — P0·P1 지적은 재현과 수정을 요청한 뒤 자동 재검수하며 수정은 최대 세 번. P2·P3 지적은 화면과 결과 파일에 표시.
- **설치 및 기록** — 저장소 루트에서 `bash review-process/install.sh`로 훅 설치. 회차별 결과는 Codex 설정 디렉터리 아래 `deep-review-runs/`에 저장.
- [훅 활성화 및 사용 방법](review-process/README.md)

<br/>

## [`settings/`](settings/)

Codex 관련 개인 세팅

- [`codex-tui-notifications.sh`](settings/codex-tui-notifications.sh) — 작업 중 질문, 계획 모드 프롬프트, 승인 요청, 작업 완료에 터미널 벨 알림 설정.
- **실행** — 저장소 루트에서 `sh settings/codex-tui-notifications.sh` 실행. 기본 설정 파일은 `${CODEX_HOME:-$HOME/.codex}/config.toml`이며, 첫 번째 인자로 다른 파일 지정 가능. Python 3.11 이상 필요.
