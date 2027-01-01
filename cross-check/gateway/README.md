# CrossCheck Gateway

`index.mjs`는 정식 Gateway의 Fetch 진입점이에요. `migrations/`의 SQL 파일을 순서대로 적용한 데이터베이스와 등록·Claim·완료·조회 서비스를 연결해요.

| 경로 | 사용자 신원과 동작 |
| --- | --- |
| `POST /owner/test-questions` | `X-CrossCheck-Registration-Token`에 서버가 매핑한 소유자로 질문과 설정을 등록하고, 같은 D1 트랜잭션에서 B Job을 큐에 넣어요. `X-CrossCheck-Registration-Version: 2`가 필요해요. |
| `POST /owner/jobs/cancel` | 등록과 동일한 소유자 자격 증명으로 기존 Job의 명시적 취소를 요청해요. |
| `POST /worker/claim` | `X-CrossCheck-Worker-Token`에 매핑된 Worker와 허용 소유자 범위에서만 청구해요. 기존 Provider 활성화 헤더와 Claim 응답 필드를 사용해요. |
| `POST /worker/complete` | 같은 Worker 인증을 적용하고, 실제 Job을 청구한 Worker인지 확인해요. 같은 Job·Execution ID의 재전송에는 `already_completed`를 반환해요. |
| `POST /worker/status` | 해당 Job을 청구했고 현재 소유자 범위에도 포함되는 Worker에게 상태만 반환해요. |
| `POST /mcp` | `initialize`, `server/discover`, `tools/list`는 공개 메타데이터를 반환해요. `start_crosscheck`, `crosscheck`, `get_crosscheck_result`는 검증된 Chat 사용자에게만 제공해요. |

## MCP 도구

| 도구 | 입력 | 동작 |
| --- | --- | --- |
| `start_crosscheck` | `request_id`, `question`, 선택 항목 `provider`·`model`·`reasoning_effort`·`web_search` | 질문을 등록하고 B Job을 만든 뒤 `test_question_id`, `registration_receipt`, `job_id`, `expires_at`, 적용된 설정을 바로 반환해요. 쓰기 도구예요. |
| `crosscheck` | 위 식별 정보와 설정, `question`, 빈 `context`, `initial_answer` | 원문·설정을 검증하고 기존 B Job의 결과를 기다려요. |
| `get_crosscheck_result` | `test_question_id`, `initial_answer` | 저장된 결과를 다시 조회해요. |

B의 답변을 읽는 두 도구는 A의 `initial_answer`가 필요해요. 없거나 비어 있으면 `get_crosscheck_result`는 `initial_answer_required`를 반환해요. 초안은 저장하지 않고 Worker에도 전달하지 않아요.

`request_id`는 `[A-Za-z0-9_-]` 16–64자예요. Gateway는 소유자와 `request_id`에서 등록 ID를, 등록 ID와 질문에서 Job ID를 파생해요. 파생 키는 질문 암호화 키에서 HKDF로 분리한 HMAC 키라서 별도 비밀값과 스키마 변경이 없어요.

| 같은 `request_id`로 다시 호출 | 응답 |
| --- | --- |
| 질문과 설정이 같고 등록 TTL 15분 이내 | 같은 등록 ID와 Job ID. 영수증은 새로 발급하며 추가 Job은 만들지 않아요. |
| 질문 또는 설정이 다름 | `request_id_conflict` |
| 등록 TTL 경과 | `test_question_expired`. 만료 데이터가 삭제된 뒤에는 새 요청으로 처리해요. |

## 인증과 비밀 설정

| 서버 바인딩 | 값 |
| --- | --- |
| `DB` | Gateway 스키마를 사용하는 기본 D1 바인딩 |
| `CROSSCHECK_REGISTRATION_TOKEN` | 등록 서비스용 토큰. 암호학적으로 안전한 난수 32바이트를 소문자 16진수로 인코딩한 값 |
| `CROSSCHECK_REGISTRATION_OWNER_ID` | 등록 토큰에 연결된 소유자 ID. 정식 Sites에서는 검증한 사이트 범위의 소유자 지문 |
| `CROSSCHECK_VERIFIED_SITES_ORIGIN` | 소유자 신원과 MCP 진입 경계를 검증한 소유자 전용 Site의 정확한 HTTPS Origin |
| `CROSSCHECK_WORKER_CREDENTIALS` | Worker별 `{token, id, ownerIds}` 항목을 담은 JSON 배열. 각 토큰은 등록 토큰과 같은 형식으로 발급하고, Worker ID와 토큰은 각각 고유해야 해요. |
| `CROSSCHECK_DEVICE_WORKER_<기기명>` | 추가 기기 한 대의 `{token, id, ownerIds}` JSON 객체. 예를 들어 `CROSSCHECK_DEVICE_WORKER_WSL_LAPTOP`을 별도 비밀값으로 등록해요. |
| `CROSSCHECK_QUESTION_ENCRYPTION_KEY` | 질문 암호화용 Base64 키. 디코딩한 길이는 32바이트예요. |
| `CROSSCHECK_RESULT_ENCRYPTION_KEY` | 결과 암호화용 Base64 키. 질문용 키와 별도로 발급한 32바이트 키를 사용해요. |

