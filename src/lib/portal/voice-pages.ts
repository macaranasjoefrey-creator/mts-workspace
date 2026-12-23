export const PORTAL = "/production/user-portal";
export const SUPPORT_REQUEST_PATH = `${PORTAL}/tickets/new`;

export function isSupportRequestPath(pathname: string) {
  return pathname === SUPPORT_REQUEST_PATH;
}

/** Pages the agent can open by name, and what each is for. */
export const VOICE_PAGES: Record<string, { path: string; about: string }> = {
  home: { path: PORTAL, about: "Overview of the account: open tickets, recent orders, notices." },
  tickets: { path: `${PORTAL}/tickets`, about: "All support tickets and their status." },
  "new-ticket": { path: `${PORTAL}/tickets/new`, about: "Form to open a support ticket." },
  shop: {
    path: `${PORTAL}/shop`,
    about: "Equipment catalog with search; add products to the cart.",
  },
  cart: {
    path: `${PORTAL}/checkout`,
    about: "Cart and checkout; the customer places the order here.",
  },
  orders: { path: `${PORTAL}/orders`, about: "Orders, shipping and tracking." },
  billing: { path: `${PORTAL}/billing`, about: "Invoices and payments due." },
  services: {
    path: `${PORTAL}/my-services`,
    about: "Services the account has and can order (phone, network, wiring).",
  },
  quotes: { path: `${PORTAL}/quotes`, about: "Quotes waiting for a decision." },
  complaints: { path: `${PORTAL}/complaints`, about: "Complaints filed and their status." },
  notifications: { path: `${PORTAL}/notifications`, about: "Notices from MTS." },
  organization: { path: `${PORTAL}/organization`, about: "Company details." },
  account: { path: `${PORTAL}/account`, about: "Profile: name, phone, password, email." },
  campaigns: { path: `${PORTAL}/campaigns`, about: "Current offers." },
};

const PAGE_ALIASES: Record<string, string> = {
  portal: "home",
  dashboard: "home",
  main: "home",
  ticket: "tickets",
  support: "tickets",
  "my-tickets": "tickets",
  "open-ticket": "tickets",
  "open-tickets": "tickets",
  order: "orders",
  "my-orders": "orders",
  profile: "account",
  settings: "account",
  "my-account": "account",
  details: "account",
  "your-details": "account",
  notification: "notifications",
  alerts: "notifications",
};

export function resolveVoicePagePath(value: string) {
  const name = value
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, "")
    .replace(/(?:[\s-]+)page$/, "")
    .replace(/[\s_]+/g, "-");
  return VOICE_PAGES[PAGE_ALIASES[name] || name]?.path;
}

export function resolveVoicePortalUrl(value: string, origin: string) {
  let url: URL;
  try {
    url = new URL(value, origin);
  } catch {
    return undefined;
  }
  if (url.origin !== origin || url.username || url.password || url.search || url.hash) return;

  const path = url.pathname.replace(/\/+$/, "") || "/";
  const portalPath = path.startsWith(`${PORTAL}/`) ? path.slice(PORTAL.length + 1) : path;
  const mapped =
    path === PORTAL
      ? VOICE_PAGES.home.path
      : Object.values(VOICE_PAGES).find((page) => page.path === path)?.path ||
        resolveVoicePagePath(portalPath.replace(/^\/+/, ""));
  return mapped;
}
