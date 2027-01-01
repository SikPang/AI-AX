import assert from "node:assert/strict";
import { test } from "node:test";

import { cleanupExpiredData } from "../cleanup.mjs";
import { METADATA_TTL_MS } from "../contracts.mjs";
import gatewayWithoutIdentity, { createGateway } from "../index.mjs";
import { createRegistrationService } from "../registrations.mjs";
import { fingerprintSitesIdentity } from "../sites-identity.mjs";
import { CLAUDE, GPT, receiptFor, successResult } from "./completion-fixture.mjs";
import { createTestDatabase, randomKey } from "./database-fixture.mjs";

const OWNER = "owner-1";
const OTHER = "owner-2";
const QUESTION = "정식 Gateway 통합 테스트 질문 🧪";
const DRAFT = "A가 제공한 최초 답변";
const REGISTRATION = "/owner/test-questions";
const CANCEL = "/owner/jobs/cancel";
const STATUS = "/worker/status";
const CLAIM = "/worker/claim";
const COMPLETE = "/worker/complete";
const MODERN_HEADERS = { "mcp-protocol-version": "2026-07-28" };
const TIME_LIMIT = { timeout: 5_000 };

function token() {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
}

function fixture(t, options) {
  const database = createTestDatabase(t);
  const { db, sql } = database;
  const identities = new WeakMap();
  const receipts = new Map();
  const registerToken = token();
  const registerHeaders = { "x-crosscheck-registration-token": registerToken, "x-crosscheck-registration-version": "2" };
  const workers = [
    { token: token(), id: "worker-1", ownerIds: [OWNER] },
    { token: token(), id: "worker-2", ownerIds: [OWNER] },
    { token: token(), id: "worker-3", ownerIds: [OTHER] },
  ];
  const env = {
    DB: db,
    CROSSCHECK_REGISTRATION_OWNER_ID: OWNER,
    CROSSCHECK_REGISTRATION_TOKEN: registerToken,
    CROSSCHECK_WORKER_CREDENTIALS: JSON.stringify(workers),
    CROSSCHECK_QUESTION_ENCRYPTION_KEY: randomKey(),
    CROSSCHECK_RESULT_ENCRYPTION_KEY: randomKey(),
  };
  const gateway = createGateway({
    verifyChatIdentity: (request) => identities.get(request),
    waitTimeoutMs: 2_000,
    pollIntervalMs: 5,
    ...options,
  });

  function send(path, body, {
    headers, owner, signal, handler = gateway, bindings = env, method = "POST", origin = "https://queue.invalid", ctx,
  } = {}) {
    const request = new Request(`${origin}${path}`, {
      method, signal, headers: { "content-type": "application/json", ...headers },
      body: body === undefined || body instanceof Uint8Array ? body : JSON.stringify(body),
    });
    if (owner !== undefined) identities.set(request, owner);
    return handler.fetch(request, bindings, ctx);
  }

  function rpc(method, params, { id = "call-1", notification = false, ...options } = {}) {
    return send("/mcp", { jsonrpc: "2.0", ...(notification ? {} : { id }), method, params }, options);
  }

  async function call(name, args, options) {
    const response = await rpc("tools/call", { name, arguments: args }, options);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { jsonrpc, id, result } = await response.json();
    assert.equal(jsonrpc, "2.0");
    assert.equal(id, options?.id ?? "call-1");
    assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(result.structuredContent) }]);
    return result;
  }

  async function register(options = GPT, ctx) {
    const response = await send(REGISTRATION, { question: QUESTION, ...options }, {
      headers: registerHeaders,
      ctx,
    });
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const registered = await response.json();
    assert.equal(registered.status, "registered");
    assert.ok(Number.isFinite(Date.parse(registered.expires_at)));
    receipts.set(registered.test_question_id, registered);
    return registered.test_question_id;
  }

  function worker(path, payload, { index = 0, provider = "gpt", headers } = {}) {
    return send(path, payload, {
      headers: {
        "oai-sites-authorization": "Bearer mocked-upstream-access",
        "x-crosscheck-worker-token": workers[index].token,
        [`x-crosscheck-${provider}-enabled`]: "1",
        ...headers,
      },
    });
  }

  const countJobs = () => sql.prepare("SELECT count(*) AS count FROM jobs").get().count;
  return {
    ...database, send, rpc, call, register, worker, countJobs, env, registerToken, registerHeaders, workers,
    input: (id, options) => crosscheckInput(receipts.get(id), options),
  };
}

function recoveryInput(id) {
  return { test_question_id: id, initial_answer: DRAFT };
}

function crosscheckInput({ test_question_id, registration_receipt }, options = GPT) {
  return { test_question_id, registration_receipt, question: QUESTION, context: "", initial_answer: DRAFT, ...options };
}

function nextJobRead(f, pause) {
  const reading = Promise.withResolvers();
  f.hooks.before = (statement) => {
    if (!statement.includes("AS result_available")) return;
    f.hooks.before = () => {};
    reading.resolve();
    return pause;
  };
  return reading.promise;
}

async function status(response, code, payload) {
  assert.equal(response.status, code);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), typeof payload === "string" ? { status: payload } : payload);
}

