import { createHash, timingSafeEqual } from "node:crypto";

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * Whether a scheduled-job request carries the right bearer token. A missing
 * server secret refuses everyone: an unset variable must not open the route.
 */
export function jobRequestAllowed(header: string | null, secret: string | undefined): boolean {
  const expected = (secret ?? "").trim();
  if (!expected) return false;
  // Digests give both sides the same length, which timingSafeEqual requires.
  return timingSafeEqual(digest(header ?? ""), digest(`Bearer ${expected}`));
}
