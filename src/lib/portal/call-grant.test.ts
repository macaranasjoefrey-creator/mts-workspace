import assert from "node:assert/strict";
import { test } from "node:test";
import { CALL_GRANT_SECONDS, callGrantRefuses, signCallGrant, verifyCallGrant } from "./call-grant.ts";

const env = { BETTER_AUTH_SECRET: "a-test-secret-that-is-long-enough" };
const NOW = 1_800_000_000_000;

test("a call key names one customer until it expires", () => {
  const key = signCallGrant({ customerId: 42, email: "Dana@Example.com" }, NOW, env);
  assert.deepEqual(verifyCallGrant(`Bearer ${key}`, NOW, env), {
    customerId: 42,
    email: "dana@example.com",
    expiresAt: NOW / 1000 + CALL_GRANT_SECONDS,
  });
  assert.equal(verifyCallGrant(key, NOW + CALL_GRANT_SECONDS * 1000, env), null);
});

test("a changed or foreign key is refused", () => {
  const key = signCallGrant({ customerId: 42, email: "dana@example.com" }, NOW, env);
  const [body, mac] = key.slice("mtscall_".length).split(".");
  const other = Buffer.from(JSON.stringify({ c: 43, e: "dana@example.com", x: NOW / 1000 + 60 })).toString("base64url");
  assert.equal(verifyCallGrant(`mtscall_${other}.${mac}`, NOW, env), null);
  assert.equal(verifyCallGrant(`mtscall_${body}.${mac}x`, NOW, env), null);
  assert.equal(verifyCallGrant(key, NOW, { BETTER_AUTH_SECRET: "another-secret-also-long-enough" }), null);
  assert.equal(verifyCallGrant("mts_not_a_call_key", NOW, env), null);
});

test("a call key cannot charge, cancel or change the account", () => {
  const refused = (path: string, method: string) => callGrantRefuses(path.split("/").filter(Boolean), method) !== null;
  assert.equal(refused("customers/42/orders", "POST"), true);
  assert.equal(refused("customers/42/orders/7/cancel", "POST"), true);
  assert.equal(refused("customers/42/orders/7/delete", "POST"), true);
  assert.equal(refused("customers/42/services", "POST"), true);
  assert.equal(refused("customers/42/quotes/3", "POST"), true);
  assert.equal(refused("customers/42", "PATCH"), true);
  assert.equal(refused("customers/42", "DELETE"), true);
  assert.equal(refused("customers/42/organization", "POST"), true);

  assert.equal(refused("customers/42", "GET"), false);
  assert.equal(refused("customers/42/orders", "GET"), false);
  assert.equal(refused("customers/42/orders/7/pay", "POST"), false);
  assert.equal(refused("customers/42/tickets", "POST"), false);
  assert.equal(refused("customers/42/tickets/9/replies", "POST"), false);
  assert.equal(refused("customers/42/services/quote", "POST"), false);
  assert.equal(refused("customers/42/complaints", "POST"), false);
});
