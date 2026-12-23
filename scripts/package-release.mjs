#!/usr/bin/env node
/**
 * Pack a finished build into the archive the VM runs.
 *
 *   node scripts/package-release.mjs [--sha <id>]
 *
 * Writes release/mts-portal-<sha>.tar.gz and a .sha256 beside it. The archive
 * holds the server bundle, the top-level migrations, and the migrator with its
 * database driver bundled in, so the VM needs Node and nothing from npm.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";
import { loadEnv } from "vite";
import { report, scanRelease } from "./check-release-secrets.mjs";
import { pendingMigrations } from "./migration-plan.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT = join(ROOT, "release");

function fail(message) {
  console.error(`[release] ${message}`);
  process.exit(1);
}

function releaseSha() {
  const at = process.argv.indexOf("--sha");
  let sha = at > 0 ? process.argv[at + 1] : process.env.GITHUB_SHA;
  if (!sha) {
    try {
      sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      fail("not a Git checkout. Pass --sha <id>.");
    }
  }
  // The id becomes a directory name on the VM.
  if (!/^[0-9a-zA-Z][0-9a-zA-Z_-]{2,63}$/.test(sha ?? "")) fail("the release id must be 3–64 letters, digits, - or _.");
  return sha;
}

const sha = releaseSha();
if (!existsSync(join(ROOT, ".output/server/index.mjs"))) fail("no build found. Run npm run build first.");
if (loadEnv("production", ROOT, "VITE_").VITE_AUTH_ENABLED === "false") {
  fail("VITE_AUTH_ENABLED=false is for local development. Rebuild with sign-in on.");
}

rmSync(OUT, { recursive: true, force: true });
const tree = join(OUT, sha);
mkdirSync(join(tree, "migrations"), { recursive: true });
cpSync(join(ROOT, ".output"), join(tree, ".output"), { recursive: true });

const migrations = pendingMigrations(readdirSync(join(ROOT, "migrations")), []);
if (migrations.length === 0) fail("no migrations found.");
for (const { name } of migrations) cpSync(join(ROOT, "migrations", name), join(tree, "migrations", name));

const bundle = await rolldown({
  input: join(ROOT, "scripts/migrate.mjs"),
  platform: "node",
  // `pg` offers an optional native driver that is not installed.
  external: [/^node:/, "pg-native"],
});
await bundle.write({ file: join(tree, "scripts/migrate.mjs"), format: "esm", codeSplitting: false });
await bundle.close();
writeFileSync(join(tree, "RELEASE"), `${sha}\n`);

const found = scanRelease(tree);
report(found);
if (found.length) fail("the release contains something shaped like a credential.");

const archive = `mts-portal-${sha}.tar.gz`;
execFileSync("tar", ["-czf", join(OUT, archive), "-C", tree, "."], {
  // Keeps macOS resource-fork files out of the archive.
  env: { ...process.env, COPYFILE_DISABLE: "1" },
});
const digest = createHash("sha256").update(readFileSync(join(OUT, archive))).digest("hex");
writeFileSync(join(OUT, `${archive}.sha256`), `${digest}  ${archive}\n`);
console.log(`[release] ${archive} — ${migrations.length} migrations, sha256 ${digest}`);