for (const [name, options, result] of [
  ["success with web evidence", CLAUDE, successResult(CLAUDE)],
  ["provider failure", GPT, { status: "usage_limit" }],
]) {
  test(`HTTP and MCP round trip for ${name}`, TIME_LIMIT, async (t) => {
    const f = fixture(t);
    const id = await f.register(options);
    const other = await f.worker(CLAIM, {}, { index: 2, provider: options.provider, headers: { "x-owner-id": OWNER } });
    assert.equal(other.status, 204);
    assert.equal(await other.text(), "");
    const filtered = await f.worker(CLAIM, {}, { provider: options.provider === "gpt" ? "claude" : "gpt" });
    assert.equal(filtered.status, 204);

    const workerResponse = await f.worker(CLAIM, {}, { provider: options.provider });
    assert.equal(workerResponse.status, 200);
    assert.equal(workerResponse.headers.get("cache-control"), "no-store");
    const claim = await workerResponse.json();
    const job = f.sql.prepare("SELECT * FROM jobs WHERE registration_id = ?").get(id);
    assert.deepEqual(claim, {
      job_id: job.id,
      kind: "crosscheck",
      input: { question: QUESTION, context: "", ...options },
      seconds_remaining: 1227,
    });
    assert.equal(job.owner_id, OWNER);
    assert.equal(job.claim_worker_id, f.workers[0].id);
    assert.equal(f.sql.prepare("SELECT question_ciphertext FROM question_registrations WHERE id = ?")
      .get(id).question_ciphertext, null);
    assert.ok(f.calls.every(({ args }) => !args.includes(DRAFT) && !args.includes(QUESTION)));
    assert.equal((await f.worker(CLAIM, {}, { provider: options.provider })).status, 204);
    const reading = nextJobRead(f);
    const response = f.call("crosscheck", f.input(id, options), {
      owner: OWNER,
      headers: { ...MODERN_HEADERS, "mcp-method": "tools/call", "mcp-name": "crosscheck" },
    });
    await reading;

    f.clock.now += 500;
    const receipt = receiptFor(job.id, result);
    await status(await f.worker(COMPLETE, receipt, {
      index: 1, headers: { "x-crosscheck-worker-id": f.workers[0].id },
    }), 409, "result_rejected");
    await status(await f.worker(COMPLETE, receipt, { index: 2 }), 409, "result_rejected");
    await status(await f.worker(COMPLETE, receipt), 200, "completed");
    await status(await f.worker(COMPLETE, receipt), 200, "already_completed");
    const saved = f.sql.prepare("SELECT * FROM job_results").get();
    assert.equal(saved.execution_id, receipt.execution_id);

    const mcp = await response;
    assert.equal(mcp.resultType, "complete");
    assert.equal(mcp.isError, result.status === "b_complete" ? undefined : true);
    const expected = {
      ...result,
      job_id: receipt.job_id,
      execution_id: receipt.execution_id,
      worker_started_at: receipt.worker_started_at,
      worker_finished_at: receipt.worker_finished_at,
      worker_elapsed_ms: receipt.worker_elapsed_ms,
      queued_at: new Date(job.queued_at).toISOString(),
      claimed_at: new Date(job.claimed_at).toISOString(),
      completed_at: new Date(saved.committed_at).toISOString(),
    };
    assert.deepEqual(mcp.structuredContent, expected);
    const recoverArgs = recoveryInput(id);
    const recovered = await f.call("get_crosscheck_result", recoverArgs, { owner: OWNER });
    assert.deepEqual(recovered.structuredContent, expected);
    assert.equal(recovered.isError, mcp.isError);
    assert.deepEqual(f.sql.prepare("SELECT * FROM job_results").get(), saved);
    assert.deepEqual((await f.call("get_crosscheck_result", recoverArgs, { owner: OTHER })).structuredContent,
      { status: "job_not_found" });
    assert.deepEqual((await f.call("crosscheck", f.input(id, options), { owner: OWNER })).structuredContent, expected);
    assert.equal(f.countJobs(), 1);
  });
}

test("registration, Worker and Chat identities are isolated and fail closed", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  const workingToken = f.workers[0].token;
  const registrationHeaders = f.registerHeaders;
  const workerHeaders = { "x-crosscheck-worker-token": workingToken };
  const spoof = { "oai-authenticated-user-id": OWNER, "oai-sites-authorization": "Bearer fake" };
  await status(await f.send(REGISTRATION, { question: QUESTION }, { headers: { ...spoof, ...workerHeaders } }),
    401, "unauthorized");
  await status(await f.send(CLAIM, {}, { headers: registrationHeaders }), 401, "unauthorized");
  await status(await f.send(CLAIM, {}, { headers: { "x-crosscheck-worker-token": f.registerToken } }),
    401, "unauthorized");
  await status(await f.send(COMPLETE, {}, { headers: { "x-crosscheck-worker-token": token() } }), 401, "unauthorized");
  await status(await f.send(REGISTRATION, { question: QUESTION, owner_id: OTHER }, {
    headers: { ...registrationHeaders, "oai-authenticated-user-id": OTHER },
  }), 400, "invalid_arguments");
  await status(await f.send(REGISTRATION, { question: QUESTION }, {
    headers: { "x-crosscheck-registration-token": f.registerToken },
  }), 409, "registration_version_required");
  await status(await f.worker(CLAIM, { worker_id: f.workers[1].id, owner_ids: [OTHER] }), 400, "invalid_arguments");
  assert.equal(f.calls.length, 0);

  const id = await f.register();
  const args = f.input(id);
  assert.deepEqual((await f.call("crosscheck", args, {
    headers: { ...spoof, ...registrationHeaders, ...workerHeaders },
  })).structuredContent, { status: "chat_user_required" });
  assert.deepEqual((await f.call("crosscheck", args, {
    owner: OWNER, headers: spoof, handler: gatewayWithoutIdentity,
  })).structuredContent, { status: "chat_user_required" });
  const brokenVerifier = createGateway({ verifyChatIdentity: () => { throw new Error("simulated auth outage"); } });
  assert.deepEqual((await f.call("crosscheck", args, { handler: brokenVerifier })).structuredContent,
    { status: "chat_user_required" });
  assert.deepEqual((await f.call("crosscheck", args, { owner: OTHER, headers: spoof })).structuredContent,
    { status: "test_question_not_found" });
  assert.deepEqual((await f.call("crosscheck", { ...args, user_id: OWNER }, { owner: OWNER })).structuredContent,
    { status: "invalid_arguments" });
  assert.equal(f.countJobs(), 1);

  const conflicting = {
    ...f.env,
    CROSSCHECK_WORKER_CREDENTIALS: JSON.stringify([{ ...f.workers[0], token: f.registerToken }]),
  };
  await status(await f.send(REGISTRATION, { question: QUESTION }, { headers: registrationHeaders, bindings: conflicting }),
    401, "unauthorized");
  await status(await f.send(CLAIM, {}, {
    headers: { "x-crosscheck-worker-token": f.registerToken }, bindings: conflicting,
  }), 401, "unauthorized");
});

test("separate device secrets share the queue and cannot reuse Worker credentials", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  const device = { token: token(), id: "wsl-laptop", ownerIds: [OWNER] };
  const name = "CROSSCHECK_DEVICE_WORKER_WSL_LAPTOP";
  const bindings = { ...f.env, [name]: JSON.stringify(device) };
  const poll = (worker, configured = bindings) => f.send(CLAIM, {}, {
    headers: { "x-crosscheck-worker-token": worker.token, "x-crosscheck-gpt-enabled": "1" },
    bindings: configured,
  });
  const id = await f.register();
  const workers = [f.workers[0], device];
  const responses = await Promise.all(workers.map((worker) => poll(worker)));
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 204]);
  const winner = workers[responses.findIndex(({ status }) => status === 200)];
  assert.equal(storedJob(f, id).claim_worker_id, winner.id);
  assert.equal(f.countJobs(), 1);

  for (const changed of [
    { ...device, id: f.workers[0].id },
    { ...device, token: f.workers[0].token },
    { ...device, token: f.registerToken },
    { ...device, ownerIds: [] },
  ]) {
    await status(await poll(f.workers[0], { ...bindings, [name]: JSON.stringify(changed) }), 401, "unauthorized");
  }
});

