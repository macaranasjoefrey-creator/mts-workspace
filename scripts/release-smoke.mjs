#!/usr/bin/env node
/**
 * Exercise an unpacked release the way the VM runs it.
 *
 *   SMOKE_DATABASE_URL=postgresql://… node scripts/release-smoke.mjs <release-dir>
 *
 * The database must be local and empty: this writes test rows. The server runs
 * with generated settings, no vendor credentials and no outbound network.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import pg from "pg";
import { WebSocket } from "ws";

const release = resolve(process.argv[2] ?? "");
const database = process.env.SMOKE_DATABASE_URL ?? "";
const PORT = Number(process.env.SMOKE_PORT || 3900);
const ORIGIN = `http://127.0.0.1:${PORT}`;

const parsed = new URL(database);
const dbHost = parsed.searchParams.get("host") ?? parsed.hostname;
if (!dbHost.startsWith("/") && !["localhost", "127.0.0.1"].includes(dbHost)) {
  console.error("SMOKE_DATABASE_URL must be a local disposable database.");
  process.exit(2);
}

const CRON_SECRET = randomBytes(24).toString("hex");
const HOOK_SECRET = randomBytes(24).toString("hex");
const base = { PATH: process.env.PATH, HOME: process.env.HOME, TZ: "UTC" };
const serverEnv = {
  ...base,
  NODE_ENV: "production",
  NITRO_HOST: "127.0.0.1",
  NITRO_PORT: String(PORT),
  DATABASE_URL: database,
  BETTER_AUTH_URL: ORIGIN,
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  CRON_SECRET,
  ZENDESK_WEBHOOK_SECRET: HOOK_SECRET,
  ALTERNATIVE_WEBHOOK_SECRET: HOOK_SECRET,
};
const guard = `--import=${pathToFileURL(fileURLToPath(new URL("./block-egress.mjs", import.meta.url)))}`;

function run(args, env) {
  const child = spawn(process.execPath, [guard, ...args], { cwd: release, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exited = new Promise((done) => child.on("exit", (code, signal) => done({ code, signal })));
  return { child, exited, output: () => output };
}

let failures = 0;
async function check(name, body) {
  try {
    await body();
    console.log(`ok    ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL  ${name}\n      ${String(error?.message ?? error).split("\n").join("\n      ")}`);
  }
}
const get = (path, init) => fetch(ORIGIN + path, { redirect: "manual", ...init });
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

function live(headers = {}) {
  const socket = new WebSocket(`${ORIGIN.replace("http", "ws")}/api/live`, { headers });
  const messages = [];
  socket.on("message", (data) => messages.push(JSON.parse(String(data)).type));
  socket.on("error", () => {});
  const opened = new Promise((done) => {
    socket.on("open", () => done(true));
    socket.on("close", () => done(false));
  });
  const closed = new Promise((done) => socket.on("close", done));
  return { socket, messages, opened, closed };
}
async function until(test, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(25)) if (await test()) return true;
  return false;
}

const db = new pg.Client({ connectionString: database });
await db.connect();
const tables = await db.query("select count(*)::int n from pg_tables where schemaname = 'public'");
if (tables.rows[0].n !== 0) {
  console.error("SMOKE_DATABASE_URL already has tables. Use an empty disposable database.");
  process.exit(2);
}

const entry = ".output/server/index.mjs";
const expected = readdirSync(join(release, "migrations")).filter((f) => f.endsWith(".sql")).length;

await check("the server refuses to start without configuration", async () => {
  const bad = run([entry], { ...base, NODE_ENV: "production", NITRO_HOST: "127.0.0.1", NITRO_PORT: String(PORT) });
  const timer = setTimeout(() => bad.child.kill("SIGKILL"), 10_000);
  const { code } = await bad.exited;
  clearTimeout(timer);
  assert.equal(code, 78, bad.output());
  assert.match(bad.output(), /DATABASE_URL is not set/);
});

await check("the migrator fails without a database", async () => {
  assert.equal((await run(["scripts/migrate.mjs"], base).exited).code, 1);
});

const server = run([entry], serverEnv);
await check("an unmigrated database is alive but not ready", async () => {
  assert.ok(await until(async () => (await get("/healthz").catch(() => null))?.status === 200, 15_000), server.output());
  assert.equal((await get("/readyz")).status, 503);
});

await check(`a fresh database takes all ${expected} migrations, once`, async () => {
  const first = run(["scripts/migrate.mjs"], { ...base, DATABASE_URL: database });
  assert.equal((await first.exited).code, 0, first.output());
  const again = run(["scripts/migrate.mjs"], { ...base, DATABASE_URL: database });
  assert.equal((await again.exited).code, 0, again.output());
  assert.match(again.output(), /up to date/);
  assert.equal((await db.query("select count(*)::int n from _migrations")).rows[0].n, expected);
});

await check("a fresh database holds no stored credentials", async () => {
  const { rows } = await db.query("select to_jsonb(s) row from integration_settings s");
  for (const { row } of rows) {
    for (const [key, value] of Object.entries(row)) {
      if (/secret|token/.test(key) && typeof value === "string" && !/expires|_at$/.test(key)) assert.equal(value, "", key);
    }
  }
});

await check("the migrated release is ready", async () => {
  const response = await get("/readyz");
  assert.equal(response.status, 200, server.output());
  assert.equal(await response.text(), "ready\n");
});

await check("all seven redirects are temporary and keep the query", async () => {
  const signin = "/production/signin";
  const expectedRoutes = {
    "/": signin, "/production": signin, "/login": signin, "/portal/login": signin,
    "/portal/register": signin, "/production/sign-in": signin, "/production/home": "/production/user-portal",
  };
  for (const [from, to] of Object.entries(expectedRoutes)) {
    const response = await get(`${from}?a=1&b=x%20y`);
    assert.equal(response.status, 307, from);
    const url = new URL(response.headers.get("location"), ORIGIN);
    assert.equal(url.origin + url.pathname, ORIGIN + to, from);
    assert.deepEqual(Object.fromEntries(url.searchParams), { a: "1", b: "x y" }, from);
  }
});

await check("pages, assets and the app manifest are served", async () => {
  const page = await get("/production/signin");
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.match(html, /<title>Sign in/);
  assert.doesNotMatch(html, /__grok|grok\.com|grok\.me|vercel/i);
  const assets = [...html.matchAll(/(?:href|src)="(\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(assets.some((path) => path.startsWith("/assets/")));
  for (const path of new Set([...assets, "/icon-180.png", "/og.jpg", "/favicon.svg"])) {
    assert.equal((await get(path)).status, 200, path);
  }
  const manifest = await get("/manifest.webmanifest");
  assert.match(manifest.headers.get("content-type"), /json/);
  assert.equal((await manifest.json()).name, "Manage Tech Service");
});

const post = (path, body, headers = {}) =>
  get(`/api/auth${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
    body: JSON.stringify(body),
  });

/** A portal login made directly in the database. */
async function login(email, { verified }) {
  const password = randomBytes(12).toString("hex");
  const salt = randomBytes(16).toString("hex");
  const key = scryptSync(password, salt, 64, { N: 16384, r: 16, p: 1, maxmem: 2 ** 27 }).toString("hex");
  const id = randomUUID();
  await db.query(`insert into "user" (id, name, email, "emailVerified") values ($1, 'Smoke Test', $2, $3)`, [id, email, verified]);
  await db.query(
    `insert into account (id, "accountId", "providerId", "userId", password, "updatedAt") values ($1, $2, 'credential', $2, $3, now())`,
    [randomUUID(), id, `${salt}:${key}`]);
  return { id, email, password };
}
const sessions = async (id) => (await db.query(`select count(*)::int n from session where "userId" = $1`, [id])).rows[0].n;

