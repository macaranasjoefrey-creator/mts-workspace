/**
 * Preload that refuses every connection except to this machine:
 *
 *   node --import ./scripts/block-egress.mjs server.mjs
 *
 * Used by the release smoke test so a build under test can never reach Zendesk,
 * a payment provider or a production database. fetch, http, tls and pg all
 * connect through this one method.
 */
import net from "node:net";

const LOCAL = new Set(["localhost", "127.0.0.1", "::1"]);
const connect = net.Socket.prototype.connect;

net.Socket.prototype.connect = function guarded(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const path = typeof first === "string" ? first : first?.path;
  const host = typeof first === "object" && first ? first.host ?? "localhost" : args[1];
  if (path || LOCAL.has(String(host ?? "localhost"))) return connect.apply(this, args);
  console.error(`[egress] blocked ${host}`);
  process.nextTick(() => this.destroy(Object.assign(new Error(`egress blocked: ${host}`), { code: "EACCES" })));
  return this;
};