test("MCP negotiation, routing and request validation keep the queue private", TIME_LIMIT, async (t) => {
  const f = fixture(t, { allowedMcpOrigins: ["https://client.invalid"] });

  const initialized = await f.rpc("initialize", { protocolVersion: "2025-11-25" });
  assert.equal(initialized.status, 200);
  const handshake = (await initialized.json()).result;
  assert.equal(handshake.protocolVersion, "2025-11-25");
  assert.match(handshake.instructions.slice(0, 512), /start_crosscheck.*crosscheck.*IDs or JSON/s);
  const discover = await f.rpc("server/discover");
  const discovery = (await discover.json()).result;
  assert.deepEqual(discovery.supportedVersions, ["2026-07-28"]);
  assert.equal(discovery.resultType, "complete");
  assert.equal(discovery.instructions, handshake.instructions);
  assert.equal(discovery._meta["io.modelcontextprotocol/serverInfo"].name, "crosscheck-gateway");
  const listed = await f.rpc("tools/list", {}, { headers: { ...MODERN_HEADERS, origin: "https://client.invalid" } });
  const listing = (await listed.json()).result;
  assert.equal(listing.resultType, "complete");
  assert.deepEqual(listing.tools.map(({ name }) => name), ["start_crosscheck", "crosscheck", "get_crosscheck_result"]);
  assert.deepEqual(listing.tools[0].inputSchema.required, ["request_id", "question"]);
  assert.deepEqual(listing.tools[0].annotations,
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  assert.deepEqual(listing.tools[2].inputSchema.required, ["test_question_id", "initial_answer"]);
  assert.deepEqual(listing.tools[1].inputSchema.properties.model.enum,
    ["gpt-6.2-sol", "gpt-6.1-sol", "claude-sonnet-5-6", "claude-sonnet-5-5"]);
  assert.doesNotMatch(JSON.stringify(listing.tools), /CLI/);
  assert.equal((await f.rpc("tools/list", {}, { headers: { origin: "null" } })).status, 403);
  assert.equal((await f.rpc("tools/list", {}, { headers: { "mcp-method": "tools/call" } })).status, 400);
  assert.equal((await f.rpc("tools/list", {
    _meta: { "io.modelcontextprotocol/protocolVersion": "2025-11-25" },
  }, { headers: MODERN_HEADERS })).status, 400);
  const unsupported = await f.rpc("tools/list", {}, { headers: { "mcp-protocol-version": "2099-01-01" } });
  const { error } = await unsupported.json();
  assert.equal(error.code, -32022);
  assert.deepEqual(error.data.supported, ["2026-07-28", "2025-11-25"]);

  const echo = await f.rpc("tools/call", { name: "local_worker_echo", arguments: {} }, { headers: MODERN_HEADERS });
  assert.equal(echo.status, 400);
  assert.equal((await echo.json()).error.code, -32602);
  assert.equal((await f.send("/worker/echo", {})).status, 404);
  const method = await f.send("/mcp", undefined, { method: "GET" });
  assert.equal(method.status, 405);
  assert.equal(method.headers.get("allow"), "POST");
  assert.equal((await f.send("/mcp", Uint8Array.of(0xff))).status, 400);
  assert.equal((await f.send("/mcp", "x".repeat(256 * 1024))).status, 413);
  assert.equal((await f.send("/mcp", {}, { headers: { "content-encoding": "gzip" } })).status, 415);
  assert.equal((await f.rpc("notifications/initialized", {}, { notification: true })).status, 202);

  const id = await f.register();
  assert.equal((await f.rpc("tools/call", {
    name: "crosscheck", arguments: f.input(id),
  }, { notification: true, owner: OWNER })).status, 202);
  assert.equal(f.countJobs(), 1);
});

test("crosscheck requires the registration ID and receipt before looking up a Job",
  TIME_LIMIT, async (t) => {
    const f = fixture(t);
    const options = { ...GPT, model: "gpt-6.2-sol", reasoning_effort: "high", web_search: true };
    const unregistered = crosscheckInput({ test_question_id: "", registration_receipt: "" }, options);
    const missing = await f.call("crosscheck", unregistered, { owner: OWNER });
    assert.equal(missing.isError, true);
    assert.deepEqual(missing.structuredContent, { status: "original_question_unverified" });
    assert.equal(f.countJobs(), 0);
    assert.equal(f.calls.length, 0);

    const id = await f.register(options);
    const callsBefore = f.calls.length;
    const missingReceipt = await f.call("crosscheck", {
      ...f.input(id, options), registration_receipt: "",
    }, { owner: OWNER });
    assert.deepEqual(missingReceipt.structuredContent, { status: "invalid_arguments" });
    assert.equal(f.countJobs(), 1);
    assert.equal(f.calls.length, callsBefore);
  });

test("cancelling a blocked MCP response preserves a committed result for recovery", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  const id = await f.register();
  const controller = new AbortController();
  const blocked = Promise.withResolvers();
  t.after(blocked.resolve);
  const reading = nextJobRead(f, blocked.promise);
  const cancelled = f.call("crosscheck", f.input(id), { owner: OWNER, signal: controller.signal });
  await reading;

  const claim = await (await f.worker(CLAIM, {})).json();
  const receipt = receiptFor(claim.job_id);
  await status(await f.worker(COMPLETE, receipt), 200, "completed");
  controller.abort();
  assert.deepEqual((await cancelled).structuredContent, { status: "request_closed", job_id: claim.job_id });
  blocked.resolve();
  const recovered = (await f.call("get_crosscheck_result", recoveryInput(id), { owner: OWNER })).structuredContent;
  assert.equal(recovered.status, "b_complete");
  assert.equal(recovered.execution_id, receipt.execution_id);
  assert.equal(f.countJobs(), 1);
});

test("server and caller time limits stop waiting on pending SQLite queries", TIME_LIMIT, async (t) => {
  const f = fixture(t, { waitTimeoutMs: 300 });
  const id = await f.register();
  const blocked = Promise.withResolvers();
  t.after(blocked.resolve);
  const reading = nextJobRead(f, blocked.promise);
  const pending = f.call("crosscheck", f.input(id), { owner: OWNER });
  await reading;
  const result = (await pending).structuredContent;
  assert.equal(result.status, "mcp_wait_timeout");
  assert.equal(result.job_id, f.sql.prepare("SELECT id FROM jobs").get().id);
  blocked.resolve();

  const id2 = await f.register();
  const controller = new AbortController();
  controller.abort();
  assert.equal((await f.rpc("tools/call", { name: "crosscheck", arguments: f.input(id2) },
    { owner: OWNER, signal: controller.signal })).status, 400);
  assert.equal(f.countJobs(), 2);
});