await check("nobody can sign up without proving the email address", async () => {
  await db.query("insert into shop_customers (email, name, password_hash, phone) values ('victim@example.com', 'Real Customer', 'x', '555')");
  const response = await post("/sign-up/email", { email: "victim@example.com", password: "long enough", name: "Someone Else" });
  assert.ok(response.status >= 400, `sign-up answered ${response.status}`);
  assert.equal(response.headers.getSetCookie().length, 0);
  assert.equal((await db.query(`select 1 from "user" where email = 'victim@example.com'`)).rows.length, 0);
  assert.equal((await db.query("select name from shop_customers where email = 'victim@example.com'")).rows[0].name, "Real Customer");
});

await check("an unproven account cannot open a session, even with its password", async () => {
  const account = await login("unproven@example.com", { verified: false });
  const response = await post("/sign-in/email", account);
  assert.equal(response.status, 403);
  assert.equal(await sessions(account.id), 0);
});

await check("a proven account can sign in and out; a wrong password or origin cannot", async () => {
  const account = await login("smoke@example.com", { verified: true });
  const signIn = await post("/sign-in/email", account);
  assert.equal(signIn.status, 200, server.output());
  const cookie = signIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  assert.match(cookie, /__Host-grok-auth\.session_token=/);
  const session = await (await get("/api/auth/get-session", { headers: { cookie } })).json();
  assert.equal(session.user.email, account.email);
  assert.equal((await post("/sign-in/email", { ...account, password: "wrong-password" })).status, 401);
  assert.equal((await post("/sign-out", {}, { cookie, origin: "https://evil.example.com" })).status, 403);
  assert.equal((await post("/sign-out", {}, { cookie })).status, 200);
  const token = cookie.split("; ").find((c) => c.includes("session_token"));
  assert.equal(await (await get("/api/auth/get-session", { headers: { cookie: token } })).json(), null);
});

