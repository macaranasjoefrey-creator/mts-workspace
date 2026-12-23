/**
 * Better Auth for this app (server-only), served at `/api/auth/*`.
 *
 * - Staff and customers sign in with an email and password from this app's own
 *   database (`./invited-sign-in`).
 * - Google and Microsoft sign-in runs on Zendesk's own sign-in screen
 *   (`./zendesk-social`). Direct Google, Microsoft, Zendesk and Auth0 OAuth
 *   providers are registered only when their credentials are configured.
 * - With `VITE_AUTH_ENABLED=false` there is no sign-in and `requireUserId`
 *   returns a dev user. A built server refuses to start in that mode.
 *
 * NEVER import this from client code. The client uses `@/lib/auth/client`,
 * components read the user via `@/lib/auth/use-current-user`, and server
 * functions get a verified id via `@/lib/auth/middleware`.
 */
import { APIError } from "better-auth/api";
import { betterAuth } from "better-auth";
import { genericOAuth } from "better-auth/plugins";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { databaseUrl as resolveDatabaseUrl } from "../../../scripts/database-url.mjs";
import { ensureDbReady, getPglite } from "../db";
import { emailAndPasswordEnabled } from "./email-password";
import { pgliteDialect } from "./pglite-dialect";
import { PUBLIC_APP_ORIGIN } from "./public-origin";

// Development only: open the embedded database with this module.
void ensureDbReady();

/**
 * Development signing secret. It must outlive module reloads: the embedded
 * database and its sessions live on `globalThis`, so a new secret on every HMR
 * re-evaluation would sign everyone out. A process restart clears both.
 */
const globalAuthRef = globalThis as typeof globalThis & {
  __mtsDevAuthSecret__?: string;
};

export function authSigningSecret() {
  const configured = env("BETTER_AUTH_SECRET") ?? env("AUTH0_SECRET");
  if (configured) return configured;
  if (!import.meta.env.DEV) throw new Error("BETTER_AUTH_SECRET is not set.");
  globalAuthRef.__mtsDevAuthSecret__ ??= randomBytes(32).toString("hex");
  return globalAuthRef.__mtsDevAuthSecret__;
}

/** Read an env var, treating empty/whitespace as unset. */
const env = (key: string): string | undefined => {
  const value = process.env[key]?.trim();
  return value ? value : undefined;
};

/** True unless sign-in is switched off for local development. */
export const authConfigured = env("VITE_AUTH_ENABLED") !== "false";

