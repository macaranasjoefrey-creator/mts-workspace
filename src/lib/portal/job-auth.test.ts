import assert from "node:assert/strict";
import { test } from "node:test";
import { jobRequestAllowed } from "./job-auth.ts";

test("a missing server secret refuses every request", () => {
  for (const secret of [undefined, "", "  "]) {
    assert.equal(jobRequestAllowed(null, secret), false);
    assert.equal(jobRequestAllowed("Bearer ", secret), false);
    assert.equal(jobRequestAllowed("Bearer undefined", secret), false);
  }
});

test("only the exact bearer token is accepted", () => {
  assert.equal(jobRequestAllowed("Bearer right", "right"), true);
  for (const header of [null, "", "right", "Bearer", "Bearer wrong", "Bearer right2", "bearer right"]) {
    assert.equal(jobRequestAllowed(header, "right"), false);
  }
});
