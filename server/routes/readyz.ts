import { getSql } from "../../src/lib/db";

const DB_TIMEOUT_MS = 3000;

async function ready(): Promise<boolean> {
  const sql = await getSql();
  const rows = await sql<{ name: string }>`select name from _migrations`;
  const applied = new Set(rows.map((row) => row.name));
  return __MTS_MIGRATIONS__.every((name) => applied.has(name));
}

/**
 * Readiness: the database answers and has every migration this release needs.
 * The body never says which check failed; the reason goes to the service log.
 */
export default async () => {
  let ok = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("database timed out")), DB_TIMEOUT_MS);
    });
    ok = await Promise.race([ready(), timeout]);
    if (!ok) console.error("[readyz] migrations are missing from the database");
  } catch (error) {
    console.error("[readyz] database check failed:", error instanceof Error ? error.message : error);
  } finally {
    clearTimeout(timer);
  }
  return new Response(ok ? "ready\n" : "not ready\n", {
    status: ok ? 200 : 503,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
};
