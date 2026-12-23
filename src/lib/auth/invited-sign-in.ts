import { createServerFn } from "@tanstack/react-start";

function emailOf(input: unknown) {
  const raw = input && typeof input === "object" ? (input as { email?: unknown }) : {};
  const email = typeof raw.email === "string" ? raw.email.trim().toLowerCase().slice(0, 254) : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Enter a valid email.");
  return email;
}

function passwordOf(input: unknown) {
  const raw = input && typeof input === "object" ? (input as { password?: unknown }) : {};
  const password = typeof raw.password === "string" ? raw.password : "";
  if (password.length < 8) throw new Error("Use at least 8 characters.");
  if (password.length > 128) throw new Error("Use at most 128 characters.");
  return password;
}

async function database() {
  const { getSql } = await import("@/lib/db");
  return getSql();
}

/** What this app and Zendesk know about an address. */
async function lookUp(email: string) {
  const sql = await database();
  const rows = await sql<{ proven: boolean; name: string }>`
    select "emailVerified" as proven, name from "user" where lower(email) = ${email} limit 1
  `;
  const { findZendeskInvite } = await import("./zendesk-invite");
  const invited = rows[0]?.proven ? null : await findZendeskInvite(email).catch(() => null);
  return { login: rows[0] ?? null, invited };
}

/**
 * `confirm: true` means the address still has to be proven with a mailed code
 * before it opens anything, whatever password was typed.
 */
export const signInWithInvitation = createServerFn({ method: "POST" })
  .validator((input: unknown) => ({ email: emailOf(input), password: passwordOf(input) }))
  .handler(async ({ data }) => {
    const { getRequestHeaders } = await import("@tanstack/react-start/server");
    const { auth } = await import("./server");
    try {
      await auth.api.signInEmail({
        body: { email: data.email, password: data.password, rememberMe: true },
        headers: getRequestHeaders(),
      });
      return { ok: true as const };
    } catch {
      const { login, invited } = await lookUp(data.email);
      if (login?.proven) throw new Error("Email or password is incorrect.");
      if (login || invited) return { ok: false as const, confirm: true as const };
      throw new Error("No account yet. Create one first.");
    }
  });

/** Mail a code, for a new account ("sign-up") or a new password ("password"). */
export const requestPortalCode = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = input && typeof input === "object" ? (input as { name?: unknown; purpose?: unknown }) : {};
    const purpose = raw.purpose === "sign-up" ? ("sign-up" as const) : ("password" as const);
    const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 120) : "";
    if (purpose === "sign-up" && name.length < 2) throw new Error("Enter your name.");
    return { email: emailOf(input), name, purpose };
  })
  .handler(async ({ data }) => {
    const { login, invited } = await lookUp(data.email);
    if (data.purpose === "sign-up" && login?.proven) throw new Error("That email already has an account. Sign in instead.");
    if (data.purpose === "password" && !login && !invited) throw new Error("This email is not registered.");

    const { CodeError, CodeJustSent, issueEmailCode } = await import("./email-code");
    const code = await issueEmailCode(await database(), data.email).catch((cause) => {
      if (cause instanceof CodeJustSent) return null;
      if (cause instanceof CodeError) throw new Error(cause.message);
      throw cause;
    });
    if (code === null) return { ok: true as const, justSent: true };
    // A rehearsal cannot send mail, so there the code goes to the server's log.
    if (import.meta.env.DEV || process.env.AUTH_LOG_CODES === "true") {
      console.log(`[auth] code for ${data.email}: ${code}`);
      return { ok: true as const, justSent: false };
    }
    const { sendZendeskCode } = await import("./zendesk-invite");
    try {
      await sendZendeskCode({ email: data.email, name: invited?.name || login?.name || data.name, id: invited?.id }, code);
    } catch (cause) {
      console.error("[auth] a code could not be sent:", cause instanceof Error ? cause.message : "unknown error");
      throw new Error("The code could not be sent. Try again later.");
    }
    return { ok: true as const, justSent: false };
  });

/** Trade a mailed code for an account with this password. */
export const confirmPortalCode = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = input && typeof input === "object" ? (input as { code?: unknown; name?: unknown }) : {};
    const code = typeof raw.code === "string" ? raw.code.replace(/\s/g, "") : "";
    if (!/^\d{6}$/.test(code)) throw new Error("Enter the 6-digit code from the email.");
    return { email: emailOf(input), password: passwordOf(input), code, name: typeof raw.name === "string" ? raw.name.trim().slice(0, 120) : "" };
  })
  .handler(async ({ data }) => {
    const { CodeError, redeemEmailCode } = await import("./email-code");
    await redeemEmailCode(await database(), data.email, data.code).catch((cause) => {
      if (cause instanceof CodeError) throw new Error(cause.message);
      throw cause;
    });
    const { login, invited } = await lookUp(data.email);
    const name = invited?.name || data.name || login?.name || data.email;
    const { provenUser } = await import("./proven-user.server");
    await provenUser({ email: data.email, name, password: data.password });
    if (!invited) await ensureZendeskEndUser(name, data.email);
    return { ok: true as const };
  });

/** Only for an address that was just proven: it is marked verified there. */
async function ensureZendeskEndUser(name: string, email: string) {
  try {
    const { zendeskSupportToken } = await import("./zendesk-invite");
    const token = await zendeskSupportToken();
    await fetch("https://managetechservicehelp.zendesk.com/api/v2/users.json", {
      method: "POST",
      headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ user: { name, email, role: "end-user", verified: true } }),
    });
  } catch {
    /* the portal account is already created */
  }
}
