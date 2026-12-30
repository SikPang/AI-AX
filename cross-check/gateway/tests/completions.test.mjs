import assert from "node:assert/strict";
import { test } from "node:test";

import { createClaimService } from "../claims.mjs";
import { createCompletionService } from "../completions.mjs";
import { MAX_RESULT_BYTES } from "../contracts.mjs";
import { importQuestionKey } from "../question-cipher.mjs";
import { createRegistrationService } from "../registrations.mjs";
import { importResultKey, openResult } from "../result-cipher.mjs";
import { START_TIME, createTestDatabase, randomKey } from "./database-fixture.mjs";

const OWNER = "owner-1";
const WORKER = { id: "worker-1", ownerIds: [OWNER] };
const OTHER_WORKER = { id: "worker-2", ownerIds: [OWNER] };
const GPT = { provider: "gpt", model: "gpt-6.1-sol", reasoning_effort: "medium", web_search: false };
const CLAUDE = { provider: "claude", model: "claude-sonnet-5-5", reasoning_effort: "high", web_search: true };
const QUESTION = "등록 질문 😀";
const ANSWER = "저장할 독립 답변 🧪";

function successResult(options = GPT, answer = ANSWER) {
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

function receiptFor(jobId, result = successResult()) {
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

function request(payload, headers = { "content-type": "application/json" }) {
  const body = typeof payload === "string" || payload instanceof Uint8Array || payload instanceof ReadableStream
    ? payload
    : JSON.stringify(payload);
  return new Request("https://queue.invalid/worker/complete", { method: "POST", headers, body, duplex: "half" });
}

function fixture(t) {
  const { db, sql, clock, calls, hooks } = createTestDatabase(t);
  const questionEncryptionKey = randomKey();
  const resultEncryptionKey = randomKey();
  const registration = createRegistrationService({ db, questionEncryptionKey });
  const { claimJob } = createClaimService({ db, questionEncryptionKey });
  const completion = (key = resultEncryptionKey) => createCompletionService({
    db, questionEncryptionKey, resultEncryptionKey: key,
  });
  const { completeJob } = completion();
  const submit = (payload, worker = WORKER) => completeJob(worker, request(payload));
  const job = (id) => sql.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
  const saved = (id) => sql.prepare("SELECT * FROM job_results WHERE job_id = ?").get(id);
  const count = () => sql.prepare("SELECT count(*) AS total FROM job_results").get().total;

  async function enqueue({ options = GPT, claim = true } = {}) {
    const registered = await registration.registerQuestion(OWNER, { question: QUESTION, ...options });
    assert.equal(registered.status, "registered");
    const { status, job_id } = await registration.createJob(OWNER, {
      test_question_id: registered.test_question_id,
      question: QUESTION,
      context: "",
      initial_answer: "합성 A 초안",
      ...options,
    });
    assert.equal(status, "queued");
    if (claim) {
      const response = await claimJob(WORKER, [options.provider]);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).job_id, job_id);
    }
    return job_id;
  }

  return { sql, clock, calls, hooks, questionEncryptionKey, resultEncryptionKey, completion, completeJob,
    submit, job, saved, count, enqueue };
}

async function expect(response, status, payload) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { status: payload });
}

