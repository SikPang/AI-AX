# CrossCheck

CrossCheck는 일반 ChatGPT 안에서 답변을 한 번 더 검토하는 개인용 플러그인이에요. `@CrossCheck`로 질문하면 일반 ChatGPT(Agent A)가 최초 답변을 작성하는 동안 로컬 Worker가 GPT 또는 Claude(Agent B)에 같은 질문을 보내요. B에 전달되는 입력은 질문 원문과 실행 설정으로 제한돼요. A는 두 답변과 확인 가능한 출처를 비교해 최초 결론을 유지할지 수정할지 판단해요.

## 빠른 시작

연결할 비공개 CrossCheck 사이트, Sites 서비스 토큰, 해당 기기에 발급된 Worker 토큰, 사용할 모델의 구독 계정이 필요해요. 처음 배포한다면 [Gateway 빌드 및 운영 연결](gateway/README.md#sites-빌드와-운영-연결)에서 Sites 설정, D1 마이그레이션, 소유자 연결을 먼저 완료해요.

### Worker 실행

저장소의 `cross-check/` 디렉터리에서 사용 중인 운영체제에 맞는 명령을 실행해요. Windows에서는 WSL 2 Ubuntu의 홈 디렉터리 아래에 저장소를 클론하고 WSL 터미널을 사용해요.

| 작업 | macOS | WSL 2 |
| --- | --- | --- |
| 기기 토큰 저장 | `./init_mac.sh setup` | `./init_wsl.sh setup` |
| GPT·Claude 구독 로그인 | `./init_mac.sh login` | `./init_wsl.sh login` |
| 백그라운드 시작 | `./init_mac.sh` | `./init_wsl.sh` |
| 실행 상태와 로그 경로 확인 | `./init_mac.sh status` | `./init_wsl.sh status` |
| 종료 | `./init_mac.sh stop` | `./init_wsl.sh stop` |

- 실행 스크립트는 필요할 때 `uv`를 설치하고, Python 3.12와 `uv.lock`에 고정된 Worker 의존성을 준비해요. `setup`에서는 두 토큰을 숨김 입력으로 받아 기기에 저장해요. WSL에서는 로그인 안내에 나온 주소를 Windows 브라우저에서 열어요.
- 시작 전에 모델 계정의 추가 유료 사용 설정을 꺼요. 한 모델만 쓸 때는 `login claude` 또는 `login gpt`로 로그인하고, 시작 명령에도 `claude` 또는 `gpt`를 붙여요. 실행 모드를 바꾸려면 먼저 `stop`을 실행해요.
- 기본 로그 경로는 `~/.local/state/crosscheck/worker.log`예요. 여러 기기를 연결할 때는 기기마다 고유한 Worker ID와 토큰을 발급해요. [자격 증명과 직접 실행 안내](docs/USAGE.md#worker)

### ChatGPT에서 질문하기

1. Worker를 켜고 새 일반 Chat에서 CrossCheck 플러그인(`@CrossCheck`)을 선택해요.
2. 질문을 입력하고, ChatGPT가 `start_crosscheck` 도구 승인을 요청하면 허용해요. 질문 등록 ID와 영수증은 ChatGPT가 도구 사이에서 전달해요.
3. 최종 답변에서 A와 B의 결론이 일치했는지, 어떤 출처를 참고했는지 확인해요. 결과 대기가 먼저 끝났다면 같은 대화에서 “CrossCheck 결과를 다시 가져와 줘”라고 요청해요.

```text
@CrossCheck Python의 얕은 복사와 깊은 복사의 동작 차이를 예제로 비교해 줘.
@CrossCheck 웹 검색 없이 GPT로 17 × 23 + 9를 교차 검증해 줘.
```

| 설정 | 일반 Chat 기본값 | 변경 방법 |
| --- | --- | --- |
| B 모델 | Claude Sonnet 5.6 | “GPT로 교차 검증해 줘”라고 요청하면 GPT-6.2 Sol을 선택해요. GPT 전용 Worker를 켰다면 질문에도 GPT를 지정해요. |
| 추론 강도 | `high` | “추론 강도 `medium`으로”처럼 지정해요. 지원하는 강도는 모델별로 달라요. |
| 웹 검색 | 켜짐 | “웹 검색 없이”라고 요청하면 꺼요. Claude는 `WebSearch`에서 반환된 출처를 사용해요. |

B는 현재 질문만 받아요. 앞선 대화나 첨부 파일이 필요하면 확인에 필요한 내용을 질문에 포함해요. 질문 한도는 UTF-8 8,192바이트, A 최초 답변 한도는 16,384바이트예요. [사용법과 플랫폼 제약](docs/USAGE.md#질문하기)

## 설계와 실행 흐름

```mermaid
sequenceDiagram
    participant A as 일반 ChatGPT (Agent A)
    participant G as 비공개 Sites MCP Gateway
    participant D as Cloudflare D1
    participant W as macOS / WSL 2 Worker
    participant B as GPT / Claude (Agent B)

    A->>G: start_crosscheck (질문, 실행 설정)
    G->>D: 질문 등록 및 Job 생성
    G-->>A: 등록 ID, 영수증, 적용된 설정
    par A 최초 답변 작성
        Note over A: 질문에 대한 자체 답변 작성
        A->>G: crosscheck (등록 정보, 최초 답변)
    and B 독립 실행
        W->>G: 작업 청구 (claim)
        G-->>W: 질문 원문, 실행 설정
        W->>B: 구독 인증으로 모델 실행
        B-->>W: 답변과 근거 또는 실행 오류
        W->>G: 완료 결과 제출 (complete)
        G->>D: 결과 저장
    end
    G-->>A: 기존 Job의 결과 또는 대기 상태
    Note over A: 답변과 출처를 비교해 최종 답변 작성
```

- **등록과 조회**는 ChatGPT와 Gateway 사이의 MCP 도구가 처리해요. `start_crosscheck`는 질문을 등록하면서 Job을 만들고, 같은 요청을 유효 기간 내에 다시 보내면 같은 Job을 반환해요. `crosscheck`는 영수증, 질문 원문, 실행 설정을 확인해 기존 Job을 기다려요. `get_crosscheck_result`는 진행 상태나 저장된 결과를 추가 모델 호출 없이 조회해요. B 답변을 읽는 두 도구에는 A의 최초 답변이 필요하고, Gateway는 그 답변을 저장하지 않아요.
- **작업 배정**은 D1에서 관리해요. Worker는 비공개 Gateway에 HTTPS로 접속하고, 작업 조건을 충족하는 기기 중 한 대가 작업을 가져가요. 등록 후 12초 안에 작업을 가져갈 기기가 없으면 `worker_unavailable`이 반환돼요.
- **모델 실행**에는 검색과 답변 작성까지 최대 20분을 배정해요. GPT와 Claude를 함께 켜면 첫 모델에 남은 추론 시간의 절반(최대 10분)을 배정해요. 오류나 시간 초과 뒤 작업을 계속할 수 있으면 다른 제공자의 기본 모델로 한 번 전환해, 같은 질문과 추론·검색 설정을 남은 시간 동안 실행해요. 결과에는 전환 사유와 실제로 답한 모델이 표시돼요.
- **결과 대기**는 `crosscheck` 호출당 최대 117초예요. 먼저 대기가 끝나도 B는 기존 Job을 계속 실행해요. 저장된 결과는 완료 후 10분 동안 조회할 수 있어요. Worker가 작업 도중 종료되면 다른 기기가 이어받지 않고, 실행 기한에 도달하면 시간 초과로 처리돼요.
- **데이터 보관**은 로컬 구독 인증과 Gateway 작업 데이터로 나뉘어요. 구독 인증 정보는 Worker 기기에 남고, D1은 질문과 B의 결과를 암호화해 보관해요. Gateway는 작업을 넘길 때 질문 암호문을 지우고, 새 질문이 등록될 때 만료 데이터를 정리해요. 출처가 각 주장을 뒷받침하는지 판단하는 단계는 A에 맡겨요.

## 저장소 구조

| 경로 | 역할 |
| --- | --- |
| [`gateway/`](gateway/) | JavaScript 기반 Sites MCP·Worker HTTP API, 소유자 인증, D1 대기열·결과 조회 및 마이그레이션 |
| [`app/domain/`](app/domain/) · [`app/application/`](app/application/) | Pydantic 데이터 계약, Provider 인터페이스, 모델 실행·시간 제한·결과 검증을 담당하는 오케스트레이터 |
| [`app/worker/`](app/worker/) · [`app/infrastructure/`](app/infrastructure/) | Python Worker 진입점, 작업 폴링·상태 확인·결과 제출, HTTPX 기반 Gateway 클라이언트 |
| [`app/providers/`](app/providers/) · [`app/auth/`](app/auth/) | GPT Responses 스트리밍 어댑터, 격리된 Claude Agent SDK 실행, 로컬 구독 인증 |
| [`init_mac.sh`](init_mac.sh) · [`init_wsl.sh`](init_wsl.sh) · [`scripts/`](scripts/) | OS별 진입점과 공통 백그라운드 실행 스크립트 |
| [`app/register_question.py`](app/register_question.py) | 개발·진단용 질문 등록 CLI |
| [`tests/`](tests/) · [`gateway/tests/`](gateway/tests/) | Python 단위 테스트, Gateway 테스트, 모의 Provider를 사용하는 로컬 E2E |
| [`docs/`](docs/) · [`logs/`](logs/) | 사용법, 설계 기준안, 학습·운영 검증 기록 |

## 개발 및 검증

Python 3.12, `uv`, `node:sqlite`를 지원하는 Node.js를 준비하고 `cross-check/`에서 실행해요. Gateway 빌드는 배포용 파일을 `gateway/dist/`에 생성해요.

```sh
uv sync --locked
uv run --locked pytest
uv run --locked ruff check app tests
uv run --locked ruff format --check app tests
node --test gateway/tests/*.test.mjs
node gateway/scripts/build-sites.mjs
```

로컬 E2E는 모의 Provider와 SQLite를 사용해 Chat·CLI 등록, Worker 청구, 결과 저장, 응답 유실 후 재조회를 확인해요. 운영에서는 이전 등록 경로에서 GPT와 Claude가 모두 성공했고, Chat 시작 경로에서는 Claude Sonnet 5.6의 최종 답변 반환을 확인했어요. 기록에 있는 웹 검색 사례는 `python.org` 문서로 범위를 좁힌 질문으로, 당시에는 `WebFetch`도 사용했어요. 현재 `WebSearch` 전용 동작과 일반 주제의 웹 검색, Chat 시작 경로에서의 GPT 실행은 운영 검증이 남아 있어요. 답변 품질의 정량 비교는 실측 전 단계예요. [운영 및 실험 검증 기록](docs/evaluation/VERIFICATION.md)

## 상세 문서

- [설치, 사용법 및 운영 제약](docs/USAGE.md)
- [Gateway 설정, 배포와 통신 계약](gateway/README.md)
- [설계 기준안](docs/ARCHITECTURE.md)과 [요구사항](docs/REQUIREMENTS.md)
- [개발 및 학습 기록](docs/learning/PROGRESS.md)
