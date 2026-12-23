import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scanRelease, scanRepository, scanText } from "./check-release-secrets.mjs";

// Built at run time so this file does not itself contain a match.
const HEX = "0123456789abcdef".repeat(4);
const CONVERSATIONS = "aB3_".repeat(21) + "xY";

const kinds = (file, text) => scanText(file, text).map((hit) => hit.kind);

test("the shapes this project leaked before are found", () => {
  assert.equal(kinds("a.sql", `set x = 1,\n  y = '${HEX}'`).length, 1);
  assert.equal(scanText("a.sql", `set x = 1,\n  y = '${HEX}'`)[0].line, 2);
  assert.equal(kinds("a.ts", `const CLIENT_SECRET = "${HEX}";`).length, 1);
  assert.equal(kinds("a.sql", `conversations_secret = '${CONVERSATIONS}'`).length, 1);
  assert.equal(kinds("a.md", `postgres://app:${"hunter2hunter2"}@db.example.com/x`).length, 1);
  assert.equal(kinds("a.ts", `"sk_${"live"}_${"a1".repeat(12)}"`).length, 1);
});

test("placeholders, hashes and empty values are not", () => {
  const fine = [
    ["a.sql", "api_token = '', oauth_client_secret = ''"],
    ["sample.env", "STRIPE_SECRET_KEY=sk_test_..."],
    ["a.md", "DATABASE_URL=postgres://mts_app:PASSWORD@127.0.0.1/mts"],
    ["a.mjs", `integrity: "${HEX}"`],
  ];
  for (const [file, text] of fine) assert.deepEqual(kinds(file, text), [], text);
});

test("a value is never part of the result", () => {
  assert.doesNotMatch(JSON.stringify(scanText("a.sql", `'${HEX}'`)), /0123456789abcdef/);
});

test("an env file is a finding in a release but not in a checkout", () => {
  const root = mkdtempSync(join(tmpdir(), "secrets-"));
  mkdirSync(join(root, ".output"));
  writeFileSync(join(root, ".output/.env.production"), "A=1\n");
  writeFileSync(join(root, ".env"), "A=1\n");
  assert.deepEqual(scanRepository(root), []);
  assert.equal(scanRelease(root).length, 2);
});
