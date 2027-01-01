import assert from "node:assert/strict";
import { test } from "node:test";

import { createClaimService } from "../claims.mjs";
import { importQuestionKey, openQuestion } from "../question-cipher.mjs";
import { createRegistrationService } from "../registrations.mjs";
import { START_TIME as REGISTERED_AT, createTestDatabase, randomKey } from "./database-fixture.mjs";

const OWNER = "owner-1";
const OTHER_OWNER = "owner-2";
const QUESTION = "\uFEFF  질문 원문\r\ncafe\u0301 😀  ";
const DRAFT = "합성 A 최초 답변";
const GPT = { provider: "gpt", model: "gpt-6.1-sol", reasoning_effort: "medium", web_search: false };
const CLAUDE = { provider: "claude", model: "claude-sonnet-5-5", reasoning_effort: "high", web_search: true };
const QUEUE_UNAVAILABLE = { status: "queue_unavailable" };

function fixture(t, options) {
  const { db, sql, clock, calls } = createTestDatabase(t, options);
  const questionEncryptionKey = randomKey();
  const makeService = (overrides = {}) => createRegistrationService({
    db, questionEncryptionKey, ...overrides,
  });
  const service = makeService();
  const count = () => sql.prepare("SELECT count(*) AS total FROM jobs").get().total;
  const rowFor = (id) => sql.prepare("SELECT * FROM question_registrations WHERE id = ?").get(id);
  const jobFor = (id) => sql.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
  const register = async (input = { question: QUESTION, ...GPT }) => {
    const receipt = await service.registerQuestion(OWNER, input);
    assert.equal(receipt.status, "registered");
    return receipt;
  };
  return { db, sql, clock, calls, questionEncryptionKey, makeService, service, count, rowFor, jobFor, register };
}

function argumentsFor(receipt, options = {}) {
  const { test_question_id, registration_receipt } = receipt;
  return { test_question_id, registration_receipt, question: QUESTION, context: "", initial_answer: DRAFT, ...GPT, ...options };
}

test("registers encrypted verbatim text with default GPT and Claude models and high effort", async (t) => {
  const f = fixture(t);
  const receipt = await f.service.registerQuestion(OWNER, { question: QUESTION });
  assert.deepEqual(Object.keys(receipt).sort(), ["expires_at", "job_id", "registration_receipt", "status", "test_question_id"]);
  assert.equal(receipt.status, "registered");
  assert.equal(receipt.expires_at, new Date(REGISTERED_AT + 900_000).toISOString());

  const row = f.rowFor(receipt.test_question_id);
  assert.equal(row.owner_id, OWNER);
  assert.equal(row.provider, "claude");
  assert.equal(row.model, "claude-sonnet-5-6");
  assert.equal(row.reasoning_effort, "high");
  assert.equal(row.web_search, 0);
  assert.equal(row.registered_at, REGISTERED_AT);
  const key = await importQuestionKey(f.questionEncryptionKey);
  assert.equal(key.extractable, false);
  assert.equal(await openQuestion(key, row), QUESTION);
  const second = f.rowFor((await f.register({ question: QUESTION, provider: "gpt" })).test_question_id);
  assert.equal(second.model, "gpt-6.2-sol");
  assert.equal(second.reasoning_effort, "high");
  const [, firstIv] = JSON.parse(row.question_ciphertext);
  const [, secondIv] = JSON.parse(second.question_ciphertext);
  assert.notEqual(firstIv, secondIv);
  assert.equal(atob(firstIv).length, 12);
  assert.notEqual(row.question_ciphertext, second.question_ciphertext);
  assert.ok(f.calls.every(({ args }) => !args.includes(QUESTION) && !args.includes(f.questionEncryptionKey)));
  assert.equal(f.count(), 2);
  assert.equal(f.jobFor(receipt.job_id).registration_id, row.id);
  assert.equal(f.jobFor(receipt.job_id).state, "queued");
  assert.ok(!JSON.stringify([row, f.calls]).includes(receipt.registration_receipt));
});

test("runs registration and Job insertion with SQLite's built-in clock", async (t) => {
  const f = fixture(t, { fixedClock: false });
  const { test_question_id, job_id } = await f.register();
  const registration = f.rowFor(test_question_id);
  const job = f.jobFor(job_id);
  assert.equal(registration.expires_at - registration.registered_at, 900_000);
  assert.ok(job.queued_at >= registration.registered_at && job.queued_at < registration.expires_at);
});

test("still decrypts the v1 question envelope used before result encryption was added", async () => {
  const key = await importQuestionKey(randomKey());
  const row = {
    id: crypto.randomUUID(), owner_id: OWNER, ...GPT, web_search: 0, registered_at: REGISTERED_AT,
  };
  const encoder = new TextEncoder();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = encoder.encode(JSON.stringify([
    "crosscheck.question-registration", "v1", row.id, row.owner_id, row.provider, row.model,
    row.reasoning_effort, row.web_search, row.registered_at,
  ]));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData, tagLength: 128 },
    key, encoder.encode(QUESTION));
  const base64 = (bytes) => btoa(String.fromCharCode(...bytes));
  row.question_ciphertext = JSON.stringify(["v1", base64(iv), base64(new Uint8Array(ciphertext))]);
  assert.equal(await openQuestion(key, row), QUESTION);
});

