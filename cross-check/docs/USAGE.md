# CrossCheck 설치 및 실행

## 설치

`cross-check/` 디렉터리에서 실행해요. Python 3.12가 설치되어 있다면 첫 번째 명령어는 생략해도 돼요.

```sh
uv python install 3.12
uv sync --locked
uv run --locked python -m app.register_question --help
node gateway/scripts/build-sites.mjs
```

빌드는 로컬에 `gateway/dist/`를 생성해요. 등록 CLI의 실제 전송은 승인된 정식 Sites 주소와 자격 증명이 준비된 뒤 실행해요.

## 질문 등록

승인된 `chatgpt.site` 호스트 이름을 `CROSSCHECK_TRUSTED_SITES_HOST`, 같은 HTTPS 출처를 `CROSSCHECK_SITES_URL`로 설정해요. Sites 서비스 토큰과 등록 토큰은 터미널의 숨김 입력으로 사용하거나 각각 `CROSSCHECK_SITES_TOKEN`, `CROSSCHECK_REGISTRATION_TOKEN`으로 비밀 관리 도구에서 주입해요.

```sh
uv run --locked python -m app.register_question --question-file question.txt
```

B의 기본 모델은 Claude Sonnet 5.6이고 추론 강도는 `high`예요. `--provider gpt`를 붙이면 GPT-6.2 Sol의 `high`를 사용해요. 추론 강도는 `--reasoning-effort`로 바꿀 수 있어요.

`--question-file`을 생략하면 표준 입력의 끝까지 읽어요. 파일의 CRLF, 앞뒤 공백, 마지막 줄바꿈을 유지해요. 웹 검색을 허용하려면 `--web-search`를 붙여요.

등록 전에 선택한 Provider의 Worker가 대기 중이어야 해요. 등록이 성공하면 B는 다음 폴링에서 최대 12초 내에 Job을 청구할 수 있어요. 일반 Chat에서 `@CrossCheck`를 선택하고 CLI가 출력한 메시지 전체를 JSON 블록까지 붙여 넣어요. A는 독립 답변을 작성한 뒤 `crosscheck`로 같은 B Job의 결과를 기다려요. 저장된 B 답변은 완료 후 10분간 조회할 수 있어요. 등록 프로토콜 2를 사용하는 CLI와 Gateway를 함께 적용해야 해요. [Gateway 운영 연결 준비](../gateway/README.md#sites-빌드와-운영-연결)

일반 Chat에 질문 본문만 입력하면 등록 정보가 생기지 않아요. `crosscheck`에는 CLI가 발급한 `test_question_id`와 `registration_receipt`가 모두 필요해요. `original_question_unverified`가 반환됐으면 기존 등록의 CLI 출력 전체를 사용해요. 아직 등록하지 않은 질문은 CLI에서 먼저 등록해요.

## Worker

Mac에서 설치를 마쳤다면 `cross-check/`의 `init.sh`로 Worker를 백그라운드에서 관리해요.

```sh
./init.sh         # Claude로 시작
./init.sh gpt     # GPT로 시작
./init.sh status  # 실행 상태와 로그 경로 확인
./init.sh stop    # 실행 중인 Worker 종료
```

시작할 때 선택한 계정의 추가 유료 사용을 껐는지 확인하고, 토큰은 기존 macOS 키체인에서 읽어요. 터미널을 닫아도 Worker는 실행돼요. 로그의 기본 경로는 `~/.local/state/crosscheck/worker.log`예요. 실행 중에 Provider를 바꾸려면 먼저 `./init.sh stop`을 실행해요.

### 직접 실행

인증정보나 서버 연결 없이 도움말을 확인할 수 있어요.

```sh
uv run --locked python -m app.worker --help
```

Worker를 시작하려면 실행 프로세스에 아래 환경 변수를 전달해요. 두 토큰은 로컬 비밀 관리 도구에서 주입해요.

| 환경 변수 | 값 |
| --- | --- |
| `CROSSCHECK_TRUSTED_SITES_HOST` | 승인된 `chatgpt.site` 호스트 이름 |
| `CROSSCHECK_SITES_URL` | 승인된 호스트와 일치하는 HTTPS 주소 |
| `CROSSCHECK_SITES_TOKEN` | Sites 서비스 접근 토큰 |
| `CROSSCHECK_WORKER_TOKEN` | Worker 토큰, 소문자 16진수 64자 |
| `CROSSCHECK_PROVIDERS` | `gpt`, `claude`, `gpt,claude` 중 하나 |
| `CROSSCHECK_GPT_PLAN_CREDITS_DISABLED` | GPT를 선택했다면 계정에서 유료 크레딧을 끈 뒤 `1` |
| `CROSSCHECK_CLAUDE_USAGE_CREDITS_DISABLED` | Claude를 선택했다면 계정에서 추가 사용량을 끈 뒤 `1` |

두 크레딧 설정값은 사용자가 계정 설정을 확인했다는 뜻이에요. 실제 사용을 승인한 뒤 Worker를 실행하면 기존 로컬 구독 인증을 확인하고 Sites 큐 조회를 시작해요. `Ctrl+C`로 종료할 수 있어요.

```sh
uv run --locked python -m app.worker
```

## 테스트 및 코드 검사

```sh
uv run --locked pytest
uv run --locked ruff check app tests
uv run --locked ruff format --check app tests
node --test gateway/tests/*.test.mjs
git diff --check
```

Python 테스트는 모의 HTTP 전송, 합성 SDK 메시지, 로컬 하위 프로세스를 사용해요. Gateway 테스트는 Node.js의 `node:sqlite`로 로컬 큐 동작을 검증해요. 로컬 E2E는 등록 CLI의 전송 코드와 Python QueueClient·Worker를 Gateway Fetch 핸들러에 연결해요. 실행에는 `node:sqlite`를 지원하는 Node.js가 필요해요.
