import { START_TIME } from "./database-fixture.mjs";

export const GPT = { provider: "gpt", model: "gpt-6.1-sol", reasoning_effort: "medium", web_search: false };
export const CLAUDE = { provider: "claude", model: "claude-sonnet-5-5", reasoning_effort: "high", web_search: true };
export const ANSWER = "저장할 독립 답변 🧪";

export function successResult(options = GPT, answer = ANSWER) {
  const web = options.web_search;
  const url = "https://example.org/문서";
  return {
    status: "b_complete",
    answer,
    sources: web ? [{ url, title: "공식 문서", evidence: ["search_result", "answer_citation"] }] : [],
    metadata: {
      provider: options.provider,
      requested_model: options.model,
      model: options.model,
      requested_effort: options.reasoning_effort,
      reported_effort: null,
      web_search: web,
      web_calls: web ? 1 : 0,
      web_evidence: {
        search_performed: web,
        page_fetch_performed: false,
        calls: web ? [{ action: "WebSearch", status: "completed" }] : [],
        calls_truncated: false,
        claim_status: "not_verified_by_worker",
      },
      output_tokens: 12,
      provider_elapsed_seconds: 0.5,
      input_fields: ["question", "context"],
      stored: options.provider === "gpt" ? false : null,
      new_request: true,
    },
  };
}

export function receiptFor(jobId, result = successResult()) {
  return {
    job_id: jobId,
    execution_id: crypto.randomUUID(),
    kind: "crosscheck",
    result,
    worker_started_at: new Date(START_TIME).toISOString(),
    worker_finished_at: new Date(START_TIME + 500).toISOString(),
    worker_elapsed_ms: 500,
  };
}

export function completionRequest(payload, headers = { "content-type": "application/json" }) {
  const body = typeof payload === "string" || payload instanceof Uint8Array || payload instanceof ReadableStream
    ? payload
    : JSON.stringify(payload);
  return new Request("https://queue.invalid/worker/complete", { method: "POST", headers, body, duplex: "half" });
}
