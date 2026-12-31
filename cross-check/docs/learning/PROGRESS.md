# 개발 진행 상황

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
| A·B 병렬 실행 | 등록에서 B Job을 생성하고, MCP에서 원문 검증 후 동일 Job 조회 | 정식 Site 버전 7 배포, 등록 프로토콜 2 연결 확인, 병렬 배포의 Claude 일반 Chat 최종 답변 확인, GPT 재검증 미완료 |
| B 모델 기본값과 운영 경로 정리 | 기본 Claude Sonnet 5.6 `high`, GPT 선택 시 GPT-6.2 Sol `high` | 정식 비공개 Site 버전 8 배포, 기존 D1 등록·Job·결과 보존 확인 |
| Chat에서 시작하기 | `start_crosscheck`로 `@CrossCheck` 질문에서 B Job 생성, 요청 식별자 멱등 처리 | 운영 배포, 일반 Chat의 Claude 최종 답변 확인. `python.org` 웹 검색 한 건 확인. 웹 검색 건의 도구 응답 식별자 확인. D1 대조, GPT·일반 주제 웹 검색 미확인 |

## 구성 요소별 구현

- **Domain:** 원문 및 UTF-8 8,192바이트 제한, Provider·모델 조합, 빈 context, 불변 모델, 성공·실패 결과 계약 검증.
- **Orchestrator:** Provider 선택, 비동기 실행·타임아웃·취소, 모델·추론 강도 및 웹 근거 검증, 원래 실패 원인 보존.
- **GPTProvider:** Responses API 직접 호출, SSE 이벤트 및 완료 판정, 텍스트 Delta 복원, 웹 근거 추출, 공식 OAuth와 로컬 토큰 저장·갱신.
- **ClaudeProvider:** Claude Agent SDK 0.2.192, 모델·effort 지원 여부 확인, 독립 세션·도구·환경 변수 격리, 공식 개인 구독 상태 확인, 자식 프로세스와 표준 입출력 기반 JSON 통신, 프롬프트 및 출력 경계 검증.
- **Queue Client·Worker** — 활성 Provider의 구독 인증을 확인한 뒤 Job을 수령해요. Claim 왕복 시간을 실행 예산에 반영하고, 결과 전송 시 같은 Job ID·Execution ID·본문을 마감 내 최대 세 번 보내요. 서버는 Job의 원자적 청구와 완료 멱등성을 담당해요.
- **Gateway** — 질문 등록과 Job 생성, 소유자 범위 내 Claim, 멱등 완료, 등록 ID 기반 MCP 결과 복구를 제공해요.
- **질문 등록 CLI** — 개발·진단용이에요. 일반 사용에서는 `start_crosscheck`가 등록을 담당해요.

실제 보고하지 않은 모델·추론 강도·토큰 사용량을 임의로 추정하지 않으며, 웹 검색과 페이지 원문 조회를 별도로 기록해요.

## 학습 기록

- [Week 1 학습 기록](week1.md)
- [Week 2 Day 7 코드 리뷰](week2-day7.md)
- [Week 2 Day 8 코드 리뷰와 로컬 E2E](week2-day8.md)

## 운영 경로 사용 점검

질문 등록 CLI, Mac Worker, Claude 하위 프로세스, Sites Gateway를 진입점으로 두고 실제 코드 참조와 정식 Site의 설정을 확인했어요.

| 구분 | 대상 | 확인 내용 |
| --- | --- | --- |
| 제거 완료 | FastAPI 초기 서버, 헬스 체크 테스트, FastAPI·Uvicorn 직접 의존성 | 초기 서버는 `/health`만 제공했고 정식 등록 CLI, Worker, Gateway에서 쓰지 않았어요. Uvicorn은 Claude Agent SDK의 MCP 패키지가 요구하는 간접 의존성으로 설치돼요. |
| 제거 완료 | Sites 신원 확인 Probe | 초기 연결에 쓰던 진단 경로를 제거했어요. 실제 Chat 요청의 신원은 [운영 어댑터](../../gateway/sites-identity.mjs)가 검증해요. |
| 제거 완료 | Gateway 예약 어댑터 | 정식 Site에 연결된 예약 작업은 0개였어요. 만료 데이터는 등록 성공 뒤 호출되는 [정리 함수](../../gateway/cleanup.mjs)가 제거해요. |
| 운영 보조 | [GPT 최초 로그인·재동의](../../app/auth/siwc.py), [로컬 콜백](../../app/auth/loopback.py) | 평상시 Worker는 기존 로그인 프로필에서 액세스 토큰을 읽거나 갱신해요. `sign_in()`은 Worker 시작 경로에서 호출되지 않지만 최초 프로필 발급과 재동의에 필요해요. |
| 공개 계약 | [명시적 취소](../../gateway/README.md#명시적-취소와-상태-조회)와 [MCP 버전 호환](../../gateway/mcp.mjs) | 정식 등록 CLI와 MCP 도구에는 취소 호출이 없어요. Gateway는 소유자용 취소 API를 제공하며 Worker는 실행 전과 실행 중에 상태 API를 사용해요. 레거시 MCP 호환은 현재 운영 클라이언트의 사용 여부가 확인되지 않았어요. |
| 개발 검증 | [모의 Provider](../../app/providers/mock.py), [Python과 Gateway 간 로컬 연결](../../gateway/tests/worker-e2e.mjs) | 운영 추론에는 사용하지 않아요. 실제 모델 요청 없이 등록, 청구, 결과 저장 및 재조회 흐름을 검증해요. |
| 문서·실험 기록 | 포트폴리오 개발 계획서, [PoC 로그](../../logs/), [추가 비교 평가](../evaluation/additional/README.md), 주차별 학습 기록 | 정식 실행이나 배포에 포함되지 않아요. React·PostgreSQL·SQLAlchemy·Alembic은 보류한 기술 계획에만 남아 있고 별도 앱이나 이력 DB 구현을 찾지 못했어요. |
