# CrossCheck

일반 ChatGPT의 최초 답변을 별도로 실행한 GPT 또는 Claude의 답변과 비교하는 개인용 교차 검증 도구예요. 두 답변과 확인 가능한 근거를 바탕으로 ChatGPT가 최초 결론을 유지하거나 수정해요.

## 작동 방식

1. Mac에서 질문과 모델 설정을 등록하면 Agent B의 작업이 바로 대기열에 들어가요.
2. 일반 ChatGPT의 Agent A가 독립적으로 답변을 작성하는 동안, Mac Worker가 Agent B에 질문 원문과 실행 설정을 전달해요. A의 답변은 B에게 공유하지 않아요.
3. A는 비공개 Sites MCP Gateway에서 같은 작업의 결과를 받아 자신의 답변과 비교해요. 저장된 결과는 추가 추론 없이 다시 조회할 수 있어요.

## 구성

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

등록 CLI와 Worker는 Python으로 실행해요. Worker는 기존 구독 인증을 사용해 GPT의 Responses API 또는 Claude Agent SDK에 연결해요. Gateway는 ChatGPT Sites에서 MCP 도구를 제공하고 D1에 작업 상태와 암호화된 데이터를 저장해요.

## 문서

- [설치 및 사용 방법](docs/USAGE.md)
- [요구사항](docs/REQUIREMENTS.md)
- [아키텍처](docs/ARCHITECTURE.md)
- [Gateway 설정과 통신 계약](gateway/README.md)
- [개발 및 학습 기록](docs/learning/PROGRESS.md)
- [검증 기록](docs/evaluation/VERIFICATION.md)
