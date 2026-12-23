/**
 * One browser connection to `/api/live`, independent of the server that carries
 * it: the dev server (`vite.config.ts`) and the release
 * (`server/routes/api/live.ts`) both drive this.
 *
 * The browser opens the socket, sends `{ type: "hello", token }` once, and gets
 * `{ type: "ready" }` back. After that it only receives notices.
 */
export type LiveSocket = { send: (data: string) => void; close: () => void };

export type LiveDeps = {
  /** Customer id for a valid portal session token, or 0. */
  customerIdForToken: (token: string) => Promise<number>;
  /** Whether the token still names an open session. Must not extend it. */
  sessionOpen: (token: string) => Promise<boolean>;
  bind: (customerId: number, socket: LiveSocket) => () => void;
  helloTimeoutMs?: number;
  recheckMs?: number;
};

export const MAX_LIVE_MESSAGE = 4096;

/** Same-origin check: a WebSocket is not covered by CORS. */
export function liveOriginAllowed(origin: string | null | undefined, host: string | null | undefined): boolean {
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host.toLowerCase();
  } catch {
    return false;
  }
}

function helloToken(raw: string): string {
  if (raw.length > MAX_LIVE_MESSAGE) return "";
  try {
    const body = JSON.parse(raw) as { type?: unknown; token?: unknown } | null;
    return body?.type === "hello" && typeof body.token === "string" ? body.token.trim() : "";
  } catch {
    return "";
  }
}

export function openLiveSession(socket: LiveSocket, deps: LiveDeps) {
  let state: "waiting" | "checking" | "ready" | "closed" = "waiting";
  let release = () => {};
  let recheck: ReturnType<typeof setInterval> | undefined;

  const end = () => {
    if (state === "closed") return;
    state = "closed";
    clearTimeout(helloTimer);
    clearInterval(recheck);
    release();
  };
  const refuse = () => {
    end();
    socket.close();
  };
  const helloTimer = setTimeout(refuse, deps.helloTimeoutMs ?? 8000);

  return {
    async message(raw: string): Promise<void> {
      if (state === "closed") return;
      const token = helloToken(raw);
      // Exactly one hello is expected; anything else is not our client.
      if (state !== "waiting" || !token) return refuse();
      state = "checking";
      try {
        const customerId = await deps.customerIdForToken(token);
        // The browser may have left while the session was looked up.
        if ((state as string) === "closed") return;
        if (!customerId) return refuse();
        clearTimeout(helloTimer);
        release = deps.bind(customerId, socket);
        state = "ready";
        socket.send(JSON.stringify({ type: "ready" }));
        // Signing out elsewhere must also end an open connection.
        recheck = setInterval(() => {
          deps.sessionOpen(token).then(
            (open) => {
              if (!open) refuse();
            },
            () => refuse(),
          );
        }, deps.recheckMs ?? 60_000);
      } catch {
        refuse();
      }
    },
    end,
  };
}
