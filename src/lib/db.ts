import { databaseUrl as resolveDatabaseUrl } from "../../scripts/database-url.mjs";

/** Which database backend is active. */
export type DbSource = "postgres" | "pglite";

const databaseUrl = typeof process !== "undefined" ? resolveDatabaseUrl(process.env) : "";

/**
 * Active backend: Postgres when `DATABASE_URL` is set, otherwise an embedded
 * in-memory PGLite. PGLite exists only in development — a built server without
 * `DATABASE_URL` refuses to start (see `server/plugins/deploy-config.ts`) and
 * the embedded database is not part of its bundle.
 */
export const dbSource: DbSource = databaseUrl ? "postgres" : "pglite";

/**
 * Minimal shared SQL surface, satisfied by both backends. Both the
 * tagged-template and `.query()` forms resolve to an array of row objects:
 *
 *   const sql = await getSql();
 *   const rows = await sql`select * from todos where id = ${id}`; // parameterized
 *   const rows2 = await sql.query("select * from todos where id = $1", [id]);
 */
export interface Sql {
  <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]>;
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<T[]>;
}

/**
 * The pool lives on globalThis as a promise: dev HMR creates new instances of
 * this module, and two instances racing module-level state would open a second
 * pool. A failed init clears its slot so the next call retries.
 */
const globalRef = globalThis as typeof globalThis & {
  __pgSqlPromise__?: Promise<Sql>;
};

/**
 * Result-type parity: Postgres sends every value as text plus a type OID — the
 * JS value is the DRIVER's parsing choice, and pg and PGLite disagree (pg:
 * int8 -> string, date -> local-midnight Date; PGLite: int8 -> BigInt, which
 * JSON.stringify rejects, date -> UTC Date). Normalize both so development and
 * production return identical, JSON-safe shapes:
 *   int8/bigint (incl. count(*)) -> number (past 2^53 loses precision — cast
 *                                   `::text` if you ever need huge integers)
 *   date                         -> 'YYYY-MM-DD' string
 *   interval                     -> Postgres interval text
 * numeric already comes back as a string on both (arbitrary precision).
 */
export const OID_INT8 = 20;
export const OID_DATE = 1082;
export const OID_INTERVAL = 1186;
export const identity = (v: string) => v;

type Run = <T>(text: string, params: unknown[]) => Promise<T[]>;

/** Wrap a query runner in the tagged-template + `.query()` `Sql` surface. */
export function toSql(run: Run): Sql {
  const sql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    // Rebuild with $1, $2, … placeholders so values stay parameterized.
    let text = strings[0];
    for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
    return run<T>(text, values);
  }) as unknown as Sql;
  sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    run<T>(text, params);
  return sql;
}

function createPostgresSql(): Promise<Sql> {
  globalRef.__pgSqlPromise__ ??= (async () => {
    const { Pool, types } = await import("pg");
    types.setTypeParser(OID_INT8, Number);
    types.setTypeParser(OID_DATE, identity);
    types.setTypeParser(OID_INTERVAL, identity);
    const pool = new Pool({ connectionString: databaseUrl });
    // An idle connection dropped by a Postgres restart is emitted here. Without
    // a listener Node treats it as fatal; the pool replaces the connection.
    pool.on("error", (err) => console.error("[db] idle connection lost:", err.message));
    return toSql(async <T>(text: string, params: unknown[]) => {
      const res = await pool.query(text, params);
      return res.rows as T[];
    });
  })().catch((err) => {
    globalRef.__pgSqlPromise__ = undefined;
    throw err;
  });
  return globalRef.__pgSqlPromise__;
}

let sqlPromise: Promise<Sql> | null = null;

async function createSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/db is server-only — call getSql() from a createServerFn handler " +
        "or a server route loader, never from client code.",
    );
  }
  if (dbSource === "postgres") return createPostgresSql();
  // `import.meta.env.DEV` is replaced at build time, so a release drops this
  // branch together with PGLite and the inlined migration SQL.
  if (import.meta.env.DEV) return (await import("./db-embedded")).createEmbeddedSql();
  throw new Error("DATABASE_URL is not set. The embedded database is only for local development.");
}

/**
 * Get the shared, **server-only** SQL client. Postgres when `DATABASE_URL` is
 * set, otherwise the embedded development database. Memoized — safe to call per
 * request.
 *
 * Schema comes from `migrations/*.sql`: applied by `scripts/migrate.mjs` before
 * a release starts, and on first use by the embedded database. Define tables
 * there, never inline in server functions.
 */
export function getSql(): Promise<Sql> {
  sqlPromise ??= createSql().catch((err) => {
    sqlPromise = null; // don't memoize failures — let the next call retry
    throw err;
  });
  return sqlPromise;
}

/**
 * The shared PGLite instance (development only), with `migrations/*.sql`
 * applied. Lets Better Auth persist to the SAME embedded DB as app data.
 */
export async function getPglite(): Promise<import("@electric-sql/pglite").PGlite> {
  if (dbSource === "pglite" && import.meta.env.DEV) {
    await getSql();
    return (await import("./db-embedded")).embeddedInstance();
  }
  throw new Error("getPglite() is only available in development without DATABASE_URL");
}

/**
 * Finish DB bootstrap before the dev server handles traffic. Opens the embedded
 * database and applies migrations; a no-op with `DATABASE_URL`, where the pool
 * connects on first query.
 */
export function ensureDbReady(): Promise<void> {
  if (dbSource !== "pglite") return Promise.resolve();
  return getSql().then(() => undefined);
}

// Development only: start the embedded database as soon as this module loads.
const globalBoot = globalThis as typeof globalThis & {
  __pgBootstrapPromise__?: Promise<void>;
};
if (import.meta.env.DEV && typeof window === "undefined" && dbSource === "pglite") {
  globalBoot.__pgBootstrapPromise__ ??= ensureDbReady().catch((err) => {
    globalBoot.__pgBootstrapPromise__ = undefined;
    console.error("[db] PGLite bootstrap failed:", err);
    throw err;
  });
}
