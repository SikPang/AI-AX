import assert from "node:assert/strict";
import { test } from "node:test";

import gatewayWithoutIdentity, { createGateway } from "../index.mjs";
import { CLAUDE, GPT, receiptFor, successResult } from "./completion-fixture.mjs";
import { createTestDatabase, randomKey } from "./database-fixture.mjs";

const OWNER = "owner-1";
const OTHER = "owner-2";
const QUESTION = "정식 Gateway 통합 테스트 질문 🧪";
const DRAFT = "A가 제공한 최초 답변";
const REGISTRATION = "/owner/test-questions";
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
  const registerToken = token();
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
    headers, owner, signal, handler = gateway, bindings = env, method = "POST",
  } = {}) {
    const request = new Request(`https://queue.invalid${path}`, {
      method, signal, headers: { "content-type": "application/json", ...headers },
      body: body === undefined || body instanceof Uint8Array ? body : JSON.stringify(body),
    });
    if (owner !== undefined) identities.set(request, owner);
    return handler.fetch(request, bindings);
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

  async function register(options = GPT) {
    const response = await send(REGISTRATION, { question: QUESTION, ...options }, {
      headers: { "x-crosscheck-registration-token": registerToken },
    });
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const registered = await response.json();
    assert.equal(registered.status, "registered");
    assert.ok(Number.isFinite(Date.parse(registered.expires_at)));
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
  return { ...database, send, rpc, call, register, worker, countJobs, env, registerToken, workers };
}

function input(id, options = GPT) {
  return { test_question_id: id, question: QUESTION, context: "", initial_answer: DRAFT, ...options };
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
    const reading = nextJobRead(f);
    const response = f.call("crosscheck", input(id, options), {
      owner: OWNER,
      headers: { ...MODERN_HEADERS, "mcp-method": "tools/call", "mcp-name": "crosscheck" },
    });
    await reading;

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
      seconds_remaining: 117,
    });
    assert.equal(job.owner_id, OWNER);
    assert.equal(job.claim_worker_id, f.workers[0].id);
    assert.equal(f.sql.prepare("SELECT question_ciphertext FROM question_registrations WHERE id = ?")
      .get(id).question_ciphertext, null);
    assert.ok(f.calls.every(({ args }) => !args.includes(DRAFT) && !args.includes(QUESTION)));
    assert.equal((await f.worker(CLAIM, {}, { provider: options.provider })).status, 204);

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
    const recoverArgs = { test_question_id: id };
    const recovered = await f.call("get_crosscheck_result", recoverArgs, { owner: OWNER });
    assert.deepEqual(recovered.structuredContent, expected);
    assert.equal(recovered.isError, mcp.isError);
    assert.deepEqual(f.sql.prepare("SELECT * FROM job_results").get(), saved);
    assert.deepEqual((await f.call("get_crosscheck_result", recoverArgs, { owner: OTHER })).structuredContent,
      { status: "job_not_found" });
    assert.deepEqual((await f.call("crosscheck", input(id, options), { owner: OWNER })).structuredContent,
      { status: "test_question_already_used", job_id: claim.job_id });
    assert.equal(f.countJobs(), 1);
  });
}

test("registration, Worker and Chat identities are isolated and fail closed", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  const workingToken = f.workers[0].token;
  const registrationHeaders = { "x-crosscheck-registration-token": f.registerToken };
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
  await status(await f.worker(CLAIM, { worker_id: f.workers[1].id, owner_ids: [OTHER] }), 400, "invalid_arguments");
  assert.equal(f.calls.length, 0);

  const id = await f.register();
  const args = input(id);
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
  assert.equal(f.countJobs(), 0);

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

test("MCP negotiation, routing and request validation keep the queue private", TIME_LIMIT, async (t) => {
  const f = fixture(t, { allowedMcpOrigins: ["https://client.invalid"] });

  const initialized = await f.rpc("initialize", { protocolVersion: "2025-11-25" });
  assert.equal(initialized.status, 200);
  assert.equal((await initialized.json()).result.protocolVersion, "2025-11-25");
  const discover = await f.rpc("server/discover");
  const discovery = (await discover.json()).result;
  assert.deepEqual(discovery.supportedVersions, ["2026-07-28"]);
  assert.equal(discovery.resultType, "complete");
  assert.equal(discovery._meta["io.modelcontextprotocol/serverInfo"].name, "crosscheck-gateway");
  const listed = await f.rpc("tools/list", {}, { headers: { ...MODERN_HEADERS, origin: "https://client.invalid" } });
  const listing = (await listed.json()).result;
  assert.equal(listing.resultType, "complete");
  assert.deepEqual(listing.tools.map(({ name }) => name), ["crosscheck", "get_crosscheck_result"]);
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
    name: "crosscheck", arguments: input(id),
  }, { notification: true, owner: OWNER })).status, 202);
  assert.equal(f.countJobs(), 0);
});

test("cancelling a blocked MCP response preserves a committed result for recovery", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  const id = await f.register();
  const controller = new AbortController();
  const blocked = Promise.withResolvers();
  t.after(blocked.resolve);
  const reading = nextJobRead(f, blocked.promise);
  const cancelled = f.call("crosscheck", input(id), { owner: OWNER, signal: controller.signal });
  await reading;

  const claim = await (await f.worker(CLAIM, {})).json();
  const receipt = receiptFor(claim.job_id);
  await status(await f.worker(COMPLETE, receipt), 200, "completed");
  controller.abort();
  assert.deepEqual((await cancelled).structuredContent, { status: "request_closed", job_id: claim.job_id });
  blocked.resolve();
  const recovered = (await f.call("get_crosscheck_result", { test_question_id: id }, { owner: OWNER })).structuredContent;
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
  const pending = f.call("crosscheck", input(id), { owner: OWNER });
  await reading;
  const result = (await pending).structuredContent;
  assert.equal(result.status, "worker_unavailable");
  assert.equal(result.job_id, f.sql.prepare("SELECT id FROM jobs").get().id);
  blocked.resolve();

  const id2 = await f.register();
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual((await f.call("crosscheck", input(id2), { owner: OWNER, signal: controller.signal })).structuredContent,
    { status: "request_closed" });
  assert.equal(f.countJobs(), 1);
});

test("cancellation during registration verification prevents a fresh Job insert", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  const id = await f.register();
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

  const cancelled = f.call("crosscheck", input(id), { owner: OWNER, signal: controller.signal });
  await reading.promise;
  controller.abort();
  assert.deepEqual((await cancelled).structuredContent, { status: "request_closed" });
  blocked.resolve();
  await completed.promise;
  await new Promise(setImmediate);
  assert.equal(f.countJobs(), 0);
  assert.ok(f.calls.every(({ statement }) => !statement.includes("INSERT INTO jobs")));
});

test("expired pickup and execution budgets surface the result service's terminal statuses", TIME_LIMIT, async (t) => {
  const f = fixture(t);
  for (const [shouldClaim, expected] of [[false, "worker_unavailable"], [true, "worker_timeout"]]) {
    const id = await f.register();
    const permitRead = Promise.withResolvers();
    t.after(permitRead.resolve);
    const reading = nextJobRead(f, permitRead.promise);
    const response = f.call("crosscheck", input(id), { owner: OWNER });
    await reading;
    const job = f.sql.prepare("SELECT * FROM jobs WHERE registration_id = ?").get(id);
    if (shouldClaim) assert.equal((await f.worker(CLAIM, {})).status, 200);
    f.clock.now = shouldClaim ? job.deadline_at : job.claim_by;
    permitRead.resolve();
    assert.equal((await response).structuredContent.status, expected);
  }
});
