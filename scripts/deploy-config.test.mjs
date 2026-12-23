import assert from "node:assert/strict";
import { test } from "node:test";
import { checkDeployConfig } from "./deploy-config.mjs";

const GOOD = {
  DATABASE_URL: "postgres://u:pw-secret@127.0.0.1/mts",
  BETTER_AUTH_SECRET: "signing-secret",
  BETTER_AUTH_URL: "https://portal.example.com",
  CRON_SECRET: "cron-secret",
  ALTERNATIVE_WEBHOOK_SECRET: "hook-secret",
};

const problems = (change) => checkDeployConfig({ ...GOOD, ...change }).problems;

test("a complete configuration has no problems", () => {
  assert.deepEqual(checkDeployConfig(GOOD), { problems: [], warnings: [] });
});

test("each required setting is enforced", () => {
  assert.match(problems({ DATABASE_URL: "" })[0], /^DATABASE_URL/);
  assert.match(problems({ DATABASE_URL: "https://x/y" })[0], /^DATABASE_URL/);
  assert.match(problems({ BETTER_AUTH_SECRET: " " })[0], /^BETTER_AUTH_SECRET/);
  assert.match(problems({ BETTER_AUTH_URL: "" })[0], /^BETTER_AUTH_URL/);
  assert.match(problems({ BETTER_AUTH_URL: "http://portal.example.com" })[0], /https/);
  assert.match(problems({ VITE_AUTH_ENABLED: "false" })[0], /^VITE_AUTH_ENABLED/);
});

test("an existing AUTH0_SECRET still signs sessions", () => {
  assert.deepEqual(problems({ BETTER_AUTH_SECRET: "", AUTH0_SECRET: "signing-secret" }), []);
});

test("loopback http is allowed for a local release test", () => {
  assert.deepEqual(problems({ BETTER_AUTH_URL: "http://127.0.0.1:3000" }), []);
});

test("a missing job or webhook secret is a warning", () => {
  const result = checkDeployConfig({ ...GOOD, CRON_SECRET: "", ALTERNATIVE_WEBHOOK_SECRET: "" });
  assert.deepEqual(result.problems, []);
  assert.equal(result.warnings.length, 2);
});

test("no message contains a configured value", () => {
  const all = checkDeployConfig({ ...GOOD, DATABASE_URL: "mysql://u:pw-secret@h/d", BETTER_AUTH_URL: "ftp://pw-secret", CRON_SECRET: "" });
  assert.doesNotMatch(JSON.stringify(all), /secret@|pw-secret/);
});