const auth0Domain = env("AUTH0_DOMAIN")?.replace(/^https?:\/\//, "").replace(/\/$/, "");
const auth0ClientId = env("AUTH0_CLIENT_ID");
const auth0ClientSecret = env("AUTH0_CLIENT_SECRET");
const auth0Ready = Boolean(auth0Domain && auth0ClientId && auth0ClientSecret);

// Local `npm run dev` (port 8080). Browsers may send Origin as any of these for
// the same server — trusting only `localhost` rejects `127.0.0.1` and breaks
// email/password with "Invalid origin".
const LOCAL_DEV_ORIGINS: string[] = [
  "http://localhost:8080",
  "http://127.0.0.1:8080",
  "http://[::1]:8080",
];

// A deployed app signs people in on BETTER_AUTH_URL. Development derives the
// origin from the request instead.
const configuredOrigin = env("BETTER_AUTH_URL")?.replace(/\/+$/, "");
const baseURL = configuredOrigin ?? {
  allowedHosts: ["localhost", "127.0.0.1", "[::1]"],
  protocol: "auto" as const,
  fallback: "http://localhost:8080",
};

// Origins Better Auth accepts on credentialed POSTs (sign-up/sign-in, etc.).
// Missing entries here surface as FORBIDDEN "Invalid origin".
const trustedOrigins: string[] = [
  PUBLIC_APP_ORIGIN,
  ...(configuredOrigin ? [configuredOrigin] : []),
  ...(import.meta.env.DEV ? LOCAL_DEV_ORIGINS : []),
];

const databaseUrl = resolveDatabaseUrl();

// Better Auth persists to the same database as app data. Its schema is
// `migrations/0001_auth.sql`.
function postgresPool(connectionString: string) {
  const pool = new Pool({ connectionString });
  // Without a listener, a dropped idle connection would end the process.
  pool.on("error", (err) => console.error("[auth] idle connection lost:", err.message));
  return pool;
}

const database = databaseUrl
  ? postgresPool(databaseUrl)
  : { dialect: pgliteDialect(() => getPglite()), type: "postgres" as const };

/**
 * Cookie names keep their original `grok-auth` prefix on purpose: renaming them
 * would sign out every existing user.
 */
export const SESSION_TOKEN_COOKIE = "__Host-grok-auth.session_token";

const auth0OAuthConfig = auth0Ready
  ? [
      {
        providerId: "auth0",
        clientId: auth0ClientId as string,
        clientSecret: auth0ClientSecret as string,
        authorizationUrl: `https://${auth0Domain}/authorize`,
        tokenUrl: `https://${auth0Domain}/oauth/token`,
        userInfoUrl: `https://${auth0Domain}/userinfo`,
        scopes: ["openid", "profile", "email"],
        pkce: true,
      },
    ]
  : [];

const zendeskSubdomain = env("ZENDESK_SUBDOMAIN");
const zendeskClientId = (() => {
  const id = env("ZENDESK_OAUTH_CLIENT_ID");
  if (!id) return undefined;
  return id === "mts-portal" || id === "mtsportal" || id === "manage_tech_service" ? "managetech" : id;
})();
const zendeskClientSecret = env("ZENDESK_OAUTH_CLIENT_SECRET");
const zendeskReady = Boolean(zendeskSubdomain && zendeskClientId && zendeskClientSecret);

const zendeskOAuthConfig = zendeskReady
  ? [
      {
        providerId: "zendesk",
        clientId: zendeskClientId as string,
        clientSecret: zendeskClientSecret as string,
        authorizationUrl: `https://${zendeskSubdomain}.zendesk.com/oauth/authorizations/new`,
        tokenUrl: `https://${zendeskSubdomain}.zendesk.com/oauth/tokens`,
        scopes: ["read", "write"],
        authentication: "post" as const,
        overrideUserInfo: true,
        getUserInfo: async (tokens: { accessToken?: string }) => {
          if (!tokens.accessToken || !zendeskSubdomain) return null;
          const response = await fetch(`https://${zendeskSubdomain}.zendesk.com/api/v2/users/me.json`, {
            headers: { Authorization: `Bearer ${tokens.accessToken}`, Accept: "application/json" },
          });
          if (!response.ok) return null;
          const body = (await response.json()) as {
            user?: { id?: number | string; name?: string; email?: string; active?: boolean; suspended?: boolean; verified?: boolean };
          };
          const user = body.user;
          if (!user?.id || !user.email || user.suspended || user.active === false || user.verified === false) return null;
          return {
            id: String(user.id),
            name: user.name || user.email,
            email: user.email,
            emailVerified: true,
          };
        },
      },
    ]
  : [];

const microsoftTenant = env("MICROSOFT_TENANT_ID") || "common";
const customerOAuthConfigs = [
  ...(env("GOOGLE_CLIENT_ID") && env("GOOGLE_CLIENT_SECRET")
    ? [
        {
          providerId: "google",
          clientId: env("GOOGLE_CLIENT_ID") as string,
          clientSecret: env("GOOGLE_CLIENT_SECRET") as string,
          authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
          tokenUrl: "https://oauth2.googleapis.com/token",
          userInfoUrl: "https://openidconnect.googleapis.com/v1/userinfo",
          scopes: ["openid", "email", "profile"],
          pkce: true,
          authorizationUrlParams: { prompt: "select_account" },
        },
      ]
    : []),
  ...(env("MICROSOFT_CLIENT_ID") && env("MICROSOFT_CLIENT_SECRET")
    ? [
        {
          providerId: "microsoft",
          clientId: env("MICROSOFT_CLIENT_ID") as string,
          clientSecret: env("MICROSOFT_CLIENT_SECRET") as string,
          authorizationUrl: `https://login.microsoftonline.com/${microsoftTenant}/oauth2/v2.0/authorize`,
          tokenUrl: `https://login.microsoftonline.com/${microsoftTenant}/oauth2/v2.0/token`,
          userInfoUrl: "https://graph.microsoft.com/oidc/userinfo",
          scopes: ["openid", "profile", "email"],
          pkce: true,
          authorizationUrlParams: { prompt: "select_account" },
        },
      ]
    : []),
];

const oauthConfigs = [...customerOAuthConfigs, ...zendeskOAuthConfig, ...auth0OAuthConfig];
const oauthPlugin = oauthConfigs.length ? genericOAuth({ config: oauthConfigs }) : null;

export const auth = betterAuth({
  baseURL,
  secret: authSigningSecret(),
  database,

  // CSRF / origin check for credentialed auth POSTs.
  trustedOrigins,

  // Encrypt OAuth tokens at rest. A provider login joins the existing user with
  // the same email only if the provider says it checked the address and this app
  // has proof too. No provider is trusted without that: some let an account
  // carry any address its owner types in.
  account: {
    encryptOAuthTokens: true,
    accountLinking: { enabled: true, trustedProviders: [], requireLocalEmailVerified: true },
  },

  // Cache the session in the short-lived signed `session_data` cookie so reads
  // (incl. the client's `/get-session`) skip the DB.
  session: {
    expiresIn: 60 * 60 * 24 * 400,
    updateAge: 60 * 60 * 24,
    cookieCache: { enabled: true, maxAge: 300 },
  },

  // Password accounts are created only by `provenUser`, after a mailed code, so
  // the library's own sign-up endpoint stays off.
  ...(emailAndPasswordEnabled
    ? { emailAndPassword: { enabled: true, disableSignUp: true, requireEmailVerification: true } }
    : {}),
  databaseHooks: {
    user: {
      create: {
        before: async (user: { email?: string | null }) => {
          const email = user.email?.trim().toLowerCase() || "";
          if (!email.includes("@")) {
            throw new APIError("BAD_REQUEST", { message: "Enter a valid email." });
          }
        },
        after: async (user: { email?: string | null; name?: string | null; emailVerified?: boolean | null }) => {
          const email = user.email?.trim().toLowerCase() || "";
          if (!email.includes("@") || !user.emailVerified) return;
          const { ensureCustomer } = await import("./proven-user.server");
          await ensureCustomer(email, user.name?.trim() || email).catch(() => undefined);
        },
      },
    },
    session: {
      create: {
        // The rest of the app takes a session's email as who someone is, down to
        // staff roles. Every way of signing in ends here, so this is where an
        // address nobody has proven stops.
        before: async (session: { userId: string }) => {
          const { getSql } = await import("../db");
          const sql = await getSql();
          const rows = await sql<{ proven: boolean }>`select "emailVerified" as proven from "user" where id = ${session.userId}`;
          if (!rows[0]?.proven) throw new APIError("FORBIDDEN", { message: "Confirm your email address first." });
        },
      },
    },
  },

  // `__Host-` cookies: the browser refuses any same-named cookie that carries a
  // `Domain` attribute, so a sibling subdomain cannot plant a session cookie on
  // this app. `__Host-` requires Secure + Path=/ + no Domain; Better Auth
  // otherwise uses `__Secure-`, so we drop its auto prefix and set Secure + the
  // names ourselves. (Browsers allow Secure cookies on `http://localhost`.)
  advanced: {
    useSecureCookies: false,
    defaultCookieAttributes: { secure: true, sameSite: "lax", path: "/" },
    cookies: {
      session_token: { name: SESSION_TOKEN_COOKIE },
      session_data: { name: "__Host-grok-auth.session_data" },
      account_data: { name: "__Host-grok-auth.account_data" },
      dont_remember: { name: "__Host-grok-auth.dont_remember" },
    },
  },

  plugins: [
    ...(oauthPlugin ? [oauthPlugin] : []),

    // Bridges Better Auth's Set-Cookie into TanStack Start responses. MUST be
    // last so it runs after every other plugin's hooks.
    tanstackStartCookies(),
  ],
});
