import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../deploy/vm/bin/mts-deploy", import.meta.url));

/**
 * The real script against a temporary directory. System commands are stand-ins:
 * a release is "ready" unless its RELEASE file says broken, and migrations fail
 * when the release has a BAD_MIGRATION file.
 */
function host() {
  const root = mkdtempSync(join(tmpdir(), "mts-deploy-"));
  const bin = join(root, "bin");
  const etc = join(root, "etc");
  for (const dir of [bin, etc, join(root, "opt/portal/releases")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(etc, "portal.env"), "A=1\n");
  writeFileSync(join(etc, "mode"), "production\n");
  const stub = (name, body) => {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("flock", "exit 0");
  stub("journalctl", "exit 0");
  stub("systemctl", `echo "systemctl $*" >> "${root}/calls"; [ "$1" = show ] && echo active; exit 0`);
  stub("curl", `! grep -q broken "${root}/opt/portal/current/RELEASE"`);
  stub("runuser", `echo "runuser $*" >> "${root}/calls"
case "$*" in
  *pgbackrest*) [ ! -f "${root}/no-backup" ] ;;
  *migrate.mjs) for last; do :; done; [ ! -f "$(dirname "$last")/../BAD_MIGRATION" ] ;;
esac`);
  if (process.platform === "darwin") {
    stub("mv", `[ "$1" = -T ] && exec ${process.execPath} -e 'require("fs").renameSync(process.argv[1], process.argv[2])' "$2" "$3"; exec /bin/mv "$@"`);
  }

  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: root, MTS_ROOT: join(root, "opt"), MTS_ETC: etc,
    MTS_LOCK: join(root, "lock"), MTS_LOG: join(root, "log"), MTS_POLL: "0",
  };
  const run = (...args) => {
    const result = spawnSync("bash", [SCRIPT, "portal", ...args], { env, encoding: "utf8" });
    return { code: result.status, output: result.stdout + result.stderr };
  };
  const archive = (sha, extra = {}) => {
    const tree = mkdtempSync(join(root, "tree-"));
    const files = { RELEASE: sha, ".output/server/index.mjs": "", "scripts/migrate.mjs": "", ...extra };
    for (const [name, text] of Object.entries(files)) {
      if (text === null) continue;
      mkdirSync(join(tree, name, ".."), { recursive: true });
      writeFileSync(join(tree, name), text);
    }
    // Build times say nothing about install order.
    utimesSync(tree, 1e9, 1e9);
    const file = join(root, `${sha}.tgz`);
    execFileSync("tar", ["-czf", file, "-C", tree, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    return [sha, createHash("sha256").update(readFileSync(file)).digest("hex"), file];
  };
  const link = (name) => {
    try {
      return readlinkSync(join(root, "opt/portal", name)).replace("releases/", "");
    } catch {
      return null;
    }
  };
  return {
    root, run, archive, link,
    releases: () => readdirSync(join(root, "opt/portal/releases")).sort(),
    calls: () => (existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8") : ""),
  };
}

test("releases install, switch and roll back", () => {
  const h = host();
  for (const sha of ["aaa1", "bbb2"]) {
    const { code, output } = h.run(...h.archive(sha));
    assert.equal(code, 0, output);
  }
  assert.deepEqual([h.link("current"), h.link("previous")], ["bbb2", "aaa1"]);
  assert.equal(h.run("--rollback").code, 0);
  assert.deepEqual([h.link("current"), h.link("previous")], ["aaa1", "bbb2"]);
  // Installing a release that is already unpacked just switches to it.
  assert.equal(h.run(...h.archive("bbb2")).code, 0);
  assert.equal(h.link("current"), "bbb2");
});

test("a release that does not start is replaced by the one before", () => {
  const h = host();
  h.run(...h.archive("aaa1"));
  h.run(...h.archive("bbb2"));
  const { code, output } = h.run(...h.archive("ccc3", { RELEASE: "broken" }));
  assert.equal(code, 1);
  assert.match(output, /releases\/bbb2 is running again/);
  assert.deepEqual([h.link("current"), h.link("previous")], ["bbb2", "aaa1"]);
});

test("a failed migration never switches or restarts", () => {
  const h = host();
  h.run(...h.archive("aaa1"));
  const before = h.calls().split("restart").length;
  const { code } = h.run(...h.archive("bbb2", { BAD_MIGRATION: "" }));
  assert.equal(code, 1);
  assert.equal(h.link("current"), "aaa1");
  assert.equal(h.calls().split("restart").length, before);
});

test("production does not migrate without working backups", () => {
  const h = host();
  writeFileSync(join(h.root, "no-backup"), "");
  const { code, output } = h.run(...h.archive("aaa1"));
  assert.equal(code, 1);
  assert.match(output, /backups are not working/);
  assert.doesNotMatch(h.calls(), /migrate\.mjs/);
});

test("bad input is refused before anything is installed", () => {
  const h = host();
  const [sha, digest, file] = h.archive("aaa1");
  assert.equal(h.run(sha, digest.replace(/^./, (c) => (c === "0" ? "1" : "0")), file).code, 1);
  assert.equal(h.run("../../etc", digest, file).code, 1);
  assert.match(h.run(...h.archive("env1", { ".output/.env": "A=1" })).output, /FAILED: .*environment file/);
  assert.match(h.run(...h.archive("bad1", { ".output/server/index.mjs": null })).output, /FAILED: .*not a portal release/);
  assert.deepEqual(h.releases(), []);
  assert.equal(h.link("current"), null);
});

test("old releases are removed, linked ones never", () => {
  const h = host();
  for (const sha of ["r001", "r002", "r003", "r004", "r005"]) assert.equal(h.run(...h.archive(sha)).code, 0);
  const left = h.releases();
  assert.deepEqual(left, ["r003", "r004", "r005"]);
});
