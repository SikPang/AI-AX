# CrossCheck 설치 및 실행

## 설치

`cross-check/` 디렉터리에서 실행해요. Python 3.12가 설치되어 있다면 첫 번째 명령어는 생략해도 돼요.

```sh
uv python install 3.12
uv sync --locked
node gateway/scripts/build-sites.mjs
```

빌드는 로컬에 `gateway/dist/`를 생성해요. 배포 절차는 [Gateway 운영 연결 준비](../gateway/README.md#sites-빌드와-운영-연결)를 따라요.

## 질문하기

1. Mac에서 [Worker](#worker)를 실행해요.
2. 새 일반 Chat에서 **CrossCheck** 플러그인을 선택해요(`@CrossCheck`).
3. 질문을 평소처럼 입력해요.
4. ChatGPT가 도구 승인을 요청하면 허용해요.

ChatGPT는 같은 턴에서 `start_crosscheck` → 독립 답변 작성 → `crosscheck` 순서로 호출한 뒤, B의 답변과 근거를 확인하고 최종 답변을 보여 줘요. 등록 ID와 영수증은 도구 사이에서 ChatGPT가 전달하므로 직접 입력할 값은 없어요.

B의 기본 모델은 Claude Sonnet 5.6, 추론 강도는 `high`이고 웹 검색은 켜져 있어요. 바꾸려면 "GPT로 교차 검증해 줘", "추론 강도 medium으로", "웹 검색 없이 교차 검증해 줘"처럼 질문에 적어요. Worker가 12초 안에 작업을 가져가지 않으면 `worker_unavailable`이 돼요.

Claude의 웹 검색은 `WebSearch`를 사용해요. 검색 결과에서 확인할 수 있는 정보와 출처를 답변에 쓰며, 페이지 원문은 직접 열지 않아요.

B는 검색, 추론, 최종 답변 작성까지 최대 20분을 사용할 수 있어요. Claude와 GPT를 모두 사용하면 첫 모델은 최대 10분을 사용하고, 오류가 나거나 그 시간 안에 답하지 못하면 다른 모델이 남은 시간으로 같은 질문을 한 번 이어받아요. 추론 강도와 웹 검색 설정도 이어받으며, 결과에 전환 이유와 실제로 답한 모델이 표시돼요.

### 플랫폼 제약

- **도구 승인:** `start_crosscheck`는 질문을 저장하고 외부 모델에 보내는 쓰기 도구라서, ChatGPT가 기본적으로 승인을 요청해요. 승인 선택은 해당 대화에서만 기억할 수 있고 새 대화에서는 다시 물어요. `crosscheck`와 `get_crosscheck_result`는 읽기 전용으로 선언해요. [ChatGPT Developer mode 안내](https://developers.openai.com/api/docs/guides/developer-mode)
- **호출 순서:** Gateway는 도구 설명과 MCP `instructions`로 순서를 안내할 뿐, ChatGPT의 도구 호출을 강제할 수 없어요. 답변에 교차 검증 결과가 없으면 도구 호출 내역을 확인해요. 서버는 A의 답변이 제출되기 전에는 B의 결과를 주지 않지만, 제출한 답변이 B와 독립적으로 작성됐는지는 확인할 수 없어요.
- **질문 원문:** 서버는 `start_crosscheck`와 `crosscheck`의 질문이 같은지 검증해요. 사용자가 Chat에 입력한 문장과 같은지는 확인할 수 없어요.
- **맥락:** B는 질문 문장만 받아요. 이전 대화나 첨부 파일을 가리키는 질문은 B가 알 수 있도록 내용을 함께 적어요.
- **크기:** 질문은 UTF-8 8,192바이트, A의 최초 답변은 16,384바이트까지예요.
- **대기 시간:** Gateway는 한 번의 `crosscheck` 호출에서 최대 117초를 기다려요. Chat의 응답 대기가 먼저 끝나도 B는 같은 작업을 계속해요. 같은 대화에서 "CrossCheck 결과를 다시 가져와 줘"라고 요청하면 상태나 저장된 결과를 확인할 수 있어요. 결과는 완료 후 10분 동안 조회할 수 있어요.

### 선택: CLI 등록

`python -m app.register_question`은 개발과 진단용으로 남아 있어요. 일반 사용에는 필요 없어요. 사용법은 `--help`로 확인해요.

## Worker

Mac에서 설치를 마쳤다면 `cross-check/`의 `init.sh`로 Worker를 백그라운드에서 관리해요.

```sh
./init.sh         # Claude와 GPT를 함께 사용해 자동 전환 활성화
./init.sh claude  # Claude만 사용
./init.sh gpt     # GPT만 사용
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

Python 테스트는 모의 HTTP 전송, 합성 SDK 메시지, 로컬 하위 프로세스를 사용해요. Gateway 테스트는 Node.js의 `node:sqlite`로 로컬 큐 동작을 검증해요. 로컬 E2E는 Python QueueClient·Worker를 Gateway Fetch 핸들러에 연결해 `start_crosscheck` 경로와 CLI 등록 경로를 모두 실행해요. 실행에는 `node:sqlite`를 지원하는 Node.js가 필요해요.
