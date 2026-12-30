import assert from "node:assert/strict";
import { test } from "node:test";

import { createClaimService } from "../claims.mjs";
import { createRegistrationService } from "../registrations.mjs";
import { START_TIME, createTestDatabase, randomKey } from "./database-fixture.mjs";

const OWNER = "owner-1";
const OTHER_OWNER = "owner-2";
const WORKER = { id: "worker-1", ownerIds: [OWNER] };
const OTHER_WORKER = { id: "worker-2", ownerIds: [OWNER] };
const QUESTION = "\uFEFF  등록 원문\r\ncafe\u0301 😀  ";
const DRAFT = "합성 A 최초 답변";
const GPT = { provider: "gpt", model: "gpt-6.1-sol", reasoning_effort: "medium", web_search: false };
const CLAUDE = { provider: "claude", model: "claude-sonnet-5-5", reasoning_effort: "high", web_search: true };

function fixture(t, databaseOptions) {
  const { db, sql, clock, calls, hooks } = createTestDatabase(t, databaseOptions);
  const questionEncryptionKey = randomKey();
  const registration = createRegistrationService({ db, questionEncryptionKey });
  const workerApi = (key = questionEncryptionKey) => createClaimService({ db, questionEncryptionKey: key });
  const { claimJob } = workerApi();
  const job = (id) => sql.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
  const storedQuestion = (id) => sql.prepare(
    "SELECT question_ciphertext FROM question_registrations WHERE id = ?",
  ).get(id).question_ciphertext;

  async function enqueue({ owner = OWNER, options = GPT, question = QUESTION, beforeCreate } = {}) {
    const registered = await registration.registerQuestion(owner, { question, ...options });
    assert.equal(registered.status, "registered");
    if (beforeCreate) beforeCreate(registered);
    const registrationId = registered.test_question_id;
    const { status, job_id } = await registration.createJob(owner, {
      test_question_id: registrationId, question, context: "", initial_answer: DRAFT, ...options,
    });
    assert.equal(status, "queued");
    return { id: job_id, registrationId, expiresAt: Date.parse(registered.expires_at) };
  }

  return { claimJob, workerApi, enqueue, sql, clock, calls, hooks, job, storedQuestion };
}

async function expectNoJob(response) {
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(await response.text(), "");
}

test("only an authenticated Worker can claim from its server-assigned owner scope", async (t) => {
  const f = fixture(t);
  const foreign = await f.enqueue({ owner: OTHER_OWNER });
  const own = await f.enqueue();

  const callsBefore = f.calls.length;
  for (const worker of [undefined, { id: "", ownerIds: [OWNER] }, { id: WORKER.id }, { id: WORKER.id, ownerIds: [null] }]) {
    const response = await f.claimJob(worker, ["gpt"]);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { status: "unauthorized" });
  }
  await expectNoJob(await f.claimJob({ id: WORKER.id, ownerIds: [] }, ["gpt"]));
  assert.equal(f.calls.length, callsBefore);
  await expectNoJob(await f.claimJob({ id: WORKER.id, ownerIds: ["unrelated-owner"] }, ["gpt"]));

  const result = await f.claimJob(WORKER, ["gpt"]);
  assert.equal((await result.json()).job_id, own.id);
  assert.equal(f.job(foreign.id).state, "queued");
  assert.ok(f.storedQuestion(foreign.registrationId));
  assert.equal(f.job(own.id).claim_worker_id, WORKER.id);
});

