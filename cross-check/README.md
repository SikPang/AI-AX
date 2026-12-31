# CrossCheck

실제 일반 ChatGPT의 최초 답변을 독립적인 GPT 또는 Claude 답변과 비교 검증하는 개인용 AI 엔지니어링 포트폴리오예요. 단일 모델의 답변을 그대로 신뢰하는 대신, 별도의 독립 답변과 확인 가능한 근거를 바탕으로 최초 결론을 유지하거나 수정하는 흐름을 목표로 해요.

**현재 우선순위는 일반 Chat에서 CrossCheck를 실제로 사용하는 흐름이에요.** 질문 등록 CLI, 비공개 Sites MCP Gateway·D1, Mac Worker를 사용해요. FastAPI 확장, React UI, PostgreSQL 이력 저장은 보류해요.

## 핵심 설계

- Agent A는 실제 일반 ChatGPT를 사용하고, Agent B는 선택된 GPT 또는 Claude를 새 요청·세션으로 실행해요.
- 질문을 등록하면 B의 Job이 즉시 큐에 들어가요. A는 독립 답변을 작성한 뒤 MCP로 같은 Job의 결과를 받아요.
- 사전 등록된 질문 원문과 설정만 B에 전달하며, A의 초안이나 결론을 공유하지 않아요.
- Provider별 인증과 호출 방식을 공통 인터페이스 뒤로 분리하고, Orchestrator에서 실행 예산과 결과 계약을 관리해요.
- 구독 인증 정보는 Mac의 로컬 실행 환경에만 보관해요.
- Worker의 큐 완료 확인과 Chat의 결과 수신을 별도 단계로 다뤄요. 완료 응답이 유실되면 Worker는 같은 결과 본문을 재전송해요.

### 우선 구현 경로

```mermaid
flowchart TD
    U["사용자"] --> L["Mac 등록 CLI"]
    U --> A["일반 ChatGPT · Agent A"]
    L --> S["Sites MCP Gateway"]
    A <-->|MCP| S
    S <--> D[("Cloudflare D1")]
    W["Mac Worker"] <-->|HTTPS · claim/status/complete| S
    subgraph Engine["실행 엔진"]
        O["Orchestrator"]
        G["GPTProvider"]
        C["ClaudeProvider"]
        O --> G
        O --> C
    end
    W --> O
    G --> GP["OpenAI Responses API"]
    C --> CP["Claude Agent SDK · 격리 실행"]
```

정식 Gateway는 PoC에서 검증한 Queue Client 계약을 유지해요. [Gateway 문서](gateway/README.md)에 역할별 인증 설정과 Sites의 Chat 신원 확인 항목을 기록했어요.

## 개발 진행 상황

