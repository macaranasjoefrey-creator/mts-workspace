import { hashPassword } from "better-auth/crypto";
import { getSql } from "../db";
import { auth } from "./server";

/**
 * Find or create the login for an email address the caller has just proven, by a
 * mailed code or through an identity provider.
 *
 * A login whose address was never proven may have been made by somebody else, in
 * advance, with a password they know. So the first proof throws away everything
 * that login collected: passwords, linked accounts and sessions.
 */
export async function provenUser(input: { email: string; name: string; password?: string }) {
  const email = input.email.trim().toLowerCase();
  const name = input.name.trim() || email;
  const sql = await getSql();
  const { internalAdapter } = await auth.$context;

  let user = (await internalAdapter.findUserByEmail(email))?.user;
  if (!user) {
    user = await internalAdapter.createUser({ email, name, emailVerified: true });
    if (!user) throw new Error("The account could not be created.");
  } else if (!user.emailVerified) {
    await sql`delete from account where "userId" = ${user.id}`;
    await endSessions(user.id, email);
    user = await internalAdapter.updateUser(user.id, { emailVerified: true, name });
    await ensureCustomer(email, name);
  }

  if (input.password) {
    const password = await hashPassword(input.password);
    const accounts = await internalAdapter.findAccounts(user.id);
    if (accounts.some((account: { providerId: string }) => account.providerId === "credential")) {
      await internalAdapter.updatePassword(user.id, password);
    } else {
      await internalAdapter.linkAccount({ userId: user.id, providerId: "credential", accountId: user.id, password });
    }
    // A new password ends whatever was signed in with the old one.
    await endSessions(user.id, email);
  }
  return user;
}

async function endSessions(userId: string, email: string) {
  const sql = await getSql();
  await sql`delete from session where "userId" = ${userId}`;
  await sql`
    update portal_sessions set revoked_at = now()
    where revoked_at is null
      and shop_customer_id in (select id from shop_customers where lower(email) = ${email})
  `;
  await sql`update shop_customers set session_token = '', session_expires = now() where lower(email) = ${email}`;
}

/** Every proven login has a customer record. An existing one keeps its own details. */
export async function ensureCustomer(email: string, name: string) {
  const sql = await getSql();
  await sql`
    insert into shop_customers (email, name, password_hash, role_id, email_verified, grant_shop)
    values (${email}, ${name}, ${crypto.randomUUID()}, 'buyer', true, true)
    on conflict (email) do update set
      name = case when shop_customers.name = '' then excluded.name else shop_customers.name end,
      email_verified = true,
      grant_shop = true
  `;
}
