import { MAX_DRAFT_BYTES, validText } from "./contracts.mjs";
import { isObject } from "./http.mjs";

// A Chat tool call can stop waiting while the Worker continues the registered Job.
export const MAX_WAIT_MS = 117_000;
const REQUEST_CLOSED = Symbol("request closed");
const WAIT_EXPIRED = Symbol("wait expired");

async function untilAbort(operation, signal) {
  signal.throwIfAborted();
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const result = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    });
    return await Promise.race([aborted, result]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function pause(milliseconds, signal) {
  let timer;
  try {
    await untilAbort(() => new Promise((resolve) => { timer = setTimeout(resolve, milliseconds); }), signal);
  } finally {
    clearTimeout(timer);
  }
}

export async function runToolCall({
  name, args, verifyOwner, startCrosscheck, verifyRegisteredJob, results, requestSignal, waitTimeoutMs,
  pollIntervalMs,
}) {
  const controller = new AbortController();
  const { signal } = controller;
  const close = () => controller.abort(REQUEST_CLOSED);
  if (requestSignal.aborted) close();
  else requestSignal.addEventListener("abort", close, { once: true });
  const timer = setTimeout(() => controller.abort(WAIT_EXPIRED), waitTimeoutMs);
  let pending;
  let authenticated = false;

  try {
    const owner = await untilAbort(verifyOwner, signal);
    if (owner === null) return { status: "chat_user_required" };
    authenticated = true;
    const read = (input) => untilAbort(() => results.readRegisteredResult(owner, input), signal);
    if (name === "start_crosscheck") return await untilAbort(() => startCrosscheck(owner, args), signal);
    if (name === "get_crosscheck_result") {
      // Recovery also requires A's draft, so B cannot be read before one is submitted.
      const { initial_answer, ...lookup } = isObject(args) ? args : {};
      if (!validText(initial_answer, MAX_DRAFT_BYTES)) return { status: "initial_answer_required" };
      return await read(lookup);
    }

    const verified = await untilAbort(() => verifyRegisteredJob(owner, args, { signal }), signal);
    if (verified.status !== "verified") return verified;
    pending = { job_id: verified.job_id };
    const lookup = { test_question_id: args.test_question_id };
    let interval = Math.min(500, pollIntervalMs);
    for (;;) {
      const result = await read(lookup);
      if (result.status !== "queued" && result.status !== "claimed") return result;
      pending = result;
      await pause(interval, signal);
      interval = pollIntervalMs;
    }
  } catch (error) {
    const status = error === REQUEST_CLOSED ? "request_closed" :
      error === WAIT_EXPIRED && authenticated ? "mcp_wait_timeout" :
      "queue_unavailable";
    return { ...pending, status };
  } finally {
    clearTimeout(timer);
    requestSignal.removeEventListener("abort", close);
  }
}