test("claims enabled Providers in FIFO order with a stable Job ID tie-break", async (t) => {
  const f = fixture(t);
  const claude = await f.enqueue({ options: CLAUDE });
  f.clock.now += 10;
  const tiedGpt = [await f.enqueue(), await f.enqueue()].map(({ id }) => id).sort();
  f.clock.now += 10;
  const lastGpt = await f.enqueue({ owner: OTHER_OWNER });
  const scoped = { id: WORKER.id, ownerIds: [OWNER, OTHER_OWNER] };

  await expectNoJob(await f.claimJob(scoped, []));
  const invalid = await f.claimJob(scoped, ["unsupported"]);
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { status: "invalid_arguments" });
  for (const id of [...tiedGpt, lastGpt.id]) {
    const response = await f.claimJob(scoped, ["gpt"]);
    const payload = await response.json();
    assert.equal(payload.job_id, id);
    assert.equal(payload.input.provider, "gpt");
  }
  await expectNoJob(await f.claimJob(scoped, ["gpt"]));
  const response = await f.claimJob(scoped, ["gpt", "claude"]);
  const payload = await response.json();
  assert.equal(payload.job_id, claude.id);
  assert.deepEqual(payload.input, { question: QUESTION, context: "", ...CLAUDE });
});

test("FIFO considers all enabled Providers and allowed owners in one order", async (t) => {
  const f = fixture(t);
  const first = await f.enqueue({ options: CLAUDE, owner: OTHER_OWNER });
  f.clock.now += 1;
  const second = await f.enqueue();
  const scoped = { id: WORKER.id, ownerIds: [OWNER, OTHER_OWNER] };
  for (const { id } of [first, second]) {
    const response = await f.claimJob(scoped, ["gpt", "claude"]);
    assert.equal((await response.json()).job_id, id);
  }
});

test("returns exactly the Day 7 JSON with verbatim text and the DB-clock delivery budget", async (t) => {
  const f = fixture(t);
  const queued = await f.enqueue({ options: CLAUDE });
  f.clock.now += 100;
  f.hooks.before = (statement) => {
    if (statement.includes("UPDATE question_registrations")) f.clock.now += 250;
  };

  const response = await f.claimJob(WORKER, ["claude"]);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.deepEqual(await response.json(), {
    job_id: queued.id, kind: "crosscheck", input: { question: QUESTION, context: "", ...CLAUDE },
    seconds_remaining: 116.65,
  });
  const job = f.job(queued.id);
  assert.equal(job.state, "claimed");
  assert.equal(job.claim_worker_id, WORKER.id);
  assert.match(job.claim_id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.equal(job.claimed_at, START_TIME + 100);
  assert.equal(f.storedQuestion(queued.registrationId), null);
  assert.ok(f.calls.every(({ args }) => !args.includes(QUESTION) && !args.includes(DRAFT)));
});

test("simultaneous Workers yield exactly one claimed Job", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const queued = await f.enqueue();
  const barrier = Promise.withResolvers();
  let contenders = 0;
  f.hooks.before = async (statement) => {
    if (!statement.includes("UPDATE jobs")) return;
    if (++contenders === 2) barrier.resolve();
    await barrier.promise;
  };

  const responses = await Promise.all([WORKER, OTHER_WORKER].map((worker) => f.workerApi().claimJob(worker, ["gpt"])));
  assert.equal(contenders, 2);
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 204]);
  const winner = responses.findIndex(({ status }) => status === 200);
  assert.equal((await responses[winner].json()).job_id, queued.id);
  assert.equal(f.job(queued.id).claim_worker_id, [WORKER, OTHER_WORKER][winner].id);
  await expectNoJob(responses[1 - winner]);
});

test("ignores the pickup boundary but honors queued Jobs after registration expiry", async (t) => {
  const f = fixture(t);
  const stale = await f.enqueue();
  f.clock.now += 12_000;
  await expectNoJob(await f.claimJob(WORKER, ["gpt"]));
  assert.equal(f.job(stale.id).state, "queued");
  assert.equal(f.job(stale.id).claim_id, null);

  const queued = await f.enqueue({ beforeCreate: ({ expires_at }) => { f.clock.now = Date.parse(expires_at) - 1; } });
  f.clock.now = queued.expiresAt;
  const response = await f.claimJob(WORKER, ["gpt"]);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).job_id, queued.id);
  assert.equal(f.job(queued.id).claimed_at, queued.expiresAt);
});

