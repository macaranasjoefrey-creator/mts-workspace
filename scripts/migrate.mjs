#!/usr/bin/env node
/**
 * Database migrator (node-postgres). Run by the deploy script before a release
 * starts, or by hand with `npm run db:migrate`.
 *
 * Applies pending files in ../migrations in name order. Each file runs in one
 * transaction and is recorded in `_migrations`, so it applies once. An advisory
 * lock keeps two runs from overlapping. The read is not recursive, so
 * migrations/auth/ is not applied.
 *
 * A missing connection string or missing migration files is a failure: a deploy
 * must never continue against an unknown schema.
 */
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import pg from "pg";
import { pendingMigrations } from "./migration-plan.mjs";
import { databaseUrlProblem, migrationDatabaseUrl } from "./database-url.mjs";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

// Any fixed number works; it only has to be the same for every migrator run.
const LOCK_KEY = 7_730_021;

async function main() {
  const databaseUrl = migrationDatabaseUrl();
  const problem = databaseUrlProblem(databaseUrl);
  if (problem) throw new Error(`MIGRATION_DATABASE_URL or DATABASE_URL ${problem}.`);

  const entries = await readdir(migrationsDir).catch(() => []);
  if (pendingMigrations(entries, []).length === 0) {
    throw new Error("No migration files found next to this release.");
  }

  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const lock = await client.query("SELECT pg_try_advisory_lock($1) AS held", [LOCK_KEY]);
    if (!lock.rows[0].held) throw new Error("Another migration run holds the lock.");

    await client.query(
      "CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
    );
    const applied = (await client.query("SELECT name FROM _migrations")).rows.map((r) => r.name);

    let count = 0;
    for (const { name } of pendingMigrations(entries, applied)) {
      const text = await readFile(join(migrationsDir, name), "utf8");
      try {
        await client.query("BEGIN");
        // pg's simple-query protocol runs a whole multi-statement file at once.
        await client.query(text);
        await client.query("INSERT INTO _migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
      } catch (err) {
        console.error(`[migrate] error applying ${name}`);
        // ROLLBACK fails when the connection died — keep the original error.
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      }
      console.log(`[migrate] applied ${name}`);
      count += 1;
    }
    console.log(count ? `[migrate] done — ${count} migration(s) applied.` : "[migrate] up to date.");
  } finally {
    // Closing the session releases the advisory lock.
    await client.end().catch(() => undefined);
  }
}

main().catch((err) => {
  console.error("[migrate] failed:", err?.message || err);
  // `detail` and `where` can quote row data, so only positions are printed.
  for (const key of ["code", "hint", "position"]) {
    if (err?.[key] != null) console.error(`[migrate]   ${key}: ${err[key]}`);
  }
  process.exit(1);
});
