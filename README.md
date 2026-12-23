# CrossCheck AI

실제 일반 ChatGPT의 최초 답변을 독립적인 GPT 또는 Claude 답변과 비교 검증하는 개인용 AI 엔지니어링 포트폴리오예요. 단일 모델의 답변을 그대로 신뢰하는 대신, 별도의 독립 답변과 확인 가능한 근거를 바탕으로 최초 결론을 유지하거나 수정하는 흐름을 목표로 해요.

**현재 단계: Week 2 · Day 6 구현 완료 — 다음은 Queue Client 및 Worker예요.**

## 핵심 설계

- Agent A는 실제 일반 ChatGPT를 사용하고, Agent B는 선택된 GPT 또는 Claude를 새 요청·세션으로 실행해요.
- 사전 등록된 질문 원문과 설정만 B에 전달하며, A의 초안이나 결론을 공유하지 않아요.
- Provider별 인증과 호출 방식을 공통 인터페이스 뒤로 분리하고, Orchestrator에서 실행 예산과 결과 계약을 관리해요.
- 구독 인증 정보는 Mac의 로컬 실행 환경에만 보관해요.
- Job 실행 및 결과 저장과 Chat 전달을 구분하고, 응답 유실 시 중복 추론 없이 저장된 결과를 복구하는 것을 목표로 해요.

### 목표 아키텍처

