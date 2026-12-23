// @ts-check
/**
 * Postgres connection settings.
 *
 * The app reads `DATABASE_URL`. Migrations read `MIGRATION_DATABASE_URL` when it
 * is set, so a deploy can use a separate login for schema changes, and otherwise
 * fall back to `DATABASE_URL`.
 */

/**
 * @param {string | undefined} value
 * @returns {string}
 */
function clean(value) {
  return String(value ?? "").trim();
}

/** Connection string for app queries and Better Auth, or "" when unset. */
export function databaseUrl(env = process.env) {
  return clean(env.DATABASE_URL);
}

/** Connection string for migrations, or "" when unset. */
export function migrationDatabaseUrl(env = process.env) {
  return clean(env.MIGRATION_DATABASE_URL) || databaseUrl(env);
}

/**
 * Why a connection string cannot be used, or "" when it is well formed. The
 * message never contains the value: it can carry a password.
 * @param {string} value
 * @returns {string}
 */
export function databaseUrlProblem(value) {
  if (!value) return "is not set";
  let url;
  try {
    url = new URL(value);
  } catch {
    return "is not a valid URL";
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    return "must start with postgres:// or postgresql://";
  }
  if (!url.pathname.replace(/^\/+/, "")) return "does not name a database";
  return "";
}
