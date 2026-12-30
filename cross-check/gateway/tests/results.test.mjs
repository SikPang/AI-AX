import assert from "node:assert/strict";
import { test } from "node:test";

import { createClaimService } from "../claims.mjs";
import { createCompletionService } from "../completions.mjs";
import { createRegistrationService } from "../registrations.mjs";
import { createResultService } from "../results.mjs";
import { ANSWER, CLAUDE, GPT, completionRequest, receiptFor, successResult } from "./completion-fixture.mjs";
import { START_TIME, createTestDatabase, randomKey } from "./database-fixture.mjs";

const OWNER = "owner-1";
const OTHER_OWNER = "owner-2";
const WORKER = { id: "worker-1", ownerIds: [OWNER] };
const QUESTION = "등록 질문 😀";
const NOT_FOUND = { status: "job_not_found" };
const utc = (milliseconds) => new Date(milliseconds).toISOString();

function fixture(t) {
  const { db, sql, clock, calls } = createTestDatabase(t);
  const questionEncryptionKey = randomKey();
  const resultEncryptionKey = randomKey();
  const registration = createRegistrationService({ db, questionEncryptionKey });
  const { claimJob } = createClaimService({ db, questionEncryptionKey });
  const { completeJob } = createCompletionService({ db, questionEncryptionKey, resultEncryptionKey });
  const reader = (key = resultEncryptionKey) => createResultService({ db, resultEncryptionKey: key });
  const { readRegisteredResult } = reader();
  const read = (registrationId, owner = OWNER) => readRegisteredResult(owner, { test_question_id: registrationId });
  const job = (id) => sql.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
  const saved = (id) => sql.prepare("SELECT * FROM job_results WHERE job_id = ?").get(id);

  async function register(owner = OWNER, options = GPT) {
    const registered = await registration.registerQuestion(owner, { question: QUESTION, ...options });
    assert.equal(registered.status, "registered");
    return registered;
  }

  async function enqueue({ owner = OWNER, options = GPT, late = false } = {}) {
    const registered = await register(owner, options);
    const registrationId = registered.test_question_id;
    const registeredUntil = Date.parse(registered.expires_at);
    if (late) clock.now = registeredUntil - 1;
    const { status, job_id } = await registration.createJob(owner, {
      test_question_id: registrationId, question: QUESTION, context: "", initial_answer: "합성 A 초안", ...options,
    });
    assert.equal(status, "queued");
    return { id: job_id, registrationId, registeredUntil };
  }

  async function complete({ options = GPT, result = successResult(options), late = false } = {}) {
    const queued = await enqueue({ options, late });
    const claimed = await claimJob(WORKER, [options.provider]);
    assert.equal(claimed.status, 200);
    assert.equal((await claimed.json()).job_id, queued.id);
    clock.now += 500;
    const receipt = receiptFor(queued.id, result);
    const response = await completeJob(WORKER, completionRequest(receipt));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "completed" });
    return { ...queued, receipt, result };
  }

  return { sql, clock, calls, reader, readRegisteredResult, read, register, enqueue, claimJob, complete, job, saved,
    questionEncryptionKey, resultEncryptionKey };
}

function expectedReceipt(f, completed) {
  const { id, receipt, result } = completed;
  const job = f.job(id);
  return {
    ...result,
    job_id: id,
    execution_id: receipt.execution_id,
    queued_at: utc(job.queued_at),
    claimed_at: utc(job.claimed_at),
    worker_started_at: receipt.worker_started_at,
    worker_finished_at: receipt.worker_finished_at,
    worker_elapsed_ms: receipt.worker_elapsed_ms,
    completed_at: utc(job.finished_at),
  };
}

test("repeated reads recover the original MCP result and leave the encrypted row untouched", async (t) => {
  const f = fixture(t);
  const completed = await f.complete({ options: CLAUDE, result: successResult(CLAUDE) });
  const stored = f.saved(completed.id);
  const previousJob = f.job(completed.id);
  const start = f.calls.length;

  for (let attempt = 0; attempt < 3; attempt++) {
    assert.deepEqual(await f.read(completed.registrationId), expectedReceipt(f, completed));
  }
  assert.deepEqual(f.saved(completed.id), stored);
  assert.deepEqual(f.job(completed.id), previousJob);
  assert.equal(f.sql.prepare("SELECT count(*) AS count FROM jobs").get().count, 1);
  assert.equal(f.sql.prepare("SELECT count(*) AS count FROM job_results").get().count, 1);
  const reads = f.calls.slice(start);
  assert.equal(reads.length, 6);
  assert.ok(reads.every(({ statement }) => !/\b(?:INSERT|UPDATE|DELETE)\b/i.test(statement)));
  assert.ok(reads.every(({ args }) => [QUESTION, ANSWER, f.questionEncryptionKey, f.resultEncryptionKey]
    .every((secret) => !args.includes(secret))));
});