```mermaid
flowchart TD
    U["사용자 / 로컬 UI"] --> L["FastAPI · 로컬 등록/조회"]
    U --> A["일반 ChatGPT · Agent A"]
    L --> S["Sites MCP Gateway"]
    A <-->|MCP| S
    S <--> D[("Cloudflare D1")]
    W["Mac Worker"] <-->|HTTPS · claim/complete| S
    subgraph Engine["정식 실행 엔진 · Day 6 구현 완료"]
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

위 그림은 통합 완료 후의 구조예요. Day 6까지 Domain과 실행 엔진을 구현했으며, 정식 Queue Client, Worker, 등록·조회 API 및 Sites 통합은 아직 완료하지 않았어요.

## 개발 진행 상황

| 일정 | 구현 내용 | 상태 |
| --- | --- | --- |
| Day 1 | 구독 기반 GPT·Claude 호출, Sites MCP·D1·Mac Worker 연동 PoC | 기술 타당성 검증 종료 |
| Day 2 | Python 3.12, uv, FastAPI, Pydantic, 테스트 환경 구성 | 완료 |
| Day 3 | 불변 Domain 모델, 입력·결과 검증, ProviderPort, MockProvider | 완료 |
| Day 4 | Orchestrator, 실행 예산, 취소 처리, 결과 계약 및 오류 보존 | 완료 |
| Day 5 | GPTProvider, HTTPX·SSE, ChatGPT OAuth 및 토큰 관리 | 구현·오프라인 검증 완료 |
| Day 6 | ClaudeProvider, Agent SDK, 구독 인증 확인, 프로세스 격리 및 JSON 통신 | 구현·오프라인 검증 완료 |
| 다음 | Queue Client 및 Worker, 로컬 API와 Sites 통합, 결과 복구 | 미완료 |

### 현재 구현된 기능

- **Domain:** 원문 및 UTF-8 8,192바이트 제한, Provider·모델 조합, 빈 context, 불변 모델, 성공·실패 결과 계약 검증.
- **Orchestrator:** Provider 선택, 비동기 실행·타임아웃·취소, 모델·추론 강도 및 웹 근거 검증, 원래 실패 원인 보존.
- **GPTProvider:** Responses API 직접 호출, SSE 이벤트 및 완료 판정, 텍스트 Delta 복원, 웹 근거 추출, 공식 OAuth와 로컬 토큰 저장·갱신.
- **ClaudeProvider:** Claude Agent SDK 0.2.192, 모델·effort 지원 여부 확인, 독립 세션·도구·환경 변수 격리, 공식 개인 구독 상태 확인, 자식 프로세스와 표준 입출력 기반 JSON 통신, 프롬프트 및 출력 경계 검증.
- **FastAPI:** 초기 애플리케이션 및 `GET /health` 구현.

실제 보고하지 않은 모델·추론 강도·토큰 사용량을 임의로 추정하지 않으며, 웹 검색과 페이지 원문 조회를 별도로 기록해요.

## 검증 결과 및 한계

| 검증 | 결과 |
| --- | --- |
| 기존 PoC | 실제 일반 Chat에서 같은 턴 교차 검증 성공 6건 |
| 결과 유실 복구 추가 실험 | 격리 환경에서 동일 Job·실행 ID 재조회 및 중복 추론 방지 확인 |
| 정식 코드 Day 6 | pytest 358개 통과, Ruff lint·format 및 git diff --check 통과 (Codex 실행 보고 기준) |
| 정식 코드 실제 구독 인증·모델 호출·일반 Chat E2E | 미검증 |
| 정량 품질 비교 | 사전 등록 12문항, 실측 미실행 |

PoC 성공은 정식 제품의 통합 완료나 정확도 향상을 의미하지 않아요. 실제 Chat의 결과 수신 중단 및 저장 전 장애가 확인된 만큼, 정식 구현의 결과 복구와 보안·보존 기간 검증이 남아 있어요. 추가 사용량 크레딧 OFF는 사용자 확인이 필요하고, 프로그램의 확인 플래그가 실제 계정 과금 설정을 강제하는 것은 아니에요.

## 기술 스택

| 영역 | 기술 |
| --- | --- |
| 런타임·의존성 | Python 3.12, uv |
| 데이터 계약·백엔드 | Pydantic, FastAPI, Uvicorn |
| 비동기 I/O | asyncio, HTTPX, subprocess |
| AI 연동 | OpenAI Responses API, Sign in with ChatGPT OAuth, Claude Agent SDK |
| 검증 | pytest, pytest-asyncio, Ruff |
| 서비스 통합 (PoC 검증 / 정식 통합 예정) | ChatGPT Sites, MCP, Cloudflare D1 |
| 확장 예정 | PostgreSQL, React·TypeScript, 데이터 처리 및 업무 자동화 |

## 저장소 구조

```text
app/
├── main.py                 # FastAPI 초기 진입점
├── domain/                  # 데이터 모델·오류 계약
├── application/
│   ├── ports.py             # ProviderPort
│   └── orchestrator.py      # 실행 흐름·결과 검증
├── providers/
│   ├── mock.py              # 네트워크 없는 Mock
│   ├── gpt.py               # GPT Responses API
│   ├── claude.py            # Claude 실행 프로세스 관리
│   └── claude_runtime.py    # SDK 실행·결과 변환
└── auth/                    # GPT OAuth·Claude 구독 인증 경계
tests/                       # 정식 코드 자동화 테스트
poc/                         # 기술 검증 및 운영 PoC 기록
docs/                        # 요구사항·아키텍처·학습 및 평가 기록
```

## 설치 및 실행

저장소 루트에서 실행해요. Python 3.12가 설치되어 있다면 첫 번째 명령어는 생략해도 돼요.

```sh
uv python install 3.12
uv sync --locked
uv run --locked uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload
```

다른 터미널에서 상태 확인:

```sh
curl -i http://127.0.0.1:8000/health
```

현재는 `200 OK`와 `{"status":"ok"}`를 반환하는 기본 API를 실행할 수 있어요. 로컬 상태 확인 및 오프라인 테스트에는 실제 모델 인증 정보가 필요하지 않아요. 모델 호출을 위한 정식 Worker 진입점은 다음 단계에서 구현해요.

## 테스트 및 코드 검사

```sh
uv run --locked pytest
uv run --locked ruff check app tests
uv run --locked ruff format --check app tests
git diff --check
```

실제 모델 추론 없이 MockTransport, 합성 SDK 메시지, 가상 프로세스와 로컬 자식 프로세스를 사용해 정상·실패·경계 조건을 검증해요.

## 프로젝트 문서

- [제품 요구사항](docs/REQUIREMENTS.md)
- [아키텍처](docs/ARCHITECTURE.md)
- [개발 및 AI 협업 지침](AGENTS.md)
- [주차별 개발·학습 기록](docs/learning/)
- [PoC 최종 보고서](poc/POC_FINAL_REPORT.md)
- [응답 유실 복구 실험 및 품질 평가 계획](docs/evaluation/additional/README.md)
- [Day 6 완료 기준 커밋](https://github.com/SikPang/AX-CrossCheck/commit/02235f4c5a272aa6e1336e887ff4c89592448f5a)