test("cancellation during receipt verification leaves the existing Job queued", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  const id = await f.register();
  const before = f.calls.length;
  const controller = new AbortController();
  const blocked = Promise.withResolvers();
  t.after(blocked.resolve);
  const reading = Promise.withResolvers();
  const completed = Promise.withResolvers();
  f.hooks.before = (statement) => {
    if (!statement.includes("LEFT JOIN jobs AS j")) return;
    reading.resolve();
    return blocked.promise;
  };
  f.hooks.after = (statement, row) => {
    if (statement.includes("LEFT JOIN jobs AS j")) completed.resolve();
    return row;
  };

  const cancelled = f.call("crosscheck", f.input(id), { owner: OWNER, signal: controller.signal });
  await reading.promise;
  controller.abort();
  assert.deepEqual((await cancelled).structuredContent, { status: "request_closed" });
  blocked.resolve();
  await completed.promise;
  await new Promise(setImmediate);
  assert.equal(f.countJobs(), 1);
  assert.equal(storedJob(f, id).state, "queued");
  assert.ok(f.calls.slice(before).every(({ statement }) => !statement.includes("INSERT INTO jobs")));
});

test("expired pickup and execution budgets surface the result service's terminal statuses", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  for (const [shouldClaim, expected] of [[false, "worker_unavailable"], [true, "worker_timeout"]]) {
    const id = await f.register();
    const permitRead = Promise.withResolvers();
    t.after(permitRead.resolve);
    const reading = nextJobRead(f, permitRead.promise);
    const response = f.call("crosscheck", f.input(id), { owner: OWNER });
    await reading;
    const job = f.sql.prepare("SELECT * FROM jobs WHERE registration_id = ?").get(id);
    if (shouldClaim) assert.equal((await f.worker(CLAIM, {})).status, 200);
    f.clock.now = shouldClaim ? job.deadline_at : job.claim_by;
    permitRead.resolve();
    assert.equal((await response).structuredContent.status, expected);
  }
});

function cancel(f, id, options) {
  return f.send(CANCEL, { test_question_id: id }, {
    headers: { "x-crosscheck-registration-token": f.registerToken },
    ...options,
  });
}

function storedJob(f, registrationId) {
  return f.sql.prepare("SELECT * FROM jobs WHERE registration_id = ?").get(registrationId);
}

test("only the owner can explicitly cancel and only the claiming Worker can read the status", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  const id = await f.register();
  const job = storedJob(f, id);
  const get = (path, index) => f.worker(path, { job_id: job.id }, { index });
  await status(await f.send(CANCEL, { test_question_id: id }, {
    headers: { "x-crosscheck-worker-token": f.workers[0].token, "oai-authenticated-user-id": OWNER },
  }), 401, "unauthorized");
  await status(await cancel(f, id, { bindings: { ...f.env, CROSSCHECK_REGISTRATION_OWNER_ID: OTHER } }),
    404, "job_not_found");
  await status(await f.send(CANCEL, { test_question_id: id, owner_id: OWNER }, {
    headers: { "x-crosscheck-registration-token": f.registerToken },
  }), 400, "invalid_arguments");
  await status(await f.send(STATUS, { job_id: job.id }, {
    headers: { "x-crosscheck-registration-token": f.registerToken },
  }), 401, "unauthorized");
  await status(await get(STATUS), 404, "job_not_found");
  await status(await f.worker(STATUS, { job_id: "invalid" }), 400, "invalid_arguments");

  const claim = await (await f.worker(CLAIM, {})).json();
  assert.equal(claim.job_id, job.id);
  await status(await get(STATUS, 1), 404, "job_not_found");
  await status(await get(STATUS, 2), 404, "job_not_found");
  const narrowed = [{ ...f.workers[0], ownerIds: [OTHER] }];
  await status(await f.send(STATUS, { job_id: job.id }, {
    headers: { "x-crosscheck-worker-token": f.workers[0].token, "x-owner-id": OWNER },
    bindings: { ...f.env, CROSSCHECK_WORKER_CREDENTIALS: JSON.stringify(narrowed) },
  }), 404, "job_not_found");
  await status(await get(STATUS), 200, { job_id: job.id, state: "claimed" });
  await status(await cancel(f, id), 200, { job_id: job.id, state: "cancelled" });
  f.clock.now += 500;
  await status(await cancel(f, id), 200, { job_id: job.id, state: "cancelled" });
  assert.equal(storedJob(f, id).finished_at, job.queued_at);
  await status(await get(STATUS), 200, { job_id: job.id, state: "cancelled" });
  await status(await f.worker(COMPLETE, receiptFor(job.id)), 409, "result_rejected");
  assert.equal((await f.worker(CLAIM, {})).status, 204);
  assert.equal((await f.call("get_crosscheck_result", recoveryInput(id), { owner: OWNER }))
    .structuredContent.status, "request_closed");

  const queuedId = await f.register();
  const queued = storedJob(f, queuedId);
  assert.ok(f.sql.prepare("SELECT question_ciphertext FROM question_registrations WHERE id = ?").get(queuedId)
    .question_ciphertext);
  await status(await cancel(f, queuedId), 200, { job_id: queued.id, state: "cancelled" });
  assert.equal(f.sql.prepare("SELECT question_ciphertext FROM question_registrations WHERE id = ?").get(queuedId)
    .question_ciphertext, null);
  await status(await f.worker(STATUS, { job_id: queued.id }), 404, "job_not_found");
  assert.equal((await f.worker(CLAIM, {})).status, 204);
});

for (const completionFirst of [true, false]) {
  test(`completion and cancel commit atomically when ${completionFirst ? "completion" : "cancel"} wins`,
    TIME_LIMIT, async (t) => {
      const f = fixture(t);
      const id = await f.register();
      const job = storedJob(f, id);
      assert.equal((await f.worker(CLAIM, {})).status, 200);
      const receipt = receiptFor(job.id);
      const blocked = Promise.withResolvers();
      const reached = Promise.withResolvers();
      t.after(blocked.resolve);
      f.hooks.before = (statement) => {
        if (!statement.includes(completionFirst ? "SET state = 'cancelled'" : "INSERT INTO job_results")) return;
        reached.resolve();
        return blocked.promise;
      };
      const delayed = completionFirst ? cancel(f, id) : f.worker(COMPLETE, receipt);
      await reached.promise;
      try {
        if (completionFirst) await status(await f.worker(COMPLETE, receipt), 200, "completed");
        else await status(await cancel(f, id), 200, { job_id: job.id, state: "cancelled" });
      } finally {
        blocked.resolve();
      }
      const saved = f.sql.prepare("SELECT * FROM job_results WHERE job_id = ?").get(job.id);
      if (completionFirst) {
        await status(await delayed, 200, { job_id: job.id, state: "completed" });
        await status(await f.worker(COMPLETE, receipt), 200, "already_completed");
        const replay = await f.call("get_crosscheck_result", recoveryInput(id), { owner: OWNER });
        assert.equal(replay.structuredContent.execution_id, receipt.execution_id);
        assert.deepEqual(f.sql.prepare("SELECT * FROM job_results WHERE job_id = ?").get(job.id), saved);
      } else {
        await status(await delayed, 409, "result_rejected");
        assert.equal(saved, undefined);
        assert.equal(storedJob(f, id).state, "cancelled");
      }
    });
}

