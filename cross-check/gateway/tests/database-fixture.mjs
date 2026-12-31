import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const MIGRATIONS = new URL("../migrations/", import.meta.url);
const SCHEMA = readdirSync(MIGRATIONS).filter((name) => name.endsWith(".sql")).sort()
  .map((name) => readFileSync(new URL(name, MIGRATIONS), "utf-8")).join("\n");
export const START_TIME = 1_800_000_000_000;

export function randomKey() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
}

export function createTestDatabase(t, { fixedClock = true, schema = SCHEMA } = {}) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec(schema);
  const clock = { now: START_TIME };
  if (fixedClock) {
    sql.function("unixepoch", (modifier) => {
      assert.equal(modifier, "subsec");
      return clock.now / 1000;
    });
  }
  const calls = [];
  const hooks = { before: () => {}, after: (_statement, row) => row };
  const db = {
    prepare: (statement) => {
      const bind = (...args) => ({
        statement, args,
        first: async () => {
          calls.push({ statement, args });
          await hooks.before(statement);
          const row = sql.prepare(statement).get(...args) ?? null;
          return hooks.after(statement, row);
        },
      });
      return { ...bind(), bind };
    },
    batch: async (queries) => {
      for (const { statement, args } of queries) {
        calls.push({ statement, args });
        await hooks.before(statement);
      }
      sql.exec("BEGIN");
      try {
        const results = queries.map(({ statement, args }) => ({ results: sql.prepare(statement).all(...args) }));
        sql.exec("COMMIT");
        return results;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return { db, sql, clock, calls, hooks };
}
