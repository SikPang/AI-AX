import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const MIGRATION = readFileSync(new URL("../migrations/0001_initial.sql", import.meta.url), "utf-8");
export const START_TIME = 1_800_000_000_000;

export function randomKey() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
}

export function createTestDatabase(t, { fixedClock = true } = {}) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec(MIGRATION);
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
        first: async () => {
          calls.push({ statement, args });
          await hooks.before(statement);
          const row = sql.prepare(statement).get(...args) ?? null;
          return hooks.after(statement, row);
        },
      });
      return { ...bind(), bind };
    },
  };
  return { db, sql, clock, calls, hooks };
}