for (const options of [GPT, CLAUDE]) {
  test(`stores and authenticates the ${options.provider} result and atomically completes its Job`, async (t) => {
    const f = fixture(t);
    const id = await f.enqueue({ options });
    const claim = f.job(id);
    const result = successResult(options);
    // Clock drift can invert Worker wall timestamps. Its elapsed time is separate.
    const receipt = { ...receiptFor(id, result), worker_finished_at: new Date(START_TIME - 1).toISOString() };
    f.clock.now += 500;

    await expect(await f.submit(receipt), 200, "completed");
    const saved = f.saved(id);
    assert.equal(saved.claim_id, claim.claim_id);
    assert.equal(saved.execution_id, receipt.execution_id);
    assert.equal(saved.outcome, "b_complete");
    assert.equal(saved.worker_started_at, receipt.worker_started_at);
    assert.equal(saved.worker_finished_at, receipt.worker_finished_at);
    assert.equal(saved.worker_elapsed_ms, receipt.worker_elapsed_ms);
    assert.equal(saved.committed_at, f.clock.now);
    assert.equal(f.job(id).state, "completed");
    assert.equal(f.job(id).finished_at, saved.committed_at);
    assert.equal(f.job(id).metadata_expires_at - saved.committed_at, 86_400_000);
    assert.equal(saved.result_expires_at - saved.committed_at, 600_000);
    assert.ok(!saved.result_ciphertext.includes(ANSWER));
    assert.ok(f.calls.every(({ args }) => !args.some((arg) => (
      typeof arg === "string" && [ANSWER, f.resultEncryptionKey, f.questionEncryptionKey].some((text) => arg.includes(text))
    ))));

    const key = await importResultKey(f.resultEncryptionKey, f.questionEncryptionKey);
    assert.deepEqual(await openResult(key, id, receipt.execution_id, saved.result_ciphertext), result);
    await assert.rejects(openResult(key, crypto.randomUUID(), receipt.execution_id, saved.result_ciphertext));
    await assert.rejects(openResult(key, id, crypto.randomUUID(), saved.result_ciphertext));
    const questionKey = await importQuestionKey(f.questionEncryptionKey);
    await assert.rejects(openResult(questionKey, id, receipt.execution_id, saved.result_ciphertext));
  });
}

test("commits a status-only Provider failure separately from the completed Job state", async (t) => {
  const f = fixture(t);
  const id = await f.enqueue({ options: CLAUDE });
  const receipt = receiptFor(id, { status: "usage_limit" });
  await expect(await f.submit(receipt), 200, "completed");
  const saved = f.saved(id);
  assert.equal(saved.outcome, "usage_limit");
  assert.equal(f.job(id).state, "completed");
  assert.deepEqual(await openResult(await importResultKey(f.resultEncryptionKey), id, receipt.execution_id,
    saved.result_ciphertext), receipt.result);
});

test("acknowledges retries by Job and Execution ID without rewriting the receipt, even after payload expiry", async (t) => {
  const f = fixture(t);
  const id = await f.enqueue();
  const receipt = receiptFor(id);
  await expect(await f.submit(receipt), 200, "completed");
  const saved = f.saved(id);
  await expect(await f.submit(receipt), 200, "already_completed");
  await expect(await f.submit({ ...receipt, result: successResult(GPT, "변경된 본문") }), 200, "already_completed");
  await expect(await f.submit({ ...receipt, execution_id: crypto.randomUUID() }), 409, "result_rejected");
  assert.deepEqual(f.saved(id), saved);
  assert.equal(f.count(), 1);

  f.clock.now = saved.result_expires_at;
  f.sql.prepare("UPDATE job_results SET result_ciphertext = NULL WHERE result_expires_at <= ?").run(f.clock.now);
  await expect(await f.submit(receipt), 200, "already_completed");
  assert.equal(f.saved(id).result_ciphertext, null);
  assert.equal(f.saved(id).committed_at, saved.committed_at);
  assert.equal(f.job(id).state, "completed");
});

test("an existing execution ID cannot be reused for a different Job", async (t) => {
  const f = fixture(t);
  const first = await f.enqueue();
  const receipt = receiptFor(first);
  await expect(await f.submit(receipt), 200, "completed");
  const second = await f.enqueue();
  await expect(await f.submit({ ...receipt, job_id: second }), 409, "result_rejected");
  assert.equal(f.job(second).state, "claimed");
  assert.equal(f.saved(second), undefined);
  assert.equal(f.count(), 1);
});

