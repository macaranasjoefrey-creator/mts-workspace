import assert from "node:assert/strict";
import { test } from "node:test";
import { SIGN_OUT_TIMEOUT_MS, runSignOut, settleWithin } from "./sign-out-plan.mjs";

const TEST_TIMEOUT_MS = 20;

const hangs = () => new Promise(() => {});
const rejects = () => Promise.reject(new Error("network down"));

/** Drain pending microtasks; `setImmediate` stays real when timers are mocked. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

function harness(requestSignOut) {
  let redirects = 0;
  return {
    get redirects() {
      return redirects;
    },
    run: () =>
      runSignOut({ requestSignOut, redirect: () => (redirects += 1), timeoutMs: TEST_TIMEOUT_MS }),
  };
}

test("a confirmed sign-out redirects", async () => {
  const h = harness(() => Promise.resolve());
  await h.run();
  assert.equal(h.redirects, 1);
});

test("an unconfirmed sign-out throws and does NOT redirect", async () => {
  const cases = [
    [hangs, /timed out.*still signed in/],
    [rejects, /Sign-out failed.*still signed in/],
    [() => { throw new Error("no fetch"); }, /Sign-out failed/],
  ];
  for (const [request, message] of cases) {
    const h = harness(request);
    await assert.rejects(h.run(), message);
    assert.equal(h.redirects, 0, "no redirect may claim a sign-out the server never made");
  }
});

test("settleWithin reports the outcome and never rejects", async () => {
  assert.equal(await settleWithin(() => Promise.resolve(), TEST_TIMEOUT_MS), "ok");
  assert.equal(await settleWithin(rejects, TEST_TIMEOUT_MS), "failed");
  assert.equal(await settleWithin(hangs, TEST_TIMEOUT_MS), "timeout");
});

test("settleWithin waits its full window, then gives up rather than hanging", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let outcome = null;
  const done = settleWithin(hangs, SIGN_OUT_TIMEOUT_MS).then((o) => (outcome = o));

  t.mock.timers.tick(SIGN_OUT_TIMEOUT_MS - 1);
  await flush();
  assert.equal(outcome, null, "the request still has time left");

  t.mock.timers.tick(1);
  await done;
  assert.equal(outcome, "timeout");
});
