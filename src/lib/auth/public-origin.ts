/** The production site, for links that must always name it (shared images, mail). */
export const CANONICAL_APP_ORIGIN = "https://portal.managetechservice.com";

/**
 * The origin this server is reached on: BETTER_AUTH_URL when set, so a test
 * hostname gets its own sign-in redirects, otherwise the production site.
 * Server-only: the browser has no BETTER_AUTH_URL.
 */
export function publicAppOrigin(env: Record<string, string | undefined> = process.env): string {
  const configured = (env.BETTER_AUTH_URL ?? "").trim().replace(/\/+$/, "");
  if (!configured) return CANONICAL_APP_ORIGIN;
  try {
    const url = new URL(configured);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : CANONICAL_APP_ORIGIN;
  } catch {
    return CANONICAL_APP_ORIGIN;
  }
}

/** Public site Google and Microsoft (through Zendesk) must redirect back to. */
export const PUBLIC_APP_ORIGIN = publicAppOrigin();
