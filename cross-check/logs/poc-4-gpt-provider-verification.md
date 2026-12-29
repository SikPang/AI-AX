# PoC 4 GPT Provider 실호출 기록

두 건 모두 Mac의 실제 GPT 브리지를 거쳐 기존 Sign in with ChatGPT 구독으로 실행했어요. 일반 Chat 경로를 통한 실행과 별개예요. 응답 원문, 입력 원문 및 인증 값은 기록하지 않았어요.

| 웹 검색 | 완료 | 모델 | 실제 추론 강도 | Worker monotonic | Provider monotonic | 보고된 출력 토큰 | 완료된 웹 호출 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 끔 | b_complete | gpt-6.1-sol | medium | 2.898초 | 2.815초 | 51 | 0 |
| 켬 | b_complete | gpt-6.1-sol | medium | 6.099초 | 6.015초 | 78 | 1 |

웹 실행의 공식 출처는 https://docs.python.org/3/library/asyncio-runner.html예요.

로컬 브리지는 두 실행에서 질문과 맥락만 사용했고 Responses 요청은 새 단발 호출로 구성했어요. Site와 Mac의 시각 차이는 사용하지 않았어요.