test("does not hand off a Job whose execution deadline passes during decryption", async (t) => {
  const f = fixture(t);
  const queued = await f.enqueue();
  f.hooks.before = (statement) => {
    if (statement.includes("UPDATE question_registrations")) f.clock.now = f.job(queued.id).deadline_at;
  };
  await expectNoJob(await f.claimJob(WORKER, ["gpt"]));
  assert.equal(f.job(queued.id).state, "claimed");
  assert.equal(f.storedQuestion(queued.registrationId), null);
  await expectNoJob(await f.claimJob(OTHER_WORKER, ["gpt"]));
});

test("a cancellation after claim prevents handing the question to the Worker", async (t) => {
  const f = fixture(t);
  const queued = await f.enqueue();
  f.hooks.before = (statement) => {
    if (statement.includes("UPDATE question_registrations")) {
      f.sql.prepare("UPDATE jobs SET state = 'cancelled', finished_at = ? WHERE id = ?").run(f.clock.now, queued.id);
    }
  };
  await expectNoJob(await f.claimJob(WORKER, ["gpt"]));
  assert.equal(f.job(queued.id).state, "cancelled");
  assert.equal(f.job(queued.id).claim_worker_id, WORKER.id);
  await expectNoJob(await f.claimJob(OTHER_WORKER, ["gpt"]));
});

test("losing the first response still lets Worker poll only the next Job", async (t) => {
  const f = fixture(t);
  const lost = await f.enqueue();
  f.clock.now += 1;
  const next = await f.enqueue();
  const response = await f.claimJob(WORKER, ["gpt"]);
  assert.equal(response.status, 200);
  await response.body.cancel();
  const firstClaim = f.job(lost.id);
  assert.equal(firstClaim.state, "claimed");
  assert.equal(f.storedQuestion(lost.registrationId), null);

  const retry = await f.claimJob(OTHER_WORKER, ["gpt"]);
  assert.equal((await retry.json()).job_id, next.id);
  assert.equal(f.job(lost.id).claim_id, firstClaim.claim_id);
  await expectNoJob(await f.claimJob(WORKER, ["gpt"]));
});

test("losing the DB acknowledgement leaves the Job claimed and unread by the Worker", async (t) => {
  const f = fixture(t);
  const queued = await f.enqueue();
  f.hooks.after = (statement, row) => {
    if (statement.includes("UPDATE jobs") && row) throw new Error("synthetic lost acknowledgement");
    return row;
  };
  const response = await f.claimJob(WORKER, ["gpt"]);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { status: "queue_unavailable" });
  assert.equal(f.job(queued.id).state, "claimed");
  await expectNoJob(await f.claimJob(OTHER_WORKER, ["gpt"]));
});

test("decryption failure erases the unusable payload without making the Job claimable again", async (t) => {
  const f = fixture(t);
  const queued = await f.enqueue();
  const errors = t.mock.method(console, "error", () => {});
  const response = await f.workerApi(randomKey()).claimJob(WORKER, ["gpt"]);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { status: "queue_unavailable" });
  assert.equal(errors.mock.callCount(), 0);
  const job = f.job(queued.id);
  assert.equal(job.state, "claimed");
  assert.equal(job.claim_worker_id, WORKER.id);
  assert.equal(f.storedQuestion(queued.registrationId), null);
  await expectNoJob(await f.claimJob(OTHER_WORKER, ["gpt"]));
  assert.equal(f.job(queued.id).claim_id, job.claim_id);
});

test("rejects malformed key configuration before consuming a Job", async (t) => {
  const f = fixture(t);
  const queued = await f.enqueue();
  const response = await f.workerApi("invalid-key").claimJob(WORKER, ["gpt"]);
  assert.equal(response.status, 503);
  assert.equal(f.job(queued.id).state, "queued");
  assert.equal(f.job(queued.id).claim_id, null);
});
