// @ts-check
/**
 * The sign-out sequence used by `src/lib/auth/client.ts`, kept as a pure module
 * so it can be unit-tested.
 *
 * The session rides an HttpOnly `__Host-` cookie that JS cannot delete. Only a
 * completed sign-out response clears it, and `session.cookieCache` would keep
 * answering `/get-session` for minutes afterwards. Redirecting on a timeout
 * would show "signed out" while the session is still live, so an unconfirmed
 * sign-out fails loudly instead.
 */

/** A sign-out still unanswered after this long is not going to land. */
export const SIGN_OUT_TIMEOUT_MS = 10_000;

/**
 * Run `start()` but give up after `timeoutMs`, reporting which happened. Never
 * rejects — callers decide what a failure means.
 * @param {() => unknown} start
 * @param {number} timeoutMs
 * @returns {Promise<"ok" | "failed" | "timeout">}
 */
export function settleWithin(start, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), timeoutMs);
    /** @param {"ok" | "failed"} outcome */
    const done = (outcome) => {
      clearTimeout(timer);
      resolve(outcome);
    };
    try {
      Promise.resolve(start()).then(
        () => done("ok"),
        () => done("failed"),
      );
    } catch {
      done("failed");
    }
  });
}

/**
 * End the session, then redirect. Throws, without redirecting, when the server
 * did not confirm.
 * @param {{ requestSignOut: () => unknown, redirect: () => void, timeoutMs?: number }} steps
 * @returns {Promise<void>}
 */
export async function runSignOut({ requestSignOut, redirect, timeoutMs = SIGN_OUT_TIMEOUT_MS }) {
  const outcome = await settleWithin(requestSignOut, timeoutMs);
  if (outcome !== "ok") {
    throw new Error(
      outcome === "timeout"
        ? "Sign-out timed out — you are still signed in. Please try again."
        : "Sign-out failed — you are still signed in. Please try again.",
    );
  }
  redirect();
}