| 일정 | 구현 내용 | 상태 |
| --- | --- | --- |
| Day 1 | 구독 기반 GPT·Claude 호출, Sites MCP·D1·Mac Worker 연동 PoC | 기술 타당성 검증 종료 |
| Day 2 | Python 3.12, uv, FastAPI, Pydantic, 테스트 환경 구성 | 완료 |
| Day 3 | 불변 Domain 모델, 입력·결과 검증, ProviderPort, MockProvider | 완료 |
| Day 4 | Orchestrator, 실행 예산, 취소 처리, 결과 계약 및 오류 보존 | 완료 |
| Day 5 | GPTProvider, HTTPX·SSE, ChatGPT OAuth 및 토큰 관리 | 구현·오프라인 검증 완료 |
| Day 6 | ClaudeProvider, Agent SDK, 구독 인증 확인, 프로세스 격리 및 JSON 통신 | 구현·오프라인 검증 완료 |
| Day 7 | Queue Client, Worker 실행 진입점, claim·complete 계약과 결과 재전송 검증 | 구현·오프라인 검증 완료 |
| Day 8 STEP 1–6 | Gateway 스키마, 등록·Job 생성, Claim·완료, 결과 복구 및 HTTP·MCP 진입점 | 구현·로컬 SQLite 검증 완료 |
| Day 8 STEP 7 | 데이터 보존 기한 적용, 명시적 취소, Worker 실행 상태 확인 및 정리 | 구현·로컬 검증 완료 |
| Day 8 전체 리뷰 | 정식 Gateway·D1·Worker 정합성, 입력 검증, 보존 기한, 응답 유실 복구 | 구현·로컬 E2E 검증 완료 |
| 운영 준비 | 등록 CLI, Sites 빌드 및 마이그레이션 패키징 | 로컬 검증 완료 |
| 비공개 운영 연결 | 새 Site·D1 배포, Chat 소유자와 등록 CLI·Worker의 소유 범위 연결 | 소유자 인증, 등록, 작업 수령·저장·재조회 확인 |
| 정식 GPT 운영 검증 | 수정된 GPTProvider로 구독 OAuth 요청 1회, 일반 Chat·운영 D1·Worker 기록 대조 | `b_complete`, A·B 답변 일치, 추가 추론 없이 같은 결과 재조회 확인 |
| 정식 Claude 운영 검증 | 개인 구독, 일반 Chat·운영 D1·Worker 기록 대조 | `b_complete`, A·B 답변 일치, 추가 Claude 세션 없이 저장 결과 재조회 확인 |
| Sites 만료 정리 | 질문 등록 성공 뒤 기존 정리 배치 실행 | 운영 D1에서 만료 암호문 제거와 유효한 메타데이터·신규 등록 보존 확인 |
| A·B 병렬 실행 | 등록에서 B Job을 생성하고, MCP에서 원문 검증 후 동일 Job 조회 | 정식 Site 버전 7 배포, 등록 프로토콜 2 연결 확인, GPT·Claude 운영 검증 진행 중 |

### 현재 구현된 기능

- **Domain:** 원문 및 UTF-8 8,192바이트 제한, Provider·모델 조합, 빈 context, 불변 모델, 성공·실패 결과 계약 검증.
- **Orchestrator:** Provider 선택, 비동기 실행·타임아웃·취소, 모델·추론 강도 및 웹 근거 검증, 원래 실패 원인 보존.
- **GPTProvider:** Responses API 직접 호출, SSE 이벤트 및 완료 판정, 텍스트 Delta 복원, 웹 근거 추출, 공식 OAuth와 로컬 토큰 저장·갱신.
- **ClaudeProvider:** Claude Agent SDK 0.2.192, 모델·effort 지원 여부 확인, 독립 세션·도구·환경 변수 격리, 공식 개인 구독 상태 확인, 자식 프로세스와 표준 입출력 기반 JSON 통신, 프롬프트 및 출력 경계 검증.
- **Queue Client·Worker** — 활성 Provider의 구독 인증을 확인한 뒤 Job을 수령해요. Claim 왕복 시간을 실행 예산에 반영하고, 결과 전송 시 같은 Job ID·Execution ID·본문을 마감 내 최대 세 번 보내요. 서버는 Job의 원자적 청구와 완료 멱등성을 담당해요.
- **Gateway** — 질문 등록과 Job 생성, 소유자 범위 내 Claim, 멱등 완료, 등록 ID 기반 MCP 결과 복구를 제공해요.
- **질문 등록 CLI** — UTF-8 원문과 Provider 옵션을 등록한 뒤 Chat에 붙여 넣을 메시지를 생성해요.

실제 보고하지 않은 모델·추론 강도·토큰 사용량을 임의로 추정하지 않으며, 웹 검색과 페이지 원문 조회를 별도로 기록해요.

## 검증 결과 및 한계

