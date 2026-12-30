# Week 2 · Day 8 코드 리뷰

정식 Gateway의 질문 등록, Job 생성·청구, 완료, MCP 반환·복구 경로를 SQLite와 모의 Provider로 검증했어요. 등록 전용 토큰, 인증된 Worker와 허용 소유자, 검증된 Chat 신원에 각각 다른 권한을 적용해요. Claim에는 등록 질문과 옵션만 포함되며 A의 초안은 등록·결과 저장과 독립 실행 입력에서 제외돼요.

## 수정한 내용

| 영역 | 수정 전 방식과 문제 | 수정 후 방식과 이유 |
| --- | --- | --- |
| MCP 대기 | 대기 타이머가 만료되면 마지막으로 본 상태만으로 `worker_unavailable` 또는 `worker_timeout`을 반환했어요. Job이 살아 있거나 결과가 이미 저장된 경우에도 실행 실패로 보일 수 있었어요. | 인증을 마친 호출의 대기 만료는 `mcp_wait_timeout`으로 반환해요. Job의 청구·실행 기한 초과는 DB 상태로 판정해요. 호출 대기 종료 후에도 같은 등록 ID로 결과를 조회할 수 있어요. |
| HTTP 입력 | `JSON.parse`가 같은 키의 마지막 값을 사용했고 요청이 취소돼도 본문 읽기가 대기할 수 있었어요. | 객체마다 디코딩된 키의 유일성을 검사하고 깊이를 64로 제한해요. 실제 바이트 수와 UTF-8 검증을 유지하고 취소 시 본문 스트림을 정리해요. 등록·Worker·MCP에 같은 입력 정책을 적용해요. |
| 암호화 설정 | 완료에서 키 재사용을 확인했지만 잘못된 키 설정으로 Job을 등록하거나 청구할 수 있었어요. 결과 조회도 전달받은 질문 키와 비교하지 않았어요. | 새 작업을 받을 때 정규 Base64 형식의 독립 키 두 개를 확인해요. 결과 조회에도 일치 검사를 적용하고, 결과 키만 별도로 제공된 경우에는 복구할 수 있어요. AES-GCM의 질문 등록 정보 및 Job·Execution ID 결합은 유지해요. |
| 웹 근거 | Gateway는 URL의 시작 형식만 검사했고, 웹 검색을 끈 Job에서도 출처를 저장할 수 있었어요. | URL 구문을 파싱해 잘못된 호스트·포트를 거부해요. Worker는 검색을 끈 Job의 웹 근거를 비우고 Gateway도 같은 조건을 검증해요. |
| TTL과 상태 전이 | 정리 쿼리는 실제 기한을 종료 시각으로 썼지만, SQL을 직접 실행하면 그보다 늦은 종료 시각을 저장할 수 있었어요. | 새 Trigger가 `expired`와 `timed_out`의 종료 시각이 원래 기한과 정확히 같은지 확인해요. 기한이 지난 뒤에는 `cancelled`로 바꾸는 것도 막아 24시간 기한이 연장되지 않아요. |
| Worker 취소 | Provider 태스크가 자체적으로 취소되면 Worker 전체의 취소로 전파될 수 있었어요. | 해당 Job의 `model_call_failed` 결과로 처리해요. 명시적 원격 취소와 Worker 종료 신호는 기존대로 태스크에 전달하고, 중복 종료 신호가 와도 로컬 정리 완료를 기다리는 회귀 테스트를 추가했어요. |

## 동시성과 응답 유실 검증

- 등록당 하나의 Job을 허용하는 고유 제약, 단일 Claim 갱신, 완료 Trigger를 검증했어요. 완료·취소·만료가 경쟁하면 먼저 확정된 상태를 보존해요. 완료 제출을 늦추고 DB 실행 기한과 정리 작업이 먼저 처리되는 경우도 재현했어요.
- Python의 실제 QueueClient·Worker·Orchestrator와 정식 Gateway Fetch 핸들러를 표준 입출력으로 연결했어요. 질문 등록과 MCP 호출, Claim과 상태 확인, `MockProvider` 실행, 완료 저장, MCP 반환 및 재조회를 거쳤어요.
- 완료 ACK를 잃으면 Worker가 같은 본문을 다시 전송하고 Gateway는 `already_completed`를 반환했어요. 이어서 준비된 MCP 응답도 유실된 상황에서 등록 ID만으로 동일 Job·Execution ID 및 결과를 복구했어요. Provider 호출·Job·결과 레코드는 각각 한 건이었고, 다른 사용자에게는 결과를 반환하지 않았어요.

전체 pytest 505개, Gateway Node 76개, PoC 서버와 복구 실험 25개가 통과했어요. Ruff lint·format과 `git diff --check`도 통과했어요.

## 운영 확인 상태

Sites의 신뢰할 수 있는 Chat 사용자 신원 주입, 실제 예약 핸들러 호출과 D1 바인딩 접근, 상용 환경의 MCP 요청 대기 한도는 미검증이에요. 신원을 검증할 수 없는 기본 Gateway는 Chat 도구 실행을 거부해요. 이 리뷰에서는 운영 배포, 운영 D1 마이그레이션, 실계정 로그인 또는 모델 호출을 하지 않았어요. [Sites 호스팅 안내](https://help.openai.com/en/articles/20001547-hosting-a-plugin-with-chatgpt-sites) · [Sites 예약 안내](https://help.openai.com/en/articles/20001339-creating-and-using-chatgpt-sites)
