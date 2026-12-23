import { createHash, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { Sql } from "../db";

/**
 * Six-digit codes that prove someone reads mail at an address. Nothing in this
 * app may treat an email address as someone's identity until one was redeemed,
 * or an identity provider vouched for it.
 */
export const CODE_MINUTES = 15;
const GUESSES_PER_CODE = 5;
const CODES_PER_DAY = 8;
const SECONDS_BETWEEN_CODES = 45;

/** A message meant for the person at the form. */
export class CodeError extends Error {}
/** The code sent moments ago still works, so there is nothing to send. */
export class CodeJustSent extends CodeError {}

type Saved = { hash: string; attempts: number; sent: number[] };

const identifierFor = (email: string) => `email-code:${email.trim().toLowerCase()}`;
const hashOf = (identifier: string, code: string) => createHash("sha256").update(`${identifier}:${code}`).digest("hex");

/**
 * Make a code for an address, replacing any earlier one. The limits are per
 * address, so nobody can flood a mailbox or keep buying new guesses.
 */
export async function issueEmailCode(sql: Sql, email: string, now = Date.now()): Promise<string> {
  const identifier = identifierFor(email);
  const rows = await sql<{ value: string }>`select value from verification where identifier = ${identifier} limit 1`;
  const day = now - 24 * 60 * 60_000;
  const sent = (rows[0] ? (JSON.parse(rows[0].value) as Saved).sent : []).filter((at) => at > day);
  if (sent.some((at) => at > now - SECONDS_BETWEEN_CODES * 1000)) {
    throw new CodeJustSent("A code was just sent. Check your email, or wait a minute and try again.");
  }
  if (sent.length >= CODES_PER_DAY) throw new CodeError("Too many codes were sent to this email today. Try again tomorrow.");

  const code = String(randomInt(100_000, 1_000_000));
  const saved: Saved = { hash: hashOf(identifier, code), attempts: 0, sent: [...sent, now] };
  await sql`delete from verification where identifier = ${identifier}`;
  await sql`
    insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
    values (${randomUUID()}, ${identifier}, ${JSON.stringify(saved)}, ${new Date(now + CODE_MINUTES * 60_000).toISOString()}, now(), now())
  `;
  return code;
}

/** Accept a code once, or throw. */
export async function redeemEmailCode(sql: Sql, email: string, code: string, now = Date.now()): Promise<void> {
  const identifier = identifierFor(email);
  // Count the guess before looking at it: guesses sent at the same moment must
  // not all see the same count.
  const rows = await sql<{ value: string; expires: string | Date }>`
    update verification
    set value = jsonb_set(value::jsonb, '{attempts}', to_jsonb((value::jsonb ->> 'attempts')::int + 1))::text,
        "updatedAt" = now()
    where identifier = ${identifier}
    returning value, "expiresAt" as expires
  `;
  const row = rows[0];
  const saved = row ? (JSON.parse(row.value) as Saved) : null;
  if (!row || !saved?.hash || new Date(row.expires).getTime() <= now) {
    throw new CodeError("That code has expired. Request a new one.");
  }
  if (saved.attempts > GUESSES_PER_CODE) throw new CodeError("Too many attempts. Request a new code.");
  const given = Buffer.from(hashOf(identifier, code));
  if (!timingSafeEqual(given, Buffer.from(saved.hash))) throw new CodeError("That code is not correct.");

  // Use it up, but remember what was sent so the daily limit holds. Of two
  // requests with the right code, one wins.
  const used = await sql<{ id: string }>`
    update verification set value = ${JSON.stringify({ hash: "", attempts: 0, sent: saved.sent })}
    where identifier = ${identifier} and value::jsonb ->> 'hash' = ${saved.hash}
    returning id
  `;
  if (!used[0]) throw new CodeError("That code has expired. Request a new one.");
}
