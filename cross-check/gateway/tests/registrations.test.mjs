import assert from "node:assert/strict";
import { test } from "node:test";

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
  const { db, sql, clock, calls, hooks } = createTestDatabase(t, options);
  const questionEncryptionKey = randomKey();
  const makeService = (overrides = {}) => createRegistrationService({
    db, questionEncryptionKey, ...overrides,
  });
  const service = makeService();
  const count = () => sql.prepare("SELECT count(*) AS total FROM jobs").get().total;
  const rowFor = (id) => sql.prepare("SELECT * FROM question_registrations WHERE id = ?").get(id);
  const jobFor = (id) => sql.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
  const register = async (input = { question: QUESTION }) => {
    const receipt = await service.registerQuestion(OWNER, input);
    assert.equal(receipt.status, "registered");
    return receipt.test_question_id;
  };
  return { sql, clock, hooks, calls, questionEncryptionKey, makeService, service, count, rowFor, jobFor, register };
}

function argumentsFor(id, options = {}) {
  return { test_question_id: id, question: QUESTION, context: "", initial_answer: DRAFT, ...GPT, ...options };
}

test("registers encrypted verbatim text with PoC option defaults and receipt keys", async (t) => {
  const f = fixture(t);
  const receipt = await f.service.registerQuestion(OWNER, { question: QUESTION });
  assert.deepEqual(Object.keys(receipt).sort(), ["expires_at", "status", "test_question_id"]);
  assert.equal(receipt.status, "registered");
  assert.equal(receipt.expires_at, new Date(REGISTERED_AT + 900_000).toISOString());

  const row = f.rowFor(receipt.test_question_id);
  assert.equal(row.owner_id, OWNER);
  assert.equal(row.provider, GPT.provider);
  assert.equal(row.model, GPT.model);
  assert.equal(row.reasoning_effort, GPT.reasoning_effort);
  assert.equal(row.web_search, 0);
  assert.equal(row.registered_at, REGISTERED_AT);
  const key = await importQuestionKey(f.questionEncryptionKey);
  assert.equal(key.extractable, false);
  assert.equal(await openQuestion(key, row), QUESTION);
  const second = f.rowFor(await f.register());
  const [, firstIv] = JSON.parse(row.question_ciphertext);
  const [, secondIv] = JSON.parse(second.question_ciphertext);
  assert.notEqual(firstIv, secondIv);
  assert.equal(atob(firstIv).length, 12);
  assert.notEqual(row.question_ciphertext, second.question_ciphertext);
  assert.ok(f.calls.every(({ args }) => !args.includes(QUESTION) && !args.includes(f.questionEncryptionKey)));
  assert.equal(f.count(), 0);
});

test("runs registration and Job insertion with SQLite's built-in clock", async (t) => {
  const f = fixture(t, { fixedClock: false });
  const id = await f.register();
  const { status, job_id } = await f.service.createJob(OWNER, argumentsFor(id));
  assert.equal(status, "queued");
  const registration = f.rowFor(id);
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
  const id = await f.register({ question: atLimit, provider: "claude" });
  assert.equal(await openQuestion(await importQuestionKey(f.questionEncryptionKey), f.rowFor(id)), atLimit);
  assert.equal(f.rowFor(id).model, CLAUDE.model);
});

test("user identity comes from the trusted service argument and isolates existing IDs", async (t) => {
  const f = fixture(t);
  const id = await f.register();
  assert.deepEqual(await f.service.registerQuestion(null, { question: QUESTION, owner_id: OWNER }), { status: "unauthorized" });
  assert.deepEqual(await f.service.registerQuestion(OTHER_OWNER, { question: QUESTION, owner_id: OWNER }), { status: "invalid_arguments" });
  assert.deepEqual(await f.service.createJob(undefined, argumentsFor(id, { owner_id: OWNER })), { status: "chat_user_required" });
  assert.deepEqual(await f.service.createJob({ headers: { "oai-authenticated-user-id": OWNER } }, argumentsFor(id)), { status: "chat_user_required" });
  assert.deepEqual(await f.service.createJob(OTHER_OWNER, argumentsFor(id, { owner_id: OWNER })), { status: "invalid_arguments" });

  const missingId = crypto.randomUUID();
  const notFound = await f.service.createJob(OTHER_OWNER, argumentsFor(missingId));
  assert.deepEqual(notFound, { status: "test_question_not_found" });
  assert.deepEqual(await f.service.createJob(OTHER_OWNER, argumentsFor(id)), notFound);
  assert.equal(f.count(), 0);
  const job = await f.service.createJob(OWNER, argumentsFor(id));
  assert.equal(job.status, "queued");
  assert.equal(f.jobFor(job.job_id).owner_id, OWNER);
  assert.deepEqual(await f.service.createJob(OTHER_OWNER, argumentsFor(id)), notFound);
});

test("validates exact text and options, the empty context and the PoC draft guard", async (t) => {
  const f = fixture(t);
  const id = await f.register({ question: QUESTION, ...CLAUDE });
  const valid = argumentsFor(id, CLAUDE);
  const cases = [
    [argumentsFor(undefined, CLAUDE), "invalid_arguments"],
    [{ ...valid, test_question_id: "" }, "original_question_unverified"],
    [{ ...valid, test_question_id: id + "\n" }, "invalid_arguments"],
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
    assert.deepEqual(await f.service.createJob(OWNER, input), { status });
  }
  assert.equal(f.count(), 0);
  const response = await f.service.createJob(OWNER, valid);
  assert.equal(response.status, "queued");
  assert.deepEqual(Object.keys(response).sort(), ["job_id", "status"]);
  const job = f.jobFor(response.job_id);
  assert.equal(job.registration_id, id);
  assert.equal(job.provider, CLAUDE.provider);
  assert.equal(job.state, "queued");
  assert.equal(job.claim_by - job.queued_at, 12_000);
  assert.equal(job.deadline_at - job.queued_at, 117_000);
  assert.equal(job.claim_id, null);
  const row = f.rowFor(id);
  assert.equal(await openQuestion(await importQuestionKey(f.questionEncryptionKey), row), QUESTION);
  for (const value of [DRAFT, QUESTION, f.questionEncryptionKey]) {
    assert.ok(!JSON.stringify([job, row, response, f.calls]).includes(value));
    assert.ok(f.calls.every(({ args }) => !args.includes(value)));
  }
});

