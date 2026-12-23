/** Public addresses that have no page of their own. Served as 307 by a release. */
export const PUBLIC_REDIRECTS: Readonly<Record<string, string>> = {
  "/": "/production/signin",
  "/production": "/production/signin",
  "/login": "/production/signin",
  "/portal/login": "/production/signin",
  "/portal/register": "/production/signin",
  "/production/sign-in": "/production/signin",
  "/production/home": "/production/user-portal",
};

/** Where an address should send the browser, or null when it has its own page. */
export function publicRedirect(pathname: string): string | null {
  const path = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return Object.hasOwn(PUBLIC_REDIRECTS, path) ? PUBLIC_REDIRECTS[path] : null;
}