for (const sameExecution of [true, false]) {
  test(`concurrent submissions commit one row with ${sameExecution ? "matching" : "different"} execution IDs`,
    { timeout: 5000 }, async (t) => {
      const f = fixture(t);
      const id = await f.enqueue();
      const receipt = receiptFor(id);
      const ready = Promise.withResolvers();
      let contenders = 0;
      f.hooks.before = async (statement) => {
        if (!statement.includes("INSERT INTO job_results")) return;
        if (++contenders === 2) ready.resolve();
        await ready.promise;
      };

      const responses = await Promise.all([f.submit(receipt), f.submit(sameExecution ? receipt : receiptFor(id))]);
      const states = await Promise.all(responses.map(async (response) => (await response.json()).status));
      assert.deepEqual(states.sort(), sameExecution ? ["already_completed", "completed"] : ["completed", "result_rejected"]);
      assert.deepEqual(responses.map(({ status }) => status).sort(), sameExecution ? [200, 200] : [200, 409]);
      assert.equal(f.count(), 1);
      assert.equal(f.job(id).state, "completed");
    });
}

test("checks authentication, owner scope and the saved claiming Worker before storing or acknowledging", async (t) => {
  const f = fixture(t);
  const id = await f.enqueue();
  const receipt = receiptFor(id);
  const unscoped = { id: WORKER.id, ownerIds: ["other-owner"] };
  await expect(await f.completeJob(null, request(receipt)), 401, "unauthorized");
  await expect(await f.submit(receipt, OTHER_WORKER), 409, "result_rejected");
  await expect(await f.submit(receipt, unscoped), 409, "result_rejected");
  await expect(await f.submit(receiptFor(await f.enqueue({ claim: false }))), 409, "result_rejected");
  assert.equal(f.count(), 0);
  await expect(await f.submit(receipt), 200, "completed");
  await expect(await f.submit(receipt, OTHER_WORKER), 409, "result_rejected");
  await expect(await f.submit(receipt, unscoped), 409, "result_rejected");
});

test("returns 409 at the execution deadline, including when it passes just before the INSERT", async (t) => {
  const f = fixture(t);
  const id = await f.enqueue();
  const receipt = receiptFor(id);
  f.hooks.before = (statement) => {
    if (statement.includes("INSERT INTO job_results")) f.clock.now = f.job(id).deadline_at;
  };
  await expect(await f.submit(receipt), 409, "result_rejected");
  await expect(await f.submit(receipt), 409, "result_rejected");
  assert.equal(f.count(), 0);
  assert.equal(f.job(id).state, "claimed");
});

test("cancellation before the INSERT leaves no result", async (t) => {
  const f = fixture(t);
  const id = await f.enqueue();
  f.hooks.before = (statement) => {
    if (statement.includes("INSERT INTO job_results")) {
      f.sql.prepare("UPDATE jobs SET state='cancelled', finished_at=? WHERE id=?").run(f.clock.now, id);
    }
  };
  await expect(await f.submit(receiptFor(id)), 409, "result_rejected");
  assert.equal(f.count(), 0);
  assert.equal(f.job(id).state, "cancelled");
});

test("retried delivery after a lost completion acknowledgement keeps the committed row", async (t) => {
  const f = fixture(t);
  const id = await f.enqueue();
  const receipt = receiptFor(id);
  f.hooks.after = (statement, row) => {
    if (statement.includes("INSERT INTO job_results") && row) throw new Error("synthetic lost acknowledgement");
    return row;
  };
  await expect(await f.submit(receipt), 503, "queue_unavailable");
  const saved = f.saved(id);
  assert.equal(f.job(id).state, "completed");
  await expect(await f.submit(receipt), 200, "already_completed");
  assert.deepEqual(f.saved(id), saved);
  assert.equal(f.count(), 1);
});