test("concurrent reads can decrypt the same stored result without consuming it", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const completed = await f.complete();
  const before = f.saved(completed.id);
  const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  const ready = Promise.withResolvers();
  let decryptions = 0;
  t.mock.method(crypto.subtle, "decrypt", async (...args) => {
    if (++decryptions === 2) ready.resolve();
    await ready.promise;
    return decrypt(...args);
  });

  const [first, second] = await Promise.all([f.read(completed.registrationId), f.read(completed.registrationId)]);
  assert.equal(decryptions, 2);
  assert.deepEqual(first, expectedReceipt(f, completed));
  assert.deepEqual(second, first);
  assert.deepEqual(f.saved(completed.id), before);
});

test("a lost response can be recovered by a fresh service instance using only the registration ID", async (t) => {
  const f = fixture(t);
  const completed = await f.complete();
  // The service returned a payload which never reached its caller.
  await f.read(completed.registrationId);
  const original = f.saved(completed.id);
  const replacement = f.reader();
  const recovered = await replacement.readRegisteredResult(OWNER, { test_question_id: completed.registrationId });
  assert.deepEqual(recovered, expectedReceipt(f, completed));
  assert.deepEqual(f.saved(completed.id), original);
});

test("only the authenticated owner can locate the Job or access its stored result", async (t) => {
  const f = fixture(t);
  const completed = await f.complete();
  const queuedForOtherOwner = await f.enqueue({ owner: OTHER_OWNER });
  const registeredOnly = await f.register();
  const input = { test_question_id: completed.registrationId };
  const decrypt = t.mock.method(crypto.subtle, "decrypt", async () => assert.fail("unexpected decryption"));

  assert.deepEqual(await f.readRegisteredResult(null, input), { status: "chat_user_required" });
  assert.deepEqual(await f.readRegisteredResult(OWNER, { ...input, owner_id: OWNER }), { status: "invalid_arguments" });
  assert.deepEqual(await f.read(OWNER), { status: "invalid_arguments" });
  assert.deepEqual(await f.read(completed.registrationId, OTHER_OWNER), NOT_FOUND);
  assert.deepEqual(await f.read(crypto.randomUUID()), NOT_FOUND);
  assert.deepEqual(await f.read(queuedForOtherOwner.registrationId), NOT_FOUND);
  assert.deepEqual(await f.read(registeredOnly.test_question_id), NOT_FOUND);
  assert.equal(f.sql.prepare("SELECT count(*) AS count FROM jobs").get().count, 2);
  assert.equal(decrypt.mock.callCount(), 0);
});

test("blocks result and metadata at their separate TTL boundaries without physical deletion", async (t) => {
  const f = fixture(t);
  const completed = await f.complete();
  const stored = f.saved(completed.id);
  const job = f.job(completed.id);
  const expired = {
    status: "result_expired", job_id: job.id, queued_at: utc(job.queued_at), claimed_at: utc(job.claimed_at),
  };
  f.clock.now = stored.result_expires_at - 1;
  assert.deepEqual(await f.read(completed.registrationId), expectedReceipt(f, completed));
  assert.ok(f.clock.now > job.deadline_at);
  const decrypt = t.mock.method(crypto.subtle, "decrypt", async () => assert.fail("expired ciphertext decrypted"));

  f.clock.now = stored.result_expires_at;
  assert.deepEqual(await f.read(completed.registrationId), expired);
  f.clock.now = job.metadata_expires_at - 1;
  assert.deepEqual(await f.read(completed.registrationId), expired);
  f.clock.now = job.metadata_expires_at;
  assert.deepEqual(await f.read(completed.registrationId), NOT_FOUND);
  assert.equal(decrypt.mock.callCount(), 0);
  assert.deepEqual(f.job(completed.id), job);
  assert.deepEqual(f.saved(completed.id), stored);
});

for (const deadline of ["result", "metadata"]) {
  test(`checks the ${deadline} TTL again when it expires during decryption`, async (t) => {
    const f = fixture(t);
    const completed = await f.complete();
    const saved = f.saved(completed.id);
    const job = f.job(completed.id);
    f.clock.now = saved.result_expires_at - 1;
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    const gate = t.mock.method(crypto.subtle, "decrypt", async (...args) => {
      const plain = await decrypt(...args);
      f.clock.now = deadline === "result" ? saved.result_expires_at : job.metadata_expires_at;
      return plain;
    });

    const result = await f.read(completed.registrationId);
    const expected = deadline === "result"
      ? { status: "result_expired", job_id: job.id, queued_at: utc(job.queued_at), claimed_at: utc(job.claimed_at) }
      : NOT_FOUND;
    assert.deepEqual(result, expected);
    assert.equal(gate.mock.callCount(), 1);
    assert.deepEqual(f.saved(completed.id), saved);
  });
}