test("registration rejects unknown fields, blank text, malformed Unicode and invalid Provider settings", async (t) => {
  const f = fixture(t);
  const invalid = [
    null, [], {}, { question: "\ufeff \u0085" }, { question: "text\uD800" },
    { question: "😀".repeat(2048) + "x" },
    { question: QUESTION, context: "" },
    { question: QUESTION, initial_answer: DRAFT },
    { question: QUESTION, provider: "claude", model: GPT.model },
    { question: QUESTION, provider: "unknown" },
    { question: QUESTION, reasoning_effort: "unknown" },
    { question: QUESTION, web_search: 1 },
  ];
  for (const input of invalid) {
    assert.deepEqual(await f.service.registerQuestion(OWNER, input), { status: "invalid_arguments" });
  }
  assert.equal(f.calls.length, 0);
  const atLimit = "😀".repeat(2048);
  const { test_question_id: id } = await f.register({ question: atLimit, provider: "claude" });
  assert.equal(await openQuestion(await importQuestionKey(f.questionEncryptionKey), f.rowFor(id)), atLimit);
  assert.equal(f.rowFor(id).model, "claude-sonnet-5-6");
});

test("trusted identities scope registration and verification independently", async (t) => {
  const f = fixture(t);
  const receipt = await f.register();
  const args = argumentsFor(receipt);
  assert.deepEqual(await f.service.registerQuestion(null, { question: QUESTION }), { status: "unauthorized" });
  assert.deepEqual(await f.service.registerQuestion(OTHER_OWNER, { question: QUESTION, owner_id: OWNER }), { status: "invalid_arguments" });
  assert.deepEqual(await f.service.verifyRegisteredJob(undefined, args), { status: "chat_user_required" });
  assert.deepEqual(await f.service.verifyRegisteredJob({ headers: { "oai-authenticated-user-id": OWNER } }, args),
    { status: "chat_user_required" });
  assert.deepEqual(await f.service.verifyRegisteredJob(OTHER_OWNER, { ...args, owner_id: OWNER }),
    { status: "invalid_arguments" });
  const notFound = { status: "test_question_not_found" };
  assert.deepEqual(await f.service.verifyRegisteredJob(OTHER_OWNER, args), notFound);
  assert.deepEqual(await f.service.verifyRegisteredJob(OWNER, { ...args, test_question_id: crypto.randomUUID() }), notFound);
  assert.equal(f.jobFor(receipt.job_id).owner_id, OWNER);
  assert.equal(f.count(), 1);
});

test("verifies the exact question and options after claim erases the original ciphertext", async (t) => {
  const f = fixture(t);
  const receipt = await f.register({ question: QUESTION, ...CLAUDE });
  const other = await f.register();
  const { claimJob } = createClaimService({ db: f.db, questionEncryptionKey: f.questionEncryptionKey });
  const response = await claimJob({ id: "worker", ownerIds: [OWNER] }, ["claude"]);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).input, { question: QUESTION, context: "", ...CLAUDE });
  assert.equal(f.rowFor(receipt.test_question_id).question_ciphertext, null);
  const valid = argumentsFor(receipt, CLAUDE);
  const cases = [
    [{ ...valid, test_question_id: "" }, "original_question_unverified"],
    [{ ...valid, test_question_id: receipt.test_question_id + "\n" }, "invalid_arguments"],
    [{ ...valid, registration_receipt: undefined }, "invalid_arguments"],
    [{ ...valid, registration_receipt: "x".repeat(65) }, "invalid_arguments"],
    [{ ...valid, registration_receipt: other.registration_receipt }, "test_question_mismatch"],
    [{ ...valid, registration_receipt: valid.registration_receipt.replace("v1", "v2") }, "test_question_mismatch"],
    [{ ...valid, context: " " }, "invalid_arguments"],
    [{ ...valid, initial_answer: "\uD800" }, "invalid_arguments"],
    [{ ...valid, initial_answer: "😀".repeat(4096) + "x" }, "invalid_arguments"],
    [{ ...valid, initial_answer: "CAFE\u0301" }, "invalid_arguments"],
    [{ ...valid, question: QUESTION.trim() }, "test_question_mismatch"],
    [{ ...valid, question: QUESTION.normalize("NFC") }, "test_question_mismatch"],
    [{ ...valid, question: QUESTION.replace("\r\n", "\n") }, "test_question_mismatch"],
    [{ ...valid, provider: "gpt" }, "test_question_options_mismatch"],
    [{ ...valid, model: GPT.model }, "test_question_options_mismatch"],
    [{ ...valid, reasoning_effort: "medium" }, "test_question_options_mismatch"],
    [{ ...valid, web_search: false }, "test_question_options_mismatch"],
    [{ ...valid, web_search: 1 }, "invalid_arguments"],
  ];
  for (const [input, status] of cases) {
    assert.deepEqual(await f.service.verifyRegisteredJob(OWNER, input), { status });
  }
  const expected = { status: "verified", job_id: receipt.job_id };
  assert.deepEqual(await Promise.all(Array.from({ length: 3 }, () =>
    f.makeService().verifyRegisteredJob(OWNER, valid))), [expected, expected, expected]);
  assert.equal(f.count(), 2);
  const job = f.jobFor(receipt.job_id);
  assert.equal(job.claim_by - job.queued_at, 12_000);
  assert.equal(job.deadline_at - job.queued_at, 1_227_000);
  assert.ok(f.calls.every(({ args }) => !args.includes(DRAFT) && !args.includes(QUESTION) && !args.includes(receipt.registration_receipt)));
  f.clock.now = job.deadline_at + 86_400_000;
  assert.deepEqual(await f.service.verifyRegisteredJob(OWNER, valid), { status: "test_question_expired" });
  assert.equal(f.count(), 2);
});