test("successful registration returns before cleanup and preserves unexpired rows",
  TIME_LIMIT, async (t) => {
    const f = fixture(t);
    const registration = createRegistrationService({ db: f.db, questionEncryptionKey: f.env.CROSSCHECK_QUESTION_ENCRYPTION_KEY });
    const cutoff = f.clock.now + METADATA_TTL_MS;
    async function completeAt(at) {
      f.clock.now = at;
      const { test_question_id: id } = await registration.registerQuestion(OWNER, { question: QUESTION, ...GPT });
      const job = storedJob(f, id);
      assert.equal((await f.worker(CLAIM, {})).status, 200);
      await status(await f.worker(COMPLETE, receiptFor(job.id)), 200, "completed");
      return { id, jobId: job.id };
    }
    const expired = await completeAt(cutoff - METADATA_TTL_MS);
    const bodyOnly = await completeAt(cutoff - 600_000);
    const live = await completeAt(cutoff - 600_000 + 1);
    const result = ({ jobId }) => f.sql.prepare("SELECT * FROM job_results WHERE job_id = ?").get(jobId);
    const liveResult = result(live);
    const liveJob = storedJob(f, live.id);
    const bodyBefore = result(bodyOnly);
    const gate = Promise.withResolvers();
    t.after(gate.resolve);
    f.hooks.before = (statement) => {
      if (statement.startsWith("UPDATE jobs SET state = 'expired'")) return gate.promise;
    };
    const pending = [];
    f.clock.now = cutoff;

    const fresh = await f.register(GPT, { waitUntil: (task) => pending.push(task) });
    assert.equal(pending.length, 1);
    assert.ok(result(expired).result_ciphertext);
    assert.ok(result(bodyOnly).result_ciphertext);
    gate.resolve();
    await pending[0];

    assert.equal(storedJob(f, expired.id), undefined);
    assert.equal(result(expired), undefined);
    assert.deepEqual({ ...result(bodyOnly) }, { ...bodyBefore, result_ciphertext: null });
    assert.equal(storedJob(f, bodyOnly.id).state, "completed");
    assert.deepEqual(result(live), liveResult);
    assert.deepEqual(storedJob(f, live.id), liveJob);
    assert.ok(f.sql.prepare("SELECT question_ciphertext FROM question_registrations WHERE id = ?").get(fresh).question_ciphertext);
    assert.deepEqual(f.sql.prepare("PRAGMA foreign_key_check").all(), []);
  });

test("rejected registrations and repeated Worker claims do not trigger cleanup",
  TIME_LIMIT, async (t) => {
    const f = fixture(t);
    const id = await f.register();
    const saved = () => f.sql.prepare("SELECT * FROM question_registrations WHERE id = ?").get(id);
    f.clock.now = saved().expires_at;
    const pending = [];
    const ctx = { waitUntil: (task) => pending.push(task) };
    await status(await f.send(REGISTRATION, { question: QUESTION }, { ctx }), 401, "unauthorized");
    await status(await f.send(REGISTRATION, { question: "" }, {
    headers: f.registerHeaders, ctx,
    }), 400, "invalid_arguments");
    f.hooks.before = (statement) => {
      if (statement.includes("INSERT INTO question_registrations")) throw new Error("registration write failed");
    };
    await status(await f.send(REGISTRATION, { question: QUESTION }, {
    headers: f.registerHeaders, ctx,
    }), 503, "queue_unavailable");
    f.hooks.before = () => {};
    for (let i = 0; i < 2; i += 1) {
      assert.equal((await f.worker(CLAIM, {})).status, 204);
    }
    assert.equal(pending.length, 0);
    assert.ok(saved().question_ciphertext);

    await f.register();
    assert.equal(saved().question_ciphertext, null);
  });

test("cleanup failure leaves the registration successful",
  TIME_LIMIT, async (t) => {
    const f = fixture(t);
    const warning = t.mock.method(console, "warn", () => {});
    f.hooks.before = (statement) => {
      if (statement.startsWith("UPDATE jobs SET state = 'expired'")) throw new Error("private D1 details");
    };
    const pending = [];
    const id = await f.register(GPT, { waitUntil: (task) => pending.push(task) });
    assert.equal(pending.length, 1);
    await pending[0];
    const fallbackId = await f.register();
    const read = f.sql.prepare("SELECT question_ciphertext FROM question_registrations WHERE id = ?");
    assert.ok(read.get(id).question_ciphertext);
    assert.ok(read.get(fallbackId).question_ciphertext);
    assert.deepEqual(warning.mock.calls.map(({ arguments: args }) => args), [
      ["CrossCheck registration cleanup failed"], ["CrossCheck registration cleanup failed"],
    ]);
  });

