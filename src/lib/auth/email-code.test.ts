import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db";
import { issueEmailCode, redeemEmailCode } from "./email-code.ts";

const MINUTE = 60_000;
const EMAIL = "dana@example.com";

async function database() {
  const db = new PGlite();
  await db.exec(`create table verification (id text primary key, identifier text not null, value text not null,
    "expiresAt" timestamptz not null, "createdAt" timestamptz, "updatedAt" timestamptz)`);
  const sql = (async (parts: TemplateStringsArray, ...values: unknown[]) =>
    (await db.query(parts.reduce((text, part, i) => `${text}$${i}${part}`), values)).rows) as unknown as Sql;
  return { db, sql };
}
const wrong = (code: string) => (code === "111111" ? "222222" : "111111");

test("a code works once, for its own address", async () => {
  const { sql } = await database();
  const code = await issueEmailCode(sql, "Dana@Example.com");
  assert.match(code, /^\d{6}$/);
  await assert.rejects(redeemEmailCode(sql, "other@example.com", code), /expired/);
  await redeemEmailCode(sql, EMAIL, code);
  await assert.rejects(redeemEmailCode(sql, EMAIL, code), /expired/);
});

test("the stored row does not contain the code", async () => {
  const { db, sql } = await database();
  const code = await issueEmailCode(sql, EMAIL);
  assert.ok(!JSON.stringify((await db.query("select * from verification")).rows).includes(`"${code}"`));
});

test("a code expires", async () => {
  const { sql } = await database();
  const start = Date.now();
  const code = await issueEmailCode(sql, EMAIL, start);
  await assert.rejects(redeemEmailCode(sql, EMAIL, code, start + 16 * MINUTE), /expired/);
});

test("five wrong guesses end a code, even sent all at once", async () => {
  const { sql } = await database();
  const code = await issueEmailCode(sql, EMAIL);
  const guesses = await Promise.allSettled(Array.from({ length: 20 }, () => redeemEmailCode(sql, EMAIL, wrong(code))));
  const incorrect = guesses.filter((g) => g.status === "rejected" && /not correct/.test(String(g.reason)));
  assert.equal(incorrect.length, 5);
  await assert.rejects(redeemEmailCode(sql, EMAIL, code), /Too many attempts/);
});

test("the right code sent twice at once works once", async () => {
  const { sql } = await database();
  const code = await issueEmailCode(sql, EMAIL);
  const both = await Promise.allSettled([redeemEmailCode(sql, EMAIL, code), redeemEmailCode(sql, EMAIL, code)]);
  assert.equal(both.filter((r) => r.status === "fulfilled").length, 1);
});

test("new codes are limited, including after one was used", async () => {
  const { sql } = await database();
  const start = Date.now();
  const first = await issueEmailCode(sql, EMAIL, start);
  await assert.rejects(issueEmailCode(sql, EMAIL, start + 1000), /just sent/);
  await redeemEmailCode(sql, EMAIL, first, start + 2000);
  for (let i = 1; i < 8; i += 1) await issueEmailCode(sql, EMAIL, start + i * MINUTE);
  await assert.rejects(issueEmailCode(sql, EMAIL, start + 9 * MINUTE), /today/);
  await issueEmailCode(sql, EMAIL, start + 25 * 60 * MINUTE);
});