test("rejects registration at the expiry boundary and rechecks the verified snapshot before insert", async (t) => {
  const f = fixture(t);
  const expired = await f.register();
  const stillValid = await f.register();
  const expiringDuringVerification = await f.register();
  f.clock.now = REGISTERED_AT + 899_999;
  assert.equal((await f.service.createJob(OWNER, argumentsFor(stillValid))).status, "queued");

  f.hooks.before = (statement) => {
    if (statement.includes("INSERT INTO jobs")) f.clock.now += 1;
  };
  assert.deepEqual(await f.service.createJob(OWNER, argumentsFor(expiringDuringVerification)), {
    status: "test_question_expired",
  });
  assert.deepEqual(await f.service.createJob(OWNER, argumentsFor(expired)), { status: "test_question_expired" });
  assert.equal(f.count(), 1);
});

test("simultaneously verified requests insert only one Job and preserve its ID on retry", async (t) => {
  const f = fixture(t);
  const id = await f.register();
  const allReady = Promise.withResolvers();
  let insertsReady = 0;
  f.hooks.before = async (statement) => {
    if (!statement.includes("INSERT INTO jobs")) return;
    insertsReady += 1;
    if (insertsReady === 3) allReady.resolve();
    await allReady.promise;
  };

  const replies = await Promise.all(Array.from({ length: 3 }, () => (
    f.makeService().createJob(OWNER, argumentsFor(id))
  )));
  assert.equal(insertsReady, 3);
  const [queued, ...duplicates] = [...replies].sort((a, b) => a.status.localeCompare(b.status));
  assert.equal(queued.status, "queued");
  assert.deepEqual(duplicates, Array(2).fill({ status: "test_question_already_used", job_id: queued.job_id }));
  assert.equal(f.count(), 1);
  f.clock.now += 900_000;
  assert.deepEqual(await f.service.createJob(OWNER, argumentsFor(id)), {
    status: "test_question_already_used", job_id: queued.job_id,
  });
});

test("enforces the PoC queue limit without counting stale unclaimed work", async (t) => {
  const f = fixture(t);
  const ids = await Promise.all(Array.from({ length: 5 }, () => f.register()));
  const results = await Promise.all(ids.map((id) => f.service.createJob(OWNER, argumentsFor(id))));
  const fullIndex = results.findIndex(({ status }) => status === "queue_full");
  assert.notEqual(fullIndex, -1);
  assert.equal(f.count(), 4);
  f.clock.now += 12_000;
  assert.equal((await f.service.createJob(OWNER, argumentsFor(ids[fullIndex]))).status, "queued");
  assert.equal(f.count(), 5);
});

test("the active-registration predicate prevents a verified but since-cleared question from enqueueing", async (t) => {
  const f = fixture(t);
  const id = await f.register();
  f.hooks.before = (statement) => {
    if (statement.includes("INSERT INTO jobs")) {
      f.sql.prepare("UPDATE question_registrations SET question_ciphertext = NULL WHERE id = ?").run(id);
    }
  };
  assert.deepEqual(await f.service.createJob(OWNER, argumentsFor(id)), QUEUE_UNAVAILABLE);
  assert.equal(f.count(), 0);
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

test("decryption fails for the wrong key, tampered ciphertext or swapped registration data", async (t) => {
  const f = fixture(t);
  const id = await f.register();
  const second = f.rowFor(await f.register());
  const wrongKey = f.makeService({ questionEncryptionKey: randomKey() });
  assert.deepEqual(await wrongKey.createJob(OWNER, argumentsFor(id)), QUEUE_UNAVAILABLE);

  const row = f.rowFor(id);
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
  const errors = t.mock.method(console, "error", () => {});
  for (const overrides of variants) {
    f.hooks.after = (statement, row) => statement.includes("FROM question_registrations AS r")
      ? { ...row, ...overrides }
      : row;
    assert.deepEqual(await f.service.createJob(OWNER, argumentsFor(id)), QUEUE_UNAVAILABLE);
    assert.equal(f.count(), 0);
  }
  assert.equal(errors.mock.callCount(), 0);
});

test("an uncertain write acknowledgement does not turn a retry into a second Job", async (t) => {
  const f = fixture(t);
  const id = await f.register();
  f.hooks.after = (statement, row) => {
    if (statement.includes("INSERT INTO jobs")) throw new Error(`synthetic lost acknowledgement ${QUESTION}`);
    return row;
  };
  assert.deepEqual(await f.service.createJob(OWNER, argumentsFor(id)), QUEUE_UNAVAILABLE);
  const { job_id } = f.sql.prepare("SELECT id AS job_id FROM jobs WHERE registration_id = ?").get(id);
  assert.deepEqual(await f.service.createJob(OWNER, argumentsFor(id)), { status: "test_question_already_used", job_id });
  assert.equal(f.count(), 1);
});
