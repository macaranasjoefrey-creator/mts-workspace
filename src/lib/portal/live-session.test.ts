import assert from "node:assert/strict";
import { test } from "node:test";
import { bindLiveSocket, publishLive } from "./live.ts";
import { liveOriginAllowed, openLiveSession, type LiveDeps } from "./live-session.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const hello = (token: string) => JSON.stringify({ type: "hello", token });

function connect(overrides: Partial<LiveDeps> = {}) {
  const sent: string[] = [];
  let closed = 0;
  const socket = { send: (data: string) => void sent.push(data), close: () => void (closed += 1) };
  const session = openLiveSession(socket, {
    customerIdForToken: async (token) => ({ alice: 1, bob: 2 })[token] ?? 0,
    sessionOpen: async () => true,
    bind: bindLiveSocket,
    ...overrides,
  });
  return { session, sent, closed: () => closed };
}

test("a valid session is confirmed and receives only its own notices", async () => {
  const alice = connect();
  const bob = connect();
  await alice.session.message(hello("alice"));
  await bob.session.message(hello("bob"));
  publishLive(1, { type: "notices" });
  assert.deepEqual(alice.sent, ['{"type":"ready"}', '{"type":"notices"}']);
  assert.deepEqual(bob.sent, ['{"type":"ready"}']);

  alice.session.end();
  publishLive(1, { type: "notices" });
  assert.equal(alice.sent.length, 2, "a disconnected socket is released");
  bob.session.end();
});

test("an expired token and malformed messages are refused", async () => {
  const bad = [hello("expired"), hello(""), "not json", "null", "{}", '{"type":"hello","token":5}', hello("x".repeat(5000))];
  for (const raw of bad) {
    const c = connect();
    await c.session.message(raw);
    assert.equal(c.closed(), 1, raw.slice(0, 40));
    assert.deepEqual(c.sent, []);
  }
});

test("a second message ends the connection", async () => {
  const c = connect();
  await c.session.message(hello("alice"));
  await c.session.message(hello("bob"));
  assert.equal(c.closed(), 1);
  publishLive(1, { type: "notices" });
  publishLive(2, { type: "notices" });
  assert.deepEqual(c.sent, ['{"type":"ready"}']);
});

test("a silent connection is dropped", async () => {
  const c = connect({ helloTimeoutMs: 5 });
  await wait(20);
  assert.equal(c.closed(), 1);
});

test("a connection lost during the lookup is never bound", async () => {
  let bound = 0;
  const c = connect({
    customerIdForToken: async () => {
      await wait(5);
      return 1;
    },
    bind: () => {
      bound += 1;
      return () => {};
    },
  });
  const pending = c.session.message(hello("alice"));
  c.session.end();
  await pending;
  assert.equal(bound, 0);
});

test("a session revoked later closes the open connection", async () => {
  const c = connect({ sessionOpen: async () => false, recheckMs: 5 });
  await c.session.message(hello("alice"));
  await wait(25);
  assert.equal(c.closed(), 1);
});

test("only a page on the same host may connect", () => {
  assert.equal(liveOriginAllowed("https://portal.example.com", "portal.example.com"), true);
  assert.equal(liveOriginAllowed("http://localhost:8080", "localhost:8080"), true);
  for (const origin of [null, "", "null", "https://evil.example.com", "https://portal.example.com.evil.com"]) {
    assert.equal(liveOriginAllowed(origin, "portal.example.com"), false);
  }
  assert.equal(liveOriginAllowed("https://portal.example.com", null), false);
});
