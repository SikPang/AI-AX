import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { buildSites } from "../scripts/build-sites.mjs";
import { createTestDatabase, randomKey } from "./database-fixture.mjs";

test("Sites artifact loads the Gateway and applies journaled SQL one statement at a time", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "crosscheck-sites-build-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const base = pathToFileURL(temporary + "/");
  const dist = new URL("dist/", base);
  const manifestPath = new URL("fixture-hosting.json", base);
  const template = { capabilities: ["mcp"], d1: "DB", r2: null };
  await writeFile(manifestPath, JSON.stringify(template));
  assert.equal(await buildSites(dist, manifestPath), false);
  const metadata = new URL(".openai/", dist);
  const hosting = JSON.parse(await readFile(new URL("hosting.json", metadata), "utf8"));
  assert.deepEqual(hosting, template);
  assert.deepEqual((await readdir(dist)).sort(), [".openai", "server"]);

  const { db, sql, clock } = createTestDatabase(t, { schema: "" });
  const drizzle = new URL("drizzle/", metadata);
  const journal = JSON.parse(await readFile(new URL("meta/_journal.json", drizzle), "utf8"));
  for (const migration of journal.entries) {
    const source = await readFile(new URL(migration.tag + ".sql", drizzle), "utf8");
    for (const statement of source.split("--> statement-breakpoint")) {
      sql.prepare(statement).run();
    }
  }
  assert.equal(sql.prepare("SELECT count(*) AS total FROM sqlite_master WHERE type = 'trigger'").get().total, 10);
  assert.deepEqual(sql.prepare("PRAGMA foreign_key_check").all(), []);

  const { default: gateway } = await import(new URL("server/index.js", dist));
  const token = "b".repeat(64);
  const owner = "fixture-owner";
  const expired = crypto.randomUUID();
  sql.prepare(`INSERT INTO question_registrations
    (id, owner_id, question_ciphertext, provider, model, reasoning_effort, web_search, registered_at)
    VALUES (?, ?, 'fixture-envelope', 'gpt', 'gpt-6.1-sol', 'medium', 0, ?)`).run(expired, owner, clock.now);
  const registration = (id) => sql.prepare("SELECT * FROM question_registrations WHERE id = ?").get(id);
  clock.now = registration(expired).expires_at;
  const env = {
    DB: db,
    CROSSCHECK_REGISTRATION_TOKEN: token,
    CROSSCHECK_REGISTRATION_OWNER_ID: owner,
    CROSSCHECK_QUESTION_ENCRYPTION_KEY: randomKey(),
    CROSSCHECK_RESULT_ENCRYPTION_KEY: randomKey(),
  };
  const call = (path, data, headers = {}) => gateway.fetch(new Request("https://example.invalid" + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(data),
  }), env);
  const answer = await call("/owner/test-questions", { question: "로컬 패키지 확인" }, {
    "x-crosscheck-registration-token": token,
    "x-crosscheck-registration-version": "2",
  });
  assert.equal(answer.status, 201);
  const registered = await answer.json();
  assert.equal(registered.status, "registered");
  assert.equal(registration(expired).question_ciphertext, null);
  assert.ok(registration(registered.test_question_id).question_ciphertext);

  const mcp = await call("/mcp", {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "get_crosscheck_result", arguments: {} },
  }, { "oai-authenticated-user-id": "fixture-owner" });
  assert.equal((await mcp.json()).result.structuredContent.status, "chat_user_required");

  await writeFile(manifestPath, JSON.stringify({ ...hosting, project_id: "synthetic-project-id" }));
  assert.equal(await buildSites(dist, manifestPath), true);
  const configured = JSON.parse(await readFile(new URL("hosting.json", metadata), "utf8"));
  assert.equal(configured.project_id, "synthetic-project-id");
});