test("cleanup honors registration and pickup boundaries, then reaps overdue metadata at its original cutoff",
  TIME_LIMIT, async (t) => {
    const f = fixture(t);
    const registration = (id) => f.sql.prepare("SELECT * FROM question_registrations WHERE id = ?").get(id);
    // Registrations made before registration began queueing Jobs can still exist.
    const unused = crypto.randomUUID();
    f.sql.prepare(`INSERT INTO question_registrations
      (id, owner_id, question_ciphertext, provider, model, reasoning_effort, web_search, registered_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(unused, OWNER, "legacy-envelope", GPT.provider, GPT.model, GPT.reasoning_effort, 0, f.clock.now);
    const originalExpiry = registration(unused).expires_at;
    f.clock.now = originalExpiry - 1;
    const late = await f.register();
    const job = storedJob(f, late);
    await cleanupExpiredData(f.db);
    assert.ok(registration(unused).question_ciphertext);
    f.clock.now = originalExpiry;
    await cleanupExpiredData(f.db);
    assert.equal(registration(unused).question_ciphertext, null);
    assert.ok(registration(late).question_ciphertext);
    assert.equal(storedJob(f, late).state, "queued");

    f.clock.now = job.claim_by;
    await status(await cancel(f, late), 200, { job_id: job.id, state: "expired" });
    await cleanupExpiredData(f.db);
    assert.equal(registration(late).question_ciphertext, null);
    assert.equal(storedJob(f, late).state, "expired");
    assert.equal(storedJob(f, late).finished_at, job.claim_by);
    assert.equal((await f.worker(CLAIM, {})).status, 204);
    f.clock.now = job.claim_by + METADATA_TTL_MS - 1;
    await cleanupExpiredData(f.db);
    assert.equal(registration(unused), undefined);
    const retained = storedJob(f, late);
    await cleanupExpiredData(f.db);
    assert.deepEqual(storedJob(f, late), retained);
    assert.ok(registration(late));
    f.clock.now += 1;
    await cleanupExpiredData(f.db);
    assert.equal(storedJob(f, late), undefined);
    assert.equal(registration(late).question_ciphertext, null);
    f.clock.now = registration(late).expires_at + METADATA_TTL_MS;
    await cleanupExpiredData(f.db);
    assert.equal(registration(late), undefined);
    assert.deepEqual(f.sql.prepare("PRAGMA foreign_key_check").all(), []);
  });

test("cleanup uses the claimed Job deadline even when invoked long after timeout", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  const id = await f.register();
  const job = storedJob(f, id);
  assert.equal((await f.worker(CLAIM, {})).status, 200);
  f.clock.now = job.deadline_at - 1;
  await cleanupExpiredData(f.db);
  await status(await f.worker(STATUS, { job_id: job.id }), 200, { job_id: job.id, state: "claimed" });

  f.clock.now += 1;
  await status(await f.worker(STATUS, { job_id: job.id }), 200, { job_id: job.id, state: "timed_out" });
  await status(await cancel(f, id), 200, { job_id: job.id, state: "timed_out" });
  assert.equal(storedJob(f, id).state, "claimed");
  f.clock.now += METADATA_TTL_MS - 1;
  await cleanupExpiredData(f.db);
  assert.equal(storedJob(f, id).state, "timed_out");
  assert.equal(storedJob(f, id).finished_at, job.deadline_at);
  await status(await f.worker(COMPLETE, receiptFor(job.id)), 409, "result_rejected");
  assert.equal((await f.worker(CLAIM, {})).status, 204);
  f.clock.now += 1;
  await status(await f.worker(STATUS, { job_id: job.id }), 404, "job_not_found");
  await cleanupExpiredData(f.db);
  assert.equal(storedJob(f, id), undefined);
  await cleanupExpiredData(f.db);
  assert.deepEqual(f.sql.prepare("PRAGMA foreign_key_check").all(), []);
});

test("cleanup erases completed payloads at ten minutes and cascades receipts at twenty-four hours",
  TIME_LIMIT, async (t) => {
    const f = fixture(t);
    const id = await f.register();
    const job = storedJob(f, id);
    assert.equal((await f.worker(CLAIM, {})).status, 200);
    const receipt = receiptFor(job.id);
    await status(await f.worker(COMPLETE, receipt), 200, "completed");
    const saved = () => f.sql.prepare("SELECT * FROM job_results WHERE job_id = ?").get(job.id);
    const original = saved();
    f.clock.now = original.result_expires_at - 1;
    await cleanupExpiredData(f.db);
    assert.deepEqual(saved(), original);
    f.clock.now += 1;
    await cleanupExpiredData(f.db);
    assert.deepEqual({ ...saved() }, { ...original, result_ciphertext: null });
    assert.equal(storedJob(f, id).state, "completed");
    await status(await f.worker(COMPLETE, receipt), 200, "already_completed");
    assert.equal((await f.call("get_crosscheck_result", recoveryInput(id), { owner: OWNER }))
      .structuredContent.status, "result_expired");

    f.clock.now = original.committed_at + METADATA_TTL_MS;
    await status(await f.worker(COMPLETE, receipt), 409, "result_rejected");
    await status(await cancel(f, id), 404, "job_not_found");
    const retry = await f.call("crosscheck", f.input(id), { owner: OWNER });
    assert.equal(retry.structuredContent.status, "test_question_expired");
    assert.ok(saved());
    await cleanupExpiredData(f.db);
    assert.equal(saved(), undefined);
    assert.equal(storedJob(f, id), undefined);
    await cleanupExpiredData(f.db);
    assert.deepEqual(f.sql.prepare("PRAGMA foreign_key_check").all(), []);
  });

test("a cancel committed during claim handoff prevents the question from reaching the Worker", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  const id = await f.register();
  const job = storedJob(f, id);
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(release.resolve);
  f.hooks.before = (statement) => {
    if (!statement.includes("SELECT r.id, r.owner_id, r.provider")) return;
    reached.resolve();
    return release.promise;
  };
  const claim = f.worker(CLAIM, {});
  await reached.promise;
  try {
    await status(await cancel(f, id), 200, { job_id: job.id, state: "cancelled" });
  } finally {
    release.resolve();
  }
  const response = await claim;
  assert.equal(response.status, 204);
  assert.equal(await response.text(), "");
  assert.equal(f.sql.prepare("SELECT question_ciphertext FROM question_registrations WHERE id = ?").get(id)
    .question_ciphertext, null);
  assert.equal((await f.worker(CLAIM, {})).status, 204);
});

test("a first cleanup after the retention cutoff deletes overdue Jobs in the same run", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  const id = await f.register();
  const job = storedJob(f, id);
  f.clock.now = job.claim_by + METADATA_TTL_MS;
  await status(await cancel(f, id), 404, "job_not_found");
  assert.equal(storedJob(f, id).state, "queued");
  await cleanupExpiredData(f.db);
  assert.equal(storedJob(f, id), undefined);
  assert.equal((await f.worker(CLAIM, {})).status, 204);
  assert.deepEqual(f.sql.prepare("PRAGMA foreign_key_check").all(), []);
});

test("a bad storage key pair cannot create or take work; recovery uses its dedicated result key", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  const id = await f.register();
  const args = f.input(id);
  const misconfigured = { ...f.env, CROSSCHECK_RESULT_ENCRYPTION_KEY: f.env.CROSSCHECK_QUESTION_ENCRYPTION_KEY };
  const otherMisconfigurations = [
    { ...f.env, CROSSCHECK_RESULT_ENCRYPTION_KEY: undefined },
    { ...f.env, CROSSCHECK_RESULT_ENCRYPTION_KEY: "A".repeat(42) + "B=" },
  ];
  const headers = f.registerHeaders;
  const workerHeaders = { "x-crosscheck-worker-token": f.workers[0].token, "x-crosscheck-gpt-enabled": "1" };
  for (const bindings of [misconfigured, ...otherMisconfigurations]) {
    await status(await f.send(REGISTRATION, { question: QUESTION }, { headers, bindings }), 503, "queue_unavailable");
    const call = await f.call("crosscheck", args, { owner: OWNER, bindings });
    assert.deepEqual(call.structuredContent, { status: "queue_unavailable" });
  }
  assert.equal(f.countJobs(), 1);
  const job = storedJob(f, id);
  await status(await f.send(CLAIM, {}, { headers: workerHeaders, bindings: misconfigured }), 503, "queue_unavailable");
  assert.equal(storedJob(f, id).state, "queued");
  assert.equal((await f.worker(CLAIM, {})).status, 200);
  const receipt = receiptFor(job.id);
  await status(await f.worker(COMPLETE, receipt), 200, "completed");

  // Separately provisioned result access can use the result key alone.
  const query = recoveryInput(id);
  const recovery = await f.call("get_crosscheck_result", query, {
    owner: OWNER, bindings: { ...f.env, CROSSCHECK_QUESTION_ENCRYPTION_KEY: undefined },
  });
  assert.equal(recovery.structuredContent.execution_id, receipt.execution_id);
  const sameKey = await f.call("get_crosscheck_result", query, {
    owner: OWNER, bindings: { ...f.env, CROSSCHECK_QUESTION_ENCRYPTION_KEY: f.env.CROSSCHECK_RESULT_ENCRYPTION_KEY },
  });
  assert.deepEqual(sameKey.structuredContent, { status: "queue_unavailable" });
});

test("an MCP wait can expire with a live claim and the same Job can still finish and recover", TIME_LIMIT, async (t) => {
  const f = fixture(t, { waitTimeoutMs: 300 });
  const id = await f.register();
  const reading = nextJobRead(f);
  const response = f.call("crosscheck", f.input(id), { owner: OWNER });
  await reading;
  const claim = await (await f.worker(CLAIM, {})).json();
  const pending = await response;
  assert.equal(pending.isError, undefined);
  const expired = pending.structuredContent;
  assert.equal(expired.status, "mcp_wait_timeout");
  assert.equal(expired.job_id, claim.job_id);
  assert.ok(expired.claimed_at);
  assert.equal(storedJob(f, id).state, "claimed");
  const job = storedJob(f, id);
  assert.equal(expired.deadline_at, new Date(job.deadline_at).toISOString());
  // The original registration TTL and tool wait both passed, but B can finish.
  f.clock.now = job.claimed_at + 1_200_000;
  const lookup = recoveryInput(id);
  const stillRunning = await f.call("get_crosscheck_result", lookup, { owner: OWNER });
  assert.equal(stillRunning.isError, undefined);
  assert.equal(stillRunning.structuredContent.status, "claimed");
  const receipt = receiptFor(claim.job_id);
  receipt.worker_elapsed_ms = 1_200_000;
  receipt.result.metadata.provider_elapsed_seconds = 1200;
  await status(await f.worker(COMPLETE, receipt), 200, "completed");
  const recovered = await f.call("get_crosscheck_result", lookup, { owner: OWNER });
  assert.equal(recovered.structuredContent.execution_id, receipt.execution_id);
});

test("a completion in progress cannot defeat the execution deadline and cleanup", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  const id = await f.register();
  const job = storedJob(f, id);
  assert.equal((await f.worker(CLAIM, {})).status, 200);
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(release.resolve);
  f.hooks.before = (statement) => {
    if (!statement.includes("INSERT INTO job_results")) return;
    reached.resolve();
    return release.promise;
  };
  const reply = f.worker(COMPLETE, receiptFor(job.id));
  await reached.promise;
  try {
    f.clock.now = job.deadline_at;
    await cleanupExpiredData(f.db);
    await status(await cancel(f, id), 200, { job_id: job.id, state: "timed_out" });
  } finally {
    release.resolve();
  }
  await status(await reply, 409, "result_rejected");
  assert.equal(f.sql.prepare("SELECT count(*) AS count FROM job_results").get().count, 0);
  assert.equal(storedJob(f, id).finished_at, job.deadline_at);
});

test("the activated Sites adapter shares the verified owner with registration and Worker claims", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  const origin = "https://gateway.test.chatgpt.site";
  const headers = { "oai-authenticated-user-id": "fixture-sites-owner" };
  const owner = await fingerprintSitesIdentity(new Request(origin + "/mcp", { headers }), origin);
  const worker = f.workers[0];
  const bindings = {
    ...f.env,
    CROSSCHECK_VERIFIED_SITES_ORIGIN: origin,
    CROSSCHECK_REGISTRATION_OWNER_ID: owner,
    CROSSCHECK_WORKER_CREDENTIALS: JSON.stringify([
      { ...worker, ownerIds: [owner] }, { ...f.workers[1], ownerIds: [OTHER] },
    ]),
  };
  const defaults = { origin, bindings, handler: gatewayWithoutIdentity };
  const registration = await f.send(REGISTRATION, { question: QUESTION, ...GPT }, {
    ...defaults, headers: f.registerHeaders,
  });
  assert.equal(registration.status, 201);
  const registered = await registration.json();
  const { test_question_id } = registered;
  assert.equal(f.sql.prepare("SELECT owner_id FROM question_registrations WHERE id = ?")
    .get(test_question_id).owner_id, owner);

  const read = (options = {}) => f.call("get_crosscheck_result", recoveryInput(test_question_id), {
    ...defaults, headers, ...options,
  });
  for (const options of [
    { headers: {} },
    { headers: { "oai-authenticated-user-id": OTHER } },
    { origin: "https://other.test.chatgpt.site" },
    { headers: { ...headers, "oai-sites-authorization": "Bearer fixture" } },
    { headers: { ...headers, "x-crosscheck-worker-token": worker.token } },
    { headers: { ...headers, "x-crosscheck-registration-token": f.registerToken } },
    { bindings: { ...bindings, CROSSCHECK_VERIFIED_SITES_ORIGIN: undefined } },
  ]) assert.deepEqual((await read(options)).structuredContent, { status: "chat_user_required" });

  assert.equal((await read()).structuredContent.status, "queued");
  const controller = new AbortController();
  const reading = nextJobRead(f);
  const execution = f.call("crosscheck", crosscheckInput(registered), {
    ...defaults, headers, signal: controller.signal,
  });
  await reading;
  controller.abort();
  await execution;
  const claimAs = (token) => f.send(CLAIM, {}, {
    ...defaults, headers: { "x-crosscheck-worker-token": token, "x-crosscheck-gpt-enabled": "1" },
  });
  assert.equal((await claimAs(f.workers[1].token)).status, 204);
  const claim = await claimAs(worker.token);
  assert.equal(claim.status, 200);
  assert.equal((await claim.json()).job_id, storedJob(f, test_question_id).id);
});

const REQUEST_ID = "3f0c6a1e-9b7d-4c52-8a44-5d2f1e7b9c10";

function startInput(overrides) {
  return { request_id: REQUEST_ID, question: QUESTION, ...overrides };
}

async function start(f, args = startInput(), options) {
  return (await f.call("start_crosscheck", args, { owner: OWNER, ...options })).structuredContent;
}

function chatInput(started, overrides) {
  const { test_question_id, registration_receipt, provider, model, reasoning_effort, web_search } = started;
  return {
    test_question_id, registration_receipt, question: QUESTION, context: "", initial_answer: DRAFT,
    provider, model, reasoning_effort, web_search, ...overrides,
  };
}

test("one Chat turn starts B, submits A's draft and reads the same Job", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  const response = await f.call("start_crosscheck", startInput(), { owner: OWNER });
  assert.equal(response.isError, undefined);
  const started = response.structuredContent;
  const job = storedJob(f, started.test_question_id);
  const { registration_receipt, expires_at, ...identifiers } = started;
  assert.deepEqual(identifiers, {
    status: "registered", test_question_id: job.registration_id, job_id: job.id,
    provider: "claude", model: "claude-sonnet-5-6", reasoning_effort: "high", web_search: true,
  });
  assert.ok(registration_receipt);
  assert.ok(Number.isFinite(Date.parse(expires_at)));
  assert.equal(job.state, "queued");
  assert.equal(job.owner_id, OWNER);

  // B runs from the registered question alone while A is still writing.
  const claim = await (await f.worker(CLAIM, {}, { provider: "claude" })).json();
  assert.deepEqual(claim.input, {
    question: QUESTION, context: "", provider: "claude", model: "claude-sonnet-5-6",
    reasoning_effort: "high", web_search: true,
  });
  const options = { ...CLAUDE, model: "claude-sonnet-5-6", web_search: true };
  await status(await f.worker(COMPLETE, receiptFor(job.id, successResult(options))), 200, "completed");

  // B's saved answer stays unreadable until A submits a draft.
  for (const initial_answer of [undefined, "", " \n"]) {
    const early = await f.call("get_crosscheck_result",
      { test_question_id: started.test_question_id, initial_answer }, { owner: OWNER });
    assert.deepEqual(early.structuredContent, { status: "initial_answer_required" });
    assert.equal(early.isError, true);
  }

  const checked = await f.call("crosscheck", chatInput(started), { owner: OWNER });
  assert.equal(checked.structuredContent.status, "b_complete");
  assert.equal(checked.structuredContent.job_id, job.id);
  const recovered = await f.call("get_crosscheck_result", recoveryInput(started.test_question_id), { owner: OWNER });
  assert.deepEqual(recovered.structuredContent, checked.structuredContent);
  assert.equal(f.countJobs(), 1);
  assert.ok(f.calls.every(({ args }) => !args.includes(DRAFT) && !args.includes(QUESTION)));
});

test("repeating a start request reuses its Job before, during and after execution", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  const first = await start(f, startInput(GPT));
  const identifiers = ({ registration_receipt, ...rest }) => rest;
  const repeat = async () => {
    const again = await start(f, startInput(GPT));
    assert.deepEqual(identifiers(again), identifiers(first));
    return again;
  };
  await repeat();
  const claim = await (await f.worker(CLAIM, {})).json();
  assert.equal(claim.job_id, first.job_id);
  await repeat();
  await status(await f.worker(COMPLETE, receiptFor(claim.job_id)), 200, "completed");
  const last = await repeat();
  assert.equal((await f.call("crosscheck", chatInput(last), { owner: OWNER })).structuredContent.status, "b_complete");
  assert.equal(f.countJobs(), 1);
  assert.equal((await f.worker(CLAIM, {})).status, 204);

  for (const overrides of [{ question: QUESTION + " " }, { reasoning_effort: "high" }, { web_search: true }]) {
    assert.deepEqual(await start(f, startInput({ ...GPT, ...overrides })), { status: "request_id_conflict" });
  }
  assert.equal(f.countJobs(), 1);
  const next = await start(f, startInput({ ...GPT, request_id: crypto.randomUUID() }));
  assert.equal(next.status, "registered");
  assert.notEqual(next.job_id, first.job_id);

  f.clock.now = Date.parse(first.expires_at);
  assert.deepEqual(await start(f, startInput(GPT)), { status: "test_question_expired" });
  assert.equal(f.countJobs(), 2);
});

test("concurrent and queue-full repeats never add a second Job", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  const results = await Promise.all(Array.from({ length: 3 }, () => start(f)));
  assert.deepEqual(results.map(({ status }) => status), ["registered", "registered", "registered"]);
  assert.equal(new Set(results.map(({ job_id }) => job_id)).size, 1);
  assert.equal(f.countJobs(), 1);

  for (let i = 0; i < 3; i += 1) await f.register();
  assert.equal((await start(f)).job_id, results[0].job_id);
  assert.deepEqual(await start(f, startInput({ request_id: crypto.randomUUID() })), { status: "queue_full" });
  assert.equal(f.countJobs(), 4);
});

test("start_crosscheck requires the Chat owner, a request ID and valid storage", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  assert.deepEqual((await f.call("start_crosscheck", startInput(), {
    headers: { ...f.registerHeaders, "oai-authenticated-user-id": OWNER },
  })).structuredContent, { status: "chat_user_required" });
  for (const args of [
    { question: QUESTION },
    startInput({ request_id: "short" }),
    startInput({ request_id: "x".repeat(65) }),
    startInput({ question: " " }),
    startInput({ initial_answer: DRAFT }),
    startInput({ owner_id: OTHER }),
    startInput({ provider: "claude", model: GPT.model }),
  ]) assert.deepEqual(await start(f, args), { status: "invalid_arguments" });
  const misconfigured = { ...f.env, CROSSCHECK_RESULT_ENCRYPTION_KEY: undefined };
  assert.deepEqual(await start(f, startInput(), { bindings: misconfigured }), { status: "queue_unavailable" });
  assert.equal(f.countJobs(), 0);
});

test("start_crosscheck keeps the expiry cleanup that registration performs", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  const id = await f.register();
  const saved = () => f.sql.prepare("SELECT * FROM question_registrations WHERE id = ?").get(id);
  f.clock.now = saved().expires_at;
  const pending = [];
  const started = await start(f, startInput(), { ctx: { waitUntil: (task) => pending.push(task) } });
  assert.equal(started.status, "registered");
  assert.equal(pending.length, 1);
  await pending[0];
  assert.equal(saved().question_ciphertext, null);
});
