import { getSql } from "@/lib/db";
import { bindLiveSocket } from "./live";
import { openLiveSession, type LiveSocket } from "./live-session";
import { customerBySession, sessionIsOpen } from "./sessions";

export async function customerIdForShopToken(token: string) {
  const value = token.trim().slice(0, 80);
  if (!value) return 0;
  const sql = await getSql();
  const row = await customerBySession(sql, value);
  const id = Number(row?.id ?? 0);
  return Number.isFinite(id) ? id : 0;
}

/** A live connection checked against the portal's own sessions. */
export function openPortalLiveSession(socket: LiveSocket) {
  return openLiveSession(socket, {
    customerIdForToken: customerIdForShopToken,
    sessionOpen: async (token) => sessionIsOpen(await getSql(), token),
    bind: bindLiveSocket,
  });
}