| 검증 | 결과 |
| --- | --- |
| 기존 PoC | 실제 일반 Chat에서 같은 턴 교차 검증 성공 6건 |
| 결과 유실 복구 추가 실험 | 격리 환경에서 동일 Job·실행 ID 재조회 및 중복 추론 방지 확인 |
| 정식 코드 Day 7 | pytest 426개, PoC 서버 테스트 19개, Ruff lint·format, `git diff --check` 통과 |
| Day 7 로컬 응답 유실 재현 | Python Worker와 PoC 서버 핸들러에서 claim 응답 유실·결과 전송 실패·완료 응답 유실을 재현해 모의 추론 1회와 동일 완료 본문 재전송 확인 |
| 정식 코드 Day 8 | pytest 505개, Gateway Node 76개, PoC 서버·복구 실험 25개, Ruff lint·format, `git diff --check` 통과. 모의 Provider E2E에서 응답 두 건 유실 후 같은 결과 복구 및 실행 1회 확인 |
| 정식 Gateway 운영 연결 | Sites 소유자 신원과 등록·Worker의 소유 범위 일치 확인. 운영 D1에서 Job과 실행 결과 저장 및 MCP 재조회 확인 |
| 정식 GPT 첫 운영 실행 (2026-12-31) | GPT-6.1 Sol, `low`, 웹 검색 꺼짐으로 1회 호출. HTTP 200 수신 후 `incomplete_response`를 저장했고, 재조회에서 같은 Job ID와 Execution ID를 반환. 첫 실행에서 B 답변을 확인하지 못함 |
| 정식 GPT 수정 후 재검증 (2026-12-31) | 같은 질문·옵션을 새로 등록해 GPT 1회 호출. 일반 Chat에서 A의 독립 답변과 B의 정상 답변이 모두 63으로 일치했고, A가 교차 검증 완료를 확인. 두 MCP 호출과 운영 D1·Worker에서 동일 Job ID·Execution ID 및 `b_complete` 확인 |
| 정식 Claude 첫 운영 실행 (2026-12-31) | Claude Sonnet 5.5, `low`, 웹 검색 꺼짐으로 개인 구독 SDK 세션 1회 실행. 운영 D1과 Worker, 일반 Chat 도구에서 동일 Job ID·Execution ID 및 `web_search_failed` 확인. B 답변 미확인 |
| 정식 Claude 오류 분류 수정 | 모의 SDK 이벤트 및 하위 프로세스 테스트로 웹 비활성 작업의 도구 위반·권한 거부와 웹 도구 자체 오류를 구분하는 진단 확인 |
| 정식 Claude 수정 후 재검증 (2026-12-31) | 같은 질문·옵션을 새로 등록해 개인 구독 SDK 세션 1회 실행. 일반 Chat, 운영 D1, Worker가 동일 Job ID·Execution ID 및 `model_call_failed`를 반환. Worker 진단은 `session_isolation_mismatch`, B 답변 미확인 |
| 정식 Claude 초기화 격리 수정 | 같은 공식 CLI의 로컬 모의 응답에서 내장 플러그인 4개로 인한 검증 실패를 재현하고, 세션별 비활성화 후 정상 완료 확인 |
| 정식 Claude 초기화 수정 후 운영 재검증 (2026-12-31) | 같은 질문과 설정으로 새 등록. 일반 Chat에서 A와 B의 답변이 모두 60이었고 `b_complete` 확인. 배포 Gateway의 D1, Worker, MCP 재조회에서 동일 Job ID·Execution ID 일치 |
| Sites 운영 보존 확인 (2026-12-31) | 운영에서 10분 경과 후 `result_expired`를 반환했지만 당시 D1에 결과 암호문이 남아 있었어요. 연결된 예약 작업은 없었고, 관측 시각에 24시간이 지난 실행 레코드는 없었어요. |
| 질문 등록 후 만료 정리 (2026-12-31) | 정식 Site 버전 6에서 합성 질문 한 건을 등록해 만료된 결과 암호문 5건·질문 암호문 2건 제거와 유효한 실행 메타데이터·신규 등록 보존을 확인했어요. 모델 호출은 없었어요. |
| A·B 병렬 실행 로컬 검증 | 모의 Provider로 A·B 실행 구간 중첩, 결과 대기 단축, 기존 Job 재조회 시 실행 1회 유지 확인. Python Gateway E2E 1개와 Gateway Node 테스트 78개 통과 |
| A·B 병렬 실행 운영 준비 | 정식 비공개 Site 버전 7과 등록 프로토콜 2 CLI에서 등록 즉시 Job 생성과 Worker 청구를 확인했어요. 첫 GPT 준비에서는 검증 스크립트의 타이밍 측정 대기가 제한 시간을 넘겨 `timeout`이 저장됐어요. 일반 Chat의 두 도구, 운영 D1, Worker 기록이 일치했고 GPT 요청은 0회였어요. |
| 정량 품질 비교 | 사전 등록 12문항, 실측 미실행 |