토큰과 암호화 키는 서버 비밀 바인딩으로 주입해요. 등록, Claim, `start_crosscheck`, `crosscheck`에는 서로 다른 정규 Base64 키 두 개가 필요해요. 완료와 결과 재조회는 결과 키를 사용하고, 질문 키와 동일하게 설정된 결과 키는 거부해요. 등록과 Worker에 같은 토큰을 설정하거나 Worker 매핑을 해석할 수 없으면 해당 인증 요청을 거부해요. Worker가 보내는 `OAI-Sites-Authorization`은 Sites 접근 계층용이에요. Gateway는 소유권을 확인할 때 서버가 설정한 역할별 매핑만 사용해요.

기본 Sites 어댑터는 `CROSSCHECK_VERIFIED_SITES_ORIGIN`에 지정한 소유자 전용 사이트의 `POST /mcp`에서만 동작해요. Sites가 전달한 `oai-authenticated-user-id`를 해당 Origin에 결합한 지문으로 바꾸고, `CROSSCHECK_REGISTRATION_OWNER_ID`와 일치할 때만 Chat 소유자로 처리해요. 앱 서비스 토큰을 들고 온 요청과 신원 또는 설정이 누락된 경우는 차단해요. 운영에서 같은 지문을 Worker의 `ownerIds`에 사용해요. 테스트나 다른 인증 환경에서는 `createGateway({ verifyChatIdentity })`로 검증기를 주입할 수 있어요. [Sites 호스팅 안내](https://help.openai.com/en/articles/20001547-hosting-a-plugin-with-chatgpt-sites)

HTTP JSON은 실제 수신 바이트 수를 제한하고, 잘못된 UTF-8과 이스케이프를 해제했을 때 같은 이름인 중복 키를 거부해요. 본문을 받는 중 연결이 끊기면 읽기를 취소해요. [JSON 상호운용성 규격](https://www.rfc-editor.org/rfc/rfc8259)

HTTP `Origin`이 있으면 `createGateway({ allowedMcpOrigins })`에 명시된 Origin만 허용해요. PoC의 호환 동작에 따라 MCP 라우팅 헤더가 있으면 본문과의 일치를 검사해요. 응답은 JSON이며 서버가 세션을 유지하지 않는 방식이에요. [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)

## PoC 등록 CLI와 정식 계약

일반 Chat 사용에는 `start_crosscheck`가 등록을 담당해요. 아래 CLI 경로는 개발·진단용으로 유지해요.


| 항목 | PoC | 정식 CLI와 Gateway |
| --- | --- | --- |
| 등록 HTTP | `POST /owner/test-questions`에 Site 서비스 토큰, 등록 토큰, 원문 및 Provider 옵션 전송 | 같은 경로와 본문에 등록 프로토콜 버전 헤더를 추가해요. 대상은 승인한 `chatgpt.site` HTTPS Origin이에요. |
| 등록 응답 | HTTP 201 및 `status`, `test_question_id`, `expires_at` 반환 | HTTP 201에 `job_id`와 `registration_receipt`를 추가해요. 대기열이 가득 차면 HTTP 429를 반환하고 등록과 Job을 저장하지 않아요. |
| 소유권 | PoC Site 전용 등록 토큰으로 접근 | Gateway의 등록 토큰이 `CROSSCHECK_REGISTRATION_OWNER_ID`에 매핑되고, MCP 호출의 검증된 Site별 사용자 ID와 일치해야 해요. |
| 원문과 Chat 입력 | 파일 또는 `/done` 방식의 입력, PoC 전용 메시지 | 정확한 원문, 등록 ID, 등록 영수증, 설정, 빈 `context`를 출력해요. Chat은 B 결과를 확인하기 전에 `initial_answer`를 작성해요. |

모델과 추론 강도를 생략하면 Claude Sonnet 5.6과 `high`를 사용해요. `provider`만 `gpt`로 지정하면 GPT-6.2 Sol의 `high`를 사용해요. 기존 등록은 생성 당시의 모델과 추론 설정으로 처리해요.

등록과 Worker는 동일한 HTTPS Origin 검증, 프록시·리다이렉션 차단, 응답 크기 및 JSON 검증을 사용해요. 등록 POST는 자동 재시도하지 않아요. 성공 응답이 유실된 경우 B Job이 이미 접수됐을 수 있어요. 구버전 CLI의 등록 요청은 B를 시작하기 전에 HTTP 409로 거부돼요. 기존에 저장된 결과는 `get_crosscheck_result`로 복구할 수 있어요. [CLI 실행 방법](../docs/USAGE.md#선택-cli-등록)

## Sites 빌드와 운영 연결

`cross-check/`에서 실행해요.

```sh
node gateway/scripts/build-sites.mjs
node --test gateway/tests/build-sites.test.mjs
```

`gateway/dist/server/index.js`는 Worker ESM 진입점이에요. `gateway/dist/.openai/hosting.json`은 MCP와 `DB` 바인딩을 선언해요. `gateway/dist/.openai/drizzle/`에는 정식 SQL과 적용 순서를 담은 저널이 포함돼요. `0001_initial`은 테이블·인덱스·Trigger를 만들고, `0002_terminal_deadlines`는 종료 기한을 검사하는 Trigger를 추가해요. `0003_model_defaults`는 허용 모델을 확장해요. `0004_execution_budget`은 기존 데이터와 기한을 보존하면서 새 Job의 실행 상한을 늘려요. 각 Trigger 본문은 하나의 SQLite 문으로 패키징해요. [Drizzle SQL 구분자 문서](https://orm.drizzle.team/docs/drizzle-config-file#breakpoints)

공용 Git 소스의 매니페스트에는 Site ID를 포함하지 않아요. 비공개 배포에는 `gateway/`를 별도 Site 소스 루트로 사용하고 그 Site의 `project_id`를 Site 전용 `.openai/hosting.json`에 설정한 뒤 빌드해요. 정식 Site의 D1 바인딩과 마이그레이션 대상이 맞는지 확인한 뒤 Sites 게시 경로로 적용해요. 정식 Site에는 별도의 비밀 바인딩과 D1을 준비해요. PoC 마이그레이션 이력은 [Git 이력](https://github.com/SikPang/AI-AX/blob/37c5a5de8ac44a347efaaba67f040b82f589a2ca/cross-check/poc/sites-mcp/drizzle/0001_crosscheck_jobs.sql)에 남아 있어요.

운영 연결에서 확인할 항목이에요.

1. 정식 Site를 소유자 전용으로 설정하고, 인증된 Sites MCP 경로에서 받은 Site별 사용자 ID의 출처를 확인해요. 외부 제공 신원 헤더, 비인증 요청, CLI·Worker 서비스 접근이 Chat 사용자 신원으로 처리되지 않아야 해요.
2. 확인한 사이트 범위 지문을 `CROSSCHECK_REGISTRATION_OWNER_ID`와 Worker 자격 증명의 `ownerIds`에 설정해요. 등록 토큰, Worker 토큰, 질문 키와 결과 키는 별도 비밀로 설정해요.
3. 위 조건을 검증한 뒤 `CROSSCHECK_VERIFIED_SITES_ORIGIN`을 설정하고, 소유자 전용 접근 정책을 유지해요. 재배포 뒤 소유자의 읽기 전용 호출로 확인해요. 신원이 연결되기 전에는 `chat_user_required`를 반환해요.
4. 도구가 바뀐 배포 뒤에는 ChatGPT의 CrossCheck 플러그인 설정에서 **Refresh**로 도구 목록과 `instructions`를 다시 가져오고 새 대화에서 확인해요.
5. 승인된 정식 Site에서 D1 적용과 등록 후 만료 정리를 확인해요. 모의 환경을 넘어서는 첫 교차 검증은 별도 모델 호출 승인 뒤 비민감 질문 한 건으로 진행해요.

### Mac과 WSL의 운영 접속값

운영 접속 확인에서는 Sites 서비스 토큰, 등록 토큰, Worker 토큰을 별도 macOS 로그인 키체인 항목에 저장했어요. 항목의 계정 이름은 `crosscheck-ai`, 서비스 이름은 `<정식 호스트>/crosscheck/site`, `<정식 호스트>/crosscheck/registration`, `<정식 호스트>/crosscheck/worker`예요. 암호화 키는 Sites 비밀값에 보관해요.

추가 Mac과 WSL Worker도 기존 사이트에 연결해요. 새 기기마다 `CROSSCHECK_DEVICE_WORKER_<기기명>` 비밀값에 고유한 `id`와 `token`을 등록해요. 기존 `CROSSCHECK_WORKER_CREDENTIALS` 배열도 함께 사용하며, 모든 설정에서 Worker ID와 토큰이 고유해야 해요. 모든 기기가 같은 소유자의 질문을 처리한다면 각 기기에 같은 `ownerIds`를 지정해요. Worker 토큰은 기기당 32바이트 난수를 소문자 16진수로 인코딩해요. 각 기기의 `setup`에서 공통 Sites 서비스 토큰과 해당 기기의 Worker 토큰을 사용해요. [여러 기기 실행 방법](../docs/USAGE.md#여러-기기에서-실행하기)

새 일반 Chat에서 **플러그인 → Personal → Created by you**를 열고 정식 **CrossCheck**를 선택해요. 필요하면 Connect를 누른 뒤 새 Chat에서 정식 플러그인을 첨부해요. 운영 신원이 연결되기 전에는 승인된 조회 확인에만 사용하고, 모델 실행과 Worker 시작은 별도 승인 후 진행해요.

## 대기와 결과 복구

`crosscheck`는 소유권과 등록 영수증으로 원문·옵션을 검증하고, 이미 생성된 B Job을 기다려요. 영수증은 질문 키로 인증한 값이며 등록 ID·소유자·Job ID·원문·옵션에 묶여 있어요. Worker가 원문 암호문을 지운 뒤에도 검증할 수 있어요. A의 초안은 MCP 입력 검증에만 써요. 같은 MCP 요청을 반복해도 조회만 실행되며 재청구나 재추론을 시작하지 않아요.

한 번의 MCP 호출은 최대 117초를 기다리고, B는 검색부터 최종 답변까지 최대 20분을 사용할 수 있어요. MCP 대기가 먼저 끝나면 `mcp_wait_timeout`을 반환하고, `get_crosscheck_result`에서 같은 Job의 진행 상황이나 결과를 조회할 수 있어요. 요청에 취소 신호가 전달되면 MCP 조회를 멈추고, Worker는 등록된 Job을 계속 실행해요. 서버가 청구 기한이나 실행 기한을 넘긴 Job을 확인하면 각각 `worker_unavailable` 또는 `worker_timeout`을 반환해요. [D1 바인딩의 타임아웃과 취소](https://developers.cloudflare.com/d1/worker-api/d1-database/)

같은 등록으로 다시 `crosscheck`를 호출해도 같은 Job을 조회해요. 완료 응답 유실이나 대기 종료 후에는 같은 등록 ID와 최초 답변으로 `get_crosscheck_result`를 호출해요. 소유자가 결과 보존 기간 안에 조회하면 원래 Job·Execution ID와 완료 결과를 같은 MCP 형식으로 받아요.

## 명시적 취소와 상태 조회

두 경로 모두 `Content-Type: application/json`이 필요해요. 성공 응답은 `{"job_id":"<UUID>","state":"<state>"}`이며 응답 캐시는 저장하지 않아요.

| 경로 | 요청 본문 | 반환 가능한 상태 |
| --- | --- | --- |
| `POST /owner/jobs/cancel` | `{"test_question_id":"<UUID>"}` | `cancelled`, `completed`, `expired`, `timed_out` |
| `POST /worker/status` | `{"job_id":"<UUID>"}` | `claimed`, `cancelled`, `completed`, `timed_out` |

인증 실패는 `401 unauthorized`, 잘못된 입력은 `400 invalid_arguments`, 존재하지 않거나 소유 범위 밖에 있는 Job은 공통으로 `404 job_not_found`를 반환해요. 저장소 오류는 `503 queue_unavailable`로 응답해요.

취소는 소유자의 등록 전용 토큰으로 기한이 남은 Job에만 확정해요. 완료가 먼저 확정되면 결과는 보존되고, 취소가 먼저 확정되면 늦은 완료가 `409 result_rejected`로 거부돼요. 같은 취소 요청을 재전송하면 당시 확정된 상태가 반환돼요. MCP 연결 유실이나 대기 종료는 응답 대기만 끝내요.

Worker는 Provider를 호출하기 전에 Claim을 확인하고 실행 중에는 2초 간격으로 확인해요. 각 상태 요청에는 최대 2초와 남은 Job 예산 중 작은 값을 적용해요. 첫 확인이 일시적으로 실패하면 한 번 재시도하고, 확인할 수 없으면 실행을 시작하지 않아요. 실행 중 일시적인 상태 조회 장애는 다음 확인으로 넘기고, 확정된 종료 상태나 권한 오류를 받으면 로컬 실행을 중단해요. Orchestrator와 Provider가 로컬 I/O 및 하위 프로세스 정리를 마친 뒤 다음 Job을 받을 수 있어요. 로컬 정리만으로 Provider 서버의 추론이 중단됐는지는 확인할 수 없어요.

Claude와 GPT를 모두 사용하는 Worker는 첫 모델에 남은 추론 시간의 절반(최대 10분)을 배정해요. 모델 오류나 시간 초과 뒤 Claim을 다시 확인하고, 같은 Job에서 다른 Provider의 기본 모델로 한 번 전환해요. 결과의 `fallback` 필드에 최초 Provider와 오류 코드가 담겨요. Gateway는 성공 결과의 실제 모델이 다른 Provider의 기본 모델이고, 웹 검색과 추론 강도가 등록값과 일치하는지 확인해요.

## 만료 데이터 정리

`cleanupExpiredData(db)`는 기존 스키마에서 동작하는 D1 트랜잭션 배치를 실행해요. 대기 또는 실행 기한을 넘긴 Job을 `expired` 또는 `timed_out`으로 전환하고, 원래 기한을 종료 시각으로 기록해요. `0002_terminal_deadlines.sql`의 Trigger도 이 시각과 명시적 취소 기한을 검사해요. 이미 생성된 유효한 Job의 질문은 등록 TTL이 지나도 Claim 전달에 필요할 때 보존해요. 만료된 미사용 질문과 종료된 Job의 질문 암호문, 저장한 지 10분이 지난 결과 암호문을 제거해요. Job 종료 후 24시간이 지나면 기존 외래 키로 Job과 완료 영수증을 함께 삭제해요. 참조가 없는 등록 행은 등록 만료 후 24시간이 지나면 삭제해요. 조회와 완료 확인은 정리 작업이 늦어져도 동일한 기한을 적용해요.

`POST /owner/test-questions` 또는 `start_crosscheck`가 질문을 저장한 뒤에만 정리를 시작해요. Sites와 같은 Cloudflare Worker에서는 `ctx.waitUntil()`로 정리 완료를 기다리지 않고 등록 응답을 반환해요. 실행 컨텍스트가 없는 직접 호출에서는 정리 시도가 끝나면 응답해요. 정리가 실패해도 이미 저장된 등록의 `201` 응답은 유지하고, 민감정보를 포함하지 않는 경고만 남겨요. Worker의 Claim 폴링은 이 배치를 실행하지 않아요. 새 등록이 없으면 실제 삭제가 지연될 수 있고, MCP 조회와 완료 검증은 기존 10분·24시간 기한을 적용해요. [Cloudflare Worker 실행 컨텍스트](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil)

운영 D1의 기존 완료 실행 5건 모두 결과 만료 시각은 저장 후 10분, 메타데이터 만료 시각은 종료 후 24시간으로 기록돼 있었어요. 18:33:50(한국시간)에 5건 모두 결과 만료를 넘겼고, 5건 모두 `result_ciphertext`가 남아 있었어요. 가장 최근 실행을 만료 전후에 조회하니 `b_complete`에서 `result_expired`로 바뀌었어요. 관측 당시 24시간이 지난 실행은 없었고 최초 만료 예정은 2027-01-01 12:36:29(한국시간)이었어요. 10분 경계의 암호문 제거와 24시간 경계의 Job·완료 레코드 삭제는 로컬 SQLite 테스트에서 확인했어요.

정식 Site에서 연결된 예약 작업은 0개였어요. 로컬에서는 정식 빌드와 등록 경로에서 만료 데이터만 정리하고 등록 실패와 Worker 폴링에서는 정리를 시작하지 않는 것을 검증했어요.

2026-12-31에 정식 Site 버전 6으로 배포한 뒤 합성 질문 한 건을 등록했어요. 운영 D1에서 만료된 결과 암호문 5건과 질문 암호문 2건이 `NULL`로 바뀌었고, 24시간 기한이 남은 Job·완료 레코드 5건과 신규 질문 암호문은 보존됐어요. 운영 표본에 기한이 지난 실행 메타데이터나 유효한 기존 결과 본문은 없었어요. 합성 질문의 Job은 생성하지 않았어요.

로컬 검증은 Node의 Fetch API와 SQLite, 모의 Chat 신원으로 실행해요.

```sh
node --test gateway/tests/*.test.mjs
uv run --locked pytest -q tests/test_gateway_e2e.py
```
