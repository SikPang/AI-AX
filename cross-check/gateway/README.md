# CrossCheck Gateway

`index.mjs`는 정식 Gateway의 Fetch 진입점이에요. `migrations/0001_initial.sql`을 적용한 데이터베이스와 등록·Claim·완료·조회 서비스를 연결해요.

| 경로 | 사용자 신원과 동작 |
| --- | --- |
| `POST /owner/test-questions` | `X-CrossCheck-Registration-Token`에 서버가 매핑한 소유자로 질문과 설정을 등록해요. |
| `POST /worker/claim` | `X-CrossCheck-Worker-Token`에 매핑된 Worker와 허용 소유자 범위에서만 청구해요. 기존 Provider 활성화 헤더와 Claim 응답 필드를 사용해요. |
| `POST /worker/complete` | 같은 Worker 인증을 적용하고, 실제 Job을 청구한 Worker인지 확인해요. 같은 Job·Execution ID의 재전송에는 `already_completed`를 반환해요. |
| `POST /mcp` | `initialize`, `server/discover`, `tools/list`는 공개 메타데이터를 반환해요. `crosscheck`, `get_crosscheck_result`는 검증된 Chat 사용자에게만 제공해요. |

## 인증과 비밀 설정

| 서버 바인딩 | 값 |
| --- | --- |
| `DB` | Gateway 스키마를 사용하는 기본 D1 바인딩 |
| `CROSSCHECK_REGISTRATION_TOKEN` | 등록 서비스용 토큰. 암호학적으로 안전한 난수 32바이트를 소문자 16진수로 인코딩한 값 |
| `CROSSCHECK_REGISTRATION_OWNER_ID` | 등록 토큰에 연결된 소유자 ID |
| `CROSSCHECK_WORKER_CREDENTIALS` | Worker별 `{token, id, ownerIds}` 항목을 담은 JSON 배열. 각 토큰은 등록 토큰과 같은 형식으로 발급하고, Worker ID와 토큰은 각각 고유해야 해요. |
| `CROSSCHECK_QUESTION_ENCRYPTION_KEY` | 질문 암호화용 Base64 키. 디코딩한 길이는 32바이트예요. |
| `CROSSCHECK_RESULT_ENCRYPTION_KEY` | 결과 암호화용 Base64 키. 질문용 키와 별도로 발급한 32바이트 키를 사용해요. |

토큰과 암호화 키는 서버 비밀 바인딩으로 주입해요. 등록과 Worker에 같은 토큰을 설정하거나 Worker 매핑을 해석할 수 없으면 해당 인증 요청을 거부해요. Worker가 보내는 `OAI-Sites-Authorization`은 Sites 접근 계층용이에요. Gateway는 소유권을 확인할 때 서버가 설정한 역할별 매핑만 사용해요.

Chat 사용자 검증은 `createGateway({ verifyChatIdentity })`에서 주입해요. 이 함수는 플랫폼이 인증한 안정적인 사용자 ID를 반환해야 하고, 같은 소유자의 등록 ID 설정과 일치해야 해요. 현재 Sites가 `oai-authenticated-user-id`를 신뢰할 수 있는 신원으로 제공한다는 보장과, 모든 진입 경로에서 같은 이름의 클라이언트 헤더를 제거하고 검증된 값으로 바꾼다는 보장은 확인되지 않았어요. 기본 진입점은 검증기를 설정하지 않으며 원시 헤더와 요청 본문의 사용자 ID를 읽지 않아요. 검증기가 없거나 실패하면 두 도구는 `chat_user_required`를 반환해요. [Sites 호스팅 안내](https://help.openai.com/en/articles/20001547-hosting-a-plugin-with-chatgpt-sites)

HTTP `Origin`이 있으면 `createGateway({ allowedMcpOrigins })`에 명시된 Origin만 허용해요. PoC의 호환 동작에 따라 MCP 라우팅 헤더가 있으면 본문과의 일치를 검사해요. 응답은 JSON이며 서버가 세션을 유지하지 않는 방식이에요. [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)

## 대기와 결과 복구

`crosscheck`는 소유권과 등록 원문·옵션을 검증한 뒤 Job을 한 번 생성하고 조회 서비스에서 결과를 기다려요. 대기 상한은 117초이며, 플랫폼의 Chat 요청 한도는 아직 확인되지 않았어요. 요청에 취소 신호가 전달되면 새 조회를 멈추고 대기 타이머를 정리해요. 이미 시작한 DB 작업, Job 실행 및 결과 보존은 각각의 서비스와 기한을 따라가요.

같은 등록으로 다시 `crosscheck`를 호출하면 이미 사용된 등록으로 응답해요. 완료 응답 유실이나 대기 종료 후에는 같은 등록 ID로 `get_crosscheck_result`를 호출해요. 소유자가 결과 보존 기간 안에 조회하면 원래 Job·Execution ID와 완료 결과를 같은 MCP 형식으로 받아요.

로컬 검증은 Node의 Fetch API와 SQLite, 모의 Chat 신원으로 실행해요.

```sh
node --test gateway/tests/*.test.mjs
```
