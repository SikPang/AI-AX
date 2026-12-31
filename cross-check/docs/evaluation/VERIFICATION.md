# 검증 결과 및 한계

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
| B 모델 기본값 변경과 운영 경로 정리 (2027-01-01) | 정식 비공개 Site 버전 8을 배포했어요. 배포 전후 운영 D1의 등록 10건, Job 7건, 실행 결과 7건에서 식별자·모델 설정·상태를 대조했고 일치했어요. MCP 읽기 전용 호출과 Claude 구독 모델 목록의 Sonnet 5.6 `high` 지원을 확인했어요. 새 GPT·Claude 모델의 교차 검증은 모의 Provider에서 실행했어요. |
| Chat 시작 도구 로컬 검증 (2027-01-01) | `start_crosscheck` → Worker → `crosscheck` → 재조회를 모의 Provider와 SQLite로 확인했어요. 반복·동시 요청의 Job 1개 유지, 초안 없는 조회 거절, 만료 정리를 포함해 Gateway Node 테스트 83개, pytest 553개, Ruff lint·format, `git diff --check`를 통과했어요. 모델 호출은 없었어요. |
| Chat 시작 도구 운영 확인 (2027-01-01) | 사용자가 정식 Site에 배포한 뒤 새 일반 Chat에서 `17 곱하기 23에 9를 더한 값`을 묻는 질문을 실행했어요. 전달받은 최종 답변에는 Claude Sonnet 5.6의 교차 검증 결과와 A·B의 400 일치가 표시됐고, 확인 시점의 Worker 로그에는 경고가 없었어요. 도구 호출 순서, 승인 화면, Job ID·Execution ID, D1 기록, 배포 버전 번호는 확인하지 않았어요. 이 질문에서는 GPT와 웹 검색을 실행하지 않았어요. |
| Chat 시작 도구 웹 검색 확인 (2027-01-01) | 일반 Chat에서 웹 검색을 허용해 Python 3.14 t-string의 PEP 번호를 물었어요. 전달받은 최종 답변에는 Claude Sonnet 5.6이 웹 검색을 켜고 `peps.python.org`와 `docs.python.org` 페이지를 열어 A와 같은 PEP 750을 답했다고 표시됐어요. Worker 로그에는 경고가 없었어요. 화면에는 플러그인 표시 하나만 떴어요. 이어서 ChatGPT가 인용한 도구 응답에서 Job ID `55cc52b6-292c-8d50-80ba-d004ba06d72b`, Execution ID `ded117cd-0e6f-4d4f-a2b4-84e52dea99b3`, 완료된 `WebSearch` 1회와 `WebFetch` 2회를 확인했어요. Job ID의 UUID 버전 8은 `start_crosscheck`가 파생한 값의 형식이에요. 근거 검증 상태는 `not_verified_by_worker`이고, D1 기록은 대조하지 않았어요. 조회 대상을 `python.org`로 좁힌 질문이어서 일반 주제의 웹 검색은 확인하지 않았어요. |\n| 정량 품질 비교 | 사전 등록 12문항, 실측 미실행 |

## 정식 GPT 운영 실행 분석

첫 실행에서 Worker는 모델 요청 한 건과 HTTP 200, 그리고 `incomplete_response` 결과 제출 ACK를 기록했어요. 당시에는 응답의 미디어 타입, SSE 완료 이벤트 수신 여부, 파싱 오류를 기록하지 않아 첫 실행의 정확한 실패 지점은 확인할 수 없어요.

