import { defineWebSocketHandler } from "nitro";
import { openPortalLiveSession } from "../../../src/lib/portal/live-auth";
import { MAX_LIVE_MESSAGE, liveOriginAllowed } from "../../../src/lib/portal/live-session";

type Session = ReturnType<typeof openPortalLiveSession>;

const sessions = new Map<string, Session & { close: () => void }>();

/** Drop every connection, for shutdown. Browsers reconnect on their own. */
export function closeLiveSessions() {
  for (const session of sessions.values()) session.close();
}

/** `/api/live` in a release. The dev server has its own copy in vite.config.ts. */
export default defineWebSocketHandler({
  upgrade(request) {
    if (!liveOriginAllowed(request.headers.get("origin"), request.headers.get("host"))) {
      return new Response("Forbidden\n", { status: 403 });
    }
  },
  open(peer) {
    // The adapter accepts 100 MB messages by default and has no setting for it
    // here. A hello is under 4 KB, so cap what an anonymous client can send.
    const receiver = (peer.websocket as { _receiver?: { _maxPayload?: number } })._receiver;
    if (receiver) receiver._maxPayload = MAX_LIVE_MESSAGE;
    const close = () => peer.close();
    const session = openPortalLiveSession({ send: (data) => void peer.send(data), close });
    sessions.set(peer.id, { ...session, close });
  },
  async message(peer, message) {
    await sessions.get(peer.id)?.message(message.text());
  },
  close(peer) {
    sessions.get(peer.id)?.end();
    sessions.delete(peer.id);
  },
  error(peer) {
    sessions.get(peer.id)?.end();
    sessions.delete(peer.id);
  },
});
