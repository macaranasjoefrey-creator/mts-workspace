// @ts-check
/**
 * What a deployed portal must have before it accepts traffic. The built server
 * runs this on startup and exits on any problem (see
 * `server/plugins/deploy-config.ts`). Messages name settings, never values.
 */
import { databaseUrl, databaseUrlProblem } from "./database-url.mjs";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** @param {string | undefined} value */
const text = (value) => String(value ?? "").trim();

/**
 * @param {Record<string, string | undefined>} env
 * @returns {{ problems: string[], warnings: string[] }}
 */
export function checkDeployConfig(env) {
  const problems = [];
  const warnings = [];

  const database = databaseUrlProblem(databaseUrl(env));
  if (database) problems.push(`DATABASE_URL ${database}`);

  if (!text(env.BETTER_AUTH_SECRET) && !text(env.AUTH0_SECRET)) {
    problems.push("BETTER_AUTH_SECRET is not set");
  }

  const origin = text(env.BETTER_AUTH_URL);
  if (!origin) {
    problems.push("BETTER_AUTH_URL is not set");
  } else {
    try {
      const url = new URL(origin);
      const local = url.protocol === "http:" && LOOPBACK.has(url.hostname);
      if (url.protocol !== "https:" && !local) problems.push("BETTER_AUTH_URL must use https");
    } catch {
      problems.push("BETTER_AUTH_URL is not a valid URL");
    }
  }

  if (text(env.VITE_AUTH_ENABLED) === "false") {
    problems.push("VITE_AUTH_ENABLED=false turns sign-in off and is only for local development");
  }

  if (!text(env.CRON_SECRET)) warnings.push("CRON_SECRET is not set, so scheduled jobs will be refused");
  if (!text(env.ALTERNATIVE_WEBHOOK_SECRET)) {
    warnings.push("ALTERNATIVE_WEBHOOK_SECRET is not set, so Alternative Payments webhooks will be refused");
  }

  if (text(env.AUTH_LOG_CODES) === "true") {
    warnings.push("AUTH_LOG_CODES=true writes sign-up codes to the log instead of mailing them; only a private rehearsal may use it");
  }

  return { problems, warnings };
}
