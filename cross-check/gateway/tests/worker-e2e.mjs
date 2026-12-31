// Test-only bridge from Python's MockTransport to the real Fetch handler.
// Standard I/O keeps the test off the network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";

import { createGateway } from "../index.mjs";
import { createTestDatabase, randomKey } from "./database-fixture.mjs";

let close;
const { db, sql, hooks } = createTestDatabase({ after: (callback) => { close = callback; } });
const owner = "e2e-owner";
const registrationToken = randomBytes(32).toString("hex");
const workerToken = randomBytes(32).toString("hex");
const identities = new WeakMap();
const gateway = createGateway({
  verifyChatIdentity: (request) => identities.get(request),
  waitTimeoutMs: 5_000,
  pollIntervalMs: 10,
});
const env = {
  DB: db,
  CROSSCHECK_REGISTRATION_TOKEN: registrationToken,
  CROSSCHECK_REGISTRATION_OWNER_ID: owner,
  CROSSCHECK_WORKER_CREDENTIALS: JSON.stringify([{ token: workerToken, id: "e2e-worker", ownerIds: [owner] }]),
  CROSSCHECK_QUESTION_ENCRYPTION_KEY: randomKey(),
  CROSSCHECK_RESULT_ENCRYPTION_KEY: randomKey(),
};

let waiting;
function send({ path, body, headers, identity }) {
  const request = new Request("https://queue.invalid" + path, { method: "POST", body, headers });
  if (identity) identities.set(request, identity);
  return gateway.fetch(request, env);
}

async function dispatch(message) {
  if (message.action === "start_result_wait") {
    assert.equal(waiting, undefined);
    const started = Promise.withResolvers();
    hooks.before = (statement) => {
      if (!statement.includes("AS result_available")) return;
      hooks.before = () => {};
      started.resolve({ waiting: true });
    };
    waiting = send(message);
    return Promise.race([
      started.promise,
      waiting.then(() => { throw new Error("MCP request finished before reading its existing Job"); }),
    ]);
  }
  if (message.action === "inspect") {
    return {
      jobs: sql.prepare("SELECT count(*) AS count FROM jobs").get().count,
      receipts: sql.prepare("SELECT count(*) AS count FROM job_results").get().count,
      questionCleared: sql.prepare("SELECT question_ciphertext IS NULL AS cleared FROM question_registrations").get().cleared,
      resultEnvelope: sql.prepare("SELECT result_ciphertext FROM job_results").get().result_ciphertext,
    };
  }
  const response = await (message.action === "finish_result_wait" ? waiting : send(message));
  return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
}

function write(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

try {
  write({ owner, registrationToken, workerToken });
  for await (const line of createInterface({ input: process.stdin })) {
    write(await dispatch(JSON.parse(line)));
  }
} finally {
  close();
}