PoC와 정식 Worker는 ChatGPT OAuth로 같은 Responses API에 질문과 모델·추론 강도를 보내고 `stream: true`, `store: false`를 사용해요. PoC는 미디어 타입이 일반적인 응답에서도 SSE 본문을 읽었지만, 이전 정식 Worker는 `text/event-stream` 이외의 응답을 본문을 읽기 전에 거부했어요. 로컬에서 완전한 SSE에 `Content-Type`이 없거나 `text/plain`, `application/octet-stream`인 경우를 재현했어요. 수정한 Worker는 이 세 경우에도 SSE 프레임을 검사하고, `response.completed` 이벤트, `response.status == "completed"`, 유효한 답변 텍스트를 모두 확인해요. [OpenAI Responses 스트리밍 안내](https://developers.openai.com/api/docs/guides/streaming-responses)

Worker의 `GPT response` 경고는 Job ID, 분류된 실패 사유, HTTP 상태, 미디어 타입 분류, SSE 이벤트·텍스트 델타 개수, 완료 이벤트 수신 여부를 기록해요. 이를 통해 조기 연결 종료, 잘못된 UTF-8·SSE JSON, 모델의 실패·미완료 이벤트, 완료 상태 또는 답변 검증 실패를 구분할 수 있어요. 인증정보, 질문·답변 원문, 원격 헤더값이나 예외 메시지는 기록에서 제외해요.

수정 후 운영 재검증에서 HTTP 200 응답의 `Content-Type`이 `missing`으로 분류됐어요. Worker는 SSE `response.completed`와 답변을 검증해 `b_complete`를 제출했고, D1은 해당 등록에 Job과 실행 결과를 각각 한 건 저장했어요. 일반 Chat의 재조회와 별도 읽기 전용 확인에서 같은 B 답변과 실행 식별자를 받았어요. Worker 기록에는 GPT 요청 한 건과 종료가 확인됐어요.

## 정식 Claude 운영 실행

계정의 추가 사용량이 꺼져 있음을 확인하고 개인 구독으로 실행했어요. Worker 기록에서 Claude Provider 실행 한 건과 SDK 질의 한 건을 확인했어요. SDK 내부 HTTP 전송 횟수는 계측하지 않았어요. 등록의 `web_search`는 `false`였고, 일반 Chat에서 A는 60을 답했지만 B 답변 없이 `web_search_failed`가 저장됐어요. 재조회는 동일한 Job과 실행의 실패 결과를 반환했고, Worker는 후속 실행 없이 종료됐어요.

첫 실행에 사용한 ClaudeProvider는 예상 밖의 도구 이벤트, 권한 거부, 웹 도구 자체 실패에 같은 `web_search_failed`를 사용했어요. 당시 기록에는 세부 분기가 없어 실제 웹 검색 여부와 정확한 실패 지점을 확정할 수 없어요.

PoC와 정식 Provider 모두 웹 검색을 끄면 빈 도구 목록, 전체 도구 차단, `dontAsk`를 적용해요. PoC는 예상 밖의 도구 호출을 거부하고, 정식 Provider는 이에 더해 도구 결과 이벤트, 권한 거부, 세션 초기화와 작업 디렉터리도 검증해요. 모의 SDK 이벤트로 웹 비활성 작업의 도구 위반과 권한 거부가 이전에는 `web_search_failed`가 되는 것을 재현했어요. 수정 후에는 이런 차단을 `model_call_failed`로 처리하고, 웹을 허용한 작업의 웹 도구 실패에는 `web_search_failed`를 유지해요. [Claude Agent SDK Python 레퍼런스](https://code.claude.com/docs/en/agent-sdk/python)

하위 프로세스는 정해진 진단 코드만 결과와 함께 전달해요. Worker의 `Claude response` 경고는 Job ID, 결과 상태, 웹 검색 설정, 진단 코드를 기록해요. 예상 밖의 도구 이벤트, 권한 거부, 웹 도구가 보고한 오류, 웹 근거 미충족을 구분할 수 있어요. 인증정보, 질문·답변, 도구 인수와 SDK 원본 메시지는 로그에서 제외해요.

수정 후 재검증에서도 일반 Chat의 A는 60을 답했어요. `web_search=false`였고, `model_call_failed`와 `session_isolation_mismatch`를 대조해 SDK 초기화의 MCP 서버·스킬·플러그인 격리 검사에서 중단됐음을 확인했어요. 해당 진단은 어느 필드가 검증에 실패했는지까지는 구분하지 않아요. D1에서 Job과 실행 결과가 각각 한 건이었고, 읽기 전용 재조회에서 같은 실패 결과를 확인했어요. 추가 사용량을 끈 개인 구독에서 SDK 질의 한 건을 기록했고, 추가 세션 없이 Worker가 종료됐어요.

PoC와 정식 Provider를 같은 Claude Code 2.1.345 및 로컬 모의 응답으로 대조했어요. 도구·MCP·스킬 목록은 비어 있었고 내장 플러그인 네 개가 로드됐어요. PoC는 플러그인 수를 기록하면서 답변을 반환했고, 정식 Provider는 빈 플러그인 목록을 요구해 실패했어요. 수정한 Worker는 CLI의 `enabledPlugins` 세션 설정으로 내장 플러그인 네 개를 끄고, 초기화에서 여전히 빈 목록을 요구해요. 동일한 모의 테스트에서 빈 목록과 정상 완료를 확인했어요. 정식 프로필에서도 모델 호출 없이 플러그인 목록 명령으로 네 개가 비활성화되는 것을 확인했어요.

이 수정 후 운영 실행에서 도구·MCP 서버·스킬·플러그인이 모두 0개였고, Claude Sonnet 5.5가 정상 종료했어요. 일반 Chat에서 A와 B가 60으로 일치했고, A가 교차 검증을 완료했어요. 운영 D1에 Job과 실행 결과가 각각 한 건 저장됐고, 읽기 전용 재조회에서 같은 Job ID·Execution ID와 답변을 확인했어요. Worker 실행 시간은 1,837ms였어요. 추가 사용량을 끈 개인 구독에서 SDK 질의 한 건을 기록했으며, 저장 결과를 조회한 뒤에도 추가 세션 없이 Worker 종료를 확인했어요.

Day 7 검토 기록은 [Day 7 코드 리뷰](../learning/week2-day7.md)에 있어요.

병렬 배포의 일반 Chat 결과 반환은 Claude로 확인했고, 웹 검색 건은 도구 응답의 식별자까지 확인했어요. 운영 D1 대조와 GPT 재검증은 미완료 상태예요. 비교 품질 평가의 사전 등록 문항과 채점 기준은 [추가 평가 기록](additional/README.md)에 있어요.