test("rejects mismatched Provider settings and malformed receipt fields", async (t) => {
  const f = fixture(t);
  const id = await f.enqueue();
  const receipt = receiptFor(id);
  const result = receipt.result;
  for (const changes of [
    { provider: "claude" }, { requested_model: CLAUDE.model }, { model: CLAUDE.model },
    { requested_effort: "high" }, { reported_effort: "high" }, { web_search: true },
    { stored: null }, { new_request: false }, { input_fields: ["question", "initial_answer"] },
    { provider_elapsed_seconds: -1 }, { output_tokens: 1.5 }, { web_calls: 1 },
  ]) {
    await expect(await f.submit({ ...receipt, result: { ...result, metadata: { ...result.metadata, ...changes } } }), 400, "invalid_result");
  }
  for (const changes of [
    { kind: "echo" }, { job_id: "invalid" }, { execution_id: `${receipt.execution_id}\n` },
    { claim_id: f.job(id).claim_id }, { worker_elapsed_ms: 150_001 }, { worker_elapsed_ms: -1 },
    { worker_started_at: "2027-02-30T08:00:00.000Z" }, { worker_finished_at: "2027-01-15T08:00:00Z" },
    { result: { status: "usage_limit", answer: ANSWER } }, { result: { status: "unknown" } },
    { result: { ...result, answer: "\uD800" } },
    { result: { ...result, sources: [{ url: "javascript:fixture", title: "문서", evidence: ["search_result"] }] } },
  ]) {
    await expect(await f.submit({ ...receipt, ...changes }), 400, "invalid_result");
  }
  assert.equal(f.count(), 0);
  assert.equal(f.job(id).state, "claimed");
});

test("enforces compact result bytes and actual request bytes at the 120 and 128 KiB boundaries", async (t) => {
  const f = fixture(t);
  const id = await f.enqueue();
  const prefix = '한😀"\n';
  const base = successResult(GPT, prefix);
  const answer = prefix + "x".repeat(MAX_RESULT_BYTES - Buffer.byteLength(JSON.stringify(base)));
  const result = successResult(GPT, answer);
  const receipt = receiptFor(id, result);
  assert.equal(Buffer.byteLength(JSON.stringify(result)), MAX_RESULT_BYTES);
  const over = receiptFor(id, successResult(GPT, answer + "y"));
  await expect(await f.submit(over), 413, "invalid_result");

  const body = JSON.stringify(receipt);
  const exactly = body + " ".repeat(128 * 1024 - Buffer.byteLength(body));
  await expect(await f.submit(exactly + " "), 413, "invalid_result");
  assert.equal(f.count(), 0);
  await expect(await f.submit(exactly), 200, "completed");
  assert.equal(f.saved(id).outcome, "b_complete");
  assert.deepEqual(await openResult(await importResultKey(f.resultEncryptionKey), id, receipt.execution_id,
    f.saved(id).result_ciphertext), result);
});

test("stops oversized streams and rejects malformed UTF-8 or unsupported media types before querying", async (t) => {
  const f = fixture(t);
  let reads = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      reads += 1;
      if (reads === 1) controller.enqueue(new Uint8Array(128 * 1024));
      else if (reads === 2) controller.enqueue(new Uint8Array(1));
      else assert.fail("oversized stream continued reading");
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  await expect(await f.completeJob(WORKER, request(stream)), 413, "invalid_result");
  assert.ok(cancelled);
  assert.equal(reads, 2);
  await expect(await f.submit(new Uint8Array([0xff])), 400, "invalid_result");
  await expect(await f.submit("{"), 400, "invalid_result");
  await expect(await f.completeJob(WORKER, request("{}", { "content-type": "text/plain" })), 415, "invalid_result");
  const wrongMethod = new Request("https://queue.invalid/worker/complete", { method: "PUT" });
  await expect(await f.completeJob(WORKER, wrongMethod), 405, "method_not_allowed");
  assert.equal(f.calls.length, 0);
});

test("bad or reused result key and encryption failure leave the Job claimed", async (t) => {
  const f = fixture(t);
  const id = await f.enqueue();
  const receipt = receiptFor(id);
  await expect(await f.completion(f.questionEncryptionKey).completeJob(WORKER, request(receipt)), 503, "queue_unavailable");
  await expect(await f.completion("invalid-key").completeJob(WORKER, request(receipt)), 503, "queue_unavailable");
  const logs = ["info", "error", "warn", "log"].map((name) => t.mock.method(console, name, () => {}));
  t.mock.method(crypto.subtle, "encrypt", async () => { throw new Error(`${ANSWER} ${f.resultEncryptionKey}`); });
  await expect(await f.submit(receipt), 503, "queue_unavailable");
  assert.ok(logs.every(({ mock }) => mock.callCount() === 0));
  assert.equal(f.count(), 0);
  assert.equal(f.job(id).state, "claimed");
});