test("honors payload deletion by a separate cleanup operation during a read", async (t) => {
  const f = fixture(t);
  const completed = await f.complete();
  const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  t.mock.method(crypto.subtle, "decrypt", async (...args) => {
    const plain = await decrypt(...args);
    f.sql.prepare("UPDATE job_results SET result_ciphertext = NULL WHERE job_id = ?").run(completed.id);
    return plain;
  });

  const result = await f.read(completed.registrationId);
  assert.equal(result.status, "result_expired");
  assert.equal(result.job_id, completed.id);
  assert.ok(!Object.hasOwn(result, "answer"));
});

test("only the live Job and result deadlines apply after a registration was consumed", async (t) => {
  const f = fixture(t);
  const completed = await f.complete({ late: true });
  assert.ok(f.clock.now > completed.registeredUntil);
  assert.deepEqual(await f.read(completed.registrationId), expectedReceipt(f, completed));
});

test("maps queued and claimed deadlines without writing job state, including overdue metadata", async (t) => {
  const f = fixture(t);
  const queued = await f.enqueue();
  const queuedMeta = { job_id: queued.id, queued_at: utc(START_TIME) };
  assert.deepEqual(await f.read(queued.registrationId), { status: "queued", ...queuedMeta });
  f.clock.now = f.job(queued.id).claim_by;
  assert.deepEqual(await f.read(queued.registrationId), { status: "worker_unavailable", ...queuedMeta });

  const claimed = await f.enqueue();
  const response = await f.claimJob(WORKER, ["gpt"]);
  assert.equal((await response.json()).job_id, claimed.id);
  const claim = f.job(claimed.id);
  const claimedMeta = { job_id: claim.id, queued_at: utc(claim.queued_at), claimed_at: utc(claim.claimed_at) };
  assert.deepEqual(await f.read(claimed.registrationId), { status: "claimed", ...claimedMeta });
  f.clock.now = claim.deadline_at;
  assert.deepEqual(await f.read(claimed.registrationId), { status: "worker_timeout", ...claimedMeta });
  f.clock.now = claim.deadline_at + 86_400_000;
  assert.deepEqual(await f.read(claimed.registrationId), NOT_FOUND);
  assert.deepEqual(await f.read(queued.registrationId), NOT_FOUND);
  assert.equal(f.job(queued.id).state, "queued");
  assert.equal(f.job(claimed.id).state, "claimed");
});

test("returns compatible statuses for stored expired, timed-out and cancelled Jobs", async (t) => {
  const f = fixture(t);
  const queued = await f.enqueue();
  f.clock.now = f.job(queued.id).claim_by;
  f.sql.prepare("UPDATE jobs SET state='expired', finished_at=? WHERE id=?").run(f.clock.now, queued.id);
  assert.equal((await f.read(queued.registrationId)).status, "worker_unavailable");

  const claimed = await f.enqueue();
  assert.equal((await (await f.claimJob(WORKER, ["gpt"])).json()).job_id, claimed.id);
  f.clock.now = f.job(claimed.id).deadline_at;
  f.sql.prepare("UPDATE jobs SET state='timed_out', finished_at=? WHERE id=?").run(f.clock.now, claimed.id);
  assert.equal((await f.read(claimed.registrationId)).status, "worker_timeout");

  const cancelled = await f.enqueue();
  f.sql.prepare("UPDATE jobs SET state='cancelled', finished_at=? WHERE id=?").run(f.clock.now, cancelled.id);
  assert.equal((await f.read(cancelled.registrationId)).status, "request_closed");
});

test("decrypt failures reveal no sensitive output and leave the result recoverable", async (t) => {
  const f = fixture(t);
  const completed = await f.complete();
  const stored = f.saved(completed.id);
  const logs = ["log", "info", "warn", "error"].map((method) => t.mock.method(console, method, () => {}));
  const wrongKey = f.reader(f.questionEncryptionKey);
  assert.deepEqual(await wrongKey.readRegisteredResult(OWNER, { test_question_id: completed.registrationId }),
    { status: "queue_unavailable" });
  assert.ok(logs.every(({ mock }) => mock.callCount() === 0));
  assert.deepEqual(f.saved(completed.id), stored);
  assert.deepEqual(await f.read(completed.registrationId), expectedReceipt(f, completed));
});

test("recovers a stored Provider failure with its receipt and no success body", async (t) => {
  const f = fixture(t);
  const completed = await f.complete({ result: { status: "timeout" } });
  const result = await f.read(completed.registrationId);
  assert.deepEqual(result, expectedReceipt(f, completed));
  assert.equal(result.status, "timeout");
  assert.ok(!Object.hasOwn(result, "answer"));
  assert.equal(f.job(completed.id).state, "completed");
});
