import { subscribe } from "node:diagnostics_channel";
import { closeLiveSessions } from "../routes/api/live";

/** Longer than any normal page; systemd kills the process later (TimeoutStopSec). */
const DRAIN_MS = 10_000;

/**
 * Stop promptly on SIGTERM. The server itself stops accepting connections, but
 * open live sockets and idle database connections would keep the process up.
 * Close the sockets — browsers reconnect to the next release — let requests in
 * progress finish, then exit.
 */
export default function shutdownPlugin() {
  let active = 0;
  subscribe("http.server.request.start", () => void (active += 1));
  subscribe("http.server.response.finish", () => void (active -= 1));

  process.once("SIGTERM", () => {
    closeLiveSessions();
    const deadline = Date.now() + DRAIN_MS;
    setInterval(() => {
      // An aborted request never finishes, hence the deadline.
      if (active <= 0 || Date.now() > deadline) process.exit(0);
    }, 100);
  });
}
