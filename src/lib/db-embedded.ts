/**
 * Embedded development database (PGLite). Loaded only by `db.ts`, and only in
 * development: it inlines every migration file, which must never ship in a
 * release bundle.
 */
import { PGlite } from "@electric-sql/pglite";
import { pendingMigrations } from "../../scripts/migration-plan.mjs";
import { OID_DATE, OID_INT8, OID_INTERVAL, identity, toSql, type Sql } from "./db";

/**
 * On globalThis so HMR module instances share one database, and so concurrent
 * migration passes run one after another instead of double-applying a file.
 */
const globalRef = globalThis as typeof globalThis & {
  __pgliteInstance__?: Promise<PGlite>;
  __pgliteMigrateChain__?: Promise<void>;
};

async function open(): Promise<PGlite> {
  const pg = new PGlite({
    parsers: {
      [OID_INT8]: Number,
      [OID_DATE]: identity,
      [OID_INTERVAL]: identity,
    },
  });
  await pg.waitReady;
  await pg.exec(
    "create table if not exists _migrations (name text primary key, applied_at timestamptz not null default now())",
  );
  return pg;
}

async function applyMigrations(pg: PGlite): Promise<void> {
  const migrations = import.meta.glob("/migrations/*.sql", {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>;
  const applied = await pg.query<{ name: string }>("select name from _migrations");
  const names = applied.rows.map((row) => row.name);
  for (const { name, path } of pendingMigrations(Object.keys(migrations), names)) {
    // Apply + record atomically (parity with scripts/migrate.mjs).
    await pg.transaction(async (tx) => {
      await tx.exec(migrations[path]);
      await tx.query("insert into _migrations (name) values ($1)", [name]);
    });
  }
}

/** The shared instance. Call after `createEmbeddedSql()` has resolved. */
export async function embeddedInstance(): Promise<PGlite> {
  if (!globalRef.__pgliteInstance__) throw new Error("PGLite instance failed to initialize");
  return globalRef.__pgliteInstance__;
}

export async function createEmbeddedSql(): Promise<Sql> {
  globalRef.__pgliteInstance__ ??= open().catch((err) => {
    globalRef.__pgliteInstance__ = undefined;
    throw err;
  });
  const pg = await globalRef.__pgliteInstance__;

  // Runs once per module instance, so an HMR reload after adding a migration
  // file applies it live.
  const pass = (globalRef.__pgliteMigrateChain__ ?? Promise.resolve())
    .catch(() => undefined) // an earlier failed pass must not wedge the chain
    .then(() => applyMigrations(pg));
  globalRef.__pgliteMigrateChain__ = pass;
  await pass;

  return toSql(async <T>(text: string, params: unknown[]) => {
    const result = await pg.query<T>(text, params);
    return result.rows;
  });
}
