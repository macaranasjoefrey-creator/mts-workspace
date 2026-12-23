import assert from "node:assert/strict";
import { test } from "node:test";
import { CANONICAL_APP_ORIGIN, publicAppOrigin } from "./public-origin.ts";

test("BETTER_AUTH_URL decides the public origin", () => {
  assert.equal(
    publicAppOrigin({ BETTER_AUTH_URL: "https://mts-portal-test.westus2.cloudapp.azure.com/" }),
    "https://mts-portal-test.westus2.cloudapp.azure.com",
  );
});

test("without a usable BETTER_AUTH_URL the production site is used", () => {
  assert.equal(publicAppOrigin({}), CANONICAL_APP_ORIGIN);
  assert.equal(publicAppOrigin({ BETTER_AUTH_URL: "  " }), CANONICAL_APP_ORIGIN);
  assert.equal(publicAppOrigin({ BETTER_AUTH_URL: "not a url" }), CANONICAL_APP_ORIGIN);
  assert.equal(publicAppOrigin({ BETTER_AUTH_URL: "javascript:alert(1)" }), CANONICAL_APP_ORIGIN);
});