test("concurrent registrations enforce the queue limit without leaving an orphan registration", async (t) => {
  const f = fixture(t);
  const results = await Promise.all(Array.from({ length: 5 }, () =>
    f.makeService().registerQuestion(OWNER, { question: QUESTION })));
  assert.equal(results.filter(({ status }) => status === "registered").length, 4);
  assert.equal(results.filter(({ status }) => status === "queue_full").length, 1);
  assert.equal(f.count(), 4);
  assert.equal(f.sql.prepare("SELECT count(*) AS total FROM question_registrations").get().total, 4);
  f.clock.now += 12_000;
  await f.register();
  assert.equal(f.count(), 5);
});

test("a failed Job insert rolls back the question registration", async (t) => {
  const f = fixture(t);
  f.sql.exec(`CREATE TRIGGER reject_test_job BEFORE INSERT ON jobs
    BEGIN SELECT RAISE(ABORT, 'test insert failure'); END;`);
  assert.deepEqual(await f.service.registerQuestion(OWNER, { question: QUESTION }), QUEUE_UNAVAILABLE);
  assert.equal(f.count(), 0);
  assert.equal(f.sql.prepare("SELECT count(*) AS total FROM question_registrations").get().total, 0);
});

test("encryption and key errors leave no registration and expose no sensitive details", async (t) => {
  const f = fixture(t);
  const logMethods = ["log", "debug", "info", "warn", "error"].map((name) => t.mock.method(console, name, () => {}));
  const brokenKey = f.makeService({ questionEncryptionKey: "invalid key" });
  assert.deepEqual(await brokenKey.registerQuestion(OWNER, { question: QUESTION }), QUEUE_UNAVAILABLE);
  t.mock.method(crypto.subtle, "encrypt", async () => {
    throw new Error(`${QUESTION} ${f.questionEncryptionKey}`);
  });
  assert.deepEqual(await f.service.registerQuestion(OWNER, { question: QUESTION }), QUEUE_UNAVAILABLE);
  assert.ok(logMethods.every(({ mock }) => mock.callCount() === 0));
  assert.equal(f.sql.prepare("SELECT count(*) AS total FROM question_registrations").get().total, 0);
  assert.ok(f.calls.every(({ args }) => args.length === 0));
});

test("question ciphertext and receipts fail verification with a wrong key or altered data", async (t) => {
  const f = fixture(t);
  const receipt = await f.register();
  const second = f.rowFor((await f.register()).test_question_id);
  const wrongKey = f.makeService({ questionEncryptionKey: randomKey() });
  const args = argumentsFor(receipt);
  assert.deepEqual(await wrongKey.verifyRegisteredJob(OWNER, args), { status: "test_question_mismatch" });

  const row = f.rowFor(receipt.test_question_id);
  const [version, iv, ciphertext] = JSON.parse(row.question_ciphertext);
  const bytes = atob(ciphertext);
  const changed = btoa(String.fromCharCode(bytes.charCodeAt(0) ^ 1) + bytes.slice(1));
  const variants = [
    { question_ciphertext: JSON.stringify([version, iv, changed]) },
    { question_ciphertext: JSON.stringify([version, "broken-iv", ciphertext]) },
    { question_ciphertext: "not a registration envelope" },
    { question_ciphertext: second.question_ciphertext },
    { web_search: 1 },
    { owner_id: OTHER_OWNER },
  ];
  const key = await importQuestionKey(f.questionEncryptionKey);
  for (const overrides of variants) await assert.rejects(() => openQuestion(key, { ...row, ...overrides }));
  assert.equal(f.count(), 2);
});
