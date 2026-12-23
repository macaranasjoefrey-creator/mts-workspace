import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isSupportRequestPath,
  resolveVoicePagePath,
  resolveVoicePortalUrl,
} from "./voice-pages.ts";

test("support request submission is scoped to the customer new-ticket page", () => {
  assert.equal(isSupportRequestPath("/production/user-portal/tickets/new"), true);
  assert.equal(isSupportRequestPath("/production/user-portal/tickets"), false);
  assert.equal(isSupportRequestPath("/production/admin-portal/tickets/new"), false);
});

test("spoken ticket and order page names resolve in the caller's portal", () => {
  assert.equal(resolveVoicePagePath("ticket page"), "/production/user-portal/tickets");
  assert.equal(resolveVoicePagePath("Tickets"), "/production/user-portal/tickets");
  assert.equal(resolveVoicePagePath("order page"), "/production/user-portal/orders");
  assert.equal(resolveVoicePagePath("Orders page"), "/production/user-portal/orders");
});

test("page resolver keeps other portal shortcuts and rejects unknown pages", () => {
  assert.equal(resolveVoicePagePath("portal"), "/production/user-portal");
  assert.equal(resolveVoicePagePath("new ticket"), "/production/user-portal/tickets/new");
  assert.equal(resolveVoicePagePath("my tickets"), "/production/user-portal/tickets");
  assert.equal(resolveVoicePagePath("your details"), "/production/user-portal/account");
  assert.equal(resolveVoicePagePath("alerts"), "/production/user-portal/notifications");
  assert.equal(resolveVoicePagePath("admin page"), undefined);
});

test("browser URLs resolve only to current-origin portal pages", () => {
  const origin = "http://localhost:8080";
  assert.equal(
    resolveVoicePortalUrl(`${origin}/production/user-portal/tickets`, origin),
    "/production/user-portal/tickets",
  );
  assert.equal(resolveVoicePortalUrl("/orders", origin), "/production/user-portal/orders");
  assert.equal(resolveVoicePortalUrl("https://example.com/orders", origin), undefined);
  assert.equal(resolveVoicePortalUrl("/production/admin-portal/tickets", origin), undefined);
  assert.equal(resolveVoicePortalUrl("/unknown", origin), undefined);
  assert.equal(resolveVoicePortalUrl("/orders?redirect=/admin", origin), undefined);
});
