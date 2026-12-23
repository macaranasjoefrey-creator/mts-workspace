import { genericOAuthClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import { runSignOut } from "../../../scripts/sign-out-plan.mjs";

/**
 * Better Auth client (browser-side). Talks to this app's own Better Auth at
 * same-origin `/api/auth/*`, authenticated by an HttpOnly session cookie.
 *
 * To sign out call `signOut()` below, NOT `authClient.signOut()`: the raw call
 * resolves with `{ error }` instead of rejecting, so a failure goes unnoticed.
 */
export const authClient = createAuthClient({ plugins: [genericOAuthClient()] });

/** True unless sign-in is switched off for local development. */
export const authEnabled = import.meta.env.VITE_AUTH_ENABLED !== "false";

/**
 * End the session, then redirect. Sequencing lives in
 * `scripts/sign-out-plan.mjs` so it can be unit-tested.
 *
 * **Rejects if the server never confirms.** The session is an HttpOnly cookie
 * only the server can clear, so redirecting anyway would report a sign-out that
 * did not happen. Callers must catch it and let the person retry.
 */
export async function signOut(redirectTo = "/"): Promise<void> {
  await runSignOut({
    requestSignOut: async () => {
      const { error } = await authClient.signOut();
      if (error) throw new Error(error.message ?? "Sign-out failed");
    },
    redirect: () => {
      window.location.href = redirectTo;
    },
  });
}
