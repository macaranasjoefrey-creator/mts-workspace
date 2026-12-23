#!/usr/bin/env node
/**
 * Fail when files contain something shaped like a credential, or an env file.
 * Prints the place and the kind of match, never the value.
 *
 *   node scripts/check-release-secrets.mjs [path…]     (default: this repository)
 *
 * This knows the shapes this project has leaked before and looks at files as they
 * are now. It does not look at Git history (see deploy/README.md for that).
 */
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SKIP_DIRS = new Set(["node_modules", ".git", ".output", "release", "dist", ".tanstack", ".claude"]);
const TEXT = /\.(sql|[cm]?[jt]sx?|json|ya?ml|md|html|css|sh|env|txt|toml|conf|service|timer|webmanifest|svg)$|^[^.]+$|\.example$/i;

const RULES = [
  // Zendesk OAuth secrets and API tokens are 64 hex characters; Conversations
  // secrets are 86 URL-safe ones.
  ["zendesk oauth secret", /(?:secret|token|key)[\w"']*\s*[:=]\s*["'`][0-9a-f]{64}["'`]/i],
  ["quoted 64-character hex value in SQL", /'[0-9a-f]{64}'/, /\.sql$/],
  ["conversations secret", /["'`](?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{86}["'`]/],
  ["private key", /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----\s*[A-Za-z0-9+/]{20}/],
  ["stripe key", /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/],
  ["webhook secret", /\bwhsec_[A-Za-z0-9+/]{20,}/],
  ["google api key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["xai key", /\bxai-[A-Za-z0-9]{40,}/],
  ["github token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})/],
  ["database url with a password", /\bpostgres(?:ql)?:\/\/[^\s:/"'`$<{]+:(?!(?:password|secret|pw|p|x)@)[^\s@/"'`$<{]{6,}@(?!(?:localhost|127\.0\.0\.1|h|host)[:/])/i],
];

/** @returns {{ file: string, line: number, kind: string }[]} */
export function scanText(file, text) {
  const found = [];
  for (const [kind, pattern, only] of RULES) {
    if (only && !only.test(file)) continue;
    const match = pattern.exec(text);
    if (match) found.push({ file, line: text.slice(0, match.index).split("\n").length, kind });
  }
  return found;
}

export function isEnvFile(name) {
  return name === ".env" || (name.startsWith(".env.") && name !== ".env.example");
}

function walk(root, { env }) {
  const found = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        // Skips apply inside a repository, not to a release directory given as
        // an argument: its `.output` and bundled modules are what ships.
        if (env || !SKIP_DIRS.has(entry.name)) visit(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const file = relative(root, full).split(sep).join("/");
      if (isEnvFile(entry.name)) {
        // A developer's own .env is ignored by Git; one in a release is a leak.
        if (env) found.push({ file, line: 0, kind: "environment file" });
        continue;
      }
      if (TEXT.test(entry.name)) found.push(...scanText(file, readFileSync(full, "utf8")));
    }
  };
  visit(root);
  return found;
}

/** Scan a repository checkout. */
export const scanRepository = (root) => walk(root, { env: false });
/** Scan a release tree, where an environment file is itself a finding. */
export const scanRelease = (root) => walk(root, { env: true });

export function report(found) {
  for (const { file, line, kind } of found) console.error(`[secrets] ${file}${line ? `:${line}` : ""} — ${kind}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const targets = process.argv.slice(2);
  const root = fileURLToPath(new URL("..", import.meta.url));
  const found = targets.length ? targets.flatMap(scanRelease) : scanRepository(root);
  report(found);
  if (found.length) process.exit(1);
  console.log("[secrets] nothing found.");
}
