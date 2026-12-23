import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * A voice call's key to the agent API: one customer, one call. The portal signs
 * it when the call starts and hands it to the voice agent through the dispatch,
 * so the agent never holds a key that reaches other customers.
 */
export type CallGrant = { customerId: number; email: string; expiresAt: number };

const PREFIX = "mtscall_";
/** Long enough for a support call; the room token itself only admits for 15 minutes. */
export const CALL_GRANT_SECONDS = 60 * 60;

function secret(env: Record<string, string | undefined>) {
  const value = (env.BETTER_AUTH_SECRET || env.AUTH0_SECRET || "").trim();
  if (value.length < 16) throw new Error("BETTER_AUTH_SECRET is not set, so a call key cannot be signed.");
  return value;
}

function sign(body: string, env: Record<string, string | undefined>) {
  return createHmac("sha256", `voice-call:${secret(env)}`).update(body).digest("base64url");
}

export function signCallGrant(
  grant: { customerId: number; email: string },
  now = Date.now(),
  env: Record<string, string | undefined> = process.env,
) {
  const body = Buffer.from(
    JSON.stringify({ c: grant.customerId, e: grant.email.toLowerCase(), x: Math.floor(now / 1000) + CALL_GRANT_SECONDS }),
  ).toString("base64url");
  return `${PREFIX}${body}.${sign(body, env)}`;
}

/** The grant in an Authorization header, or null when it is missing, forged or expired. */
export function verifyCallGrant(
  header: string,
  now = Date.now(),
  env: Record<string, string | undefined> = process.env,
): CallGrant | null {
  const token = header.replace(/^Bearer\s+/i, "").trim();
  if (!token.startsWith(PREFIX)) return null;
  const [body, mac] = token.slice(PREFIX.length).split(".");
  if (!body || !mac) return null;
  let expected: Buffer;
  try {
    expected = Buffer.from(sign(body, env));
  } catch {
    return null;
  }
  const given = Buffer.from(mac);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { c?: unknown; e?: unknown; x?: unknown };
    const customerId = Number(data.c);
    const expiresAt = Number(data.x);
    if (!Number.isInteger(customerId) || customerId <= 0 || typeof data.e !== "string" || !Number.isFinite(expiresAt)) return null;
    if (expiresAt * 1000 <= now) return null;
    return { customerId, email: data.e, expiresAt };
  } catch {
    return null;
  }
}

/**
 * What a call key may not do: anything that charges, cancels or changes the
 * account. The customer does those in the portal and presses the button
 * themselves; the agent can open the page and fill it in.
 */
export function callGrantRefuses(parts: string[], method: string): string | null {
  const area = parts[2] || "";
  const action = parts[4] || "";
  const refuse = "The customer completes this in the portal and presses the button themselves. Open the page, fill it in with them, and ask them to press it.";
  if (parts.length === 2 && method !== "GET") return refuse;
  if (area === "orders" && parts.length === 3 && method === "POST") return refuse;
  if (area === "orders" && (action === "cancel" || action === "delete")) return refuse;
  if (area === "services" && parts.length === 3 && method === "POST") return refuse;
  if (area === "quotes" && method === "POST") return refuse;
  if (area === "organization" && method !== "GET") return refuse;
  return null;
}
