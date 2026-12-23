import assert from "node:assert/strict";
import { test } from "node:test";
import { singleFlight } from "./single-flight.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));

function gate() {
  let open = () => {};
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open: () => open() };
}

test("runs never overlap and late callers share one follow-up", async () => {
  const gates = [gate(), gate(), gate()];
  let started = 0;
  let active = 0;
  let peak = 0;
  const run = singleFlight("t-overlap", async () => {
    const mine = gates[started++];
    active += 1;
    peak = Math.max(peak, active);
    await mine.wait;
    active -= 1;
    return started;
  });

  const first = run();
  const second = run();
  const third = run();
  await tick();
  assert.equal(started, 1, "callers during a run wait for it");

  gates[0].open();
  await first;
  await tick();
  assert.equal(started, 2, "both waiting callers share one new run");

  gates[1].open();
  await Promise.all([second, third]);
  assert.equal(started, 2);
  assert.equal(peak, 1);
});

test("a failure reaches its caller and does not block the next run", async () => {
  let calls = 0;
  const run = singleFlight("t-failure", async () => {
    calls += 1;
    if (calls === 1) throw new Error("first failed");
    return calls;
  });
  const first = run();
  const second = run();
  await assert.rejects(first, /first failed/);
  assert.equal(await second, 2);
  assert.equal(await run(), 3);
});

test("a caller during the follow-up run gets a run of its own", async () => {
  const gates = [gate(), gate(), gate()];
  let started = 0;
  const run = singleFlight("t-chain", async () => {
    await gates[started++].wait;
  });
  const first = run();
  const second = run();
  gates[0].open();
  await first;
  await tick();
  const third = run();
  gates[1].open();
  await second;
  await tick();
  assert.equal(started, 3);
  gates[2].open();
  await third;
});
