import { AccessToken, RoomAgentDispatch, RoomConfiguration } from "livekit-server-sdk";
import { getSql } from "@/lib/db";
import { signCallGrant } from "./call-grant";
import { runtimeEnvValue } from "./runtime-env.server";
import { customerBySession } from "./sessions";

type Row = Record<string, unknown>;

function text(row: Row | undefined, key: string) {
  const value = row?.[key];
  return value == null ? "" : String(value);
}

function number(row: Row | undefined, key: string) {
  const value = Number(row?.[key] ?? 0);
  return Number.isFinite(value) ? value : 0;
}

export async function mintSarahCall(sessionToken: string) {
  const url = runtimeEnvValue("LIVEKIT_URL");
  const apiKey = runtimeEnvValue("LIVEKIT_API_KEY");
  const apiSecret = runtimeEnvValue("LIVEKIT_API_SECRET");
  // Plain ws:// only to this machine, for development.
  if (!/^(wss:\/\/|ws:\/\/(localhost|127\.0\.0\.1)[:/])/.test(url) || !apiKey || !apiSecret) throw new Error("Sarah's phone line is not configured.");
  const sql = await getSql();
  const customer = await customerBySession(sql, sessionToken);
  if (!customer) throw new Error("Sign in again, then call Sarah.");
  const id = number(customer, "id");
  const email = text(customer, "email").trim().toLowerCase();
  const name = text(customer, "name").trim() || email;
  if (!id || !email) throw new Error("This account cannot start a support call.");
  const business = text(customer, "business_name").trim();
  const orgId = number(customer, "organization_id");
  const org = orgId ? await sql<Row>`select name from organizations where id = ${orgId} limit 1` : [];
  const company = text(org[0], "name").trim() || business;
  // The agent's only key to the API: this customer, this call.
  const callKey = signCallGrant({ customerId: id, email });
  const room = `mts-support-${crypto.randomUUID()}`;
  const token = new AccessToken(apiKey, apiSecret, {
    identity: `customer-${id}`,
    name,
    ttl: "15m",
    metadata: JSON.stringify({ email }),
  });
  token.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: true });
  token.roomConfig = new RoomConfiguration({
    agents: [
      new RoomAgentDispatch({
        agentName: "mts-agent",
        metadata: JSON.stringify({ mts_customer_id: id, email, name, company, mts_call_key: callKey }),
      }),
    ],
  });
  return { serverUrl: url, token: await token.toJwt() };
}

export function liveKitCallConfigured() {
  return Boolean(
    runtimeEnvValue("LIVEKIT_URL") &&
      runtimeEnvValue("LIVEKIT_API_KEY") &&
      runtimeEnvValue("LIVEKIT_API_SECRET"),
  );
}
