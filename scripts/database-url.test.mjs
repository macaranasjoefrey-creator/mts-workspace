import assert from "node:assert/strict";
import { test } from "node:test";
import { databaseUrl, databaseUrlProblem, migrationDatabaseUrl } from "./database-url.mjs";

test("the app reads only DATABASE_URL", () => {
  assert.equal(databaseUrl({ DATABASE_URL: " postgres://h/db " }), "postgres://h/db");
  assert.equal(databaseUrl({ DATABASE_URL: "  " }), "");
  assert.equal(
    databaseUrl({ POSTGRES_URL: "postgres://old/db", POSTGRES_PRISMA_URL: "postgres://old/db" }),
    "",
    "a leftover provider variable must not select a database",
  );
});

test("migrations prefer their own login and ignore old provider names", () => {
  assert.equal(
    migrationDatabaseUrl({ DATABASE_URL: "postgres://app/db", MIGRATION_DATABASE_URL: "postgres://mig/db" }),
    "postgres://mig/db",
  );
  assert.equal(migrationDatabaseUrl({ DATABASE_URL: "postgres://app/db" }), "postgres://app/db");
  assert.equal(
    migrationDatabaseUrl({
      DATABASE_URL: "postgres://app/db",
      DATABASE_URL_UNPOOLED: "postgres://old/db",
      POSTGRES_URL_NON_POOLING: "postgres://old/db",
    }),
    "postgres://app/db",
  );
});

test("a bad connection string is explained without repeating it", () => {
  assert.equal(databaseUrlProblem("postgres://u:p@h/db"), "");
  assert.equal(databaseUrlProblem("postgresql:///db?host=/var/run/postgresql"), "");
  for (const bad of ["", "nonsense-secret", "mysql://u:secret@h/db", "postgres://u:secret@h"]) {
    const problem = databaseUrlProblem(bad);
    assert.notEqual(problem, "");
    assert.doesNotMatch(problem, /secret/);
  }
});
