# CrossCheck

일반 ChatGPT의 최초 답변을 별도로 실행한 GPT 또는 Claude의 답변과 비교하는 개인용 교차 검증 도구예요. 두 답변과 확인 가능한 근거를 바탕으로 ChatGPT가 최초 결론을 유지하거나 수정해요.

## 작동 방식

Mac이나 Windows의 WSL 2에서 Worker를 실행해 두고, 일반 ChatGPT에서 `@CrossCheck`를 선택해 질문을 입력하면 아래 순서로 진행돼요. 질문 파일, CLI 사전 등록, JSON 붙여넣기는 필요 없어요.

1. ChatGPT의 Agent A가 `start_crosscheck`로 질문과 설정을 보내요. Gateway는 질문을 등록해 Agent B의 작업을 대기열에 넣고, B를 기다리지 않고 식별 정보만 반환해요.
2. A가 독립적으로 답변을 작성하는 동안, Worker가 B에 질문 원문과 실행 설정을 전달해요. A의 답변은 B에게 공유하지 않아요.
3. A는 최초 답변을 `crosscheck`로 제출한 뒤 같은 작업의 결과를 받아 비교해요. 저장된 결과는 `get_crosscheck_result`로 추가 추론 없이 다시 조회할 수 있어요.

> 운영 배포 뒤 일반 Chat에서 Claude 교차 검증 한 건의 최종 답변을 확인했어요. `python.org` 문서를 조회하는 웹 검색 한 건도 확인했고, GPT와 일반 주제의 웹 검색은 아직 확인하지 않았어요. [검증 기록](docs/evaluation/VERIFICATION.md)

## 구성

```mermaid
flowchart TD
    U["사용자"] --> A["일반 ChatGPT · Agent A"]
    A <-->|MCP| S["Sites MCP Gateway"]
    S <--> D[("Cloudflare D1")]
    W["Mac / WSL Worker"] <-->|HTTPS · claim/status/complete| S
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

Worker는 Python으로 실행하고, 기존 구독 인증을 사용해 GPT의 Responses API 또는 Claude Agent SDK에 연결해요. Gateway는 ChatGPT Sites에서 MCP 도구를 제공하고 D1에 작업 상태와 암호화된 데이터를 저장해요.

## 문서

- [설치 및 사용 방법](docs/USAGE.md)
- [요구사항](docs/REQUIREMENTS.md)
- [아키텍처](docs/ARCHITECTURE.md)
- [Gateway 설정과 통신 계약](gateway/README.md)
- [개발 및 학습 기록](docs/learning/PROGRESS.md)
- [검증 기록](docs/evaluation/VERIFICATION.md)
