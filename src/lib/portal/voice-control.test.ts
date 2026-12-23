import assert from "node:assert/strict";
import { test } from "node:test";

// The control machine uses window timers only; node's will do.
(globalThis as { window?: unknown }).window = globalThis;

const control = await import("./voice-control.ts");

test("only the documented moves are allowed", () => {
  assert.equal(control.canMove("USER_CONTROLLED", "AGENT_ACQUIRING_CONTROL"), true);
  assert.equal(control.canMove("USER_CONTROLLED", "AGENT_CONTROLLED"), false);
  assert.equal(control.canMove("HUMAN_OVERRIDE", "AGENT_CONTROLLED"), false);
  assert.equal(control.canMove("HUMAN_OVERRIDE", "AGENT_ACQUIRING_CONTROL"), true);
  for (const state of [
    "AGENT_ACQUIRING_CONTROL",
    "AGENT_CONTROLLED",
    "AGENT_PAUSED",
    "HUMAN_OVERRIDE",
    "TASK_COMPLETED",
    "TASK_FAILED",
  ] as const) {
    assert.equal(
      control.canMove(state, "USER_CONTROLLED"),
      true,
      `${state} can always give the page back`,
    );
  }
});

test("the person can take control back, and the agent waits until asked", async () => {
  await control.ensureAgentControl("Order a laptop");
  assert.equal(control.controlSnapshot().state, "AGENT_CONTROLLED");
  assert.equal(control.controlSnapshot().task, "Order a laptop");

  control.humanOverride();
  assert.equal(control.controlSnapshot().state, "HUMAN_OVERRIDE");
  await assert.rejects(control.ensureAgentControl(), /taken control/);

  await control.acquireControl("Continue the laptop order");
  assert.equal(control.controlSnapshot().state, "AGENT_CONTROLLED");

  control.pauseControl("Waiting for the customer");
  await assert.rejects(control.ensureAgentControl(), /paused/);

  await control.acquireControl("");
  control.finishTask("completed", "Order 1042 is in the cart");
  assert.equal(control.controlSnapshot().state, "TASK_COMPLETED");
  control.releaseControl();
  assert.equal(control.controlSnapshot().state, "USER_CONTROLLED");
});

test("ending a call mid-task gives the page back", async () => {
  await control.ensureAgentControl("Read my tickets");
  control.releaseControl();
  assert.equal(control.controlSnapshot().state, "USER_CONTROLLED");
});