await check("protected routes refuse a visitor", async () => {
  assert.equal((await get("/api/agent/speak")).status, 401);
  assert.equal((await get("/api/agent/stream", { method: "POST" })).status, 401);
  assert.equal((await get("/api/zendesk/oauth/start")).status, 403);
});

await check("the job route needs the exact secret", async () => {
  const job = (authorization) => get("/api/jobs/run", { method: "POST", headers: authorization ? { authorization } : {} });
  assert.equal((await job()).status, 401);
  assert.equal((await job("Bearer wrong")).status, 401);
  const runs = await Promise.all([1, 2, 3].map(() => job(`Bearer ${CRON_SECRET}`)));
  for (const response of runs) assert.deepEqual([response.status, await response.json()], [200, { ok: true }], server.output());
});

await check("an unsigned payment webhook is refused", async () => {
  assert.equal((await get("/api/payments/alternative", { method: "POST", body: "{}" })).status, 401);
});

/** A signed-in shop customer, made directly in the database. */
async function customer(email) {
  const token = randomBytes(32).toString("hex");
  const { rows } = await db.query(
    "insert into shop_customers (email, name, password_hash) values ($1, $1, 'x') returning id", [email]);
  await db.query(
    "insert into portal_sessions (shop_customer_id, token_hash, expires_at) values ($1, $2, now() + interval '1 day')",
    [rows[0].id, createHash("sha256").update(token).digest("hex")]);
  return { id: rows[0].id, token };
}
const helloText = (token) => JSON.stringify({ type: "hello", token });

await check("a live notice reaches only its customer, then the socket closes cleanly", async () => {
  const [alice, bob] = [await customer("alice@example.com"), await customer("bob@example.com")];
  const [a, b] = [live({ origin: ORIGIN }), live({ origin: ORIGIN })];
  assert.deepEqual(await Promise.all([a.opened, b.opened]), [true, true], server.output());
  a.socket.send(helloText(alice.token));
  b.socket.send(helloText(bob.token));
  assert.ok(await until(() => a.messages.includes("ready") && b.messages.includes("ready")), server.output());

  await db.query("insert into tickets (zendesk_id, subject, requester_email) values ('990001', 'Smoke', 'alice@example.com')");
  const body = JSON.stringify({ ticket_id: "990001", latest_comment: "Hello from the desk" });
  const stamp = String(Date.now());
  const sign = (secret) => createHmac("sha256", secret).update(stamp + body).digest("base64");
  const hook = (secret) => get("/conversations", {
    method: "POST", body,
    headers: { "x-zendesk-webhook-signature": sign(secret), "x-zendesk-webhook-signature-timestamp": stamp },
  });
  assert.equal((await hook("wrong")).status, 401);
  assert.equal((await hook(HOOK_SECRET)).status, 200, server.output());
  assert.ok(await until(() => a.messages.includes("notices")), server.output());
  assert.deepEqual(b.messages, ["ready"]);
  a.socket.close();
  b.socket.close();
});

await check("live refuses a foreign origin, a bad token and an oversized message", async () => {
  assert.equal(await live({ origin: "https://evil.example.com" }).opened, false);
  assert.equal(await live().opened, false);
  for (const text of [helloText("expired"), "not json", "x".repeat(1_000_000)]) {
    const c = live({ origin: ORIGIN });
    assert.equal(await c.opened, true);
    c.socket.send(text);
    assert.ok(await Promise.race([c.closed.then(() => true), wait(5000)]), text.slice(0, 20));
    assert.deepEqual(c.messages, []);
  }
});

await check("the server still runs and logged no secret", async () => {
  assert.equal((await get("/readyz")).status, 200);
  for (const value of [CRON_SECRET, HOOK_SECRET, serverEnv.BETTER_AUTH_SECRET]) assert.ok(!server.output().includes(value));
});

await check("SIGTERM closes open sockets and stops the server promptly", async () => {
  const open = live({ origin: ORIGIN });
  assert.equal(await open.opened, true);
  server.child.kill("SIGTERM");
  const result = await Promise.race([server.exited, wait(4000)]);
  if (!result) server.child.kill("SIGKILL");
  assert.deepEqual(result, { code: 0, signal: null }, server.output());
  assert.ok(await Promise.race([open.closed.then(() => true), wait(1000)]));
});

await db.end();
if (failures) console.log(`\n--- server log\n${server.output().slice(-4000)}`);
else {
  const blocked = [...new Set(server.output().match(/\[egress\] blocked \S+/g) ?? [])];
  if (blocked.length) console.log(`note  outbound calls were attempted and blocked: ${blocked.join(", ")}`);
}
console.log(failures ? `${failures} check(s) failed.` : "The release passed.");
process.exit(failures ? 1 : 0);