### 정식 GPT 운영 실행 분석

첫 실행에서 Worker는 모델 요청 한 건과 HTTP 200, 그리고 `incomplete_response` 결과 제출 ACK를 기록했어요. 당시에는 응답의 미디어 타입, SSE 완료 이벤트 수신 여부, 파싱 오류를 기록하지 않아 첫 실행의 정확한 실패 지점은 확인할 수 없어요.

PoC와 정식 Worker는 ChatGPT OAuth로 같은 Responses API에 질문과 모델·추론 강도를 보내고 `stream: true`, `store: false`를 사용해요. PoC는 미디어 타입이 일반적인 응답에서도 SSE 본문을 읽었지만, 이전 정식 Worker는 `text/event-stream` 이외의 응답을 본문을 읽기 전에 거부했어요. 로컬에서 완전한 SSE에 `Content-Type`이 없거나 `text/plain`, `application/octet-stream`인 경우를 재현했어요. 수정한 Worker는 이 세 경우에도 SSE 프레임을 검사하고, `response.completed` 이벤트, `response.status == "completed"`, 유효한 답변 텍스트를 모두 확인해요. [OpenAI Responses 스트리밍 안내](https://developers.openai.com/api/docs/guides/streaming-responses)

Worker의 `GPT response` 경고는 Job ID, 분류된 실패 사유, HTTP 상태, 미디어 타입 분류, SSE 이벤트·텍스트 델타 개수, 완료 이벤트 수신 여부를 기록해요. 이를 통해 조기 연결 종료, 잘못된 UTF-8·SSE JSON, 모델의 실패·미완료 이벤트, 완료 상태 또는 답변 검증 실패를 구분할 수 있어요. 인증정보, 질문·답변 원문, 원격 헤더값이나 예외 메시지는 기록에서 제외해요.

수정 후 운영 재검증에서 HTTP 200 응답의 `Content-Type`이 `missing`으로 분류됐어요. Worker는 SSE `response.completed`와 답변을 검증해 `b_complete`를 제출했고, D1은 해당 등록에 Job과 실행 결과를 각각 한 건 저장했어요. 일반 Chat의 재조회와 별도 읽기 전용 확인에서 같은 B 답변과 실행 식별자를 받았어요. Worker 기록에는 GPT 요청 한 건과 종료가 확인됐어요.

### 정식 Claude 운영 실행

계정의 추가 사용량이 꺼져 있음을 확인하고 개인 구독으로 실행했어요. Worker 기록에서 Claude Provider 실행 한 건과 SDK 질의 한 건을 확인했어요. SDK 내부 HTTP 전송 횟수는 계측하지 않았어요. 등록의 `web_search`는 `false`였고, 일반 Chat에서 A는 60을 답했지만 B 답변 없이 `web_search_failed`가 저장됐어요. 재조회는 동일한 Job과 실행의 실패 결과를 반환했고, Worker는 후속 실행 없이 종료됐어요.

첫 실행에 사용한 ClaudeProvider는 예상 밖의 도구 이벤트, 권한 거부, 웹 도구 자체 실패에 같은 `web_search_failed`를 사용했어요. 당시 기록에는 세부 분기가 없어 실제 웹 검색 여부와 정확한 실패 지점을 확정할 수 없어요.

PoC와 정식 Provider 모두 웹 검색을 끄면 빈 도구 목록, 전체 도구 차단, `dontAsk`를 적용해요. PoC는 예상 밖의 도구 호출을 거부하고, 정식 Provider는 이에 더해 도구 결과 이벤트, 권한 거부, 세션 초기화와 작업 디렉터리도 검증해요. 모의 SDK 이벤트로 웹 비활성 작업의 도구 위반과 권한 거부가 이전에는 `web_search_failed`가 되는 것을 재현했어요. 수정 후에는 이런 차단을 `model_call_failed`로 처리하고, 웹을 허용한 작업의 웹 도구 실패에는 `web_search_failed`를 유지해요. [Claude Agent SDK Python 레퍼런스](https://code.claude.com/docs/en/agent-sdk/python)

하위 프로세스는 정해진 진단 코드만 결과와 함께 전달해요. Worker의 `Claude response` 경고는 Job ID, 결과 상태, 웹 검색 설정, 진단 코드를 기록해요. 예상 밖의 도구 이벤트, 권한 거부, 웹 도구가 보고한 오류, 웹 근거 미충족을 구분할 수 있어요. 인증정보, 질문·답변, 도구 인수와 SDK 원본 메시지는 로그에서 제외해요.

수정 후 재검증에서도 일반 Chat의 A는 60을 답했어요. `web_search=false`였고, `model_call_failed`와 `session_isolation_mismatch`를 대조해 SDK 초기화의 MCP 서버·스킬·플러그인 격리 검사에서 중단됐음을 확인했어요. 해당 진단은 어느 필드가 검증에 실패했는지까지는 구분하지 않아요. D1에서 Job과 실행 결과가 각각 한 건이었고, 읽기 전용 재조회에서 같은 실패 결과를 확인했어요. 추가 사용량을 끈 개인 구독에서 SDK 질의 한 건을 기록했고, 추가 세션 없이 Worker가 종료됐어요.

PoC와 정식 Provider를 같은 Claude Code 2.1.345 및 로컬 모의 응답으로 대조했어요. 도구·MCP·스킬 목록은 비어 있었고 내장 플러그인 네 개가 로드됐어요. PoC는 플러그인 수를 기록하면서 답변을 반환했고, 정식 Provider는 빈 플러그인 목록을 요구해 실패했어요. 수정한 Worker는 CLI의 `enabledPlugins` 세션 설정으로 내장 플러그인 네 개를 끄고, 초기화에서 여전히 빈 목록을 요구해요. 동일한 모의 테스트에서 빈 목록과 정상 완료를 확인했어요. 정식 프로필에서도 모델 호출 없이 플러그인 목록 명령으로 네 개가 비활성화되는 것을 확인했어요.

이 수정 후 운영 실행에서 도구·MCP 서버·스킬·플러그인이 모두 0개였고, Claude Sonnet 5.5가 정상 종료했어요. 일반 Chat에서 A와 B가 60으로 일치했고, A가 교차 검증을 완료했어요. 운영 D1에 Job과 실행 결과가 각각 한 건 저장됐고, 읽기 전용 재조회에서 같은 Job ID·Execution ID와 답변을 확인했어요. Worker 실행 시간은 1,837ms였어요. 추가 사용량을 끈 개인 구독에서 SDK 질의 한 건을 기록했으며, 저장 결과를 조회한 뒤에도 추가 세션 없이 Worker 종료를 확인했어요.

Day 7 검토 기록은 [Day 7 코드 리뷰](docs/learning/week2-day7.md)에 있어요.

## 기술 스택

| 영역 | 기술 |
| --- | --- |
| 런타임·의존성 | Python 3.12, uv |
| 데이터 계약 | Pydantic |
| 비동기 I/O | asyncio, HTTPX, subprocess |
| AI 연동 | OpenAI Responses API, Sign in with ChatGPT OAuth, Claude Agent SDK |
| 검증 | pytest, pytest-asyncio, Ruff |
| 서비스 통합 | ChatGPT Sites, MCP, Cloudflare D1 |
| 보류한 확장 | FastAPI 로컬 관리 API, PostgreSQL, React·TypeScript |

## 저장소 구조

```text
app/
├── register_question.py    # 정식 질문 등록 CLI
├── main.py                 # 보류된 로컬 API의 초기 상태 확인 경로
├── domain/                  # 데이터 모델·오류 계약
├── application/
│   ├── ports.py             # ProviderPort·QueuePort
│   └── orchestrator.py      # 실행 흐름·결과 검증
├── infrastructure/
│   ├── sites.py             # Sites HTTPS·JSON 공통 전송
│   └── queue.py             # Sites claim·status·complete 및 결과 직렬화
├── providers/
│   ├── mock.py              # 네트워크 없는 Mock
│   ├── gpt.py               # GPT Responses API
│   ├── claude.py            # Claude 실행 프로세스 관리
│   └── claude_runtime.py    # SDK 실행·결과 변환
├── auth/                    # GPT OAuth·Claude 구독 인증 경계
└── worker/                  # 실행 진입점·환경 설정·Job 처리
tests/                       # Python 자동화 테스트
gateway/                     # 정식 Gateway, D1 스키마, SQLite 테스트
poc/                         # 기술 검증 및 운영 PoC 기록
docs/                        # 요구사항·아키텍처·학습 및 평가 기록
```

## 설치 및 실행

`cross-check/` 디렉터리에서 실행해요. Python 3.12가 설치되어 있다면 첫 번째 명령어는 생략해도 돼요.

```sh
uv python install 3.12
uv sync --locked
uv run --locked python -m app.register_question --help
node gateway/scripts/build-sites.mjs
```

빌드는 로컬에 `gateway/dist/`를 생성해요. 등록 CLI의 실제 전송은 승인된 정식 Sites 주소와 자격 증명이 준비된 뒤 실행해요.

### 질문 등록

승인된 `chatgpt.site` 호스트 이름을 `CROSSCHECK_TRUSTED_SITES_HOST`, 같은 HTTPS 출처를 `CROSSCHECK_SITES_URL`로 설정해요. Sites 서비스 토큰과 등록 토큰은 터미널의 숨김 입력으로 사용하거나 각각 `CROSSCHECK_SITES_TOKEN`, `CROSSCHECK_REGISTRATION_TOKEN`으로 비밀 관리 도구에서 주입해요.

```sh
uv run --locked python -m app.register_question --question-file question.txt --provider gpt --reasoning-effort medium
```

`--question-file`을 생략하면 표준 입력의 끝까지 읽어요. 파일의 CRLF, 앞뒤 공백, 마지막 줄바꿈을 유지해요. 웹 검색을 허용하려면 `--web-search`를 붙여요.

등록 전에 선택한 Provider의 Worker가 대기 중이어야 해요. 등록이 성공하면 B는 다음 폴링에서 최대 12초 내에 Job을 청구할 수 있어요. CLI가 출력한 메시지를 일반 Chat에 붙여 넣으면 A가 먼저 독립 답변을 작성하고, `crosscheck`가 같은 B Job의 결과를 기다려요. 저장된 B 답변은 완료 후 10분간 조회할 수 있어요. 등록 프로토콜 2를 사용하는 CLI와 Gateway를 함께 적용해야 해요. [Gateway 운영 연결 준비](gateway/README.md#sites-빌드와-운영-연결)

### Worker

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
node --test gateway/tests/*.test.mjs poc/sites-mcp/test.mjs poc/experiments/response-recovery/recovery.test.mjs
git diff --check
```

Python 테스트는 모의 HTTP 전송, 합성 SDK 메시지, 로컬 하위 프로세스를 사용해요. Gateway와 PoC 서버 테스트는 Node.js의 `node:sqlite`로 로컬 큐 동작을 검증해요. 로컬 E2E는 등록 CLI의 전송 코드와 Python QueueClient·Worker를 Gateway Fetch 핸들러에 연결해요. 실행에는 `node:sqlite`를 지원하는 Node.js가 필요해요.

## 프로젝트 문서

- [제품 요구사항](docs/REQUIREMENTS.md)
- [아키텍처](docs/ARCHITECTURE.md)
- [주차별 개발·학습 기록](docs/learning/)
- [Day 7 코드 리뷰와 서버 후속 작업](docs/learning/week2-day7.md)
- [Day 8 전체 코드 리뷰와 로컬 E2E](docs/learning/week2-day8.md)
- [PoC 최종 보고서](poc/POC_FINAL_REPORT.md)
- [응답 유실 복구 실험 및 품질 평가 계획](docs/evaluation/additional/README.md)
- [Day 7 완료 기준 커밋](https://github.com/SikPang/AI-AX/commit/1808f11f67a8ed7b1754514dfcd8bb4706a52baa)
