import { createServerFn } from "@tanstack/react-start";
import { publishLive } from "@/lib/portal/live";
import { singleFlight } from "@/lib/portal/single-flight";
import { DEFAULT_EMAIL_SIGNATURE, htmlMailTemplate, signatureHtml, textMailTemplate } from "@/lib/portal/email-signature";
import { ORDER_MENU } from "@/lib/portal/order-menu";
import { customerCanFill } from "@/lib/portal/zendesk-field-types";
import { authMiddleware } from "@/lib/auth/middleware";
import { getSql, type Sql } from "@/lib/db";
import { storeSlug } from "./format";
import { ticketViewClause } from "./ticket-views";
import { summarizeIntake } from "./smart-ticket-ai";
import { validateContact, validateIntakeDetails, intakeDetailLines, intakeDetailTags } from "./smart-ticket-fields";
import { classifyIntake, needsDevice, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, ACCEPTED_ATTACHMENT_TYPES, type SmartAttachment, type SmartIntake } from "./smart-ticket";
import { suggestIntakeRouting } from "./routing";
import { deleteOrderRecords, importDeskOrders, pushBillingAddress, pushOrder, pushProduct, refreshCustomerCatalog, alignCatalog, syncBillingAddress, syncCommerce } from "./zendesk-commerce";
import { commentIsPublic, unpaidCardStatus, verificationDecision } from "./security";
import {
  ALTERNATIVE_PORTAL,
  alternativeMode,
  createAlternativeCheckout,
  envAlternative,
  loadAlternativeCreds,
  probeAlternative,
  refreshAlternativePayment,
} from "./alternative";
import { conversationsConfig, deliverZendeskMail, ensureConversationRecord, listConversationMessages, postBusinessConversationMessage, postConversationMessage, testConversations, upsertConversationUser } from "./zendesk-conversations";
import { mtsAuthPublic } from "./mts-oauth";
import { lookupAwb } from "./ups";
import { customerBySession, listCustomerSessions, openCustomerSession, revokeCurrentCustomerSession, revokeCustomerSession, revokeOtherCustomerSessions } from "./sessions";
import {
  dueJobs,
  enqueueJob,
  finishJob,
  invoiceAttachment,
  ensureSellableStock,
  orderEvents,
  rebalanceHold,
  recordEvent,
  resendStoredEmail,
  reserveOrder,
  resolveMail,
  sendOrderEmail,
  setInventory,
} from "./commerce";
import type {
  Actor,
  Audit,
  Customer,
  Dashboard,
  Integration,
  Named,
  Notice,
  Order,
  OrderDraft,
  OrderItem,
  Org,
  OrgDetail,
  PeopleData,
  Payments,
  Policy,
  PortalAccess,
  PortalSession,
  ServiceItem,
  ServiceRequest,
  PortalTicket,
  Product,
  Role,
  ShellInfo,
  ShopAccount,
  ShopCheckoutInfo,
  ShopCustomer,
  ShopOrder,
  Staff,
  Storefront,
  Ticket,
  TicketDetail,
  TicketFilter,
  TicketForm,
  TicketList,
  UserRequest,
} from "./types";

type Row = Record<string, unknown>;

function s(row: Row, key: string) {
  const value = row[key];
  if (value == null) return "";
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function n(row: Row, key: string) {
  const value = row[key];
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return 0;
}

function b(row: Row, key: string) {
  const value = row[key];
  return value === true || value === "t" || value === "true" || value === 1;
}

function nid(row: Row, key: string): number | null {
  if (row[key] == null || row[key] === "") return null;
  const value = n(row, key);
  return Number.isFinite(value) ? value : null;
}

function tagsOf(value: string) {
  return value
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function asRole(value: string): Role {
  if (value === "owner" || value === "admin" || value === "agent" || value === "viewer") return value;
  return "agent";
}

function obj(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object") return {};
  return input as Record<string, unknown>;
}

function str(value: unknown, max = 500) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, max);
}

function flag(value: unknown, fallback = false) {
  return typeof value === "boolean" ? value : fallback;
}

function intish(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
    return Math.trunc(Number(value));
  }
  return null;
}

function mapActor(row: Row): Actor {
  const organizationName = s(row, "organization_name");
  return {
    userId: s(row, "user_id"),
    name: s(row, "name"),
    email: s(row, "email"),
    role: asRole(s(row, "role")),
    organizationId: nid(row, "organization_id"),
    organizationName: organizationName || null,
    active: b(row, "active"),
  };
}

function mapTicket(row: Row): Ticket {
  return {
    id: n(row, "id"),
    zendeskId: s(row, "zendesk_id"),
    subject: s(row, "subject"),
    status: s(row, "status"),
    priority: s(row, "priority"),
    category: s(row, "category"),
    organizationId: nid(row, "organization_id"),
    organizationName: s(row, "organization_name"),
    requesterName: s(row, "requester_name"),
    requesterEmail: s(row, "requester_email"),
    assignee: s(row, "assignee"),
    tags: tagsOf(s(row, "tags")),
    viewLabel: s(row, "view_label"),
    ticketType: s(row, "ticket_type"),
    groupName: s(row, "group_name"),
    channel: s(row, "channel"),
    externalId: s(row, "external_id"),
    createdAt: s(row, "created_at"),
    updatedAt: s(row, "updated_at"),
  };
}

function mapOrg(row: Row): Org {
  return {
    id: n(row, "id"),
    name: s(row, "name"),
    domain: s(row, "domain"),
    industry: s(row, "industry"),
    phone: s(row, "phone"),
    address: s(row, "address"),
    zendeskOrgId: s(row, "zendesk_org_id"),
    notes: s(row, "notes"),
    details: s(row, "details"),
    tags: s(row, "tags"),
    externalId: s(row, "external_id"),
    sharedTickets: b(row, "shared_tickets"),
    sharedComments: b(row, "shared_comments"),
    portalAccess: b(row, "portal_access"),
    orderingEnabled: b(row, "ordering_enabled"),
    userRequestsEnabled: b(row, "user_requests_enabled"),
    approvalRequired: b(row, "approval_required"),
    createdAt: s(row, "created_at"),
    userCount: n(row, "user_count"),
    openTickets: n(row, "open_tickets"),
    orderCount: n(row, "order_count"),
  };
}

function mapCustomer(row: Row): Customer {
  return {
    id: n(row, "id"),
    organizationId: nid(row, "organization_id"),
    organizationName: s(row, "organization_name"),
    name: s(row, "name"),
    email: s(row, "email"),
    title: s(row, "title"),
    permissionLevel: s(row, "permission_level") || "regular",
    canOrder: b(row, "can_order"),
    canRequestUsers: b(row, "can_request_users"),
    canApproveOrders: b(row, "can_approve_orders"),
    active: b(row, "active"),
    zendeskUserId: s(row, "zendesk_user_id"),
    createdAt: s(row, "created_at"),
    source: s(row, "source") === "shop" ? "shop" : s(row, "source") === "portal" ? "portal" : "company",
    staffUserId: s(row, "staff_user_id"),
    phone: s(row, "phone"),
    orderCount: n(row, "order_count"),
    lastOrderId: nid(row, "last_order_id"),
    lastOrderStatus: s(row, "last_order_status"),
    ticketId: nid(row, "ticket_id"),
    zendeskTicketId: s(row, "zendesk_ticket_id"),
    payLater: b(row, "pay_later"),
  };
}

function mapOrder(row: Row, items: OrderItem[] = []): Order {
  const id = n(row, "id");
  return {
    id,
    number: `MT-${1000 + id}`,
    organizationId: n(row, "organization_id"),
    organizationName: s(row, "organization_name"),
    customerUserId: nid(row, "customer_user_id"),
    customerName: s(row, "customer_name"),
    customerEmail: s(row, "customer_email"),
    status: s(row, "status"),
    ticketId: nid(row, "ticket_id"),
    zendeskTicketId: s(row, "zendesk_ticket_id"),
    ticketSubject: s(row, "ticket_subject"),
    notes: s(row, "notes"),
    approvalNote: s(row, "approval_note"),
    processingNote: s(row, "processing_note"),
    createdAt: s(row, "created_at"),
    updatedAt: s(row, "updated_at"),
    totalCents: n(row, "total_cents"),
    paymentMethod: s(row, "payment_method"),
    paymentUrl: s(row, "payment_url"),
    paymentStatus: s(row, "payment_status"),
    shipName: s(row, "ship_name"),
    shipEmail: s(row, "ship_email"),
    shipPhone: s(row, "ship_phone"),
    shipAddress: s(row, "ship_address"),
    shipCity: s(row, "ship_city"),
    shipRegion: s(row, "ship_region"),
    shipPostal: s(row, "ship_postal"),
    shipCountry: s(row, "ship_country"),
    shippingMethod: s(row, "shipping_method"),
    shippingCents: n(row, "shipping_cents"),
    shipmentStatus: s(row, "shipment_status") || "unfulfilled",
    trackingNumber: s(row, "tracking_number"),
    trackingCarrier: s(row, "tracking_carrier"),
    itemCount: n(row, "item_count") || items.reduce((sum, item) => sum + item.quantity, 0),
    items,
    events: [],
  };
}

function mapItem(row: Row): OrderItem {
  return {
    id: n(row, "id"),
    productId: nid(row, "product_id"),
    productName: s(row, "product_name"),
    sku: s(row, "sku"),
    quantity: n(row, "quantity"),
    unitPriceCents: n(row, "unit_price_cents"),
  };
}

function mapProduct(row: Row): Product {
  return {
    id: n(row, "id"),
    sku: s(row, "sku"),
    name: s(row, "name"),
    category: s(row, "category"),
    description: s(row, "description"),
    specs: s(row, "specs"),
    priceCents: n(row, "price_cents"),
    imageUrl: s(row, "image_url"),
    images: [],
    stock: n(row, "stock"),
    available: b(row, "available"),
    visibility: s(row, "visibility") || "all",
  };
}

async function attachImages(sql: Sql, products: Product[]) {
  if (!products.length) return products;
  const rows = await sql<Row>`select product_id, url from product_images order by product_id, sort_order, id`;
  const grouped = new Map<number, string[]>();
  for (const row of rows) {
    const id = n(row, "product_id");
    const list = grouped.get(id) ?? [];
    const url = s(row, "url");
    if (url) list.push(url);
    grouped.set(id, list);
  }
  return products.map((product) => {
    const stored = grouped.get(product.id) ?? [];
    const images = stored.length ? stored : product.imageUrl ? [product.imageUrl] : [];
    const imageUrl = product.imageUrl && images.includes(product.imageUrl) ? product.imageUrl : images[0] ?? "";
    return { ...product, imageUrl, images };
  });
}

async function replaceImages(sql: Sql, productId: number, images: string[]) {
  await sql`delete from product_images where product_id = ${productId}`;
  for (let index = 0; index < images.length; index += 1) {
    await sql`insert into product_images (product_id, url, sort_order) values (${productId}, ${images[index]}, ${index})`;
  }
}

function mapForm(row: Row): TicketForm {
  return {
    id: n(row, "id"),
    name: s(row, "name"),
    category: s(row, "category"),
    subcategory: s(row, "subcategory"),
    zendeskField: s(row, "zendesk_field"),
    requiredFields: tagsOf(s(row, "required_fields")),
    restricted: b(row, "restricted"),
    active: b(row, "active"),
  };
}

function mapPolicy(row: Row): Policy {
  return {
    id: s(row, "id"),
    label: s(row, "label"),
    description: s(row, "description"),
    canOrder: b(row, "can_order"),
    canRequestUsers: b(row, "can_request_users"),
    canApproveOrders: b(row, "can_approve_orders"),
    canManagePortal: b(row, "can_manage_portal"),
    scope: s(row, "scope"),
    canTicket: row.can_ticket == null ? true : b(row, "can_ticket"),
    canShop: b(row, "can_shop"),
    canPurchase: b(row, "can_purchase"),
    canPayNow: b(row, "can_pay_now"),
    canOrderIt: b(row, "can_order_it"),
    canOrderPhone: b(row, "can_order_phone"),
    canDefer: b(row, "can_defer"),
  };
}

function mapAudit(row: Row): Audit {
  return {
    id: n(row, "id"),
    actorName: s(row, "actor_name"),
    action: s(row, "action"),
    target: s(row, "target"),
    detail: s(row, "detail"),
    createdAt: s(row, "created_at"),
  };
}

function mapStaff(row: Row): Staff {
  return {
    userId: s(row, "user_id"),
    name: s(row, "name"),
    email: s(row, "email"),
    role: asRole(s(row, "role")),
    organizationId: nid(row, "organization_id"),
    organizationName: s(row, "organization_name"),
    active: b(row, "active"),
  };
}

function mapRequest(row: Row): UserRequest {
  return {
    id: n(row, "id"),
    organizationId: nid(row, "organization_id"),
    organizationName: s(row, "organization_name"),
    requestedName: s(row, "requested_name"),
    requestedEmail: s(row, "requested_email"),
    requestedBy: s(row, "requested_by"),
    status: s(row, "status"),
    createdAt: s(row, "created_at"),
  };
}

const ORDER_SELECT = `
  select o.*,
    org.name as organization_name,
    coalesce(cu.name, '') as customer_name,
    coalesce(cu.email, '') as customer_email,
    coalesce(t.subject, '') as ticket_subject,
    coalesce((
      select sum(oi.quantity * oi.unit_price_cents)::int
      from order_items oi where oi.order_id = o.id
    ), 0) as total_cents,
    coalesce((
      select sum(oi.quantity)::int
      from order_items oi where oi.order_id = o.id
    ), 0) as item_count
  from orders o
  join organizations org on org.id = o.organization_id
  left join customer_users cu on cu.id = o.customer_user_id
  left join tickets t on t.id = o.ticket_id
`;

/** The env-configured owner address. No hardcoded fallback: unset means nobody is auto-promoted. */
function portalOwnerEmail() {
  return (process.env.ZENDESK_EMAIL || process.env.BOOTSTRAP_OWNER_EMAIL || "").trim().toLowerCase();
}

function isPortalOwner(email: string) {
  const owner = portalOwnerEmail();
  return Boolean(owner) && email.trim().toLowerCase() === owner;
}

/** Owner by email only counts when the sign-in provider verified that email. */
async function verifiedPortalOwner(sql: Sql, userId: string, email: string) {
  if (!userId || !isPortalOwner(email)) return false;
  const rows = await sql<Row>`select "emailVerified" as verified from "user" where id = ${userId} limit 1`;
  return Boolean(rows[0] && b(rows[0], "verified"));
}

async function promoteDeskOwner(sql: Sql, userId: string, name: string, email: string) {
  if (!(await verifiedPortalOwner(sql, userId, email))) return;
  await sql`
    insert into portal_staff (user_id, name, email, role, active)
    values (${userId}, ${name || email}, ${email.trim().toLowerCase()}, 'owner', true)
    on conflict (user_id) do update set
      role = 'owner',
      active = true,
      email = excluded.email,
      name = case when portal_staff.name = '' then excluded.name else portal_staff.name end
  `;
  await sql`
    update shop_customers set
      grant_shop = true,
      grant_services = true,
      grant_invoice = true,
      pay_later = true,
      email_verified = true
    where lower(email) = ${email.trim().toLowerCase()}
  `;
}

export async function loadActor(sql: Sql, userId: string): Promise<Actor> {
  const users = await sql<Row>`select id, name, email from "user" where id = ${userId}`;
  const user = users[0];
  const name = user ? s(user, "name") || "Staff" : "Staff";
  const email = user ? s(user, "email") : "";
  await promoteDeskOwner(sql, userId, name, email);
  const rows = await sql<Row>`
    select staff.*, org.name as organization_name
    from portal_staff staff
    left join organizations org on org.id = staff.organization_id
    where staff.user_id = ${userId}
  `;
  const row = rows[0];
  if (!row) throw new Error("This account is a customer. An admin has to grant desk access.");
  await sql`
    update portal_staff set
      name = ${name},
      email = case when ${email} <> '' then ${email} else email end
    where user_id = ${userId}
  `;
  const actor = mapActor({ ...row, name, email: email || s(row, "email") });
  if (await verifiedPortalOwner(sql, userId, actor.email)) {
    return { ...actor, role: "owner", active: true, organizationId: null, organizationName: null };
  }
  if (!actor.active) throw new Error("This account is deactivated.");
  if (actor.role === "owner" || actor.role === "admin" || actor.role === "agent") {
    return { ...actor, organizationId: null, organizationName: null };
  }
  return actor;
}

function assertWrite(actor: Actor) {
  if (actor.role === "viewer") throw new Error("You have view-only access.");
}

export function assertAdmin(actor: Actor) {
  assertWrite(actor);
  if (actor.role !== "owner" && actor.role !== "admin") {
    throw new Error("An admin has to make that change.");
  }
}

function isDeskAdmin(actor: Actor) {
  return actor.role === "owner" || actor.role === "admin";
}

function assertOrg(actor: Actor, organizationId: number | null) {
  if (actor.organizationId != null && organizationId !== actor.organizationId) {
    throw new Error("That company is outside your access.");
  }
}

export async function audit(sql: Sql, actor: Actor, action: string, target: string, detail: string) {
  await sql`
    insert into audit_logs (actor_user_id, actor_name, action, target, detail)
    values (${actor.userId}, ${actor.name}, ${action}, ${target}, ${detail})
  `;
  try {
    await publishNotice(sql, actor, action, target, detail);
  } catch {
    // A missed alert should not roll back the change that was just saved.
  }
}

function audiencesFor(role: Role) {
  if (role === "owner") return ["staff", "agent", "admin", "owner"];
  if (role === "admin") return ["staff", "agent", "admin"];
  if (role === "agent") return ["staff", "agent"];
  return ["staff"];
}

async function publishNotice(sql: Sql, actor: Actor, action: string, target: string, detail: string) {
  const text = action.toLowerCase();
  let kind = "desk";
  let audience = "admin";
  let href = "/";
  let title = target ? `${action} · ${target}` : action;
  let organizationId: number | null = null;
  const body = detail || `${actor.name || "Someone"} ${action.toLowerCase()}.`;

  if (/ticket|replied|comment/.test(text)) {
    kind = "ticket";
    audience = "staff";
    const rows = await sql<Row>`select id, subject, organization_id from tickets where zendesk_id = ${target} or id::text = ${target} limit 1`;
    const row = rows[0];
    if (row) {
      href = `/tickets/${n(row, "id")}`;
      organizationId = nid(row, "organization_id");
      title = `${action} · ${s(row, "subject") || target}`;
    } else href = "/tickets";
  } else if (/order/.test(text)) {
    kind = "order";
    audience = /delet/.test(text) ? "owner" : /payment|invoice/.test(text) ? "admin" : "agent";
    const rows = await sql<Row>`select id, organization_id from orders where ('MT-' || (1000 + id)::text) = ${target} or id::text = ${target} limit 1`;
    const row = rows[0];
    if (row) {
      href = `/orders/${n(row, "id")}`;
      organizationId = nid(row, "organization_id");
    } else href = "/orders";
  } else if (/person|user|invit/.test(text)) {
    kind = "person";
    audience = "admin";
    href = "/users";
  } else if (/company|org/.test(text)) {
    kind = "company";
    audience = "admin";
    const rows = await sql<Row>`select id from organizations where name = ${target} limit 1`;
    href = rows[0] ? `/organizations/${n(rows[0], "id")}` : "/organizations";
    organizationId = rows[0] ? n(rows[0], "id") : null;
  } else if (/product|catalog/.test(text)) {
    kind = "catalog";
    audience = "admin";
    href = "/products";
  } else if (/form/.test(text)) {
    kind = "desk";
    audience = "admin";
    href = "/forms";
  } else if (/payment|stripe|resend|setting/.test(text)) {
    kind = "payment";
    audience = "owner";
    href = /resend|setting/.test(text) ? "/settings" : "/payments";
  } else if (/zendesk|sync|job/.test(text)) {
    kind = "desk";
    audience = "admin";
    href = "/integrations";
  }

  await sql`
    insert into notifications (kind, title, body, href, audience, actor_name, organization_id)
    values (${kind}, ${title}, ${body}, ${href}, ${audience}, ${actor.name}, ${organizationId})
  `;
}

async function refreshRoleAlerts(sql: Sql) {
  await sql`
    insert into notifications (kind, title, body, href, audience, actor_name, organization_id, dedupe_key, created_at)
    select 'ticket', 'New ticket · ' || subject,
      coalesce(nullif(requester_name, ''), 'A customer') || ' opened a ticket that still needs a first reply.',
      '/tickets/' || id::text, 'staff', coalesce(requester_name, ''), organization_id, 'live:ticket:' || id::text, updated_at
    from tickets where status = 'new'
    on conflict (dedupe_key) where dedupe_key is not null do nothing
  `;
  await sql`
    insert into notifications (kind, title, body, href, audience, actor_name, organization_id, dedupe_key, created_at)
    select 'order', 'Order waiting · MT-' || (1000 + id)::text,
      'Payment is still open on this order.',
      '/orders/' || id::text, 'agent', '', organization_id, 'live:order:' || id::text, updated_at
    from orders
    where status <> 'cancelled' and coalesce(payment_status, '') in ('', 'unpaid', 'pending')
    on conflict (dedupe_key) where dedupe_key is not null do nothing
  `;
  await sql`
    insert into notifications (kind, title, body, href, audience, actor_name, organization_id, dedupe_key, created_at)
    select 'person', 'Account request · ' || requested_name,
      requested_email || ' was asked for by ' || coalesce(nullif(requested_by, ''), 'the desk') || '.',
      '/users', 'admin', coalesce(requested_by, ''), organization_id, 'live:request:' || id::text, created_at
    from user_requests where status = 'pending'
    on conflict (dedupe_key) where dedupe_key is not null do nothing
  `;
}

function mapNotice(row: Row): Notice {
  return {
    id: n(row, "id"),
    kind: s(row, "kind"),
    title: s(row, "title"),
    body: s(row, "body"),
    href: s(row, "href"),
    audience: s(row, "audience"),
    actorName: s(row, "actor_name"),
    read: b(row, "read"),
    createdAt: s(row, "created_at"),
  };
}

async function noticeRows(sql: Sql, actor: Actor) {
  await refreshRoleAlerts(sql);
  const allowed = audiencesFor(actor.role);
  const marks = allowed.map((_, index) => `$${index + 2}`).join(", ");
  const orgSlot = `$${allowed.length + 2}`;
  return sql.query<Row>(
    `select n.*, exists(
        select 1 from notification_reads r where r.notification_id = n.id and r.user_id = $1
      ) as read
     from notifications n
     where n.audience in (${marks})
       and (${orgSlot}::int is null or n.organization_id is null or n.organization_id = ${orgSlot})
     order by n.created_at desc
     limit 80`,
    [actor.userId, ...allowed, actor.organizationId],
  );
}

async function orgNames(sql: Sql, actor: Actor): Promise<Named[]> {
  const rows =
    actor.organizationId == null
      ? await sql<Row>`select id, name from organizations where coalesce(zendesk_org_id, '') <> '' order by name`
      : await sql<Row>`select id, name from organizations where id = ${actor.organizationId} and coalesce(zendesk_org_id, '') <> '' order by name`;
  return rows.map((row) => ({ id: n(row, "id"), name: s(row, "name") }));
}

function cleanSubdomain(raw: string) {
  const host = raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\.zendesk\.com.*$/i, "")
    .replace(/\/.*$/, "")
    .slice(0, 80);
  if (!host || host === "mts-portal" || host === "shop") return "managetechservicehelp";
  return host;
}

function basicAuth(email: string, apiToken: string) {
  const raw = `${email}/token:${apiToken}`;
  if (typeof Buffer !== "undefined") return Buffer.from(raw, "utf8").toString("base64");
  return btoa(raw);
}

type ZSettings = {
  subdomain: string;
  email: string;
  apiToken: string;
  fromEnv: boolean;
  oauthClientId: string;
  oauthClientSecret: string;
  oauthScopes: string;
  oauthRefreshToken: string;
  accessToken: string;
  /** Epoch ms for the stored access token; 0 when the issuer gave no expiry. */
  accessTokenExpiresAt: number;
};

function expiryMs(value: unknown): number {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : 0;
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return 0;
}

const DESK_CLIENT_ID = "managetech";
const STALE_DESK_CLIENTS = new Set(["mts-portal", "mtsportal", "mts-auth", "manage_tech_service"]);

function deskClientId(value: string) {
  const id = value.trim();
  if (!id || STALE_DESK_CLIENTS.has(id)) return DESK_CLIENT_ID;
  return id;
}

function envZendesk(): ZSettings {
  const clientId = (process.env.ZENDESK_OAUTH_CLIENT_ID || "").trim();
  const clientSecret = (process.env.ZENDESK_OAUTH_CLIENT_SECRET || "").trim();
  const tokenUrl = process.env.ZENDESK_OAUTH_TOKEN_URL || "";
  const subdomain = cleanSubdomain(process.env.ZENDESK_SUBDOMAIN || process.env.ZENDESK_HOST || tokenUrl || "shop");
  const email = (process.env.ZENDESK_EMAIL || process.env.ZENDESK_AGENT_EMAIL || "").trim();
  const apiToken = (process.env.ZENDESK_API_TOKEN || process.env.ZENDESK_TOKEN || process.env.ZENDESK_API_KEY || "").trim();
  const oauth = Boolean(subdomain && clientId && clientSecret);
  return {
    subdomain,
    email,
    apiToken,
    fromEnv: oauth || Boolean(subdomain && email && apiToken),
    oauthClientId: deskClientId(clientId),
    oauthClientSecret: clientSecret,
    oauthScopes: (process.env.ZENDESK_OAUTH_SCOPES || "read write").trim(),
    oauthRefreshToken: "",
    accessToken: "",
    accessTokenExpiresAt: 0,
  };
}

export async function readZendesk(sql: Sql): Promise<ZSettings> {
  const envz = envZendesk();
  const rows = await sql<Row>`select subdomain, email, api_token, oauth_client_id, oauth_client_secret, oauth_scopes, oauth_refresh_token, oauth_access_token, oauth_access_expires_at from integration_settings where id = 1`;
  const row = rows[0];
  const storedEmail = row ? s(row, "email").trim() : "";
  const storedSecret = row ? s(row, "oauth_client_secret").trim() : "";
  const storedToken = apiTokenUnlessSecret(row ? s(row, "api_token") : "", storedSecret || envz.oauthClientSecret);
  if (storedEmail && storedToken) {
    return {
      subdomain: (row ? cleanSubdomain(s(row, "subdomain")) : "") || envz.subdomain || "managetechservicehelp",
      email: envz.email || storedEmail,
      apiToken: storedToken,
      fromEnv: false,
      oauthClientId: deskClientId(row ? s(row, "oauth_client_id") : ""),
      oauthClientSecret: (row ? s(row, "oauth_client_secret") : "") || envz.oauthClientSecret,
      oauthScopes: row && s(row, "oauth_scopes") ? s(row, "oauth_scopes") : "read write",
      oauthRefreshToken: row ? s(row, "oauth_refresh_token") : "",
      accessToken: row ? s(row, "oauth_access_token") : "",
      accessTokenExpiresAt: row ? expiryMs(row.oauth_access_expires_at) : 0,
    };
  }
  const envToken = apiTokenUnlessSecret(envz.apiToken, envz.oauthClientSecret || storedSecret);
  if (envz.email && envToken) {
    return {
      ...envz,
      email: envz.email,
      apiToken: envToken,
      oauthClientId: deskClientId((row ? s(row, "oauth_client_id") : "") || envz.oauthClientId),
      oauthClientSecret: (row ? s(row, "oauth_client_secret") : "") || envz.oauthClientSecret,
      oauthRefreshToken: row ? s(row, "oauth_refresh_token") : "",
      accessToken: row ? s(row, "oauth_access_token") : "",
      accessTokenExpiresAt: row ? expiryMs(row.oauth_access_expires_at) : 0,
      fromEnv: true,
    };
  }
  if (envz.oauthClientId && envz.oauthClientSecret) {
    return {
      ...envz,
      apiToken: "",
      email: envz.email || (row ? s(row, "email") : ""),
      oauthClientId: deskClientId((row ? s(row, "oauth_client_id") : "") || envz.oauthClientId),
      oauthClientSecret: (row ? s(row, "oauth_client_secret") : "") || envz.oauthClientSecret,
      oauthRefreshToken: row ? s(row, "oauth_refresh_token") : "",
      accessToken: row ? s(row, "oauth_access_token") : "",
      accessTokenExpiresAt: row ? expiryMs(row.oauth_access_expires_at) : 0,
      fromEnv: true,
    };
  }
  return {
    subdomain: (row ? cleanSubdomain(s(row, "subdomain")) : "") || "managetechservicehelp",
    email: envz.email || storedEmail,
    apiToken: storedToken,
    fromEnv: false,
    oauthClientId: deskClientId(row ? s(row, "oauth_client_id") : ""),
    oauthClientSecret: row ? s(row, "oauth_client_secret") : "",
    oauthScopes: row && s(row, "oauth_scopes") ? s(row, "oauth_scopes") : "read write",
    oauthRefreshToken: row ? s(row, "oauth_refresh_token") : "",
    accessToken: row ? s(row, "oauth_access_token") : "",
    accessTokenExpiresAt: row ? expiryMs(row.oauth_access_expires_at) : 0,
  };
}

function apiTokenUnlessSecret(token: string, secret: string) {
  const value = token.trim();
  if (!value || value === secret.trim()) return "";
  return value;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function oauthReady(settings: ZSettings) {
  return Boolean(settings.subdomain && settings.oauthClientId && settings.oauthClientSecret);
}

function clientCredentialsReady(settings: ZSettings) {
  return oauthReady(settings);
}

type OauthCache = { key: string; token: string; expiresAt: number };
const oauthCache = globalThis as typeof globalThis & { __zendeskOauth?: OauthCache };
const portalFresh = new Map<number, number>();
const portalSyncing = new Set<number>();

async function oauthSecrets(settings: ZSettings) {
  const found = [
    process.env.ZENDESK_OAUTH_CLIENT_SECRET || "",
    settings.oauthClientSecret,
  ];
  try {
    const { readFileSync } = await import("node:fs");
    const line = readFileSync("/workspace/.env", "utf8")
      .split("\n")
      .find((item) => item.startsWith("ZENDESK_OAUTH_CLIENT_SECRET="));
    if (line) found.push(line.slice("ZENDESK_OAUTH_CLIENT_SECRET=".length));
  } catch {
    /* the saved setting is enough */
  }
  return [...new Set(found.map((item) => item.trim()).filter(Boolean))];
}

function tokenEndpoint(settings: ZSettings) {
  const host = settings.subdomain || "managetechservicehelp";
  return `https://${host}.zendesk.com/oauth/tokens`;
}

type GrantRow = { access: string; refresh: string; expiresAt: number; lockAt: number };

async function readGrantRow(sql: Sql): Promise<GrantRow> {
  const rows = await sql<Row>`select oauth_access_token, oauth_refresh_token, oauth_access_expires_at, oauth_refresh_lock_at from integration_settings where id = 1`;
  const row = rows[0] ?? {};
  return {
    access: s(row, "oauth_access_token"),
    refresh: s(row, "oauth_refresh_token"),
    expiresAt: expiryMs(row.oauth_access_expires_at),
    lockAt: expiryMs(row.oauth_refresh_lock_at),
  };
}

function adoptGrant(settings: ZSettings, row: GrantRow) {
  settings.accessToken = row.access;
  settings.accessTokenExpiresAt = row.expiresAt;
  if (row.refresh) settings.oauthRefreshToken = row.refresh;
}

/**
 * Refresh the authorization-code grant. Zendesk rotates the refresh token on
 * every use, so two concurrent refreshes would race and one would present a
 * token the other already spent. A row-level claim (`oauth_refresh_lock_at`)
 * makes the rotation atomic across serverless instances: the winner refreshes,
 * the losers poll the row and adopt the newly stored token.
 */
async function refreshGrantedToken(settings: ZSettings, force = false) {
  const oldRefresh = settings.oauthRefreshToken;
  const key = `grant:${oldRefresh.slice(0, 24)}`;
  const cached = oauthCache.__zendeskOauth;
  if (!force && cached && cached.key === key && cached.expiresAt > Date.now() + 15_000) return cached.token;
  const client = deskClientId(settings.oauthClientId);
  const secrets = [...new Set([settings.oauthClientSecret, process.env.ZENDESK_OAUTH_CLIENT_SECRET || ""].map((item) => item.trim()).filter(Boolean))];
  const attempts: Record<string, string>[] = [
    { grant_type: "refresh_token", refresh_token: oldRefresh, client_id: client, scope: settings.oauthScopes || "read write" },
  ];
  for (const secret of secrets) attempts.push({ ...attempts[0], client_secret: secret });

  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  await sql`alter table integration_settings add column if not exists oauth_access_token text not null default ''`;
  await sql`alter table integration_settings add column if not exists oauth_access_expires_at timestamptz`;
  await sql`alter table integration_settings add column if not exists oauth_refresh_lock_at timestamptz`;

  const startAccess = settings.accessToken;
  const claimed = await sql<Row>`
    update integration_settings
    set oauth_refresh_lock_at = now()
    where id = 1
      and oauth_refresh_token = ${oldRefresh}
      and (oauth_refresh_lock_at is null or oauth_refresh_lock_at < now() - interval '45 seconds')
    returning oauth_refresh_token
  `;
  if (!claimed.length) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const row = await readGrantRow(sql);
      if (row.access && row.access !== startAccess && (row.expiresAt === 0 || row.expiresAt > Date.now())) {
        adoptGrant(settings, row);
        oauthCache.__zendeskOauth = {
          key: `grant:${settings.oauthRefreshToken.slice(0, 24)}`,
          token: row.access,
          expiresAt: row.expiresAt || Date.now() + 60_000,
        };
        return row.access;
      }
      if (row.refresh && row.refresh !== oldRefresh) {
        settings.oauthRefreshToken = row.refresh;
        settings.accessToken = row.access;
        settings.accessTokenExpiresAt = row.expiresAt;
        return refreshGrantedToken(settings, true);
      }
      if (row.lockAt === 0 && attempt > 0) break;
      await sleep(400);
    }
    throw new Error("Zendesk is already refreshing the admin grant. Try again in a moment.");
  }

  let lastDetail = "Zendesk did not refresh the admin grant.";
  try {
    for (const body of attempts) {
      const response = await fetch(tokenEndpoint(settings), {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      if (!response.ok) {
        lastDetail = text.replaceAll(body.client_secret || "", "").slice(0, 180);
        if (/multiple client credentials/i.test(text)) break;
        continue;
      }
      const parsed = JSON.parse(text) as { access_token?: string; refresh_token?: string; expires_in?: number };
      if (!parsed.access_token) continue;
      const ttl = typeof parsed.expires_in === "number" && parsed.expires_in > 60 ? parsed.expires_in * 1000 : 30 * 60 * 1000;
      const expiresAt = Date.now() + ttl;
      const nextRefresh = parsed.refresh_token || oldRefresh;
      // Guard on the token we claimed so a slower writer can never clobber a
      // newer rotation.
      const written = await sql<Row>`
        update integration_settings
        set oauth_access_token = ${parsed.access_token},
            oauth_refresh_token = ${nextRefresh},
            oauth_access_expires_at = ${new Date(expiresAt).toISOString()},
            oauth_refresh_lock_at = null
        where id = 1 and oauth_refresh_token = ${oldRefresh}
        returning oauth_refresh_token
      `;
      if (!written.length) {
        const current = await readGrantRow(sql);
        if (current.access && (current.expiresAt === 0 || current.expiresAt > Date.now())) {
          adoptGrant(settings, current);
          return current.access;
        }
      }
      settings.accessToken = parsed.access_token;
      settings.oauthRefreshToken = nextRefresh;
      settings.accessTokenExpiresAt = expiresAt;
      oauthCache.__zendeskOauth = { key: `grant:${nextRefresh.slice(0, 24)}`, token: parsed.access_token, expiresAt };
      return parsed.access_token;
    }
    throw new Error(`Zendesk refused the admin grant. ${lastDetail}`);
  } finally {
    await sql`update integration_settings set oauth_refresh_lock_at = null where id = 1 and oauth_refresh_lock_at is not null`.catch(() => undefined);
  }
}

async function clearStaleGrant(settings: ZSettings) {
  settings.oauthRefreshToken = "";
  settings.accessToken = "";
  settings.accessTokenExpiresAt = 0;
  try {
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    await sql`update integration_settings set oauth_refresh_token = '', oauth_access_token = '', oauth_access_expires_at = null, oauth_refresh_lock_at = null where id = 1`;
  } catch {
    /* the client-credentials grant can still be used */
  }
}

async function zendeskAccessToken(settings: ZSettings, force = false) {
  const expired = settings.accessTokenExpiresAt > 0 && settings.accessTokenExpiresAt <= Date.now() + 60_000;
  if (!force && settings.accessToken && !expired) return settings.accessToken;
  if (settings.oauthRefreshToken) {
    try {
      return await refreshGrantedToken(settings, force);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (/invalid_client|invalid_grant/i.test(message)) {
        await clearStaleGrant(settings);
      } else if (!settings.oauthClientSecret || !/already refreshing/i.test(message)) {
        throw error;
      }
    }
  }
  if (settings.oauthClientId && settings.oauthClientSecret) return requestClientToken(settings, force);
  if (settings.accessToken) return settings.accessToken;
  throw new Error("Zendesk has no admin grant. Open Connect Zendesk admin while signed in as the account owner.");
}

async function requestClientToken(settings: ZSettings, force = false) {
  if (!settings.oauthClientId || !settings.oauthClientSecret) {
    throw new Error("Zendesk has no admin grant. Open Connect Zendesk admin while signed in as the account owner.");
  }
  const key = `client:${settings.oauthClientId}`;
  const cached = oauthCache.__zendeskOauth;
  if (!force && cached && cached.key === key && cached.expiresAt > Date.now() + 15_000) return cached.token;
  const secrets = await oauthSecrets(settings);
  let lastDetail = "Zendesk refused the client.";
  for (const secret of secrets) {
    const response = await fetch(tokenEndpoint(settings), {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        client_id: deskClientId(settings.oauthClientId),
        client_secret: secret,
        scope: settings.oauthScopes || "read write",
      }),
    });
    const text = await response.text();
    if (!response.ok) {
      lastDetail = text.replaceAll(secret, "").slice(0, 180);
      continue;
    }
    const parsed = JSON.parse(text) as { access_token?: string; expires_in?: number };
    if (!parsed.access_token) continue;
    const ttl = typeof parsed.expires_in === "number" && parsed.expires_in > 60 ? parsed.expires_in * 1000 : 25 * 60 * 1000;
    settings.accessToken = parsed.access_token;
    settings.accessTokenExpiresAt = Date.now() + ttl;
    oauthCache.__zendeskOauth = { key, token: parsed.access_token, expiresAt: settings.accessTokenExpiresAt };
    return parsed.access_token;
  }
  throw new Error(`Zendesk refused the client credentials grant. ${lastDetail}`);
}

async function zendeskAuthorization(settings: ZSettings, bearerOnly = false, force = false) {
  if (!bearerOnly && settings.email && settings.apiToken) return `Basic ${basicAuth(settings.email, settings.apiToken)}`;
  if (settings.accessToken || settings.oauthRefreshToken || (settings.oauthClientId && settings.oauthClientSecret)) {
    return `Bearer ${await zendeskAccessToken(settings, force)}`;
  }
  throw new Error("Zendesk has no admin grant. Open Connect Zendesk admin while signed in as the account owner.");
}

export async function zendesk(settings: ZSettings, path: string, init?: RequestInit) {
  const host = settings.subdomain || "managetechservicehelp";
  const url = path.startsWith("http") ? path : `https://${host}.zendesk.com/api/v2${path}`;
  const run = async (bearerOnly = false, force = false) =>
    fetch(url, {
      ...init,
      headers: {
        Authorization: await zendeskAuthorization(settings, bearerOnly, force),
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
  let response = await run();
  if (response.status === 401) {
    // The cached/stored token is dead. Force a refresh (the refresh token is
    // single-use) and retry once.
    oauthCache.__zendeskOauth = undefined;
    settings.accessToken = "";
    settings.accessTokenExpiresAt = 0;
    response = await run(true, true);
  }
  if (response.status === 429) {
    const wait = Math.min(Number(response.headers.get("retry-after") || "2") || 2, 8);
    await sleep(wait * 1000);
    response = await run();
  }
  const text = await response.text();
  if (response.status === 429) throw new Error("Zendesk rate limit reached. Wait a moment and try again.");
  if (!response.ok) {
    let detail = text.replaceAll(settings.apiToken, "").replaceAll(settings.oauthClientSecret, "").slice(0, 180);
    try {
      const parsed = JSON.parse(text) as { error?: unknown; description?: unknown };
      if (typeof parsed.description === "string") detail = parsed.description.slice(0, 240);
      else if (typeof parsed.error === "string") detail = parsed.error.slice(0, 180);
      else if (parsed.error && typeof parsed.error === "object" && typeof (parsed.error as { message?: unknown }).message === "string") {
        detail = (parsed.error as { message: string }).message.slice(0, 240);
      }
    } catch {
      /* keep the raw snippet */
    }
    if (response.status === 401 && /couldn't authenticate you/i.test(detail)) {
      detail = "Zendesk rejected that credential. Check the OAuth client id and secret, or reconnect the admin grant.";
    }
    if (response.status === 403) {
      detail = settings.oauthRefreshToken
        ? "Zendesk refused this admin grant. The Zendesk user must be an admin with access to tickets and users."
        : "Zendesk is signed in as an end user. Open /api/zendesk/oauth/start while signed in to Zendesk as yossi@managetechservice.com.";
    }
    if (/missing the following required scopes/i.test(detail)) {
      detail = "Zendesk refused the write. The connected client needs tickets:write and write, or use an API token that can edit tickets.";
    }
    throw new Error(`Zendesk returned ${response.status}. ${detail}`);
  }
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

type DeskIdentity = { id: string; email: string; role: string };

async function zendeskIdentity(settings: ZSettings): Promise<DeskIdentity> {
  const cache = globalThis as typeof globalThis & { __zendeskWho?: DeskIdentity & { key: string; expiresAt: number } };
  const key = `${settings.subdomain}:${settings.email}:${settings.oauthClientId}`;
  const cached = cache.__zendeskWho;
  if (cached && cached.key === key && cached.expiresAt > Date.now()) return cached;
  const me = obj((await zendesk(settings, "/users/me.json")).user);
  const identity = {
    key,
    id: me.id != null ? String(me.id) : "",
    email: typeof me.email === "string" ? me.email.trim().toLowerCase() : "",
    role: typeof me.role === "string" ? me.role : "",
    expiresAt: Date.now() + 10 * 60 * 1000,
  };
  cache.__zendeskWho = identity;
  return identity;
}

async function ensureOrderMailTriggers(settings: ZSettings) {
  const body = "{% if ticket.latest_comment_html contains \"Order\" %}{{ticket.latest_comment_html}}{% else %}{{ticket.description}}{% endif %}";
  const found = await zendesk(settings, `/triggers/search.json?query=${encodeURIComponent("MTS order")}`).catch(() => null);
  const triggers = Array.isArray(found?.triggers) ? found.triggers : [];
  const byTitle = new Map(triggers.map((item) => [typeof obj(item).title === "string" ? obj(item).title : "", obj(item)]));
  const wanted = [
    { title: "MTS order confirmation", updateType: "Create" as const },
    { title: "MTS order update", updateType: "Change" as const },
  ];
  for (const item of wanted) {
    const trigger = {
      title: item.title,
      active: true,
      conditions: {
        all: [
          { field: "update_type", operator: "is", value: item.updateType },
          { field: "current_tags", operator: "includes", value: "order" },
          ...(item.updateType === "Change" ? [{ field: "comment_is_public", operator: "is", value: "true" }] : []),
        ],
      },
      actions: [{ field: "notification_user", value: ["requester_id", "{{ticket.title}}", body] }],
    };
    const current = byTitle.get(item.title);
    const id = current && current.id != null ? String(current.id) : "";
    const action = Array.isArray(current?.actions) ? obj((current.actions as unknown[])[0]) : {};
    const value = Array.isArray(action.value) ? action.value.map(String) : [];
    if (id && value[2] === body && current?.active !== false) continue;
    await zendesk(settings, id ? `/triggers/${encodeURIComponent(id)}.json` : "/triggers.json", {
      method: id ? "PUT" : "POST",
      body: JSON.stringify({ trigger }),
    });
  }
}

async function ticketNotified(settings: ZSettings, ticketId: string) {
  const payload = await zendesk(settings, `/tickets/${encodeURIComponent(ticketId)}/audits.json`);
  const audits = Array.isArray(payload.audits) ? payload.audits : [];
  return audits.some((audit) => {
    const events = Array.isArray(obj(audit).events) ? (obj(audit).events as unknown[]) : [];
    return events.some((event) => obj(event).type === "Notification");
  });
}

async function waitForOrderNotification(settings: ZSettings, ticketId: string) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (await ticketNotified(settings, ticketId).catch(() => false)) return true;
    await sleep(400);
  }
  return false;
}

async function logOrderMail(sql: Sql, orderId: number | undefined, message: string) {
  console.error(`[order-mail] ${orderId ?? "-"} ${message}`);
  await rememberZendesk(sql, "error", message.slice(0, 240), false).catch(() => undefined);
}

async function uploadInvoicePdf(settings: ZSettings, filename: string, bytes: Uint8Array) {
  const token = await zendeskAccessToken(settings);
  const host = settings.subdomain || "managetechservicehelp";
  const safeName = filename.replace(/[^\w.-]+/g, "-") || "invoice.pdf";
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(bytes)], { type: "application/pdf" }), safeName);
  const response = await fetch(`https://${host}.zendesk.com/api/v2/tickets/side_conversations/attachments`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    body: form,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Zendesk did not accept the invoice PDF. ${text.slice(0, 180)}`);
  const parsed = JSON.parse(text) as { id?: string };
  if (!parsed.id) throw new Error("Zendesk did not return an invoice attachment.");
  return parsed.id;
}

async function emailInvoicePdf(
  settings: ZSettings,
  ticketId: string,
  input: { to: string; subject: string; html: string; plain: string; attachmentId: string },
) {
  await zendesk(settings, `/tickets/${encodeURIComponent(ticketId)}/side_conversations.json`, {
    method: "POST",
    body: JSON.stringify({
      message: {
        subject: input.subject,
        html_body: input.html,
        body: input.plain,
        to: [{ email: input.to }],
        attachment_ids: [input.attachmentId],
      },
    }),
  });
}

export async function sendOrderViaZendesk(
  sql: Sql,
  input: { orderId?: number; to: string; subject: string; body: string; attachment?: { filename: string; content: string } },
) {
  const email = input.to.trim().toLowerCase();
  if (!email.includes("@")) {
    const error = "This order has no customer email.";
    await logOrderMail(sql, input.orderId, error);
    return { ok: false, error, emailed: false };
  }
  try {
    const settings = await readZendesk(sql);
    const named = input.orderId
      ? await sql<Row>`select ship_name, zendesk_ticket_id from orders where id = ${input.orderId} limit 1`
      : [];
    const requesterName = named[0] && s(named[0], "ship_name") ? s(named[0], "ship_name") : email;
    const deskReady = supportConnected(settings);
    if (!deskReady) {
      const filed = await deliverZendeskMail({
        name: requesterName,
        email,
        subject: input.subject,
        body: input.body,
        attachment: input.attachment,
      }).catch(() => "");
      if (filed && input.orderId) await sql`update orders set zendesk_ticket_id = ${`sc:${filed}`} where id = ${input.orderId}`;
      const error = filed
        ? "Recorded in Zendesk with the invoice PDF. The admin grant was refused, so the confirmation email was not sent."
        : "The confirmation email was not sent. Zendesk refused the admin grant.";
      await logOrderMail(sql, input.orderId, error);
      return { ok: false, error, emailed: false };
    }
    await ensureOrderMailTriggers(settings).catch((error) => {
      const message = error instanceof Error ? error.message : "The order trigger could not be saved.";
      console.error(`[order-mail] trigger ${message}`);
    });
    const existingId = named[0] ? s(named[0], "zendesk_ticket_id") : "";
    let ticketId = /^\d+$/.test(existingId) ? existingId : "";
    const confirmation = input.subject.startsWith("Invoice ");
    if (ticketId && confirmation && (await ticketNotified(settings, ticketId).catch(() => false))) {
      return { ok: true, error: "", emailed: true };
    }
    const uploads: string[] = [];
    if (input.attachment?.content) {
      try {
        const uploaded = await zendesk(settings, `/uploads.json?filename=${encodeURIComponent(input.attachment.filename)}`, {
          method: "POST",
          headers: { "Content-Type": "application/binary" },
          body: new Uint8Array(Buffer.from(input.attachment.content, "base64")),
        });
        const token = typeof obj(uploaded.upload).token === "string" ? String(obj(uploaded.upload).token) : "";
        if (token) uploads.push(token);
        else await logOrderMail(sql, input.orderId, "Zendesk did not accept the invoice PDF. The confirmation email will still be sent.");
      } catch (error) {
        const message = error instanceof Error ? error.message : "The invoice PDF was not attached.";
        await logOrderMail(sql, input.orderId, `${message} The confirmation email will still be sent.`);
      }
    }
    const html = input.body.trim().startsWith("<");
    const plain = html
      ? input.body.replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|tr|h1|li)>/gi, "\n").replace(/<[^>]+>/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim()
      : input.body;
    const comment: Record<string, unknown> = html
      ? { html_body: input.body, body: plain, public: true }
      : { body: `${input.body}\n\nThe invoice PDF is attached.`, public: true };
    if (uploads.length) comment.uploads = uploads;
    const invoiceFile = Boolean(input.attachment?.content);
    if (!ticketId) {
      const created = await zendesk(settings, "/tickets.json", {
        method: "POST",
        body: JSON.stringify({
          ticket: {
            subject: input.subject,
            comment,
            status: "new",
            requester: { name: requesterName, email },
            tags: invoiceFile ? ["invoice"] : ["order", "invoice"],
          },
        }),
      });
      const remote = obj(created.ticket);
      ticketId = remote.id != null ? String(remote.id) : "";
      const requester = obj(remote.requester);
      const requesterEmail = typeof requester.email === "string" ? requester.email.trim().toLowerCase() : email;
      if (requesterEmail && requesterEmail !== email) {
        const error = `Zendesk filed the ticket for ${requesterEmail}, not ${email}.`;
        await logOrderMail(sql, input.orderId, error);
        return { ok: false, error, emailed: false };
      }
    } else {
      await zendesk(settings, `/tickets/${encodeURIComponent(ticketId)}.json`, {
        method: "PUT",
        body: JSON.stringify({ ticket: { comment } }),
      });
    }
    if (!ticketId) {
      const error = "Zendesk did not create the order ticket.";
      await logOrderMail(sql, input.orderId, error);
      return { ok: false, error, emailed: false };
    }
    if (input.orderId) await sql`update orders set zendesk_ticket_id = ${ticketId} where id = ${input.orderId}`;
    let emailed = false;
    if (invoiceFile && input.attachment?.content) {
      try {
        const bytes = new Uint8Array(Buffer.from(input.attachment.content, "base64"));
        const attachmentId = await uploadInvoicePdf(settings, input.attachment.filename || "invoice.pdf", bytes);
        await emailInvoicePdf(settings, ticketId, {
          to: email,
          subject: input.subject,
          html: input.body,
          plain,
          attachmentId,
        });
        emailed = true;
        await zendesk(settings, `/tickets/${encodeURIComponent(ticketId)}.json`, {
          method: "PUT",
          body: JSON.stringify({ ticket: { additional_tags: ["order"] } }),
        }).catch(() => undefined);
      } catch (error) {
        const message = error instanceof Error ? error.message : "The invoice PDF was not emailed.";
        await logOrderMail(sql, input.orderId, message);
        await zendesk(settings, `/tickets/${encodeURIComponent(ticketId)}.json`, {
          method: "PUT",
          body: JSON.stringify({
            ticket: {
              additional_tags: ["order"],
              comment: { html_body: html ? input.body : undefined, body: plain, public: true },
            },
          }),
        }).catch(() => undefined);
      }
    }
    if (!emailed) emailed = await waitForOrderNotification(settings, ticketId);
    if (!emailed) {
      const error = `Zendesk ticket #${ticketId} is filed for ${email}, but the notify-requester trigger did not send.`;
      await logOrderMail(sql, input.orderId, error);
      return { ok: false, error, emailed: false };
    }
    return { ok: true, error: "", emailed: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Zendesk did not email the order.";
    if (/invalid_client|oauth|admin grant/i.test(message)) {
      const filed = await deliverZendeskMail({
        name: email,
        email,
        subject: input.subject,
        body: input.body,
        attachment: input.attachment,
      }).catch(() => "");
      if (filed && input.orderId) await sql`update orders set zendesk_ticket_id = ${`sc:${filed}`} where id = ${input.orderId}`;
      const fallback = filed
        ? "Recorded in Zendesk with the invoice PDF. The admin grant was refused, so the confirmation email was not sent."
        : "The confirmation email was not sent. Zendesk refused the admin grant.";
      await logOrderMail(sql, input.orderId, fallback);
      return { ok: false, error: fallback, emailed: false };
    }
    await logOrderMail(sql, input.orderId, message);
    return { ok: false, error: message, emailed: false };
  }
}

async function fileConversationTicket(input: { subject: string; body: string; requesterName: string; requesterEmail: string }) {
  if (!conversationsConfig().ready) return "";
  const email = input.requesterEmail.trim().toLowerCase();
  if (!email) return "";
  const userId = await upsertConversationUser({
    externalId: `portal:${email}`,
    name: input.requesterName || email,
    email,
  });
  const conversationId = await ensureConversationRecord({
    userId,
    title: input.subject,
    description: input.subject,
    body: input.body,
    company: "Manage Tech Service",
    kind: "ticket",
    reuse: false,
  });
  return conversationId ? `sc:${conversationId}` : "";
}

async function postZendeskTicket(
  settings: ZSettings,
  input: { subject: string; body: string; requesterName: string; requesterEmail: string; status?: string; priority?: string; tags?: string[]; customFields?: { id: number; value: unknown }[]; ticketFormId?: number; type?: string; uploads?: string[]; groupId?: number; strict?: boolean },
) {
  const comment: Record<string, unknown> = { body: input.body, public: true };
  if (input.uploads?.length) comment.uploads = input.uploads;
  const ticket: Record<string, unknown> = {
    subject: input.subject,
    comment,
    status: input.status || "new",
    requester: { name: input.requesterName || input.requesterEmail, email: input.requesterEmail },
  };
  if (input.priority) ticket.priority = input.priority;
  if (input.tags?.length) ticket.tags = input.tags;
  if (input.type) ticket.type = input.type;
  if (input.ticketFormId) ticket.ticket_form_id = input.ticketFormId;
  if (input.customFields?.length) ticket.custom_fields = input.customFields;
  if (input.groupId) ticket.group_id = input.groupId;
  try {
    const created = await zendesk(settings, "/tickets.json", { method: "POST", body: JSON.stringify({ ticket }) });
    const remote = obj(created.ticket);
    if (input.strict && remote.id == null) throw new Error("Zendesk did not return a ticket number.");
    return remote.id != null ? String(remote.id) : "";
  } catch (error) {
    if (input.strict) throw error;
    const message = error instanceof Error ? error.message : "";
    const filed = await fileConversationTicket(input).catch(() => "");
    if (filed) return filed;
    if (!/returned 403/.test(message)) throw error;
    const who = await zendeskIdentity(settings).catch(() => null);
    const email = input.requesterEmail.trim().toLowerCase();
    if (who?.role === "end-user" && who.email && who.email === email) {
      const created = await zendesk(settings, "/requests.json", {
        method: "POST",
        body: JSON.stringify({ request: { subject: input.subject, comment } }),
      });
      const remote = obj(created.request);
      return remote.id != null ? String(remote.id) : "";
    }
    if (who?.role === "admin" || who?.role === "agent") throw error;
    const signedIn = who?.email ? ` Zendesk is signed in as ${who.email}, an end user.` : "";
    throw new Error(`Zendesk is signed in, but this connection cannot file tickets for other people.${signedIn} Add an admin API token in Integrations.`);
  }
}

async function rememberZendesk(sql: Sql, status: string, error: string, synced: boolean) {
  if (synced) {
    await sql`
      update integration_settings
      set last_status = ${status}, last_error = ${error}, last_sync_at = now()
      where id = 1
    `;
    return;
  }
  await sql`
    update integration_settings
    set last_status = ${status}, last_error = ${error}
    where id = 1
  `;
}

function supportConnected(settings: ZSettings) {
  return Boolean(settings.email && settings.apiToken) || Boolean(settings.accessToken) || Boolean(settings.oauthRefreshToken) || Boolean(settings.oauthClientId && settings.oauthClientSecret);
}

/**
 * Deletes an order everywhere: its Zendesk records first (the portal re-imports
 * `mts_order` records, so a portal-only delete comes back), then the portal row
 * with its items and history. If Zendesk refuses, the portal order is kept.
 * Returns false when the order does not exist.
 */
export async function removeOrderEverywhere(sql: Sql, orderId: number) {
  const rows = await sql<Row>`select zendesk_order_id, zendesk_payment_id from orders where id = ${orderId} limit 1`;
  if (!rows[0]) return false;
  const ids = { orderRecordId: s(rows[0], "zendesk_order_id"), paymentRecordId: s(rows[0], "zendesk_payment_id") };
  if (ids.orderRecordId || ids.paymentRecordId) {
    const settings = await readZendesk(sql);
    if (!supportConnected(settings)) {
      throw new Error("Zendesk is not connected, so this order can't be removed there and would come back. Nothing was deleted.");
    }
    try {
      await deleteOrderRecords((path, init) => zendesk(settings, path, init), ids);
    } catch (error) {
      throw new Error(`Zendesk did not delete this order, so it was kept. ${error instanceof Error ? error.message : ""}`.trim());
    }
  }
  await setInventory(sql, orderId, "released");
  await sql`delete from orders where id = ${orderId}`;
  return true;
}

async function mirrorCommerce(sql: Sql, kind: "product" | "order", id: number) {
  if (!id) return;
  const settings = await readZendesk(sql);
  if (!supportConnected(settings)) {
    if (kind === "order") {
      await recordEvent(sql, {
        orderId: id,
        kind: "zendesk",
        actor: "Desk",
        detail: "Not copied to Zendesk orders. Connect the admin grant, then the record is created under mts_order.",
      });
    }
    return;
  }
  const call = (path: string, init?: RequestInit) => zendesk(settings, path, init);
  try {
    if (kind === "product") {
      await pushProduct(sql, id, call);
      return;
    }
    await pushOrder(sql, id, call);
    const rows = await sql<Row>`select zendesk_order_id from orders where id = ${id}`;
    const recordId = rows[0] ? s(rows[0], "zendesk_order_id") : "";
    await recordEvent(sql, {
      orderId: id,
      kind: "zendesk",
      actor: "Desk",
      detail: recordId ? `Zendesk order record ${recordId}` : "Saved in Zendesk orders.",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Zendesk did not save the order.";
    console.error(`[zendesk-order] ${message}`);
    if (kind === "order") await recordEvent(sql, { orderId: id, kind: "zendesk", actor: "Desk", detail: message });
  }
}

async function upsertZendeskUser(sql: Sql, input: { name: string; email: string; kind: "staff" | "customer" | "shop" }) {
  const email = input.email.trim().toLowerCase();
  if (!email) return "";
  const settings = await readZendesk(sql);
  if (!supportConnected(settings)) return "";
  const tag = input.kind === "staff" ? "portal_staff" : input.kind === "shop" ? "shop_customer" : "portal_customer";
  const created = await zendesk(settings, "/users/create_or_update.json", {
    method: "POST",
    body: JSON.stringify({
      user: {
        name: input.name || email,
        email,
        role: "end-user",
        skip_verify_email: true,
        tags: [tag, "portal"],
      },
    }),
  });
  const remote = obj(created.user);
  return remote.id != null ? String(remote.id) : "";
}

type ZendeskDirectoryUser = {
  id: string;
  name: string;
  email: string;
  phone: string;
  organizationId: string;
  role: string;
  timeZone: string;
  externalId: string;
};

function directoryUser(item: unknown): ZendeskDirectoryUser | null {
  const user = obj(item);
  const email = typeof user.email === "string" ? user.email.trim().toLowerCase() : "";
  if (!email || user.id == null || user.active === false || user.suspended === true) return null;
  const role = typeof user.role === "string" ? user.role : "end-user";
  if (role !== "end-user" && role !== "agent" && role !== "admin") return null;
  return {
    id: String(user.id),
    name: typeof user.name === "string" && user.name.trim() ? user.name.trim() : email,
    email,
    phone: typeof user.phone === "string" ? user.phone : "",
    organizationId: user.organization_id != null ? String(user.organization_id) : "",
    role: role === "admin" ? "Admin" : role === "agent" ? "Staff" : "Customer",
    timeZone: typeof user.time_zone === "string" ? user.time_zone : "",
    externalId: typeof user.external_id === "string" ? user.external_id : "",
  };
}

async function acceptZendeskDirectoryUser(sql: Sql, remote: ZendeskDirectoryUser) {
  let organizationId: number | null = null;
  if (remote.organizationId) {
    const orgs = await sql<Row>`select id from organizations where zendesk_org_id = ${remote.organizationId} limit 1`;
    if (orgs[0]) organizationId = n(orgs[0], "id");
  }
  const existing = await sql<Row>`select id from shop_customers where lower(email) = ${remote.email} limit 1`;
  if (existing[0]) {
    const id = n(existing[0], "id");
    await sql`
      update shop_customers set
        name = ${remote.name},
        phone = case when ${remote.phone} <> '' then ${remote.phone} else phone end,
        zendesk_user_id = ${remote.id},
        email_verified = true,
        organization_id = coalesce(${organizationId}, organization_id),
        grant_shop = true
      where id = ${id}
    `;
    return id;
  }
  const inserted = await sql<Row>`
    insert into shop_customers (
      email, name, phone, password_hash, organization_id, role_id, email_verified,
      zendesk_user_id, grant_shop, grant_services, grant_invoice, pay_later
    ) values (
      ${remote.email}, ${remote.name}, ${remote.phone}, ${await hashShopPassword(crypto.randomUUID())}, ${organizationId}, 'buyer', true,
      ${remote.id}, true, false, false, false
    )
    returning id
  `;
  return n(inserted[0], "id");
}

async function lookupZendeskEndUser(sql: Sql, email: string) {
  const settings = await readZendesk(sql);
  if (!supportConnected(settings)) return { user: null as ZendeskDirectoryUser | null, directoryBlocked: false };
  try {
    const payload = await zendesk(settings, `/users/search.json?query=${encodeURIComponent(`type:user email:${email}`)}`);
    const users = Array.isArray(payload.users) ? payload.users : [];
    return { user: users.map(directoryUser).find((user) => user && user.email === email) ?? null, directoryBlocked: false };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "";
    if (!/returned 403|returned 401|Forbidden/.test(message)) throw cause;
  }
  try {
    const me = directoryUser(obj((await zendesk(settings, "/users/me.json")).user));
    if (me && me.email === email) return { user: me, directoryBlocked: true };
  } catch {
    /* the directory is still blocked */
  }
  return { user: null, directoryBlocked: true };
}

export async function runFullZendeskSync(sql: Sql, actor?: Actor) {
  const settings = await readZendesk(sql);
  if (!supportConnected(settings)) throw new Error("Zendesk is not connected.");
  const who: Actor = actor ?? {
    userId: "",
    name: "Zendesk sync",
    email: "",
    role: "owner",
    organizationId: null,
    organizationName: null,
    active: true,
  };
  const imported = await importFromZendesk(sql, who, settings, "all");
  const users = await importZendeskUsers(sql);
  const call = (path: string, init?: RequestInit) => zendesk(settings, path, init);
  const commerce = await syncCommerce(sql, call);
  const customers = await sql<Row>`select id from shop_customers where zendesk_user_id <> ''`;
  let billing = 0;
  for (const customer of customers) {
    await syncBillingAddress(sql, n(customer, "id"), call).catch(() => undefined);
    billing += 1;
  }
  zendeskSyncAt = Date.now();
  return { imported, users, billing, ...commerce };
}

export async function importZendeskUsers(sql: Sql) {
  const settings = await readZendesk(sql);
  if (!supportConnected(settings)) return 0;
  let imported = 0;
  let path = "/users.json?page[size]=100";
  try {
    await zendesk(settings, path);
  } catch {
    path = "/users.json?per_page=100";
  }
  await eachZendeskPage(settings, path, async (payload) => {
    const users = Array.isArray(payload.users) ? payload.users : [];
    for (const item of users) {
      const remote = directoryUser(item);
      if (!remote) continue;
      await acceptZendeskDirectoryUser(sql, remote);
      imported += 1;
    }
  });
  return imported;
}

function webhookText(value: unknown) {
  if (typeof value === "string") return value.trim();
  const row = obj(value);
  if (typeof row.body === "string") return row.body.trim();
  if (typeof row.plain_body === "string") return row.plain_body.trim();
  return "";
}

function webhookComment(body: Record<string, unknown>) {
  const event = obj(body.event);
  const eventComment = obj(event.comment);
  const type = typeof body.type === "string" ? body.type : "";
  const bodyText = webhookText(body.latest_comment) || webhookText(body.latest_public_comment) || webhookText(body.comment) || webhookText(event.comment);
  const text = bodyText || (type.includes("comment") ? webhookText(obj(body.detail).description) : "");
  const author = obj(eventComment.author);
  const authorName = typeof author.name === "string" && author.name.trim() ? author.name.trim() : "MTS Support";
  const commentId = eventComment.id != null && String(eventComment.id) !== "" ? String(eventComment.id) : "";
  const isPublic = eventComment.is_public !== false && eventComment.public !== false;
  return { body: text.slice(0, 4000), authorName, commentId, isPublic };
}

function webhookStatus(body: Record<string, unknown>) {
  const detail = obj(body.detail);
  const ticket = obj(body.ticket);
  const event = obj(body.event);
  const value = typeof body.status === "string" ? body.status : typeof ticket.status === "string" ? ticket.status : typeof detail.status === "string" ? detail.status : typeof event.status === "string" ? event.status : "";
  return value.trim();
}

async function applyOrganizationWebhook(sql: Sql, body: Record<string, unknown>) {
  const type = typeof body.type === "string" ? body.type : "";
  if (!type.includes("organization")) return;
  const detail = obj(body.detail);
  const id = detail.id != null ? String(detail.id) : "";
  const name = typeof detail.name === "string" ? detail.name.trim() : "";
  if (!id) return;
  if (type.includes("deleted")) {
    await sql`update organizations set notes = 'Removed in Zendesk.' where zendesk_org_id = ${id}`;
    return;
  }
  if (!name) return;
  const existing = await sql<Row>`select id from organizations where zendesk_org_id = ${id} limit 1`;
  if (existing[0]) {
    await sql`update organizations set name = ${name.slice(0, 180)} where id = ${n(existing[0], "id")}`;
    return;
  }
  await sql`
    insert into organizations (name, domain, notes, zendesk_org_id, portal_access, ordering_enabled, user_requests_enabled, approval_required)
    values (${name.slice(0, 180)}, '', 'Created from Zendesk.', ${id}, true, true, true, false)
  `;
}

export async function applyZendeskWebhook(sql: Sql, payload: unknown) {
  const body = obj(payload);
  await applyOrganizationWebhook(sql, body);
  const type = typeof body.type === "string" ? body.type : "";
  const detail = obj(body.detail);
  const ticket = obj(body.ticket);
  const placeholderId = body.ticket_id ?? body["ticket.id"];
  const ticketId = ticket.id != null
    ? String(ticket.id)
    : placeholderId != null && /^\d+$/.test(String(placeholderId))
      ? String(placeholderId)
      : type.includes("ticket") && detail.id != null
        ? String(detail.id)
        : "";
  const settings = await readZendesk(sql);
  const connected = supportConnected(settings);
  if (/^\d+$/.test(ticketId)) {
    const rows = await sql<Row>`select * from tickets where zendesk_id = ${ticketId} limit 1`;
    if (rows[0] && connected) await refreshRemoteTicket(sql, mapTicket(rows[0])).catch(() => undefined);
    if (!rows[0] && connected) {
      const remotePayload = await zendesk(settings, `/tickets/${encodeURIComponent(ticketId)}.json?include=users`).catch(() => null);
      const remote = remotePayload ? obj(remotePayload.ticket) : {};
      if (remote.id != null && typeof remote.subject === "string") {
        const users = indexUsers(remotePayload as Record<string, unknown>);
        const requester = remote.requester_id != null ? users.get(String(remote.requester_id)) : undefined;
        const saved = await sql<Row>`
          insert into tickets (zendesk_id, subject, status, priority, requester_name, requester_email, updated_at)
          values (
            ${ticketId},
            ${remote.subject},
            ${zdStatus(String(remote.status || "open"))},
            ${typeof remote.priority === "string" && remote.priority ? remote.priority : "normal"},
            ${requester?.name || ""},
            ${requester?.email || s(ticket, "requester_email")},
            now()
          )
          on conflict (zendesk_id) do update set
            status = excluded.status,
            subject = excluded.subject,
            updated_at = now()
          returning id
        `;
        if (saved[0]) await pullComments(sql, settings, n(saved[0], "id"), ticketId, users).catch(() => undefined);
      }
    }
    const note = webhookComment(body);
    const status = webhookStatus(body);
    if (!rows[0] && (note.body || status)) {
      const subject = typeof detail.subject === "string" && detail.subject.trim() ? detail.subject.trim() : typeof ticket.subject === "string" ? ticket.subject : `Zendesk #${ticketId}`;
      const requesterEmail = typeof detail.requester_email === "string" ? detail.requester_email : "";
      const created = await sql<Row>`
        insert into tickets (zendesk_id, subject, status, priority, requester_email, updated_at)
        values (${ticketId}, ${subject.slice(0, 180)}, ${zdStatus(status || "open")}, 'normal', ${requesterEmail}, now())
        on conflict (zendesk_id) do update set status = excluded.status, updated_at = now()
        returning id
      `;
      if (created[0]) rows[0] = created[0];
    }
    if (rows[0] && (note.body || status)) {
      const localId = n(rows[0], "id");
      if (status) await sql`update tickets set status = ${zdStatus(status)}, updated_at = now() where id = ${localId}`;
      if (note.body) {
        const existing = note.commentId
          ? await sql<Row>`select id from ticket_comments where zendesk_comment_id = ${note.commentId} or (ticket_id = ${localId} and body = ${note.body}) limit 1`
          : await sql<Row>`select id from ticket_comments where ticket_id = ${localId} and body = ${note.body} limit 1`;
        if (!existing[0]) {
          if (note.commentId) {
            await sql`
              insert into ticket_comments (ticket_id, author_name, body, public_note, zendesk_comment_id)
              values (${localId}, ${note.authorName}, ${note.body}, ${note.isPublic}, ${note.commentId})
            `;
          } else {
            await sql`
              insert into ticket_comments (ticket_id, author_name, body, public_note)
              values (${localId}, ${note.authorName}, ${note.body}, ${note.isPublic})
            `;
          }
          await noticeDeskReply(sql, localId, note.authorName, "", note.body, note.isPublic).catch(() => undefined);
        }
      }
    }
  }
  if (!connected) return;
  if (type.includes("user") && detail.id != null) {
    const userPayload = await zendesk(settings, `/users/${encodeURIComponent(String(detail.id))}.json`).catch(() => null);
    const remote = userPayload ? directoryUser(obj(userPayload.user)) : null;
    if (remote) {
      const customerId = await acceptZendeskDirectoryUser(sql, remote);
      await syncBillingAddress(sql, customerId, (path, init) => zendesk(settings, path, init)).catch(() => undefined);
    }
  }
  const objectKey = typeof body.object === "string" ? body.object : typeof detail.custom_object_key === "string" ? detail.custom_object_key : "";
  const commerceEvent = objectKey.startsWith("mts_") || /custom_object|mts_product|mts_order|mts_payment/.test(type);
  if (commerceEvent) {
    const call = (path: string, init?: RequestInit) => zendesk(settings, path, init);
    await alignCatalog(sql, call).catch(() => undefined);
    await importDeskOrders(sql, call).catch(() => undefined);
  }
}

export async function acceptZendeskWebhookUser(sql: Sql, payload: unknown) {
  const body = obj(payload);
  const remote = directoryUser(body.user ?? body);
  if (!remote) return false;
  await acceptZendeskDirectoryUser(sql, remote);
  return true;
}

export async function ensureDeskOrganization(sql: Sql) {
  const found = await sql<Row>`
    select id from organizations
    where name = 'Manage Tech Service' and coalesce(domain, '') = ''
    order by id
    limit 1
  `;
  if (found[0]) return n(found[0], "id");
  const created = await sql<Row>`
    insert into organizations (name, domain, notes, portal_access, ordering_enabled, user_requests_enabled, approval_required)
    values ('Manage Tech Service', '', 'Company desk. Records come from the connected Zendesk account.', true, true, true, false)
    returning id
  `;
  return n(created[0], "id");
}

async function claimZendeskId(sql: Sql, ticketId: number, zendeskId: string) {
  const id = zendeskId.trim();
  if (!ticketId || !id) return ticketId;
  await sql`update tickets set zendesk_id = null where zendesk_id = ''`;
  const taken = await sql<Row>`select id from tickets where zendesk_id = ${id} and id <> ${ticketId} limit 1`;
  if (!taken[0]) {
    await sql`update tickets set zendesk_id = ${id} where id = ${ticketId}`;
    return ticketId;
  }
  const keep = n(taken[0], "id");
  await sql`update ticket_comments set ticket_id = ${keep} where ticket_id = ${ticketId}`;
  await sql`update orders set ticket_id = ${keep} where ticket_id = ${ticketId}`;
  await sql`update complaints set ticket_id = ${keep} where ticket_id = ${ticketId}`;
  await sql`delete from tickets where id = ${ticketId}`;
  return keep;
}

async function openWelcomeTicket(
  sql: Sql,
  input: { name: string; email: string; organizationId: number | null; source: string; detail: string; actorName: string },
) {
  const subject = `New user: ${input.name || input.email}`;
  const body = [`Name: ${input.name}`, `Email: ${input.email}`, `Source: ${input.source}`, input.detail]
    .filter(Boolean)
    .join("\n");
  const inserted = await sql<Row>`
    insert into tickets (
      subject, status, priority, category, organization_id, requester_name, requester_email, tags, view_label
    ) values (
      ${subject}, 'new', 'normal', 'Account', ${input.organizationId},
      ${input.name}, ${input.email}, 'new_user,portal', ''
    )
    returning id
  `;
  const ticketId = n(inserted[0], "id");
  await sql`
    insert into ticket_comments (ticket_id, author_name, body, public_note)
    values (${ticketId}, ${input.actorName || "Portal"}, ${body}, true)
  `;
  let zendeskId = "";
  let warning = "";
  const settings = await readZendesk(sql);
  if (!supportConnected(settings)) {
    await enqueueJob(sql, "zendesk_ticket", `ticket-${ticketId}`, { ticketId });
    return { ticketId, zendeskId, warning: "The portal ticket is open. Connect Zendesk to copy it to the desk." };
  }
  try {
    const createdId = await postZendeskTicket(settings, {
      subject,
      body,
      requesterName: input.name || input.email,
      requesterEmail: input.email,
      status: "new",
      tags: ["new_user", "portal"],
    });
    zendeskId = createdId;
    if (zendeskId) await claimZendeskId(sql, ticketId, zendeskId);
  } catch (error) {
    warning = error instanceof Error ? error.message : "Zendesk did not accept the new-user ticket.";
    await rememberZendesk(sql, "error", warning, false);
    await enqueueJob(sql, "zendesk_ticket", `ticket-${ticketId}`, { ticketId });
  }
  return { ticketId, zendeskId, warning };
}

async function ticketCatalogFields(sql: Sql, input: { service: string; asset: string; justification: string }) {
  try {
    const fields: { id: number; value: string }[] = [];
    const rows = await sql<Row>`select zendesk_id, title, field_type, options_json from zendesk_fields where portal_visible = true`;
    const named = (title: string, wanted: string) => {
      const field = rows.find((row) => s(row, "title").toLowerCase() === title && s(row, "field_type") === "lookup");
      if (!field || !wanted) return;
      let options: { name?: string; value?: string }[] = [];
      try { options = JSON.parse(s(field, "options_json") || "[]") as { name?: string; value?: string }[]; } catch { options = []; }
      const match = options.find((option) => (option.name || "").toLowerCase() === wanted.toLowerCase());
      const id = Number(s(field, "zendesk_id"));
      if (match?.value && Number.isFinite(id)) fields.push({ id, value: match.value });
    };
    named("service", input.service);
    named("asset", input.asset);
    if (input.justification) {
      const field = rows.find((row) => s(row, "title").toLowerCase() === "business justification" && s(row, "field_type") === "textarea");
      const id = field ? Number(s(field, "zendesk_id")) : 0;
      if (Number.isFinite(id) && id > 0) fields.push({ id, value: input.justification });
    }
    return fields;
  } catch {
    return [];
  }
}

export async function filePortalTicket(
  sql: Sql,
  input: { name: string; email: string; organizationId: number | null; subject: string; category: string; body: string; priority?: string; service?: string; asset?: string; justification?: string },
) {
  const recent = await sql<Row>`
    select id, zendesk_id from tickets
    where lower(requester_email) = lower(${input.email})
      and subject = ${input.subject}
      and created_at > now() - interval '20 minutes'
    order by id desc
    limit 1
  `;
  if (recent[0]) return { ticketId: n(recent[0], "id"), zendeskId: s(recent[0], "zendesk_id") };
  let zendeskId = "";
  const priority = ["low", "normal", "high", "urgent"].includes(input.priority || "") ? input.priority || "normal" : "normal";
  const detail = [
    input.body,
    input.service ? `Service: ${input.service}` : "",
    input.asset ? `Asset: ${input.asset}` : "",
    input.justification ? `Business justification: ${input.justification}` : "",
  ].filter(Boolean).join("\n");
  const inserted = await sql<Row>`
    insert into tickets (subject, status, priority, category, organization_id, requester_name, requester_email, tags, view_label)
    values (
      ${input.subject}, 'new', ${priority}, ${input.category}, ${input.organizationId},
      ${input.name}, ${input.email}, 'portal,customer', ''
    )
    returning id
  `;
  let ticketId = n(inserted[0], "id");
  await sql`
    insert into ticket_comments (ticket_id, author_name, body, public_note)
    values (${ticketId}, ${input.name || "Customer"}, ${detail}, true)
  `;
  const settings = await readZendesk(sql);
  if (!supportConnected(settings)) {
    const filed = await fileConversationTicket({
      subject: input.subject,
      body: detail,
      requesterName: input.name || input.email,
      requesterEmail: input.email,
    }).catch(() => "");
    if (filed) {
      ticketId = await claimZendeskId(sql, ticketId, filed);
      return { ticketId, zendeskId: filed };
    }
    await enqueueJob(sql, "zendesk_ticket", `ticket-${ticketId}`, { ticketId });
    return { ticketId, zendeskId };
  }
  try {
    const customFields = await ticketCatalogFields(sql, { service: input.service || "", asset: input.asset || "", justification: input.justification || "" });
    const createdId = await postZendeskTicket(settings, {
      subject: input.subject,
      body: detail,
      requesterName: input.name || input.email,
      requesterEmail: input.email,
      status: "new",
      priority,
      tags: ["portal", "customer"],
      customFields,
    });
    zendeskId = createdId;
    if (zendeskId) ticketId = await claimZendeskId(sql, ticketId, zendeskId);
  } catch {
    await enqueueJob(sql, "zendesk_ticket", `ticket-${ticketId}`, { ticketId });
  }
  return { ticketId, zendeskId };
}

async function zendeskDeskRole(sql: Sql, email: string) {
  const saved = await sql<Row>`
    select zendesk_role as role from customer_users where lower(email) = ${email}
    union all
    select role from portal_staff where lower(email) = ${email} and active = true
    limit 1
  `;
  const stored = saved[0] ? s(saved[0], "role").toLowerCase() : "";
  if (stored === "owner" || stored === "admin") return stored;
  if (stored === "agent" || stored === "staff") return "agent";
  const settings = await readZendesk(sql);
  if (!supportConnected(settings)) return "";
  try {
    const payload = await zendesk(settings, `/users/search.json?query=${encodeURIComponent(`email:${email}`)}`);
    const users = Array.isArray(payload.users) ? payload.users : [];
    const match = users.map(obj).find((user) => String(user.email || "").toLowerCase() === email);
    const role = typeof match?.role === "string" ? match.role.toLowerCase() : "";
    if (role === "admin" || role === "agent") return role;
  } catch {
    return "";
  }
  return "";
}

export const getSessionHome = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    const role = await resolveDeskRole(sql, context.userId);
    return { destination: "portal" as const, desk: role !== "", role };
  });

/**
 * The signed-in user's staff role: "owner" | "admin" | "agent" | "viewer", or "" for customers.
 *
 * Zendesk auto-provisioning only runs for people with no `portal_staff` row at
 * all. A deactivated or downgraded row is a decision an admin made, so a
 * Zendesk agent role never silently restores it.
 */
export async function resolveDeskRole(sql: Sql, userId: string): Promise<Role | ""> {
  const rows = await sql<Row>`select role, active from portal_staff where user_id = ${userId} limit 1`;
  const row = rows[0];
  const users = await sql<Row>`select name, email from "user" where id = ${userId} limit 1`;
  const user = users[0];
  const email = user ? s(user, "email").toLowerCase() : "";
  const name = user ? s(user, "name") : "";
  if (email && (await verifiedPortalOwner(sql, userId, email))) {
    await sql`
      insert into portal_staff (user_id, name, email, role, active)
      values (${userId}, ${name || email}, ${email}, 'owner', true)
      on conflict (user_id) do update set role = 'owner', active = true, email = excluded.email
    `;
    return "owner";
  }
  if (row) {
    if (!b(row, "active")) return "";
    const role = s(row, "role");
    return role === "owner" || role === "admin" || role === "operations_manager" || role === "remote_technician" || role === "onsite_technician" || role === "agent" || role === "viewer" ? role : "";
  }
  const any = await sql<Row>`select count(*)::int as n from portal_staff`;
  const empty = (any[0] ? n(any[0], "n") : 0) === 0;
  const allow = (process.env.BOOTSTRAP_OWNER_EMAIL || "").trim().toLowerCase();
  if (empty && allow && email === allow) {
    await sql`
      insert into portal_staff (user_id, name, email, role)
      values (${userId}, ${name || "Owner"}, ${email}, 'owner')
      on conflict (user_id) do nothing
    `;
    return "owner";
  }
  if (!email) return "";
  const remote = await zendeskDeskRole(sql, email);
  if (remote !== "admin" && remote !== "agent" && remote !== "owner") return "";
  // New staff from Zendesk start no higher than admin; owner is granted by an owner.
  const granted: Role = remote === "owner" ? "admin" : remote;
  await sql`
    insert into portal_staff (user_id, name, email, role, active)
    values (${userId}, ${name || email}, ${email}, ${granted}, true)
    on conflict (user_id) do nothing
  `;
  return granted;
}

export const openPortalFromAuth = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    const users = await sql<Row>`select name, email from "user" where id = ${context.userId} limit 1`;
    const user = users[0];
    if (!user || !s(user, "email")) throw new Error("Sign in again.");
    const email = s(user, "email").toLowerCase();
    const name = s(user, "name") || email;
    const staff = await sql<Row>`select user_id from portal_staff where lower(email) = ${email} and active = true limit 1`;
    const zendeskAccount = await sql<Row>`select "accountId" from account where "userId" = ${context.userId} and "providerId" = 'zendesk' limit 1`;
    const zendeskUserId = zendeskAccount[0] ? s(zendeskAccount[0], "accountId") : "";
    const existing = await sql<Row>`select id, name, zendesk_user_id from shop_customers where lower(email) = ${email} limit 1`;
    if (existing[0] || staff[0] || zendeskUserId) {
      if (!existing[0]) {
        await sql`
          insert into shop_customers (
            email, name, password_hash, organization_id, business_name, role_id, email_verified,
            grant_shop, grant_services, grant_invoice, pay_later, zendesk_user_id
          ) values (
            ${email}, ${name}, ${await hashShopPassword(crypto.randomUUID())}, null, '', 'buyer', true,
            true, false, false, false, ${zendeskUserId}
          )
        `;
      }
      const token = await newShopToken();
      const saved = await sql<Row>`select id from shop_customers where lower(email) = ${email} limit 1`;
      if (saved[0]) await openCustomerSession(sql, n(saved[0], "id"), token);
      void lookupZendeskEndUser(sql, email)
        .then((lookup) => (lookup.user ? acceptZendeskDirectoryUser(sql, lookup.user) : undefined))
        .catch(() => undefined);
      return { token, email, name: existing[0] ? s(existing[0], "name") || name : name };
    }
    let remote: ZendeskDirectoryUser | null = null;
    let directoryBlocked = false;
    try {
      const lookup = await lookupZendeskEndUser(sql, email);
      remote = lookup.user;
      directoryBlocked = lookup.directoryBlocked;
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : "Zendesk lookup failed.";
      if (/returned 403|returned 401|Forbidden/.test(detail)) directoryBlocked = true;
      else throw new Error(`Zendesk is connected, but this account could not be read. ${detail.replace(/\{[\s\S]*$/, "").trim()}`);
    }
    if (remote) await acceptZendeskDirectoryUser(sql, remote);
    const created = await sql<Row>`select id, zendesk_user_id from shop_customers where lower(email) = ${email} limit 1`;
    const social = await sql<Row>`
      select "providerId" from account
      where "userId" = ${context.userId} and "providerId" in ('google', 'microsoft', 'grok-google', 'grok-microsoft')
      limit 1
    `;
    if (!remote && !staff[0] && !zendeskUserId && !created[0] && !social[0]) {
      if (directoryBlocked) {
        throw new Error("Zendesk is connected as an end user, so it cannot read the people directory. Add an admin API token under Zendesk settings, then sign in again.");
      }
      throw new Error("This portal is invite only. Ask MTS to add this email in Zendesk, then sign in again.");
    }
    if (!created[0]) {
      await sql`
        insert into shop_customers (
          email, name, password_hash, organization_id, business_name, role_id, email_verified,
          grant_shop, grant_services, grant_invoice, pay_later, zendesk_user_id
        ) values (
          ${email}, ${name}, ${await hashShopPassword(crypto.randomUUID())}, null, '', 'buyer', true,
          true, false, false, false, ${zendeskUserId}
        )
      `;
    } else if (zendeskUserId && !s(created[0], "zendesk_user_id")) {
      await sql`update shop_customers set zendesk_user_id = ${zendeskUserId} where id = ${n(created[0], "id")}`;
    }
    const token = await newShopToken();
    const saved = await sql<Row>`select id from shop_customers where lower(email) = ${email} limit 1`;
    if (saved[0]) await openCustomerSession(sql, n(saved[0], "id"), token);
    await sql`
      update shop_customers set
        name = case when name = '' then ${name} else name end,
        email_verified = true
      where lower(email) = ${email}
    `;
    return { token, email, name: remote?.name || name };
  });

export const savePortalCompany = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = obj(input);
    const token = str(raw.token, 80);
    const business = str(raw.business, 160);
    const phone = str(raw.phone, 40);
    const city = str(raw.city, 80);
    if (!token) throw new Error("Sign in again.");
    if (!business) throw new Error("Enter the company name.");
    return { token, business, phone, city };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    const { row } = await requirePortal(sql, data.token);
    let organizationId = nid(row, "organization_id");
    if (organizationId) {
      await sql`update organizations set name = ${data.business}, phone = ${data.phone} where id = ${organizationId}`;
    } else {
      const created = await sql<Row>`
        insert into organizations (name, phone, portal_access, ordering_enabled, notes)
        values (${data.business}, ${data.phone}, true, true, 'Updated from the customer portal.')
        returning id
      `;
      organizationId = n(created[0], "id");
    }
    await sql`
      update shop_customers set business_name = ${data.business}, phone = ${data.phone}, city = ${data.city}, organization_id = ${organizationId}
      where id = ${n(row, "id")}
    `;
    await filePortalTicket(sql, {
      name: s(row, "name"),
      email: s(row, "email"),
      organizationId,
      subject: `Company update: ${data.business}`,
      category: "Account",
      body: `${s(row, "name")} updated their portal.\nCompany: ${data.business}\nPhone: ${data.phone}\nCity: ${data.city}`,
    }).catch(() => undefined);
    return { ok: true };
  });

function viewFromTags(tags: string[]) {
  if (tags.includes("need_invoice")) return "Need Invoice";
  if (tags.includes("pending_order")) return "Pending Orders";
  if (tags.includes("pending_project")) return "Pending Projects";
  return "";
}

function zdStatus(value: string) {
  const status = value.trim().toLowerCase();
  if (status === "hold" || status === "pending") return "pending";
  if (status === "new" || status === "open" || status === "solved" || status === "closed") return status;
  return "open";
}

function indexUsers(payload: Record<string, unknown>) {
  const map = new Map<string, { name: string; email: string }>();
  const users = Array.isArray(payload.users) ? payload.users : [];
  for (const user of users) {
    const row = obj(user);
    if (row.id == null) continue;
    map.set(String(row.id), {
      name: typeof row.name === "string" ? row.name : "",
      email: typeof row.email === "string" ? row.email : "",
    });
  }
  return map;
}

function nextZendeskPage(payload: Record<string, unknown>, current: string) {
  const meta = obj(payload.meta);
  const links = obj(payload.links);
  if (typeof meta.has_more === "boolean") {
    return meta.has_more && typeof links.next === "string" && links.next !== current ? links.next : "";
  }
  const offsetNext = typeof payload.next_page === "string" ? payload.next_page : "";
  return offsetNext && offsetNext !== current ? offsetNext : "";
}

async function eachZendeskPage(settings: ZSettings, start: string, visit: (payload: Record<string, unknown>) => Promise<void> | void) {
  let next = start;
  const seen = new Set<string>();
  for (let page = 0; page < 100 && next; page += 1) {
    if (seen.has(next)) break;
    seen.add(next);
    const payload = await zendesk(settings, next);
    await visit(payload);
    next = nextZendeskPage(payload, next);
  }
}

async function linkOrganizations(sql: Sql, organizations: unknown[]) {
  for (const item of organizations) {
    const org = obj(item);
    if (org.id == null || typeof org.name !== "string" || !org.name.trim()) continue;
    const zendeskOrgId = String(org.id);
    const name = org.name.trim().slice(0, 160);
    const domain =
      Array.isArray(org.domain_names) && typeof org.domain_names[0] === "string" ? org.domain_names[0].slice(0, 160) : "";
    const existing = await sql<Row>`select id from organizations where zendesk_org_id = ${zendeskOrgId} limit 1`;
    if (existing[0]) continue;
    const byName = await sql<Row>`select id, zendesk_org_id from organizations where lower(name) = lower(${name}) limit 1`;
    if (byName[0]) {
      if (!s(byName[0], "zendesk_org_id")) {
        await sql`update organizations set zendesk_org_id = ${zendeskOrgId} where id = ${n(byName[0], "id")}`;
      }
      continue;
    }
    await sql`
      insert into organizations (name, domain, zendesk_org_id, notes)
      values (${name}, ${domain}, ${zendeskOrgId}, 'Imported from Zendesk.')
    `;
  }
}

async function linkRequesters(sql: Sql, users: Map<string, { name: string; email: string }>) {
  for (const [id, user] of users) {
    if (!user.email) continue;
    await sql`
      update customer_users
      set zendesk_user_id = ${id}
      where lower(email) = lower(${user.email}) and zendesk_user_id = ''
    `;
  }
}

async function saveRemoteComment(
  sql: Sql,
  ticketId: number,
  commentId: string,
  author: string,
  body: string,
  isPublic: boolean,
  createdAt: string,
) {
  const existing = await sql<Row>`
    select id, coalesce(zendesk_comment_id, '') as zendesk_comment_id
    from ticket_comments
    where zendesk_comment_id = ${commentId}
       or (ticket_id = ${ticketId} and zendesk_comment_id is null and body = ${body})
    limit 1
  `;
  const row = existing[0];
  if (row) {
    if (!s(row, "zendesk_comment_id")) {
      await sql`update ticket_comments set zendesk_comment_id = ${commentId} where id = ${n(row, "id")}`;
    }
    return;
  }
  if (createdAt) {
    await sql`
      insert into ticket_comments (ticket_id, author_name, body, public_note, created_at, zendesk_comment_id)
      values (${ticketId}, ${author || "Requester"}, ${body}, ${isPublic}, ${createdAt}, ${commentId})
    `;
    await noticeDeskReply(sql, ticketId, author, "", body, isPublic).catch(() => undefined);
    return;
  }
  await sql`
    insert into ticket_comments (ticket_id, author_name, body, public_note, zendesk_comment_id)
    values (${ticketId}, ${author || "Requester"}, ${body}, ${isPublic}, ${commentId})
  `;
  await noticeDeskReply(sql, ticketId, author, "", body, isPublic).catch(() => undefined);
}

async function pullComments(
  sql: Sql,
  settings: ZSettings,
  ticketId: number,
  zendeskId: string,
  knownUsers?: Map<string, { name: string; email: string }>,
) {
  const users = indexUsers({});
  if (knownUsers) for (const [id, user] of knownUsers) users.set(id, user);
  await eachZendeskPage(settings, `/tickets/${encodeURIComponent(zendeskId)}/comments.json?page[size]=100&include=users`, async (payload) => {
    for (const [id, user] of indexUsers(payload)) users.set(id, user);
    const comments = Array.isArray(payload.comments) ? payload.comments : [];
    for (const item of comments) {
      const comment = obj(item);
      if (comment.id == null || typeof comment.body !== "string" || !comment.body.trim()) continue;
      const author = comment.author_id != null ? users.get(String(comment.author_id)) : undefined;
      await saveRemoteComment(
        sql,
        ticketId,
        String(comment.id),
        author?.name || "Requester",
        comment.body.slice(0, 8000),
        comment.public !== false,
        typeof comment.created_at === "string" ? comment.created_at : "",
      );
    }
  });
}

async function refreshRemoteTicket(sql: Sql, ticket: Ticket) {
  const settings = await readZendesk(sql);
  if (!supportConnected(settings) || !/^\d+$/.test(ticket.zendeskId)) return;
  const payload = await zendesk(settings, `/tickets/${encodeURIComponent(ticket.zendeskId)}.json?include=users`);
  const remote = obj(payload.ticket);
  if (typeof remote.subject !== "string") return;
  const users = indexUsers(payload);
  const requester = remote.requester_id != null ? users.get(String(remote.requester_id)) : undefined;
  const assignee = remote.assignee_id != null ? users.get(String(remote.assignee_id)) : undefined;
  const tags = Array.isArray(remote.tags) ? remote.tags.map((tag) => String(tag)) : ticket.tags;
  const orgRows = await sql<Row>`select id, zendesk_org_id from organizations where zendesk_org_id <> ''`;
  const orgMap = new Map(orgRows.map((row) => [s(row, "zendesk_org_id"), n(row, "id")]));
  const organizationId =
    remote.organization_id != null ? (orgMap.get(String(remote.organization_id)) ?? ticket.organizationId) : ticket.organizationId;
  const status = zdStatus(typeof remote.status === "string" ? remote.status : ticket.status);
  const priority = typeof remote.priority === "string" && remote.priority ? remote.priority : ticket.priority || "normal";
  await sql`
    update tickets set
      subject = ${remote.subject},
      status = ${status},
      priority = ${priority},
      organization_id = ${organizationId},
      requester_name = ${requester?.name || ticket.requesterName},
      requester_email = ${requester?.email || ticket.requesterEmail},
      assignee = ${assignee?.name || ticket.assignee},
      tags = ${tags.join(",")},
      view_label = ${viewFromTags(tags) || ticket.viewLabel},
      updated_at = now()
    where id = ${ticket.id}
  `;
  await pullComments(sql, settings, ticket.id, ticket.zendeskId, users);
}

let zendeskSync: Promise<number> | null = null;
let zendeskSyncAt = 0;

async function importFromZendesk(sql: Sql, actor: Actor, settings: ZSettings, comments: "missing" | "all" = "missing") {
  const tickets: unknown[] = [];
  const users = new Map<string, { name: string; email: string }>();
  const organizations: unknown[] = [];
  const collect = async (payload: Record<string, unknown>) => {
    if (Array.isArray(payload.tickets)) tickets.push(...payload.tickets);
    for (const [id, user] of indexUsers(payload)) users.set(id, user);
    if (Array.isArray(payload.organizations)) organizations.push(...payload.organizations);
  };
  try {
    await eachZendeskPage(settings, "/tickets.json?page[size]=100&include=users,organizations", collect);
  } catch {
    tickets.length = 0;
    users.clear();
    organizations.length = 0;
    await eachZendeskPage(settings, "/tickets.json?per_page=100", collect);
  }
  await linkOrganizations(sql, organizations);
  try {
    await eachZendeskPage(settings, "/organizations.json?page[size]=100", async (payload) => {
      if (Array.isArray(payload.organizations)) await linkOrganizations(sql, payload.organizations);
    });
  } catch {
    /* ticket sideload already linked the companies it included */
  }
  await linkRequesters(sql, users);
  const orgRows = await sql<Row>`select id, zendesk_org_id from organizations where zendesk_org_id <> ''`;
  const orgMap = new Map(orgRows.map((row) => [s(row, "zendesk_org_id"), n(row, "id")]));
  let imported = 0;
  const fresh: { id: number; zendeskId: string }[] = [];
  for (const item of tickets) {
    const ticket = obj(item);
    if (ticket.id == null || typeof ticket.subject !== "string") continue;
    const zendeskId = String(ticket.id);
    const tags = Array.isArray(ticket.tags) ? ticket.tags.map((tag) => String(tag)) : [];
    const requester = ticket.requester_id != null ? users.get(String(ticket.requester_id)) : undefined;
    const assignee = ticket.assignee_id != null ? users.get(String(ticket.assignee_id)) : undefined;
    const organizationId = ticket.organization_id != null ? (orgMap.get(String(ticket.organization_id)) ?? null) : null;
    const status = zdStatus(typeof ticket.status === "string" ? ticket.status : "open");
    const priority = typeof ticket.priority === "string" && ticket.priority ? ticket.priority : "normal";
    const view = viewFromTags(tags);
    const saved = await sql<Row>`
      insert into tickets (
        zendesk_id, subject, status, priority, organization_id, requester_name, requester_email,
        assignee, tags, view_label, updated_at
      ) values (
        ${zendeskId}, ${ticket.subject}, ${status}, ${priority}, ${organizationId},
        ${requester?.name ?? ""}, ${requester?.email ?? ""}, ${assignee?.name ?? ""},
        ${tags.join(",")}, ${view}, now()
      )
      on conflict (zendesk_id) do update set
        subject = excluded.subject,
        status = excluded.status,
        priority = excluded.priority,
        organization_id = coalesce(excluded.organization_id, tickets.organization_id),
        requester_name = case when excluded.requester_name <> '' then excluded.requester_name else tickets.requester_name end,
        requester_email = case when excluded.requester_email <> '' then excluded.requester_email else tickets.requester_email end,
        assignee = case when excluded.assignee <> '' then excluded.assignee else tickets.assignee end,
        tags = excluded.tags,
        view_label = case when excluded.view_label <> '' then excluded.view_label else tickets.view_label end,
        updated_at = now()
      returning id
    `;
    const ticketId = n(saved[0], "id");
    if (comments === "all") {
      fresh.push({ id: ticketId, zendeskId });
    } else {
      const existing = await sql<Row>`select count(*)::int as n from ticket_comments where ticket_id = ${ticketId}`;
      if ((existing[0] ? n(existing[0], "n") : 0) === 0) fresh.push({ id: ticketId, zendeskId });
    }
    imported += 1;
  }
  const commentTargets = comments === "all" ? fresh : fresh.slice(0, 25);
  for (const ticket of commentTargets) {
    try {
      await pullComments(sql, settings, ticket.id, ticket.zendeskId, users);
    } catch {
      /* a single comment page should not fail the import */
    }
  }
  await rememberZendesk(sql, "connected", "", true);
  await audit(sql, actor, "Synced Zendesk", settings.subdomain, `${imported} tickets`);
  return imported;
}

async function ensureZendeskSync(sql: Sql, actor: Actor) {
  const settings = await readZendesk(sql);
  if (!supportConnected(settings)) return;
  if (Date.now() - zendeskSyncAt < 120_000) return;
  zendeskSyncAt = Date.now();
  if (!zendeskSync) {
    zendeskSync = importFromZendesk(sql, actor, settings)
      .then(async (count) => {
        await importZendeskUsers(sql);
        return count;
      })
      .finally(() => {
        zendeskSync = null;
      });
  }
  try {
    await zendeskSync;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Sync failed.";
    await rememberZendesk(sql, "error", message, false);
  }
}

async function pushTicketComment(
  sql: Sql,
  ticket: Ticket,
  body: string,
  isPublic: boolean,
  status: string,
) {
  const settings = await readZendesk(sql);
  if (!supportConnected(settings) || !/^\d+$/.test(ticket.zendeskId)) return "";
  try {
    await zendesk(settings, `/tickets/${encodeURIComponent(ticket.zendeskId)}.json`, {
      method: "PUT",
      body: JSON.stringify({
        ticket: {
          status: status === "new" ? "open" : status,
          comment: { body, public: isPublic },
        },
      }),
    });
    return "";
  } catch (error) {
    const message = error instanceof Error ? error.message : "Zendesk update failed.";
    await rememberZendesk(sql, "error", message, false);
    return message;
  }
}

export async function syncStaffTicketAction(
  sql: Sql,
  actor: { name: string; email: string },
  ticketId: number,
  input: { body?: string; status?: string; priority?: string },
) {
  const rows = await sql<Row>`select id, zendesk_id, status from tickets where id = ${ticketId} limit 1`;
  const ticket = rows[0];
  if (!ticket) return "Ticket was not found.";
  let zendeskId = s(ticket, "zendesk_id");
  if (zendeskId.startsWith("sc:")) {
    const note = (input.body || "").trim();
    const who = actor.name || actor.email || "MTS Support";
    if (!note) return "Saved on this desk. This ticket is in Zendesk messaging.";
    await postBusinessConversationMessage(zendeskId, note);
    return `Sent to the customer in Zendesk as ${who}.`;
  }
  let justCreated = false;
  if (!/^\d+$/.test(zendeskId)) {
    try {
      await pushTicket(sql, ticketId);
      const fresh = await sql<Row>`select zendesk_id from tickets where id = ${ticketId}`;
      zendeskId = fresh[0] ? s(fresh[0], "zendesk_id") : "";
      justCreated = /^\d+$/.test(zendeskId);
    } catch {
      zendeskId = "";
    }
  }
  const settings = await readZendesk(sql);
  if (!supportConnected(settings) || !/^\d+$/.test(zendeskId)) {
    return "Saved on this desk. Zendesk does not have this ticket yet.";
  }
  const who = actor.name || actor.email || "Staff";
  if (justCreated && !input.status) return `Posted to Zendesk #${zendeskId} as ${who}.`;
  if (justCreated && (input.status === "new" || input.status === "open" || input.status === "")) {
    return `Posted to Zendesk #${zendeskId} as ${who}.`;
  }
  const staff = await sql<Row>`select zendesk_user_id from portal_staff where lower(email) = ${actor.email.trim().toLowerCase()} and zendesk_user_id <> '' limit 1`;
  let authorId = staff[0] ? s(staff[0], "zendesk_user_id") : "";
  if (!/^\d+$/.test(authorId) && actor.email) {
    try {
      const found = await zendesk(settings, `/users/search.json?query=${encodeURIComponent(`email:${actor.email.trim()}`)}`);
      const people = Array.isArray(found.users) ? found.users : [];
      const match = people
        .map((person) => obj(person))
        .find((person) => typeof person.email === "string" && person.email.trim().toLowerCase() === actor.email.trim().toLowerCase());
      if (match?.id != null) authorId = String(match.id);
    } catch {
      authorId = "";
    }
  }
  if (!/^\d+$/.test(authorId) && actor.email) {
    try {
      const me = obj((await zendesk(settings, "/users/me.json")).user);
      const email = typeof me.email === "string" ? me.email.trim().toLowerCase() : "";
      if (email && email === actor.email.trim().toLowerCase() && me.id != null) authorId = String(me.id);
    } catch {
      authorId = "";
    }
  }
  const asked = input.status === "closed" ? "solved" : input.status || "";
  const current = s(ticket, "status");
  const nextStatus = asked ? (asked === "new" ? "open" : asked) : input.body && current === "new" ? "open" : "";
  const commentBody = (input.body || "").trim();
  const payload: Record<string, unknown> = {};
  if (nextStatus) payload.status = nextStatus;
  if (input.priority) payload.priority = input.priority;
  if (commentBody) {
    const comment: Record<string, unknown> = { body: commentBody, public: true };
    if (/^\d+$/.test(authorId)) comment.author_id = Number(authorId);
    payload.comment = comment;
  }
  if (!Object.keys(payload).length) return "Nothing new to send to Zendesk.";
  const put = (body: Record<string, unknown>) =>
    zendesk(settings, `/tickets/${encodeURIComponent(zendeskId)}.json`, {
      method: "PUT",
      body: JSON.stringify({ ticket: body }),
    });
  try {
    await put(payload);
    return `Posted to Zendesk #${zendeskId} as ${who}.`;
  } catch (error) {
    const comment = obj(payload.comment);
    if (comment.author_id != null && commentBody) {
      try {
        await put({ ...payload, comment: { body: `${who}:\n${commentBody}`, public: true } });
        return `Posted to Zendesk #${zendeskId}. The reply is signed ${who}.`;
      } catch (second) {
        const message = second instanceof Error ? second.message : "Zendesk update failed.";
        return `Saved on this desk. Zendesk did not take the reply. ${message}`;
      }
    }
    if (!commentBody && nextStatus) {
      try {
        await put({ ...payload, comment: { body: `${who} set this ticket to ${nextStatus}.`, public: true } });
        return `Posted to Zendesk #${zendeskId} as ${who}. Status is ${nextStatus}.`;
      } catch {
        /* use the first error below */
      }
    }
    const message = error instanceof Error ? error.message : "Zendesk update failed.";
    return `Saved on this desk. Zendesk did not take the change. ${message}`;
  }
}

export const getShell = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<ShellInfo> => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    const settings = await sql<Row>`select brand_name, tagline from portal_settings where id = 1`;
    const live = await readZendesk(sql);
    const integration = await sql<Row>`select last_status from integration_settings where id = 1`;
    const setting = settings[0];
    const link = integration[0];
    const orders = await sql<Row>`
      select
        (select count(*)::int from orders where coalesce(zendesk_order_id, '') <> '' and (${actor.organizationId}::int is null or organization_id = ${actor.organizationId})) as orders,
        (select count(*)::int from tickets where coalesce(zendesk_id, '') <> '' and (${actor.organizationId}::int is null or organization_id = ${actor.organizationId})) as tickets,
        (
          (select count(*)::int from customer_users where coalesce(zendesk_user_id, '') <> '' and (${actor.organizationId}::int is null or organization_id = ${actor.organizationId}))
          + (select count(*)::int from shop_customers where coalesce(zendesk_user_id, '') <> '' and ${actor.organizationId}::int is null)
          + (select count(*)::int from portal_staff where coalesce(zendesk_user_id, '') <> '' and email <> '' and (${actor.organizationId}::int is null or organization_id = ${actor.organizationId}))
        ) as people,
        (select count(*)::int from organizations where coalesce(zendesk_org_id, '') <> '' and (${actor.organizationId}::int is null or id = ${actor.organizationId})) as companies,
        (select count(*)::int from products where coalesce(zendesk_record_id, '') <> '') as catalog
    `;
    const counts = orders[0];
    return {
      actor,
      brandName: setting ? s(setting, "brand_name") : "Manage Tech Service",
      tagline: setting ? s(setting, "tagline") : "",
      zendeskConnected: Boolean(clientCredentialsReady(live) || (live.subdomain && live.email && live.apiToken) || conversationsConfig().ready),
      zendeskStatus: link ? s(link, "last_status") : clientCredentialsReady(live) || live.apiToken || conversationsConfig().ready ? "ready" : "not_connected",
      orderCount: counts ? n(counts, "orders") : 0,
      ticketCount: counts ? n(counts, "tickets") : 0,
      peopleCount: counts ? n(counts, "people") : 0,
      catalogCount: counts ? n(counts, "catalog") : 0,
      companyCount: counts ? n(counts, "companies") : 0,
      noticeCount: (await noticeRows(sql, actor)).filter((row) => !b(row, "read")).length,
    };
  });

export const listNotifications = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<Notice[]> => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    return (await noticeRows(sql, actor)).map(mapNotice);
  });

export const getNotification = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: number) => data)
  .handler(async ({ data, context }): Promise<Notice> => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    const rows = await noticeRows(sql, actor);
    const row = rows.find((item) => n(item, "id") === data);
    if (!row) throw new Error("That notification is not available for your role.");
    await sql`
      insert into notification_reads (notification_id, user_id)
      values (${data}, ${actor.userId})
      on conflict (notification_id, user_id) do nothing
    `;
    return { ...mapNotice(row), read: true };
  });

export const getDashboard = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<Dashboard> => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    await ensureZendeskSync(sql, actor);
    const scope = actor.organizationId;
    const counts = await sql<Row>`
      select
        count(*) filter (where status = 'new') as incoming,
        count(*) filter (where status = 'open') as open_count,
        count(*) filter (where status = 'pending') as pending_count,
        count(*) filter (where status in ('solved', 'closed')) as solved_count,
        count(*) filter (where view_label = 'Need Invoice' and status in ('new', 'open', 'pending')) as invoice_count
      from tickets
      where coalesce(zendesk_id, '') <> '' and (${scope}::int is null or organization_id = ${scope})
    `;
    const orgs = await sql<Row>`
      select count(*)::int as n from organizations
      where coalesce(zendesk_org_id, '') <> '' and (${scope}::int is null or id = ${scope})
    `;
    const people = await sql<Row>`
      select count(*)::int as n from customer_users
      where coalesce(zendesk_user_id, '') <> '' and (${scope}::int is null or organization_id = ${scope})
    `;
    const recentTickets = await sql<Row>`
      select t.*, coalesce(o.name, '') as organization_name
      from tickets t
      left join organizations o on o.id = t.organization_id
      where coalesce(t.zendesk_id, '') <> '' and (${scope}::int is null or t.organization_id = ${scope})
      order by t.updated_at desc
      limit 6
    `;
    const pendingOrders = await sql.query<Row>(
      `${ORDER_SELECT}
       where o.status in ('pending', 'approved', 'processing')
         and ($1::int is null or o.organization_id = $1)
       order by o.updated_at desc
       limit 5`,
      [scope],
    );
    const recentOrders = await sql.query<Row>(
      `${ORDER_SELECT}
       where ($1::int is null or o.organization_id = $1)
       order by o.updated_at desc
       limit 5`,
      [scope],
    );
    const activity = scope == null
      ? await sql<Row>`select * from audit_logs order by created_at desc limit 8`
      : await sql<Row>`
          select * from audit_logs
          where actor_user_id = ${actor.userId}
             or target ilike ${"%" + (actor.organizationName ?? "") + "%"}
             or detail ilike ${"%" + (actor.organizationName ?? "") + "%"}
          order by created_at desc
          limit 8
        `;
    const count = counts[0] ?? {};
    return {
      orgCount: orgs[0] ? n(orgs[0], "n") : 0,
      userCount: people[0] ? n(people[0], "n") : 0,
      tickets: {
        incoming: n(count, "incoming"),
        open: n(count, "open_count"),
        pending: n(count, "pending_count"),
        solved: n(count, "solved_count"),
      },
      invoiceCount: n(count, "invoice_count"),
      recentTickets: recentTickets.map(mapTicket),
      pendingOrders: pendingOrders.map((row) => mapOrder(row)),
      recentOrders: recentOrders.map((row) => mapOrder(row)),
      activity: activity.map(mapAudit),
    };
  });

function ticketFilter(input: unknown): TicketFilter {
  const raw = obj(input);
  return {
    q: str(raw.q, 120),
    status: str(raw.status, 32) || "unresolved",
    orgId: intish(raw.orgId),
    category: str(raw.category, 80),
    assignee: str(raw.assignee, 120),
    view: str(raw.view, 80),
  };
}

export const listTickets = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator(ticketFilter)
  .handler(async ({ context, data }): Promise<TicketList> => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    await ensureZendeskSync(sql, actor);
    if (data.orgId) assertOrg(actor, data.orgId);
    const clauses = ["coalesce(t.zendesk_id, '') <> ''"];
    const params: unknown[] = [];
    const add = (clause: string, value: unknown) => {
      params.push(value);
      clauses.push(clause.replace("?", `$${params.length}`));
    };
    if (actor.organizationId != null) add("t.organization_id = ?", actor.organizationId);
    if (data.orgId) add("t.organization_id = ?", data.orgId);
    if (data.status === "unresolved") clauses.push("t.status in ('new','open','pending')");
    else if (data.status === "solved") clauses.push("t.status in ('solved','closed')");
    else if (data.status && data.status !== "all") add("t.status = ?", data.status);
    const viewClause = ticketViewClause(data.view);
    if (viewClause?.param !== undefined) add(viewClause.sql, viewClause.param);
    else if (viewClause) clauses.push(viewClause.sql);
    if (data.category) add("t.category = ?", data.category);
    if (data.assignee) add("t.assignee = ?", data.assignee);
    if (data.q) {
      params.push(`%${data.q}%`);
      const like = `$${params.length}`;
      params.push(data.q.replace(/^#/, ""));
      const exact = `$${params.length}`;
      clauses.push(
        `(t.subject ilike ${like} or coalesce(t.zendesk_id, '') ilike ${like} or cast(t.id as text) = ${exact})`,
      );
    }
    const tickets = await sql.query<Row>(
      `select t.*, coalesce(o.name, '') as organization_name
       from tickets t
       left join organizations o on o.id = t.organization_id
       where ${clauses.join(" and ")}
       order by t.updated_at desc
       limit 200`,
      params,
    );
    const categories = await sql.query<Row>(
      `select distinct category from tickets
       where category <> '' and coalesce(zendesk_id, '') <> '' and ($1::int is null or organization_id = $1)
       order by category`,
      [actor.organizationId],
    );
    const assignees = await sql.query<Row>(
      `select distinct assignee from tickets
       where assignee <> '' and coalesce(zendesk_id, '') <> '' and ($1::int is null or organization_id = $1)
       order by assignee`,
      [actor.organizationId],
    );
    return {
      tickets: tickets.map(mapTicket),
      orgs: await orgNames(sql, actor),
      categories: categories.map((row) => s(row, "category")),
      assignees: assignees.map((row) => s(row, "assignee")),
    };
  });

async function fetchTicket(sql: Sql, actor: Actor, id: number): Promise<TicketDetail> {
  const rows = await sql<Row>`
    select t.*, coalesce(o.name, '') as organization_name
    from tickets t
    left join organizations o on o.id = t.organization_id
    where t.id = ${id}
  `;
  const row = rows[0];
  if (!row || !s(row, "zendesk_id")) throw new Error("Ticket not found.");
  const ticket = mapTicket(row);
  assertOrg(actor, ticket.organizationId);
  const comments = await sql<Row>`
    select * from ticket_comments where ticket_id = ${id} order by created_at asc, id asc
  `;
  const assignees = await sql.query<Row>(
    `select distinct name from (
       select assignee as name from tickets where assignee <> '' and ($1::int is null or organization_id = $1)
       union
       select name from portal_staff where active = true
     ) people
     order by name`,
    [actor.organizationId],
  );
  return {
    ticket,
    comments: comments.map((comment) => ({
      id: n(comment, "id"),
      authorName: s(comment, "author_name"),
      body: s(comment, "body"),
      publicNote: b(comment, "public_note"),
      createdAt: s(comment, "created_at"),
    })),
    assignees: assignees.map((item) => s(item, "name")).filter(Boolean),
    canDelete: isDeskAdmin(actor),
  };
}

export const getTicket = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((id: number) => {
    const value = intish(id);
    if (!value) throw new Error("Missing ticket.");
    return value;
  })
  .handler(async ({ context, data }): Promise<TicketDetail> => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    const detail = await fetchTicket(sql, actor, data);
    if (detail.ticket.zendeskId) {
      try {
        await refreshRemoteTicket(sql, detail.ticket);
        return fetchTicket(sql, actor, data);
      } catch {
        return detail;
      }
    }
    return detail;
  });

export const replyTicket = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const ticketId = intish(raw.ticketId);
    const body = str(raw.body, 4000);
    if (!ticketId || !body) throw new Error("Write a reply before sending.");
    return { ticketId, body, publicNote: flag(raw.publicNote, true) };
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    const detail = await fetchTicket(sql, actor, data.ticketId);
    const nextStatus = detail.ticket.status === "new" ? "open" : detail.ticket.status;
    const author = data.publicNote ? await supportReplyName(sql) : actor.name;
    await sql`
      insert into ticket_comments (ticket_id, author_name, body, public_note)
      values (${data.ticketId}, ${author}, ${data.body}, ${data.publicNote})
    `;
    await sql`
      update tickets set status = ${nextStatus}, updated_at = now() where id = ${data.ticketId}
    `;
    const warning = await pushTicketComment(sql, detail.ticket, data.body, data.publicNote, nextStatus);
    await audit(
      sql,
      actor,
      data.publicNote ? "Public reply" : "Internal note",
      detail.ticket.zendeskId || String(detail.ticket.id),
      warning ? `${data.body.slice(0, 140)} Zendesk: ${warning}` : data.body.slice(0, 180),
    );
    return { warning };
  });

export const updateTicket = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const id = intish(raw.id);
    if (!id) throw new Error("Missing ticket.");
    const status = str(raw.status, 32);
    const allowed = ["new", "open", "pending", "solved", "closed"];
    if (status && !allowed.includes(status)) throw new Error("Unknown status.");
    return {
      id,
      status,
      assignee: str(raw.assignee, 120),
      priority: str(raw.priority, 32),
      organizationId: raw.organizationId === undefined ? undefined : intish(raw.organizationId),
    };
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    const existing = await fetchTicket(sql, actor, data.id);
    const organizationId =
      data.organizationId === undefined ? existing.ticket.organizationId : data.organizationId;
    assertOrg(actor, existing.ticket.organizationId);
    assertOrg(actor, organizationId);
    const status = data.status || existing.ticket.status;
    const assignee = data.assignee;
    const priority = data.priority || existing.ticket.priority;
    await sql`
      update tickets set
        status = ${status},
        assignee = ${assignee},
        priority = ${priority},
        organization_id = ${organizationId},
        updated_at = now()
      where id = ${data.id}
    `;
    const settings = await readZendesk(sql);
    let warning = "";
    if (supportConnected(settings) && existing.ticket.zendeskId) {
      try {
        const ticketBody: Record<string, unknown> = {};
        if (status !== existing.ticket.status) ticketBody.status = status === "new" ? "open" : status;
        if (priority && priority !== existing.ticket.priority) ticketBody.priority = priority;
        if (assignee !== existing.ticket.assignee) {
          if (!assignee) {
            ticketBody.assignee_id = null;
          } else {
            const found = await zendesk(settings, `/users/search.json?query=${encodeURIComponent(assignee)}`);
            const people = Array.isArray(found.users) ? found.users : [];
            const match = people
              .map((person) => obj(person))
              .find((person) => typeof person.name === "string" && person.name.toLowerCase() === assignee.toLowerCase());
            const chosen = match ?? (people[0] ? obj(people[0]) : null);
            if (chosen?.id != null) ticketBody.assignee_id = chosen.id;
          }
        }
        if (Object.keys(ticketBody).length) {
          await zendesk(settings, `/tickets/${encodeURIComponent(existing.ticket.zendeskId)}.json`, {
            method: "PUT",
            body: JSON.stringify({ ticket: ticketBody }),
          });
        }
      } catch (error) {
        warning = error instanceof Error ? error.message : "Zendesk status update failed.";
        await rememberZendesk(sql, "error", warning, false);
      }
    }
    await audit(
      sql,
      actor,
      "Updated ticket",
      existing.ticket.zendeskId || String(data.id),
      `Status ${status}. Assignee ${assignee || "unassigned"}.`,
    );
    return { warning };
  });

const ORG_SELECT = `
  select o.*,
    (select count(*)::int from customer_users cu where cu.organization_id = o.id and coalesce(cu.zendesk_user_id, '') <> '') as user_count,
    (select count(*)::int from tickets t where t.organization_id = o.id and coalesce(t.zendesk_id, '') <> '' and t.status in ('new','open','pending')) as open_tickets,
    (select count(*)::int from orders ord where ord.organization_id = o.id and coalesce(ord.zendesk_order_id, '') <> '') as order_count
  from organizations o
`;

export const listOrgs = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<Org[]> => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    const rows = await sql.query<Row>(
      `${ORG_SELECT} where coalesce(o.zendesk_org_id, '') <> '' and ($1::int is null or o.id = $1) order by o.name`,
      [actor.organizationId],
    );
    return rows.map(mapOrg);
  });

export const getOrg = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((id: number) => {
    const value = intish(id);
    if (!value) throw new Error("Missing company.");
    return value;
  })
  .handler(async ({ context, data }): Promise<OrgDetail> => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertOrg(actor, data);
    const rows = await sql.query<Row>(`${ORG_SELECT} where o.id = $1`, [data]);
    const row = rows[0];
    if (!row) throw new Error("Company not found.");
    const people = await sql<Row>`
      select cu.*, o.name as organization_name
      from customer_users cu
      left join organizations o on o.id = cu.organization_id
      where cu.organization_id = ${data}
      order by cu.name
    `;
    const tickets = await sql<Row>`
      select t.*, o.name as organization_name
      from tickets t
      left join organizations o on o.id = t.organization_id
      where t.organization_id = ${data}
      order by t.updated_at desc
      limit 12
    `;
    const orders = await sql.query<Row>(
      `${ORDER_SELECT} where o.organization_id = $1 order by o.updated_at desc limit 12`,
      [data],
    );
    return {
      org: mapOrg(row),
      people: people.map(mapCustomer),
      tickets: tickets.map(mapTicket),
      orders: orders.map((item) => mapOrder(item)),
      canDelete: isDeskAdmin(actor),
    };
  });

export const saveOrg = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const name = str(raw.name, 160);
    if (!name) throw new Error("Company name is required.");
    return {
      id: intish(raw.id),
      name,
      domain: str(raw.domain, 160),
      industry: str(raw.industry, 80),
      phone: str(raw.phone, 40),
      address: str(raw.address, 240),
      zendeskOrgId: str(raw.zendeskOrgId, 40),
      notes: str(raw.notes, 2000),
      portalAccess: flag(raw.portalAccess, true),
      orderingEnabled: flag(raw.orderingEnabled, true),
      userRequestsEnabled: flag(raw.userRequestsEnabled, true),
      approvalRequired: flag(raw.approvalRequired, true),
    };
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    if (data.id) assertOrg(actor, data.id);
    else if (actor.organizationId != null) {
      throw new Error("You can only edit your assigned company.");
    }
    if (data.id) {
      await sql`
        update organizations set
          name = ${data.name},
          domain = ${data.domain},
          industry = ${data.industry},
          phone = ${data.phone},
          address = ${data.address},
          zendesk_org_id = ${data.zendeskOrgId},
          notes = ${data.notes},
          portal_access = ${data.portalAccess},
          ordering_enabled = ${data.orderingEnabled},
          user_requests_enabled = ${data.userRequestsEnabled},
          approval_required = ${data.approvalRequired}
        where id = ${data.id}
      `;
      await audit(sql, actor, "Updated company", data.name, data.portalAccess ? "Portal access on." : "Portal access off.");
      return { id: data.id };
    }
    const inserted = await sql<Row>`
      insert into organizations (
        name, domain, industry, phone, address, zendesk_org_id, notes,
        portal_access, ordering_enabled, user_requests_enabled, approval_required
      ) values (
        ${data.name}, ${data.domain}, ${data.industry}, ${data.phone}, ${data.address},
        ${data.zendeskOrgId}, ${data.notes}, ${data.portalAccess}, ${data.orderingEnabled},
        ${data.userRequestsEnabled}, ${data.approvalRequired}
      )
      returning id
    `;
    const id = n(inserted[0], "id");
    await audit(sql, actor, "Added company", data.name, data.domain);
    return { id };
  });

export const getPeople = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<PeopleData> => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    const people = await sql.query<Row>(
      `select cu.*, coalesce(o.name, '') as organization_name, 'company' as source,
        coalesce((select count(*)::int from orders ord where ord.customer_user_id = cu.id), 0) as order_count,
        (select ord.id from orders ord where ord.customer_user_id = cu.id order by ord.id desc limit 1) as last_order_id,
        coalesce((select ord.status from orders ord where ord.customer_user_id = cu.id order by ord.id desc limit 1), '') as last_order_status,
        (select t.id from tickets t where lower(t.requester_email) = lower(cu.email) order by t.id desc limit 1) as ticket_id,
        coalesce((select t.zendesk_id from tickets t where lower(t.requester_email) = lower(cu.email) and t.zendesk_id is not null order by t.id desc limit 1), '') as zendesk_ticket_id
       from customer_users cu
       left join organizations o on o.id = cu.organization_id
       where coalesce(cu.zendesk_user_id, '') <> '' and ($1::int is null or cu.organization_id = $1)
       order by cu.name`,
      [actor.organizationId],
    );
    const staff = await sql.query<Row>(
      `select staff.user_id as staff_user_id, staff.name, staff.email, staff.role as permission_level, staff.organization_id,
        staff.active, staff.created_at, staff.zendesk_user_id, coalesce(org.name, '') as organization_name, 'portal' as source,
        coalesce((select count(*)::int from orders ord where lower(ord.ship_email) = lower(staff.email)), 0) as order_count,
        (select ord.id from orders ord where lower(ord.ship_email) = lower(staff.email) order by ord.id desc limit 1) as last_order_id,
        coalesce((select ord.status from orders ord where lower(ord.ship_email) = lower(staff.email) order by ord.id desc limit 1), '') as last_order_status,
        (select t.id from tickets t where lower(t.requester_email) = lower(staff.email) order by t.id desc limit 1) as ticket_id,
        coalesce((select t.zendesk_id from tickets t where lower(t.requester_email) = lower(staff.email) and t.zendesk_id is not null order by t.id desc limit 1), '') as zendesk_ticket_id
       from portal_staff staff
       left join organizations org on org.id = staff.organization_id
       where coalesce(staff.zendesk_user_id, '') <> '' and staff.email <> '' and ($1::int is null or staff.organization_id = $1)
       order by staff.name`,
      [actor.organizationId],
    );
    const shop = actor.organizationId
      ? []
      : await sql<Row>`
          select sc.id, sc.name, sc.email, sc.phone, sc.city, sc.created_at, sc.zendesk_user_id, sc.pay_later,
            coalesce(sc.role_id, 'regular') as permission_level, 'shop' as source,
            coalesce((select count(*)::int from orders ord where ord.shop_customer_id = sc.id), 0) as order_count,
            (select ord.id from orders ord where ord.shop_customer_id = sc.id order by ord.id desc limit 1) as last_order_id,
            coalesce((select ord.status from orders ord where ord.shop_customer_id = sc.id order by ord.id desc limit 1), '') as last_order_status,
            (select t.id from tickets t where lower(t.requester_email) = lower(sc.email) order by t.id desc limit 1) as ticket_id,
            coalesce((select t.zendesk_id from tickets t where lower(t.requester_email) = lower(sc.email) and t.zendesk_id is not null order by t.id desc limit 1), '') as zendesk_ticket_id
          from shop_customers sc
          where coalesce(sc.zendesk_user_id, '') <> ''
          order by sc.created_at desc
        `;
    const requests = await sql.query<Row>(
      `select r.*, coalesce(o.name, '') as organization_name
       from user_requests r
       left join organizations o on o.id = r.organization_id
       where ($1::int is null or r.organization_id = $1)
       order by case when r.status = 'pending' then 0 else 1 end, r.created_at desc`,
      [actor.organizationId],
    );
    const policies = await sql<Row>`select * from role_policies order by id`;
    const directory = people.map(mapCustomer);
    const buyers = shop.map((row) => ({
      ...mapCustomer({ ...row, active: true, organization_name: s(row, "city") }),
      title: "Online shop",
      active: true,
      source: "shop" as const,
    }));
    const accounts = staff.map((row) => ({
      ...mapCustomer(row),
      id: 0,
      title: s(row, "permission_level") === "owner" ? "Super Admin" : s(row, "permission_level") || "Staff",
      source: "portal" as const,
      canOrder: false,
      canRequestUsers: false,
      canApproveOrders: false,
    }));
    return {
      people: [...accounts, ...directory, ...buyers],
      requests: requests.map(mapRequest),
      orgs: await orgNames(sql, actor),
      policies: policies.map(mapPolicy),
      canDelete: isDeskAdmin(actor),
    };
  });

export const saveCustomer = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const name = str(raw.name, 160);
    const email = str(raw.email, 180);
    if (!name || !email) throw new Error("Name and email are required.");
    const level = str(raw.permissionLevel, 32) || "regular";
    if (level !== "regular" && level !== "authorized") throw new Error("Unknown permission level.");
    return {
      id: intish(raw.id),
      organizationId: intish(raw.organizationId),
      name,
      email,
      title: str(raw.title, 120),
      permissionLevel: level,
      canOrder: flag(raw.canOrder),
      canRequestUsers: flag(raw.canRequestUsers),
      canApproveOrders: flag(raw.canApproveOrders),
      active: flag(raw.active, true),
      zendeskUserId: str(raw.zendeskUserId, 40),
    };
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    assertOrg(actor, data.organizationId);
    const duplicate = await sql<Row>`
      select id from customer_users
      where lower(email) = lower(${data.email}) and id <> ${data.id ?? 0}
      limit 1
    `;
    if (duplicate[0]) throw new Error("That email is already in the directory.");
    if (data.id) {
      const existing = await sql<Row>`select organization_id from customer_users where id = ${data.id}`;
      if (!existing[0]) throw new Error("Person not found.");
      assertOrg(actor, nid(existing[0], "organization_id"));
      await sql`
        update customer_users set
          organization_id = ${data.organizationId},
          name = ${data.name},
          email = ${data.email},
          title = ${data.title},
          permission_level = ${data.permissionLevel},
          can_order = ${data.canOrder},
          can_request_users = ${data.canRequestUsers},
          can_approve_orders = ${data.canApproveOrders},
          active = ${data.active},
          zendesk_user_id = ${data.zendeskUserId}
        where id = ${data.id}
      `;
      await audit(sql, actor, "Updated person", data.email, data.active ? data.permissionLevel : "Deactivated");
      return { id: data.id, ticketId: 0, zendeskId: "", warning: "" };
    }
    const zendeskUserId = await upsertConversationUser({
      externalId: `portal:${data.email.toLowerCase()}`,
      name: data.name,
      email: data.email.toLowerCase(),
      company: "",
    }).catch(() => "");
    const inserted = await sql<Row>`
      insert into customer_users (
        organization_id, name, email, title, permission_level,
        can_order, can_request_users, can_approve_orders, active, zendesk_user_id
      ) values (
        ${data.organizationId}, ${data.name}, ${data.email}, ${data.title}, ${data.permissionLevel},
        ${data.canOrder}, ${data.canRequestUsers}, ${data.canApproveOrders}, ${data.active}, ${zendeskUserId || data.zendeskUserId}
      )
      returning id
    `;
    await audit(sql, actor, "Invited person", data.email, data.permissionLevel);
    const ticket = await openWelcomeTicket(sql, {
      name: data.name,
      email: data.email,
      organizationId: data.organizationId,
      source: "Admin invite",
      detail: data.title,
      actorName: actor.name,
    });
    return { id: n(inserted[0], "id"), ...ticket };
  });

export const reviewRequest = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const id = intish(raw.id);
    const decision = str(raw.decision, 16);
    if (!id || (decision !== "approved" && decision !== "denied")) throw new Error("Choose a decision.");
    return { id, decision };
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    const rows = await sql<Row>`select * from user_requests where id = ${data.id}`;
    const request = rows[0];
    if (!request) throw new Error("Request not found.");
    if (s(request, "status") !== "pending") throw new Error("That request is already reviewed.");
    const organizationId = nid(request, "organization_id");
    assertOrg(actor, organizationId);
    let ticket: { ticketId: number; zendeskId: string; warning: string } | null = null;
    if (data.decision === "approved") {
      const duplicate = await sql<Row>`select id from customer_users where lower(email) = lower(${s(request, "requested_email")}) limit 1`;
      if (duplicate[0]) throw new Error("That email is already in the directory.");
      await sql`
        insert into customer_users (
          organization_id, name, email, title, permission_level, active
        ) values (
          ${organizationId}, ${s(request, "requested_name")}, ${s(request, "requested_email")},
          'Requested user', 'regular', true
        )
      `;
      ticket = await openWelcomeTicket(sql, {
        name: s(request, "requested_name"),
        email: s(request, "requested_email"),
        organizationId,
        source: "Approved access request",
        detail: `Requested by ${s(request, "requested_by")}`,
        actorName: actor.name,
      });
      const zendeskUserId = await upsertZendeskUser(sql, {
        name: s(request, "requested_name"),
        email: s(request, "requested_email"),
        kind: "customer",
      }).catch(() => "");
      if (zendeskUserId) {
        await sql`update customer_users set zendesk_user_id = ${zendeskUserId} where lower(email) = lower(${s(request, "requested_email")})`;
      }
    }
    await sql`update user_requests set status = ${data.decision} where id = ${data.id}`;
    await audit(sql, actor, data.decision === "approved" ? "Approved user" : "Denied user", s(request, "requested_email"), s(request, "organization_id"));
    return { ok: true, ticketId: ticket?.ticketId ?? 0, zendeskId: ticket?.zendeskId ?? "", warning: ticket?.warning ?? "" };
  });

export const listProducts = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<Product[]> => {
    const sql = await getSql();
    await loadActor(sql, context.userId);
    const settings = await readZendesk(sql);
    if (supportConnected(settings)) {
      await alignCatalog(sql, (path, init) => zendesk(settings, path, init)).catch(() => undefined);
    }
    const rows = await sql<Row>`select * from products where zendesk_record_id <> '' order by category, name`;
    return attachImages(sql, rows.map(mapProduct));
  });

export const saveProduct = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const name = str(raw.name, 160);
    const sku = str(raw.sku, 40);
    if (!name || !sku) throw new Error("Name and SKU are required.");
    const price = intish(raw.priceCents);
    if (price == null || price < 0) throw new Error("Enter a price.");
    const imageUrl = typeof raw.imageUrl === "string" ? raw.imageUrl : "";
    const images = (Array.isArray(raw.images) ? raw.images : [])
      .filter((item): item is string => typeof item === "string" && item.length > 0)
      .slice(0, 8);
    if (imageUrl && !images.includes(imageUrl)) images.unshift(imageUrl);
    const photos = images.slice(0, 8);
    if (photos.some((item) => item.length > 900000)) throw new Error("A photo is too large. Use images under 8 MB.");
    const main = imageUrl && photos.includes(imageUrl) ? imageUrl : photos[0] ?? "";
    const visibility = str(raw.visibility, 32) === "authorized" ? "authorized" : "all";
    return {
      id: intish(raw.id),
      sku,
      name,
      category: str(raw.category, 80),
      description: str(raw.description, 2000),
      specs: str(raw.specs, 2000),
      priceCents: price,
      stock: Math.max(0, intish(raw.stock) ?? 0),
      imageUrl: main,
      images: photos,
      available: flag(raw.available, true),
      visibility,
    };
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    if (data.id) {
      await sql`
        update products set
          sku = ${data.sku},
          name = ${data.name},
          category = ${data.category},
          description = ${data.description},
          specs = ${data.specs},
          price_cents = ${data.priceCents},
          stock = ${data.stock},
          image_url = ${data.imageUrl},
          available = ${data.available},
          visibility = ${data.visibility}
        where id = ${data.id}
      `;
      await replaceImages(sql, data.id, data.images);
      await audit(sql, actor, "Updated product", data.sku, data.available ? "Available" : "Hidden");
      await mirrorCommerce(sql, "product", data.id);
      return { id: data.id };
    }
    const inserted = await sql<Row>`
      insert into products (sku, name, category, description, specs, price_cents, stock, image_url, available, visibility)
      values (
        ${data.sku}, ${data.name}, ${data.category}, ${data.description}, ${data.specs},
        ${data.priceCents}, ${data.stock}, ${data.imageUrl}, ${data.available}, ${data.visibility}
      )
      returning id
    `;
    const id = n(inserted[0], "id");
    await replaceImages(sql, id, data.images);
    await audit(sql, actor, "Added product", data.sku, data.name);
    await mirrorCommerce(sql, "product", id);
    return { id };
  });

export const removeProduct = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((id: number) => {
    const value = intish(id);
    if (!value) throw new Error("Missing product.");
    return value;
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    const used = await sql<Row>`select count(*)::int as n from order_items where product_id = ${data}`;
    const count = used[0] ? n(used[0], "n") : 0;
    if (count > 0) {
      await sql`update products set available = false where id = ${data}`;
      await audit(sql, actor, "Retired product", String(data), "Kept for order history and marked unavailable.");
      return { archived: true };
    }
    await sql`delete from products where id = ${data}`;
    await audit(sql, actor, "Removed product", String(data), "");
    return { archived: false };
  });

export const importProducts = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const rows = Array.isArray(raw.rows) ? raw.rows : [];
    if (!rows.length) throw new Error("That spreadsheet has no products.");
    if (rows.length > 200) throw new Error("Import up to 200 products at a time.");
    return {
      rows: rows.map((item) => {
        const row = obj(item);
        const image = typeof row.imageUrl === "string" ? row.imageUrl.trim() : "";
        const imageUrl = image.startsWith("https://") || image.startsWith("http://") || image.startsWith("/") ? image.slice(0, 500) : "";
        const price = intish(row.priceCents);
        return {
          sku: str(row.sku, 40),
          name: str(row.name, 160),
          category: str(row.category, 80) || "Accessories",
          description: str(row.description, 2000),
          specs: str(row.specs, 2000),
          priceCents: price != null && price >= 0 ? price : -1,
          imageUrl,
          available: flag(row.available, true),
          visibility: str(row.visibility, 32) === "authorized" ? "authorized" : "all",
        };
      }),
    };
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    let created = 0;
    let updated = 0;
    let skipped = 0;
    for (const row of data.rows) {
      if (!row.sku || !row.name || row.priceCents < 0) {
        skipped += 1;
        continue;
      }
      const existing = await sql<Row>`select id from products where lower(sku) = lower(${row.sku}) order by id limit 1`;
      const current = existing[0];
      if (current) {
        const id = n(current, "id");
        if (row.imageUrl) {
          await sql`
            update products set
              sku = ${row.sku}, name = ${row.name}, category = ${row.category},
              description = ${row.description}, specs = ${row.specs}, price_cents = ${row.priceCents},
              image_url = ${row.imageUrl}, available = ${row.available}, visibility = ${row.visibility}
            where id = ${id}
          `;
        } else {
          await sql`
            update products set
              sku = ${row.sku}, name = ${row.name}, category = ${row.category},
              description = ${row.description}, specs = ${row.specs}, price_cents = ${row.priceCents},
              available = ${row.available}, visibility = ${row.visibility}
            where id = ${id}
          `;
        }
        updated += 1;
      } else {
        await sql`
          insert into products (sku, name, category, description, specs, price_cents, image_url, available, visibility)
          values (
            ${row.sku}, ${row.name}, ${row.category}, ${row.description}, ${row.specs},
            ${row.priceCents}, ${row.imageUrl}, ${row.available}, ${row.visibility}
          )
        `;
        created += 1;
      }
    }
    if (created + updated === 0) throw new Error("No products were imported. Each row needs a SKU, a name, and a price.");
    await audit(sql, actor, "Imported catalog", `${created} new`, `${updated} updated, ${skipped} skipped`);
    return { created, updated, skipped };
  });

async function orderById(sql: Sql, id: number, actor: Actor): Promise<Order> {
  const rows = await sql.query<Row>(`${ORDER_SELECT} where o.id = $1`, [id]);
  const row = rows[0];
  if (!row || !s(row, "zendesk_order_id")) throw new Error("Order not found.");
  assertOrg(actor, n(row, "organization_id"));
  const items = await sql<Row>`select * from order_items where order_id = ${id} order by id`;
  return mapOrder(row, items.map(mapItem));
}

export const listOrders = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<Order[]> => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    const rows = await sql.query<Row>(
      `${ORDER_SELECT} where coalesce(o.zendesk_order_id, '') <> '' and ($1::int is null or o.organization_id = $1) order by o.updated_at desc`,
      [actor.organizationId],
    );
    return rows.map((row) => mapOrder(row));
  });

export const getOrder = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((id: number) => {
    const value = intish(id);
    if (!value) throw new Error("Missing order.");
    return value;
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    const order = await orderById(sql, data, actor);
    const events = await orderEvents(sql, order.id);
    const orgs = await orgNames(sql, actor);
    const people = await sql.query<Row>(
      `select id, name, organization_id, can_order, permission_level from customer_users
       where ($1::int is null or organization_id = $1) and active = true order by name`,
      [actor.organizationId],
    );
    const products = await sql<Row>`select id, name, sku, price_cents, available from products where coalesce(zendesk_record_id, '') <> '' order by name`;
    return {
      order: { ...order, events },
      orgs,
      people: people.map((row) => ({
        id: n(row, "id"),
        name: s(row, "name"),
        organizationId: nid(row, "organization_id"),
        canOrder: b(row, "can_order") || s(row, "permission_level") === "authorized",
      })),
      products: products.map((row) => ({
        id: n(row, "id"),
        name: s(row, "name"),
        sku: s(row, "sku"),
        priceCents: n(row, "price_cents"),
        available: b(row, "available"),
      })),
      canEdit: actor.role !== "viewer",
      canDelete: isDeskAdmin(actor),
    };
  });

export async function settleNewOrder(sql: Sql, orderId: number, actor: string) {
  try {
    await reserveOrder(sql, orderId);
  } catch (error) {
    await sql`delete from orders where id = ${orderId}`;
    throw error;
  }
  await recordEvent(sql, { orderId, kind: "placed", to: "pending", actor, detail: "Stock held" });
  await mailOrder(sql, orderId, "confirmation");
  await mirrorCommerce(sql, "order", orderId);
  await enqueueJob(sql, "order_ticket", `order-${orderId}`, { orderId });
  await runPortalJobs(sql).catch(() => undefined);
}

async function mailOrder(sql: Sql, orderId: number, template: string) {
  const rows = await sql<Row>`
    select o.ship_email, o.ship_name, o.payment_status, o.tracking_number, o.tracking_carrier,
      cu.email as customer_email, cu.name as customer_name,
      sc.email as shop_email, sc.name as shop_name
    from orders o
    left join customer_users cu on cu.id = o.customer_user_id
    left join shop_customers sc on sc.id = o.shop_customer_id
    where o.id = ${orderId}
  `;
  const row = rows[0];
  if (!row) return;
  const to = (s(row, "ship_email") || s(row, "customer_email") || s(row, "shop_email")).trim().toLowerCase();
  const name = s(row, "ship_name") || s(row, "customer_name") || s(row, "shop_name");
  if (to.includes("@") && !s(row, "ship_email")) {
    await sql`update orders set ship_email = ${to}, ship_name = ${name} where id = ${orderId}`;
  }
  const number = `MT-${1000 + orderId}`;
  if (template === "confirmation") {
    const invoice = await invoiceAttachment(sql, orderId);
    await sendOrderEmail(sql, {
      orderId,
      to,
      template,
      subject: `Invoice ${number}`,
      body: invoice?.html || `${invoice?.summary || `We received ${number}.`}\n\nThe invoice PDF is attached.`,
      attachment: invoice ? { filename: invoice.filename, content: invoice.content } : null,
    });
    return;
  }
  if (template === "payment_due") {
    await sendOrderEmail(sql, {
      orderId,
      to,
      template,
      subject: `${number} payment is still open`,
      body: `${number} is still unpaid. Pay from https://portal.managetechservice.com/production/user-portal/billing.`,
    });
    return;
  }
  if (template === "shipped" || template === "delivered") {
    await sendOrderEmail(sql, {
      orderId,
      to,
      template,
      subject: template === "delivered" ? `${number} delivered` : `${number} shipped`,
      body: `${number} is ${template}.${s(row, "tracking_number") ? ` Tracking ${s(row, "tracking_carrier")} ${s(row, "tracking_number")}.` : ""}`,
    });
  }
}

async function pushTicket(sql: Sql, ticketId: number) {
  const rows = await sql<Row>`select * from tickets where id = ${ticketId}`;
  const ticket = rows[0];
  const current = ticket ? s(ticket, "zendesk_id") : "";
  if (!ticket || /^\d+$/.test(current) || current.startsWith("sc:")) return;
  const settings = await readZendesk(sql);
  const comments = await sql<Row>`select body from ticket_comments where ticket_id = ${ticketId} order by id limit 1`;
  const smart = s(ticket, "smart_intake_json");
  if (smart) {
    if (!supportConnected(settings)) throw new Error("Zendesk support is not connected.");
    await sendStoredSmartTicket(sql, settings, ticketId, ticket, comments[0] ? s(comments[0], "body") : s(ticket, "subject"), JSON.parse(smart) as StoredSmartTicket);
    return;
  }
  if (!supportConnected(settings)) {
    const filed = await fileConversationTicket({
      subject: s(ticket, "subject"),
      body: comments[0] ? s(comments[0], "body") : s(ticket, "subject"),
      requesterName: s(ticket, "requester_name") || s(ticket, "requester_email"),
      requesterEmail: s(ticket, "requester_email"),
    }).catch(() => "");
    if (!filed) throw new Error("Zendesk Conversations did not accept the ticket.");
    await claimZendeskId(sql, ticketId, filed);
    return;
  }
  const createdId = await postZendeskTicket(settings, {
    subject: s(ticket, "subject"),
    body: comments[0] ? s(comments[0], "body") : s(ticket, "subject"),
    requesterName: s(ticket, "requester_name") || s(ticket, "requester_email"),
    requesterEmail: s(ticket, "requester_email"),
    status: "new",
  });
  if (createdId) await claimZendeskId(sql, ticketId, createdId);
}

async function ensureOrderTicket(sql: Sql, orderId: number) {
  const rows = await sql<Row>`
    select o.id, o.ticket_id, o.zendesk_ticket_id, o.organization_id, o.notes, coalesce(org.name, '') as organization_name,
      coalesce(nullif(o.ship_name, ''), cu.name, sc.name, '') as customer_name,
      coalesce(nullif(o.ship_email, ''), cu.email, sc.email, '') as customer_email
    from orders o
    left join organizations org on org.id = o.organization_id
    left join customer_users cu on cu.id = o.customer_user_id
    left join shop_customers sc on sc.id = o.shop_customer_id
    where o.id = ${orderId}
  `;
  const order = rows[0];
  if (!order) return;
  let ticketId = nid(order, "ticket_id") ?? 0;
  if (!ticketId) {
    const inserted = await sql<Row>`
      insert into tickets (
        subject, status, priority, category, organization_id, requester_name, requester_email, tags, view_label
      ) values (
        ${`Catalog order MT-${1000 + orderId}`}, 'open', 'normal', 'Ordering', ${n(order, "organization_id")},
        ${s(order, "customer_name")}, ${s(order, "customer_email")}, 'order,pending_order', 'Pending Orders'
      )
      returning id
    `;
    ticketId = n(inserted[0], "id");
    await sql`
      insert into ticket_comments (ticket_id, author_name, body, public_note)
      values (${ticketId}, 'Desk', ${`${s(order, "organization_name")}\n${s(order, "notes")}`}, true)
    `;
    await sql`update orders set ticket_id = ${ticketId}, updated_at = now() where id = ${orderId}`;
  }
  const remote = s(order, "zendesk_ticket_id");
  if (/^\d+$/.test(remote)) await claimZendeskId(sql, ticketId, remote);
  await pushTicket(sql, ticketId);
  const fresh = await sql<Row>`select zendesk_id from tickets where id = ${ticketId}`;
  const zendeskId = fresh[0] ? s(fresh[0], "zendesk_id") : "";
  if (zendeskId) await sql`update orders set zendesk_ticket_id = ${zendeskId} where id = ${orderId}`;
}

async function sweepDesk(sql: Sql) {
  const unpaid = await sql<Row>`
    select id from orders
    where payment_status in ('', 'pending', 'unpaid', 'portal')
      and status not in ('cancelled', 'fulfilled')
      and created_at < now() - interval '3 days'
    limit 20
  `;
  for (const row of unpaid) {
    const id = n(row, "id");
    await enqueueJob(sql, "remind_unpaid", `remind-${id}`, { orderId: id });
  }
  const stale = await sql<Row>`
    select id from orders
    where shipment_status = 'unfulfilled' and status in ('approved', 'processing')
      and created_at < now() - interval '2 days'
    limit 20
  `;
  for (const row of stale) {
    const id = n(row, "id");
    await enqueueJob(sql, "stale_shipment", `stale-${id}`, { orderId: id });
  }
}

/**
 * Drain due jobs. The timer, order placement and the staff button all come
 * through here; only one drain runs at a time (see `./single-flight`).
 */
export const runPortalJobs = singleFlight("portal-jobs", drainPortalJobs);

async function drainPortalJobs(sql: Sql) {
  await sweepDesk(sql);
  try {
    const { sweepSarahActions } = await import("./sarah");
    await sweepSarahActions(sql);
  } catch {
    /* Sarah's action table is created by migration. A missing table should not stop the other jobs. */
  }
  const jobs = await dueJobs(sql, 12);
  for (const job of jobs) {
    let payload: { orderId?: number; ticketId?: number; emailId?: number } = {};
    try {
      payload = JSON.parse(job.payload) as typeof payload;
    } catch {
      payload = {};
    }
    try {
      if (job.kind === "email" && payload.emailId) await resendStoredEmail(sql, payload.emailId);
      else if (job.kind === "zendesk_ticket" && payload.ticketId) await pushTicket(sql, payload.ticketId);
      else if (job.kind === "order_ticket" && payload.orderId) await ensureOrderTicket(sql, payload.orderId);
      else if (job.kind === "remind_unpaid" && payload.orderId) await mailOrder(sql, payload.orderId, "payment_due");
      else if (job.kind === "stale_shipment" && payload.orderId) {
        await recordEvent(sql, { orderId: payload.orderId, kind: "attention", actor: "Desk", detail: "Still unfulfilled after 2 days" });
      }
      await finishJob(sql, job.id, "", job.attempts + 1, job.maxAttempts);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Job failed.";
      await finishJob(sql, job.id, message, job.attempts + 1, job.maxAttempts);
    }
  }
}

export const runDeskJobs = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    await runPortalJobs(sql);
    await audit(sql, actor, "Ran desk jobs", "queue", "");
    return { ok: true };
  });

export const createOrder = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown): OrderDraft => {
    const raw = obj(input);
    const organizationId = intish(raw.organizationId);
    if (!organizationId) throw new Error("Choose a company.");
    const itemsRaw = Array.isArray(raw.items) ? raw.items : [];
    const items = itemsRaw
      .map((item) => {
        const row = obj(item);
        return { productId: intish(row.productId) ?? 0, quantity: intish(row.quantity) ?? 0 };
      })
      .filter((item) => item.productId > 0 && item.quantity > 0);
    if (!items.length) throw new Error("Add at least one product.");
    const paymentMethod = str(raw.paymentMethod, 32);
    const returnUrl = str(raw.returnUrl, 300);
    return {
      organizationId,
      customerUserId: intish(raw.customerUserId),
      notes: str(raw.notes, 2000),
      paymentMethod,
      returnUrl,
      items,
    };
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    assertOrg(actor, data.organizationId);
    const orgs = await sql<Row>`select * from organizations where id = ${data.organizationId}`;
    const org = orgs[0];
    if (!org) throw new Error("Company not found.");
    if (!b(org, "ordering_enabled")) throw new Error("Catalog ordering is turned off for this company.");
    if (!b(org, "portal_access")) throw new Error("Portal access is off for this company.");
    let buyerName = "";
    let buyerEmail = "";
    let buyerPhone = "";
    if (data.customerUserId) {
      const people = await sql<Row>`select * from customer_users where id = ${data.customerUserId}`;
      const person = people[0];
      if (!person || nid(person, "organization_id") !== data.organizationId) {
        throw new Error("That person is not in this company.");
      }
      if (!b(person, "can_order") && s(person, "permission_level") !== "authorized") {
        throw new Error("This person is not allowed to order products.");
      }
      buyerName = s(person, "name");
      buyerEmail = s(person, "email").trim().toLowerCase();
      buyerPhone = s(person, "phone");
      if (!buyerEmail.includes("@")) throw new Error("This person has no email address.");
    }
    const productRows = await sql.query<Row>(
      `select * from products where id in (${data.items.map((_, index) => `$${index + 1}`).join(",")})`,
      data.items.map((item) => item.productId),
    );
    if (productRows.length !== new Set(data.items.map((item) => item.productId)).size) {
      throw new Error("One of those products is no longer in the catalog.");
    }
    const unavailable = productRows.find((row) => !b(row, "available"));
    if (unavailable) throw new Error(`${s(unavailable, "name")} is not available.`);
    const status = b(org, "approval_required") ? "pending" : "approved";
    const payments = await readPayments(sql);
    const method = data.paymentMethod || payments.methods[0] || "";
    if (!payments.methods.includes(method)) {
      throw new Error("Choose a payment method that is turned on.");
    }
    if (method === "purchase_order" && payments.requirePo && !/\bpo\b|purchase order/i.test(data.notes)) {
      throw new Error("Add the purchase order number in the notes.");
    }
    const inserted = await sql<Row>`
      insert into orders (
        organization_id, customer_user_id, status, notes, approval_note, payment_method,
        ship_name, ship_email, ship_phone
      )
      values (
        ${data.organizationId},
        ${data.customerUserId},
        ${status},
        ${data.notes},
        ${status === "approved" ? "Approval is not required for this company." : ""},
        ${method},
        ${buyerName},
        ${buyerEmail},
        ${buyerPhone}
      )
      returning id
    `;
    const id = n(inserted[0], "id");
    for (const item of data.items) {
      const product = productRows.find((row) => n(row, "id") === item.productId);
      if (!product) continue;
      await sql`
        insert into order_items (order_id, product_id, product_name, sku, quantity, unit_price_cents)
        values (
          ${id}, ${item.productId}, ${s(product, "name")}, ${s(product, "sku")},
          ${item.quantity}, ${n(product, "price_cents")}
        )
      `;
    }
    const settings = await sql<Row>`select notify_new_order from portal_settings where id = 1`;
    const notify = settings[0] ? b(settings[0], "notify_new_order") : false;
    await audit(
      sql,
      actor,
      "Created order",
      `MT-${1000 + id}`,
      notify ? "Desk notification preference is on." : s(org, "name"),
    );
    let paymentUrl = "";
    if (method === "alternative") {
      const creds = await loadAlternativeCreds(sql);
      const buyer = data.customerUserId
        ? (await sql<Row>`select email from customer_users where id = ${data.customerUserId}`)[0]
        : undefined;
      const lines = data.items.map((item) => {
        const product = productRows.find((row) => n(row, "id") === item.productId);
        return {
          description: product ? s(product, "name") : "Product",
          amount: product ? n(product, "price_cents") / 100 : 0,
          quantity: item.quantity,
        };
      });
      const due = new Date();
      due.setDate(due.getDate() + 30);
      if (creds) {
        try {
          const checkout = await createAlternativeCheckout(creds, {
            reference: `MT-${1000 + id}`,
            returnUrl: data.returnUrl,
            externalId: `mts-org-${data.organizationId}`,
            name: s(org, "name"),
            email: buyer ? s(buyer, "email") : "",
            existingCustomerId: s(org, "alternative_customer_id"),
            dueDate: due.toISOString().slice(0, 10),
            lines,
          });
          paymentUrl = checkout.url;
          if (checkout.customerId) {
            await sql`update organizations set alternative_customer_id = ${checkout.customerId} where id = ${data.organizationId}`;
          }
          await sql`
            update orders set
              payment_url = ${paymentUrl},
              alternative_invoice_id = ${checkout.invoiceId},
              alternative_request_id = ${checkout.requestId},
              payment_status = ${checkout.paymentStatus}
            where id = ${id}
          `;
        } catch {
          paymentUrl = ALTERNATIVE_PORTAL;
          await sql`update orders set payment_url = ${paymentUrl}, payment_status = 'portal' where id = ${id}`;
        }
      } else {
        paymentUrl = ALTERNATIVE_PORTAL;
        await sql`update orders set payment_url = ${paymentUrl}, payment_status = 'portal' where id = ${id}`;
      }
    }
    await settleNewOrder(sql, id, actor.name);
    return { id, paymentUrl };
  });

export const updateOrder = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const id = intish(raw.id);
    const status = str(raw.status, 32);
    const allowed = ["pending", "approved", "processing", "fulfilled", "cancelled"];
    const shipments = ["unfulfilled", "shipped", "out_for_delivery", "delivered"];
    const shipmentStatus = str(raw.shipmentStatus, 32);
    if (!id || !allowed.includes(status)) throw new Error("Choose an order status.");
    const items = Array.isArray(raw.items)
      ? raw.items.map((item) => {
          const row = obj(item);
          const quantity = intish(row.quantity) ?? 0;
          if (quantity < 1 || quantity > 999) throw new Error("Enter a quantity between 1 and 999.");
          return { productId: intish(row.productId), sku: str(row.sku, 40), quantity };
        })
      : null;
    if (items && !items.length) throw new Error("An order needs at least one item.");
    return {
      id,
      status,
      approvalNote: str(raw.approvalNote, 2000),
      processingNote: str(raw.processingNote, 2000),
      shipmentStatus: shipments.includes(shipmentStatus) ? shipmentStatus : "unfulfilled",
      trackingNumber: str(raw.trackingNumber, 80),
      trackingCarrier: str(raw.trackingCarrier, 40),
      notes: typeof raw.notes === "string" ? str(raw.notes, 2000) : null,
      items,
    };
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    const order = await orderById(sql, data.id, actor);
    if (data.items) {
      await rebalanceHold(
        sql,
        data.id,
        data.items.filter((item) => item.productId).map((item) => ({ productId: item.productId as number, quantity: item.quantity })),
      );
    }
    await sql`
      update orders set
        status = ${data.status},
        approval_note = ${data.approvalNote},
        processing_note = ${data.processingNote},
        shipment_status = ${data.shipmentStatus},
        tracking_number = ${data.trackingNumber},
        tracking_carrier = ${data.trackingCarrier},
        notes = coalesce(${data.notes}, notes),
        updated_at = now()
      where id = ${data.id}
    `;
    if (data.items) {
      const existing = await sql<Row>`select * from order_items where order_id = ${data.id}`;
      const catalog = await sql<Row>`select * from products`;
      await sql`delete from order_items where order_id = ${data.id}`;
      for (const item of data.items) {
        const prior = item.productId
          ? existing.find((row) => nid(row, "product_id") === item.productId)
          : existing.find((row) => s(row, "sku") === item.sku);
        const product = item.productId ? catalog.find((row) => n(row, "id") === item.productId) : undefined;
        const source = prior ?? product;
        if (!source) throw new Error("That product is not on this order or in the catalog.");
        await sql`
          insert into order_items (order_id, product_id, product_name, sku, quantity, unit_price_cents)
          values (
            ${data.id},
            ${prior ? nid(prior, "product_id") : item.productId},
            ${prior ? s(prior, "product_name") : s(source, "name")},
            ${prior ? s(prior, "sku") : s(source, "sku")},
            ${item.quantity},
            ${prior ? n(prior, "unit_price_cents") : n(source, "price_cents")}
          )
        `;
      }
    }
    if (data.status === "cancelled") await setInventory(sql, data.id, "released");
    else if (order.status === "cancelled") await setInventory(sql, data.id, "held");
    if (order.status !== data.status) {
      await recordEvent(sql, { orderId: data.id, kind: "status", from: order.status, to: data.status, actor: actor.name });
    }
    if (order.shipmentStatus !== data.shipmentStatus) {
      await recordEvent(sql, {
        orderId: data.id,
        kind: "shipment",
        from: order.shipmentStatus,
        to: data.shipmentStatus,
        actor: actor.name,
        detail: data.trackingNumber,
      });
      if (data.shipmentStatus === "shipped" || data.shipmentStatus === "delivered") {
        await mailOrder(sql, data.id, data.shipmentStatus);
      }
    }
    await audit(sql, actor, "Updated order", order.number, data.status);
    await mirrorCommerce(sql, "order", data.id);
    return { ok: true };
  });

export const deleteOrder = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((id: number) => {
    const value = intish(id);
    if (!value) throw new Error("Missing order.");
    return value;
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertAdmin(actor);
    const order = await orderById(sql, data, actor);
    await removeOrderEverywhere(sql, data);
    await audit(sql, actor, "Deleted order", order.number, order.organizationName);
    return { ok: true };
  });

export const cancelOrder = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((id: number) => {
    const value = intish(id);
    if (!value) throw new Error("Missing order.");
    return value;
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    const order = await orderById(sql, data, actor);
    if (order.status === "cancelled") return { ok: true };
    if (["shipped", "out_for_delivery", "delivered"].includes(order.shipmentStatus)) {
      throw new Error("That order has already shipped, so it can't be cancelled.");
    }
    await sql`update orders set status = 'cancelled', updated_at = now() where id = ${data}`;
    await setInventory(sql, data, "released");
    await recordEvent(sql, { orderId: data, kind: "status", from: order.status, to: "cancelled", actor: actor.name });
    await audit(sql, actor, "Cancelled order", order.number, order.organizationName);
    await mirrorCommerce(sql, "order", data);
    return { ok: true };
  });

export const deleteTicket = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((id: number) => {
    const value = intish(id);
    if (!value) throw new Error("Missing ticket.");
    return value;
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertAdmin(actor);
    const detail = await fetchTicket(sql, actor, data);
    await sql`delete from tickets where id = ${data}`;
    await audit(sql, actor, "Deleted ticket", detail.ticket.zendeskId || String(data), detail.ticket.subject);
    return { ok: true };
  });

export const deleteOrg = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((id: number) => {
    const value = intish(id);
    if (!value) throw new Error("Missing company.");
    return value;
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertAdmin(actor);
    assertOrg(actor, data);
    const rows = await sql<Row>`select name from organizations where id = ${data}`;
    if (!rows[0]) throw new Error("Company not found.");
    const orders = await sql<Row>`select count(*)::int as n from orders where organization_id = ${data}`;
    if (n(orders[0], "n") > 0) throw new Error("This company still has orders. Delete those first.");
    await sql`delete from organizations where id = ${data}`;
    await audit(sql, actor, "Deleted company", s(rows[0], "name"), "");
    return { ok: true };
  });

export const deleteCustomer = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((id: number) => {
    const value = intish(id);
    if (!value) throw new Error("Missing person.");
    return value;
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertAdmin(actor);
    const rows = await sql<Row>`select name, organization_id from customer_users where id = ${data}`;
    if (!rows[0]) throw new Error("Person not found.");
    assertOrg(actor, nid(rows[0], "organization_id"));
    await sql`delete from customer_users where id = ${data}`;
    await audit(sql, actor, "Deleted person", s(rows[0], "name"), "");
    return { ok: true };
  });

export const trackAwb = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const awb = str(typeof input === "string" ? input : obj(input).awb, 40);
    if (awb.replace(/[^0-9A-Za-z]/g, "").length < 8) throw new Error("Scan or type the air waybill.");
    return awb;
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    await loadActor(sql, context.userId);
    return lookupAwb(data);
  });

export const linkOrderTicket = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((id: number) => {
    const value = intish(id);
    if (!value) throw new Error("Missing order.");
    return value;
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    const order = await orderById(sql, data, actor);
    if (order.ticketId) return { ticketId: order.ticketId, warning: "" };
    const subject = `Catalog order ${order.number}`;
    const body = [
      `${order.organizationName}`,
      order.customerName ? `Requester: ${order.customerName}` : "",
      ...order.items.map((item) => `${item.quantity} x ${item.productName} (${item.sku})`),
      order.notes,
    ]
      .filter(Boolean)
      .join("\n");
    const inserted = await sql<Row>`
      insert into tickets (
        subject, status, priority, category, organization_id, requester_name, requester_email,
        assignee, tags, view_label
      ) values (
        ${subject}, 'open', 'normal', 'Ordering', ${order.organizationId},
        ${order.customerName}, ${order.customerEmail}, ${actor.name},
        'order,pending_order', 'Pending Orders'
      )
      returning id
    `;
    const ticketId = n(inserted[0], "id");
    await sql`
      insert into ticket_comments (ticket_id, author_name, body, public_note)
      values (${ticketId}, ${actor.name}, ${body}, true)
    `;
    let zendeskId = "";
    let warning = "";
    const settings = await readZendesk(sql);
    if (settings.apiToken || supportConnected(settings)) {
      try {
        const orgRows = await sql<Row>`select zendesk_org_id from organizations where id = ${order.organizationId}`;
        const zendeskOrg = orgRows[0] ? s(orgRows[0], "zendesk_org_id") : "";
        const payload: Record<string, unknown> = {
          subject,
          comment: { body },
          tags: ["order", "pending_order", "portal"],
          status: "open",
        };
        if (zendeskOrg && Number.isFinite(Number(zendeskOrg))) payload.organization_id = Number(zendeskOrg);
        const created = await zendesk(settings, "/tickets.json", {
          method: "POST",
          body: JSON.stringify({ ticket: payload }),
        });
        const ticket = obj(created.ticket);
        zendeskId = ticket.id != null ? String(ticket.id) : "";
        if (zendeskId) {
          await claimZendeskId(sql, ticketId, zendeskId);
        }
      } catch (error) {
        warning = error instanceof Error ? error.message : "Could not create the Zendesk ticket.";
        await rememberZendesk(sql, "error", warning, false);
        await enqueueJob(sql, "zendesk_ticket", `ticket-${ticketId}`, { ticketId });
      }
    }
    await sql`
      update orders set ticket_id = ${ticketId}, zendesk_ticket_id = ${zendeskId}, updated_at = now()
      where id = ${order.id}
    `;
    await audit(sql, actor, "Linked order ticket", order.number, zendeskId || `Portal ticket ${ticketId}`);
    return { ticketId, warning };
  });

async function ensureDeskCatalog(sql: Sql) {
  await sql`
    create table if not exists zendesk_fields (
      zendesk_id text primary key,
      key text not null default '',
      title text not null,
      description text not null default '',
      field_type text not null default 'text',
      required boolean not null default false,
      active boolean not null default true,
      position integer not null default 0,
      system_field boolean not null default false,
      portal_visible boolean not null default false,
      options_json text not null default '[]'
    )
  `;
  await sql`alter table zendesk_fields add column if not exists portal_visible boolean not null default false`;
  await sql`
    create table if not exists zendesk_forms (
      zendesk_id text primary key,
      name text not null,
      active boolean not null default true,
      end_user_visible boolean not null default true,
      is_default boolean not null default false,
      position integer not null default 0,
      field_ids text not null default ''
    )
  `;
  await sql`alter table zendesk_forms add column if not exists conditions_json text not null default ''`;
  await sql`alter table integration_settings add column if not exists fields_synced_at timestamptz`;
}

function fieldOptions(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      const option = obj(item);
      const name = typeof option.name === "string" ? option.name : typeof option.raw_name === "string" ? option.raw_name : "";
      const stored = option.value != null ? String(option.value) : "";
      return { name: name.slice(0, 160), value: (stored || name).slice(0, 160) };
    })
    .filter((option) => option.name && option.value);
}

function formConditions(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const condition = obj(item);
    const children = Array.isArray(condition.child_fields)
      ? condition.child_fields
          .map((child) => {
            const row = obj(child);
            const id = row.id != null ? String(row.id) : "";
            return id ? { id, required: row.is_required === true } : null;
          })
          .filter((child): child is { id: string; required: boolean } => Boolean(child))
      : [];
    const parentId = condition.parent_field_id != null ? String(condition.parent_field_id) : "";
    return parentId && children.length ? [{ parentId, value: condition.value != null ? String(condition.value) : "", children }] : [];
  });
}

function storedConditions(text: string) {
  try {
    const parsed = JSON.parse(text || "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      const condition = obj(item);
      const children = Array.isArray(condition.children)
        ? condition.children
            .map((child) => {
              const row = obj(child);
              const id = row.id != null ? String(row.id) : "";
              return id ? { id, required: row.required === true } : null;
            })
            .filter((child): child is { id: string; required: boolean } => Boolean(child))
        : [];
      const parentId = condition.parentId != null ? String(condition.parentId) : "";
      return parentId && children.length ? [{ parentId, value: condition.value != null ? String(condition.value) : "", children }] : [];
    });
  } catch {
    return [];
  }
}

function shownByConditions(
  fields: { id: string; key: string }[],
  conditions: { parentId: string; value: string; children: { id: string; required: boolean }[] }[],
  values: Record<string, string>,
) {
  const childIds = new Set(conditions.flatMap((condition) => condition.children.map((child) => child.id)));
  const shown = new Set(fields.filter((field) => !childIds.has(field.id)).map((field) => field.id));
  const required = new Set<string>();
  for (const condition of conditions) {
    const parent = fields.find((field) => field.id === condition.parentId);
    const current = values[condition.parentId] || (parent?.key === "priority" ? values.priority || "" : "") || (parent?.key === "tickettype" ? values.tickettype || "" : "");
    if (current !== condition.value) continue;
    for (const child of condition.children) {
      shown.add(child.id);
      if (child.required) required.add(child.id);
    }
  }
  return { shown, required };
}

async function zendeskChoiceList(settings: ZSettings, path: string, key: string) {
  const choices: { name: string; value: string }[] = [];
  await eachZendeskPage(settings, `${path}?page[size]=100`, (payload) => {
    const rows = Array.isArray(payload[key]) ? payload[key] : [];
    for (const item of rows) {
      const row = obj(item);
      const name = typeof row.name === "string" ? row.name : "";
      const value = row.id != null ? String(row.id) : "";
      if (name && value) choices.push({ name: name.slice(0, 160), value: value.slice(0, 160) });
    }
  });
  return choices;
}

async function ensureZendeskCatalogRecords(settings: ZSettings) {
  const services = await zendeskChoiceList(settings, "/service_catalog/items.json", "service_catalog_items");
  const serviceNames = new Set(services.map((item) => item.name));
  const brands = await zendesk(settings, "/brands.json").catch(() => ({}));
  const brandRows = obj(brands).brands;
  const brandList = Array.isArray(brandRows) ? brandRows.map((item: unknown) => obj(item)) : [];
  const brand = brandList.find((item) => item.default === true) || brandList[0];
  const brandId = brand?.id != null ? String(brand.id) : "";
  for (const category of ORDER_MENU) {
    for (const name of category.items) {
      if (serviceNames.has(name)) continue;
      await zendesk(settings, "/custom_objects/standard::service_catalog_item/records.json", {
        method: "POST",
        body: JSON.stringify({
          custom_object_record: {
            name,
            custom_object_fields: {
              "standard::description": `${name} from ${category.title}.`,
              "standard::description_field_enabled": true,
              "standard::brand_id": brandId,
              "standard::ticket_form_id": "64182076514585",
            },
          },
        }),
      }).catch(() => undefined);
      serviceNames.add(name);
    }
  }
  const types = new Map<string, string>();
  await eachZendeskPage(settings, "/it_asset_management/asset_types.json?page[size]=100", (payload) => {
    const rows = Array.isArray(payload.asset_types) ? payload.asset_types : [];
    for (const item of rows) {
      const row = obj(item);
      if (typeof row.name === "string" && row.id != null) types.set(row.name, String(row.id));
    }
  });
  const wantedTypes = ["Monitor", "Printer", "Phone", "Network"];
  for (const name of wantedTypes) {
    if (types.has(name)) continue;
    const created = await zendesk(settings, "/it_asset_management/asset_types.json", {
      method: "POST",
      body: JSON.stringify({ asset_type: { name, parent_id: types.get("Hardware") || undefined } }),
    }).catch(() => undefined);
    const id = created ? obj(created.asset_type).id : undefined;
    if (id != null) types.set(name, String(id));
  }
  const assets = await zendeskChoiceList(settings, "/it_asset_management/assets.json", "assets");
  const assetNames = new Set(assets.map((item) => item.name));
  const samples = [
    ["Front desk laptop", "Laptop"],
    ["Reception desktop", "Desktop"],
    ["Office monitor", "Monitor"],
    ["Front desk printer", "Printer"],
    ["Desk phone", "Phone"],
    ["Network switch", "Network"],
  ] as const;
  let statusId = "";
  await eachZendeskPage(settings, "/it_asset_management/statuses.json?page[size]=20", (payload) => {
    const rows = Array.isArray(payload.statuses) ? payload.statuses : [];
    const available = rows.map((item) => obj(item)).find((row) => row.external_id === "available" || row.name === "Available");
    if (available?.id != null) statusId = String(available.id);
  });
  for (const [name, typeName] of samples) {
    const typeId = types.get(typeName);
    if (!typeId || !statusId || assetNames.has(name)) continue;
    await zendesk(settings, "/it_asset_management/assets.json", {
      method: "POST",
      body: JSON.stringify({ asset: { name, asset_type_id: typeId, status_id: statusId, notes: "MTS catalog asset" } }),
    }).catch(() => undefined);
  }
}

async function syncZendeskCatalog(sql: Sql, force = false) {
  await ensureDeskCatalog(sql);
  const settings = await readZendesk(sql);
  if (!supportConnected(settings)) return "Zendesk is not connected.";
  if (!force) {
    const pending = await sql<Row>`select count(*) as n from zendesk_forms where conditions_json = ''`;
    const stamp = await sql<Row>`select fields_synced_at from integration_settings where id = 1`;
    const at = stamp[0] ? s(stamp[0], "fields_synced_at") : "";
    const waiting = Number(pending[0]?.n ?? pending[0]?.count ?? 0) > 0;
    const ready = await sql<Row>`select count(*) as n from zendesk_fields where field_type = 'lookup' and portal_visible = true and options_json <> '[]'`;
    const needsChoices = Number(ready[0]?.n ?? ready[0]?.count ?? 0) === 0;
    if (!waiting && !needsChoices && at && Date.now() - new Date(at).getTime() < 10 * 60 * 1000) return "";
  }
  const fields: Record<string, unknown>[] = [];
  const forms: Record<string, unknown>[] = [];
  await eachZendeskPage(settings, "/ticket_fields.json?page[size]=100", (payload) => {
    if (Array.isArray(payload.ticket_fields)) fields.push(...payload.ticket_fields.map((item) => obj(item)));
  });
  await eachZendeskPage(settings, "/ticket_forms.json?page[size]=100", (payload) => {
    if (Array.isArray(payload.ticket_forms)) forms.push(...payload.ticket_forms.map((item) => obj(item)));
  });
  // Service Catalog and IT Asset Management are optional Zendesk features; when an
  // account doesn't have them (404/400) the ticket forms must still sync.
  await ensureZendeskCatalogRecords(settings).catch(() => undefined);
  const serviceOptions = await zendeskChoiceList(settings, "/service_catalog/items.json", "service_catalog_items").catch(() => []);
  const assetOptions = await zendeskChoiceList(settings, "/it_asset_management/assets.json", "assets").catch(() => []);
  await sql`delete from zendesk_fields`;
  await sql`delete from zendesk_forms`;
  for (const field of fields) {
    if (field.id == null || field.active === false) continue;
    const type = typeof field.type === "string" ? field.type : "text";
    const title = (typeof field.title_in_portal === "string" && field.title_in_portal) || (typeof field.title === "string" ? field.title : type);
    const description = typeof field.description === "string" ? field.description : "";
    const customOptions = Array.isArray(field.custom_field_options) ? field.custom_field_options : [];
    const systemOptions = Array.isArray(field.system_field_options) ? field.system_field_options : [];
    const target = typeof field.relationship_target_type === "string" ? field.relationship_target_type : "";
    let options = fieldOptions(customOptions.length ? customOptions : systemOptions);
    if (target === "zen:custom_object:standard::service_catalog_item") options = serviceOptions;
    if (type === "lookup" && target === "zen:custom_object:standard::itam_asset") options = assetOptions;
    const lookupChoice = type === "lookup" && options.length > 0 && field.visible_in_portal !== false;
    const portalVisible = customerCanFill(type, field.visible_in_portal !== false, field.editable_in_portal !== false) || lookupChoice;
    const required = lookupChoice ? field.required_in_portal === true : portalVisible && (field.required_in_portal === true || type === "subject" || type === "description");
    await sql`
      insert into zendesk_fields (zendesk_id, key, title, description, field_type, required, active, position, system_field, portal_visible, options_json)
      values (
        ${String(field.id)}, ${type}, ${title.slice(0, 160)}, ${description.slice(0, 400)}, ${type},
        ${required}, true, ${Number(field.position) || 0}, ${field.removable === false}, ${portalVisible}, ${JSON.stringify(options)}
      )
    `;
  }
  for (const form of forms) {
    if (form.id == null || form.active === false || form.end_user_visible === false) continue;
    const name = (typeof form.display_name === "string" && form.display_name) || (typeof form.name === "string" ? form.name : "Form");
    const ids = Array.isArray(form.ticket_field_ids) ? form.ticket_field_ids.map((id) => String(id)) : [];
    const conditions = formConditions(form.end_user_conditions);
    await sql`
      insert into zendesk_forms (zendesk_id, name, active, end_user_visible, is_default, position, field_ids, conditions_json)
      values (
        ${String(form.id)}, ${name.slice(0, 160)}, true, true, ${form.default === true},
        ${Number(form.position) || 0}, ${ids.join(",")}, ${JSON.stringify(conditions)}
      )
    `;
  }
  await sql`update integration_settings set fields_synced_at = now() where id = 1`;
  return "";
}

function mapDeskField(row: Row) {
  let options: { name: string; value: string }[] = [];
  try {
    const parsed = JSON.parse(s(row, "options_json") || "[]") as unknown;
    options = fieldOptions(parsed);
  } catch {
    options = [];
  }
  return {
    id: s(row, "zendesk_id"),
    key: s(row, "key"),
    title: s(row, "title"),
    description: s(row, "description"),
    type: s(row, "field_type") || "text",
    required: b(row, "required"),
    visible: b(row, "portal_visible"),
    options,
  };
}

async function readDeskCatalog(sql: Sql) {
  await ensureDeskCatalog(sql);
  const fields = (await sql<Row>`select * from zendesk_fields order by position, title`).map(mapDeskField);
  const forms = (await sql<Row>`select * from zendesk_forms order by is_default desc, position, name`).map((row) => ({
    id: s(row, "zendesk_id"),
    name: s(row, "name"),
    fieldIds: tagsOf(s(row, "field_ids")),
    conditions: storedConditions(s(row, "conditions_json")),
  }));
  return { fields, forms };
}

export const listPortalTicketSchema = createServerFn({ method: "GET" })
  .validator((token: string) => str(token, 80))
  .handler(async ({ data }) => {
    const sql = await getSql();
    await requirePortal(sql, data);
    const warning = await syncZendeskCatalog(sql).catch((error) => (error instanceof Error ? error.message : "Could not read Zendesk fields."));
    const catalog = await readDeskCatalog(sql);
    return { forms: catalog.forms, fields: catalog.fields.filter((field) => field.visible), warning: warning || "" };
  });

export const listDeskFields = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    await loadActor(sql, context.userId);
    const warning = await syncZendeskCatalog(sql).catch((error) => (error instanceof Error ? error.message : "Could not read Zendesk fields."));
    const catalog = await readDeskCatalog(sql);
    return { ...catalog, warning: warning || "" };
  });

export const syncDeskFields = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    const warning = await syncZendeskCatalog(sql, true);
    const catalog = await readDeskCatalog(sql);
    await audit(sql, actor, "Synced Zendesk fields", String(catalog.fields.length), `${catalog.forms.length} forms`);
    return { ...catalog, warning };
  });

export const listForms = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<TicketForm[]> => {
    const sql = await getSql();
    await loadActor(sql, context.userId);
    const rows = await sql<Row>`select * from ticket_forms order by name`;
    return rows.map(mapForm);
  });

export const saveForm = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const name = str(raw.name, 160);
    if (!name) throw new Error("Form name is required.");
    const required = Array.isArray(raw.requiredFields)
      ? raw.requiredFields.map((field) => str(field, 40)).filter(Boolean)
      : tagsOf(str(raw.requiredFields, 400));
    return {
      id: intish(raw.id),
      name,
      category: str(raw.category, 80),
      subcategory: str(raw.subcategory, 80),
      zendeskField: str(raw.zendeskField, 80),
      requiredFields: required.join(","),
      restricted: flag(raw.restricted),
      active: flag(raw.active, true),
    };
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertAdmin(actor);
    if (data.id) {
      await sql`
        update ticket_forms set
          name = ${data.name},
          category = ${data.category},
          subcategory = ${data.subcategory},
          zendesk_field = ${data.zendeskField},
          required_fields = ${data.requiredFields},
          restricted = ${data.restricted},
          active = ${data.active}
        where id = ${data.id}
      `;
      await audit(sql, actor, "Updated form", data.name, data.zendeskField);
      return { id: data.id };
    }
    const inserted = await sql<Row>`
      insert into ticket_forms (name, category, subcategory, zendesk_field, required_fields, restricted, active)
      values (
        ${data.name}, ${data.category}, ${data.subcategory}, ${data.zendeskField},
        ${data.requiredFields}, ${data.restricted}, ${data.active}
      )
      returning id
    `;
    await audit(sql, actor, "Added form", data.name, data.category);
    return { id: n(inserted[0], "id") };
  });

export const testForm = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const formId = intish(raw.formId);
    const organizationId = intish(raw.organizationId);
    if (!formId || !organizationId) throw new Error("Choose a form and a company.");
    const fields = obj(raw.fields);
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(fields)) clean[key] = str(value, 2000);
    return { formId, organizationId, fields: clean, asRegular: flag(raw.asRegular, true) };
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    assertOrg(actor, data.organizationId);
    const forms = await sql<Row>`select * from ticket_forms where id = ${data.formId}`;
    const form = forms[0] ? mapForm(forms[0]) : null;
    if (!form || !form.active) throw new Error("That form is not active.");
    if (form.restricted && data.asRegular) {
      throw new Error("This request type is limited to authorized customers.");
    }
    const missing = form.requiredFields.filter((field) => !data.fields[field]);
    if (missing.length) throw new Error(`Required: ${missing.join(", ")}.`);
    const subject = data.fields.subject || form.name;
    const body = form.requiredFields
      .filter((field) => field !== "subject")
      .map((field) => `${field}: ${data.fields[field] ?? ""}`)
      .join("\n");
    const orgs = await sql<Row>`select name from organizations where id = ${data.organizationId}`;
    const inserted = await sql<Row>`
      insert into tickets (
        subject, status, priority, category, organization_id, requester_name, requester_email, tags, view_label
      ) values (
        ${subject}, 'new', 'normal', ${form.category}, ${data.organizationId},
        ${actor.name}, ${actor.email}, ${form.restricted ? "restricted,portal" : "portal"}, ''
      )
      returning id
    `;
    const ticketId = n(inserted[0], "id");
    await sql`
      insert into ticket_comments (ticket_id, author_name, body, public_note)
      values (${ticketId}, ${actor.name}, ${body || subject}, true)
    `;
    let warning = "";
    const settings = await readZendesk(sql);
    if (settings.apiToken || supportConnected(settings)) {
      try {
        const orgRows = await sql<Row>`select zendesk_org_id from organizations where id = ${data.organizationId}`;
        const zendeskOrg = orgRows[0] ? s(orgRows[0], "zendesk_org_id") : "";
        const ticketPayload: Record<string, unknown> = {
          subject,
          comment: { body: body || subject },
          tags: ["portal", form.category.toLowerCase()].filter(Boolean),
          status: "new",
        };
        if (zendeskOrg && Number.isFinite(Number(zendeskOrg))) ticketPayload.organization_id = Number(zendeskOrg);
        if (/^\d+$/.test(form.zendeskField)) {
          ticketPayload.custom_fields = [{ id: Number(form.zendeskField), value: data.fields.subject || form.name }];
        }
        const created = await zendesk(settings, "/tickets.json", {
          method: "POST",
          body: JSON.stringify({ ticket: ticketPayload }),
        });
        const remote = obj(created.ticket);
        const zendeskId = remote.id != null ? String(remote.id) : "";
        if (zendeskId) await claimZendeskId(sql, ticketId, zendeskId);
      } catch (error) {
        warning = error instanceof Error ? error.message : "Zendesk did not accept the test ticket.";
        await rememberZendesk(sql, "error", warning, false);
      }
    }
    const notify = await sql<Row>`select notify_new_ticket from portal_settings where id = 1`;
    await audit(
      sql,
      actor,
      "Tested form",
      form.name,
      `${orgs[0] ? s(orgs[0], "name") : "Company"} · ticket ${ticketId}${notify[0] && b(notify[0], "notify_new_ticket") ? " · notification preference on" : ""}`,
    );
    return { ticketId, warning };
  });

export const listPolicies = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<Policy[]> => {
    const sql = await getSql();
    await loadActor(sql, context.userId);
    const rows = await sql<Row>`select * from role_policies order by id`;
    return rows.map(mapPolicy);
  });

export const savePolicy = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const id = str(raw.id, 40);
    if (!id) throw new Error("Missing role.");
    return {
      id,
      canOrder: flag(raw.canOrder),
      canRequestUsers: flag(raw.canRequestUsers),
      canApproveOrders: flag(raw.canApproveOrders),
      canManagePortal: flag(raw.canManagePortal),
      canTicket: flag(raw.canTicket, true),
      canShop: flag(raw.canShop),
      canPurchase: flag(raw.canPurchase),
      canPayNow: flag(raw.canPayNow),
      canOrderIt: flag(raw.canOrderIt),
      canOrderPhone: flag(raw.canOrderPhone),
      canDefer: flag(raw.canDefer),
    };
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertAdmin(actor);
    await sql`
      update role_policies set
        can_order = ${data.canOrder},
        can_request_users = ${data.canRequestUsers},
        can_approve_orders = ${data.canApproveOrders},
        can_manage_portal = ${data.canManagePortal},
        can_ticket = ${data.canTicket},
        can_shop = ${data.canShop},
        can_purchase = ${data.canPurchase},
        can_pay_now = ${data.canPayNow},
        can_order_it = ${data.canOrderIt},
        can_order_phone = ${data.canOrderPhone},
        can_defer = ${data.canDefer}
      where id = ${data.id}
    `;
    await audit(sql, actor, "Updated role", data.id, "Permission template saved.");
    return { ok: true };
  });

export const getSarahMetrics = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    await loadActor(sql, context.userId);
    try {
      const rows = await sql<Row>`select status, count(*)::int as n from agent_actions group by status`;
      const confirmations = await sql<Row>`select status, count(*)::int as n from pending_action_confirmations group by status`;
      const open = rows.reduce((sum, row) => sum + (["executing", "checking_status", "manual_review", "awaiting_confirmation"].includes(s(row, "status")) ? n(row, "n") : 0), 0);
      return {
        counts: rows.map((row) => ({ status: s(row, "status"), n: n(row, "n") })),
        confirmations: confirmations.map((row) => ({ status: s(row, "status"), n: n(row, "n") })),
        open,
      };
    } catch {
      return { counts: [] as { status: string; n: number }[], confirmations: [] as { status: string; n: number }[], open: 0 };
    }
  });

export const getIntegration = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<Integration & { orgs: Org[]; mtsAuth: Awaited<ReturnType<typeof mtsAuthPublic>> }> => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    const live = await readZendesk(sql);
    const conversations = conversationsConfig();
    const rows = await sql<Row>`select * from integration_settings where id = 1`;
    const row = rows[0] ?? {};
    const orgs = await sql.query<Row>(
      `${ORG_SELECT} where coalesce(o.zendesk_org_id, '') <> '' and ($1::int is null or o.id = $1) order by o.name`,
      [actor.organizationId],
    );
    let lastStatus = s(row, "last_status");
    let lastError = s(row, "last_error");
    const supportReady = clientCredentialsReady(live) || Boolean(live.email && live.apiToken);
    if (!supportReady && conversations.ready) {
      if (!lastStatus || lastStatus === "not_connected" || lastStatus === "saved" || lastStatus === "error") lastStatus = "connected";
      if (lastError.includes("OAUTH_CLIENT") || lastError.includes("not connected")) lastError = "";
    } else if ((live.fromEnv || conversations.ready) && (!lastStatus || lastStatus === "not_connected" || lastStatus === "saved")) {
      lastStatus = "ready";
    }
    return {
      subdomain: live.subdomain || "shop",
      email: live.email,
      tokenSet: Boolean(live.apiToken),
      fromEnv: live.fromEnv,
      lastSyncAt: s(row, "last_sync_at") || null,
      lastStatus,
      lastError,
      conversationsReady: conversations.ready,
      conversationsAppId: conversations.appId,
      conversationsKeyId: conversations.keyId,
      conversationsSecretSet: Boolean(conversations.secret),
      webhookReady: Boolean(conversations.webhookSecret),
      webhookId: conversations.webhookId,
      oauthReady: clientCredentialsReady(live),
      oauthClientId: live.oauthClientId,
      oauthFromEnv: Boolean(envZendesk().oauthClientId && envZendesk().oauthClientSecret),
      oauthSecretSet: Boolean(live.oauthClientSecret),
      oauthGrant: Boolean(s(row, "oauth_refresh_token")),
      oauthScopes: s(row, "oauth_scopes") || "read write",
      tokenExpiresAt: live.accessTokenExpiresAt > 0 ? new Date(live.accessTokenExpiresAt).toISOString() : null,
      tokenExpiresInSeconds: live.accessTokenExpiresAt > 0 ? Math.max(0, Math.round((live.accessTokenExpiresAt - Date.now()) / 1000)) : null,
      refreshLocked: expiryMs(row.oauth_refresh_lock_at) > Date.now(),
      orgs: orgs.map(mapOrg),
      mtsAuth: await mtsAuthPublic(),
    };
  });

export const saveIntegration = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    return {
      subdomain: cleanSubdomain(str(raw.subdomain, 120)),
      email: str(raw.email, 180),
      apiToken: str(raw.apiToken, 200),
      clearToken: flag(raw.clearToken),
      oauthClientId: str(raw.oauthClientId, 120),
      oauthClientSecret: str(raw.oauthClientSecret, 200),
      oauthScopes: str(raw.oauthScopes, 180) || "read write",
      clearOauth: flag(raw.clearOauth),
    };
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertAdmin(actor);
    const live = await readZendesk(sql);
    const current = live;
    const token = data.clearToken ? "" : data.apiToken || current.apiToken;
    const oauthSecret = data.clearOauth ? "" : data.oauthClientSecret || current.oauthClientSecret;
    const oauthId = data.clearOauth ? "" : data.oauthClientId || current.oauthClientId;
    await sql`
      insert into integration_settings (id, subdomain, email, api_token, oauth_client_id, oauth_client_secret, oauth_scopes, last_status, last_error)
      values (1, ${data.subdomain || "shop"}, ${data.email}, ${token}, ${oauthId}, ${oauthSecret}, ${data.oauthScopes}, 'saved', '')
      on conflict (id) do update set
        subdomain = excluded.subdomain,
        email = excluded.email,
        api_token = excluded.api_token,
        oauth_client_id = excluded.oauth_client_id,
        oauth_client_secret = excluded.oauth_client_secret,
        oauth_scopes = excluded.oauth_scopes,
        last_status = 'saved',
        last_error = ''
    `;
    oauthCache.__zendeskOauth = undefined;
    await audit(sql, actor, "Saved Zendesk", data.subdomain || "shop", data.email || oauthId);
    return { ok: true };
  });

export const testIntegration = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    const settings = await readZendesk(sql);
    const conversations = conversationsConfig();
    if (!clientCredentialsReady(settings) && !(settings.subdomain && settings.email && settings.apiToken)) {
      if (!conversations.ready) {
        throw new Error("Zendesk is not connected. Add the Support API token or the Conversations API key.");
      }
      try {
        const result = await testConversations();
        await rememberZendesk(sql, "connected", "", false);
        await audit(sql, actor, "Tested Zendesk", "conversations", result.name);
        return { ok: true, name: result.name };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Connection failed.";
        await rememberZendesk(sql, "error", message, false);
        throw new Error(message);
      }
    }
    try {
      if (settings.oauthRefreshToken) {
        // Prove the stored authorization-code grant end to end: rotate the
        // refresh token, then resolve the identity the token actually acts as.
        const token = await zendeskAccessToken(settings, true);
        const me = await zendesk(settings, "/users/me.json");
        const user = obj(me.user);
        const who = typeof user.email === "string" ? user.email : settings.email;
        const role = typeof user.role === "string" ? user.role : "agent";
        await rememberZendesk(sql, "connected", "", false);
        await audit(sql, actor, "Tested Zendesk", settings.subdomain, `${who || "admin"} · ${role} · refreshed grant`);
        return {
          ok: true,
          name: `${who || settings.subdomain} · ${role}`,
          grant: "authorization_code" as const,
          role,
          tokenExpiresInSeconds: settings.accessTokenExpiresAt > 0 ? Math.max(0, Math.round((settings.accessTokenExpiresAt - Date.now()) / 1000)) : null,
          tokenLength: token.length,
        };
      }
      if (clientCredentialsReady(settings)) {
        try {
          await zendesk(settings, "/users.json?per_page=1");
          const who = await zendeskIdentity(settings).catch(() => null);
          await rememberZendesk(sql, "connected", "", false);
          await audit(sql, actor, "Tested Zendesk", settings.subdomain, `${who?.email || "OAuth"} · client credentials`);
          return {
            ok: true,
            name: who?.email ? `${who.email} · ${who.role || "agent"}` : `${settings.subdomain} OAuth`,
            grant: "client_credentials" as const,
            role: who?.role || "",
            tokenExpiresInSeconds: settings.accessTokenExpiresAt > 0 ? Math.max(0, Math.round((settings.accessTokenExpiresAt - Date.now()) / 1000)) : null,
            tokenLength: settings.accessToken.length,
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          if (!/returned 403/.test(message)) throw error;
          const who = await zendeskIdentity(settings);
          await rememberZendesk(sql, "limited", "Connected as an end user. Connect the admin grant for company-wide tickets and people.", false);
          await audit(sql, actor, "Tested Zendesk", settings.subdomain, who.email || "end user");
          return { ok: true, name: who.email ? `${who.email} · end user` : `${settings.subdomain} · end user`, grant: "client_credentials" as const, role: "end-user", tokenExpiresInSeconds: null, tokenLength: 0 };
        }
      }
      const me = await zendesk(settings, "/users/me.json");
      const user = obj(me.user);
      const name = typeof user.name === "string" ? user.name : settings.email;
      await rememberZendesk(sql, "connected", "", false);
      await audit(sql, actor, "Tested Zendesk", settings.subdomain, name);
      return { ok: true, name, grant: "api_token" as const, role: typeof user.role === "string" ? user.role : "", tokenExpiresInSeconds: null, tokenLength: 0 };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Connection failed.";
      await rememberZendesk(sql, "error", message, false);
      throw new Error(message);
    }
  });

export const syncZendesk = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    const settings = await readZendesk(sql);
    const supportReady = clientCredentialsReady(settings) || Boolean(settings.subdomain && settings.email && settings.apiToken);
    if (!supportReady) {
      const published = await publishLocalToZendesk(sql);
      try {
        const result = await testConversations();
        await rememberZendesk(sql, "connected", "", true);
        await audit(sql, actor, "Published to Zendesk", "conversations", `${published.users} people, ${published.tickets} tickets`);
        return { imported: published.tickets, users: published.users, name: result.name, products: 0, orders: 0, payments: 0 };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Connection failed.";
        await rememberZendesk(sql, "error", message, false);
        throw new Error(message);
      }
    }
    try {
      const published = await publishLocalToZendesk(sql);
      const full = await runFullZendeskSync(sql, actor);
      await audit(sql, actor, "Synced Zendesk commerce", settings.subdomain, `${full.products} products, ${full.orders} orders, ${full.payments} payments, ${full.billing} billing addresses`);
      return {
        imported: full.imported + published.tickets,
        users: full.users + published.users,
        products: full.products,
        orders: full.orders,
        payments: full.payments,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Sync failed.";
      await rememberZendesk(sql, "error", message, false);
      throw new Error(message);
    }
  });

export async function publishLocalToZendesk(sql: Sql) {
  if (!conversationsConfig().ready) return { users: 0, tickets: 0 };
  let users = 0;
  let tickets = 0;
  const orgs = await sql<Row>`select id, name, domain from organizations order by id`;
  const orgName = new Map(orgs.map((row) => [n(row, "id"), s(row, "name")]));
  for (const org of orgs) {
    const domain = s(org, "domain") || `company-${n(org, "id")}.managetechservice.com`;
    await upsertConversationUser({
      externalId: `portal-org:${n(org, "id")}`,
      name: s(org, "name") || domain,
      email: `desk@${domain}`,
      company: s(org, "name"),
    });
    users += 1;
  }
  const people = await sql<Row>`
    select email, name, organization_id from customer_users where email <> ''
    union
    select email, name, organization_id from shop_customers where email <> ''
  `;
  const remoteIds = new Map<string, string>();
  for (const person of people) {
    const email = s(person, "email").toLowerCase();
    const company = orgName.get(n(person, "organization_id")) || "Manage Tech Service";
    const remoteId = await upsertConversationUser({
      externalId: `portal:${email}`,
      name: s(person, "name") || email,
      email,
      company,
    });
    remoteIds.set(email, remoteId);
    await sql`update customer_users set zendesk_user_id = ${remoteId} where lower(email) = ${email}`;
    await sql`update shop_customers set zendesk_user_id = ${remoteId} where lower(email) = ${email}`;
    users += 1;
  }
  const openTickets = await sql<Row>`
    select t.id, t.subject, t.category, t.requester_name, t.requester_email, t.zendesk_id, t.organization_id,
      coalesce((select c.body from ticket_comments c where c.ticket_id = t.id and c.public_note = true order by c.id limit 1), t.subject) as body
    from tickets t
    where coalesce(t.zendesk_id, '') = ''
    order by t.id
  `;
  for (const ticket of openTickets) {
    const email = s(ticket, "requester_email").toLowerCase();
    if (!email) continue;
    let remoteId = remoteIds.get(email) || "";
    if (!remoteId) {
      remoteId = await upsertConversationUser({
        externalId: `portal:${email}`,
        name: s(ticket, "requester_name") || email,
        email,
        company: orgName.get(n(ticket, "organization_id")) || "Manage Tech Service",
      });
      remoteIds.set(email, remoteId);
    }
    const conversationId = await ensureConversationRecord({
      userId: remoteId,
      title: `${s(ticket, "subject") || "Ticket"} #${n(ticket, "id")}`,
      description: `${s(ticket, "category") || "Support"} · ${orgName.get(n(ticket, "organization_id")) || "Manage Tech Service"}`,
      body: s(ticket, "body"),
      company: orgName.get(n(ticket, "organization_id")) || "Manage Tech Service",
      kind: "ticket",
      reuse: false,
    });
    const zendeskId = `sc:${conversationId}`;
    const taken = await sql<Row>`select id from tickets where zendesk_id = ${zendeskId} and id <> ${n(ticket, "id")} limit 1`;
    if (taken[0]) continue;
    await claimZendeskId(sql, n(ticket, "id"), zendeskId);
    tickets += 1;
  }
  return { users, tickets };
}

async function pushPortalUsers(sql: Sql) {
  const staff = await sql<Row>`select user_id, name, email from portal_staff where email <> ''`;
  const customers = await sql<Row>`select id, name, email from customer_users where email <> ''`;
  const shoppers = await sql<Row>`select id, name, email from shop_customers where email <> ''`;
  let synced = 0;
  let failed = 0;
  let lastError = "";
  for (const row of staff) {
    try {
      const id = await upsertZendeskUser(sql, { name: s(row, "name"), email: s(row, "email"), kind: "staff" });
      if (id) await sql`update portal_staff set zendesk_user_id = ${id} where user_id = ${s(row, "user_id")}`;
      synced += 1;
    } catch (error) {
      failed += 1;
      lastError = error instanceof Error ? error.message : "Could not sync a user.";
    }
  }
  for (const row of customers) {
    try {
      const id = await upsertZendeskUser(sql, { name: s(row, "name"), email: s(row, "email"), kind: "customer" });
      if (id) await sql`update customer_users set zendesk_user_id = ${id} where id = ${n(row, "id")}`;
      synced += 1;
    } catch (error) {
      failed += 1;
      lastError = error instanceof Error ? error.message : "Could not sync a user.";
    }
  }
  for (const row of shoppers) {
    try {
      const id = await upsertZendeskUser(sql, { name: s(row, "name"), email: s(row, "email"), kind: "shop" });
      if (id) await sql`update shop_customers set zendesk_user_id = ${id} where id = ${n(row, "id")}`;
      synced += 1;
    } catch (error) {
      failed += 1;
      lastError = error instanceof Error ? error.message : "Could not sync a user.";
    }
  }
  return { synced, failed, lastError };
}

export const syncPortalUsers = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    const settings = await readZendesk(sql);
    if (!supportConnected(settings)) {
      throw new Error("Zendesk is not connected. Add the OAuth client id and secret for shop, then test access.");
    }
    const users = await pushPortalUsers(sql);
    if (users.failed && !users.synced) throw new Error(users.lastError || "Could not sync users.");
    await rememberZendesk(sql, users.failed ? "error" : "connected", users.lastError, false);
    await audit(sql, actor, "Synced Zendesk users", String(users.synced), users.lastError);
    return { synced: users.synced, failed: users.failed };
  });

export const getSettings = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    const rows = await sql<Row>`select * from portal_settings where id = 1`;
    const row = rows[0] ?? {};
    const staff = await sql<Row>`
      select staff.*, coalesce(o.name, '') as organization_name
      from portal_staff staff
      left join organizations o on o.id = staff.organization_id
      order by staff.created_at
    `;
    const logs =
      actor.organizationId == null
        ? await sql<Row>`select * from audit_logs order by created_at desc limit 40`
        : await sql<Row>`
            select * from audit_logs
            where actor_user_id = ${actor.userId}
               or target ilike ${"%" + (actor.organizationName ?? "") + "%"}
               or detail ilike ${"%" + (actor.organizationName ?? "") + "%"}
            order by created_at desc
            limit 40
          `;
    const mail = await resolveMail(sql);
    const fromMatch = /<([^>]+)>/.exec(mail.from);
    return {
      settings: {
        brandName: s(row, "brand_name") || "Manage Tech Service",
        supportEmail: s(row, "support_email"),
        tagline: s(row, "tagline"),
        replyName: s(row, "reply_name") || "MTS Support",
        emailSignature: s(row, "email_signature") || DEFAULT_EMAIL_SIGNATURE,
        notifyNewTicket: row.notify_new_ticket == null ? true : b(row, "notify_new_ticket"),
        notifyNewOrder: row.notify_new_order == null ? true : b(row, "notify_new_order"),
        customerCatalogVisible: row.customer_catalog_visible == null ? true : b(row, "customer_catalog_visible"),
      },
      mail: {
        fromEmail: fromMatch?.[1] || mail.from || "noreply@portal.managetechservice.com",
        keySet: Boolean(mail.key),
        status: s(row, "resend_status"),
        error: s(row, "resend_error"),
      },
      staff: actor.organizationId
        ? staff.filter((item) => nid(item, "organization_id") === actor.organizationId || s(item, "user_id") === actor.userId).map(mapStaff)
        : staff.map(mapStaff),
      audit: logs.map(mapAudit),
      orgs: await orgNames(sql, actor),
    };
  });

export const saveSettings = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const brandName = str(raw.brandName, 80);
    if (!brandName) throw new Error("Brand name is required.");
    return {
      brandName,
      supportEmail: str(raw.supportEmail, 180),
      tagline: str(raw.tagline, 240),
      replyName: str(raw.replyName, 80) || "MTS Support",
      emailSignature: str(raw.emailSignature, 1200) || DEFAULT_EMAIL_SIGNATURE,
      notifyNewTicket: flag(raw.notifyNewTicket, true),
      notifyNewOrder: flag(raw.notifyNewOrder, true),
      customerCatalogVisible: flag(raw.customerCatalogVisible, true),
    };
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertAdmin(actor);
    await sql`alter table portal_settings add column if not exists email_signature text not null default ''`;
    await sql`
      insert into portal_settings (
        id, brand_name, support_email, tagline, reply_name, email_signature, notify_new_ticket, notify_new_order, customer_catalog_visible
      ) values (
        1, ${data.brandName}, ${data.supportEmail}, ${data.tagline}, ${data.replyName}, ${data.emailSignature},
        ${data.notifyNewTicket}, ${data.notifyNewOrder}, ${data.customerCatalogVisible}
      )
      on conflict (id) do update set
        brand_name = excluded.brand_name,
        support_email = excluded.support_email,
        tagline = excluded.tagline,
        reply_name = excluded.reply_name,
        email_signature = excluded.email_signature,
        notify_new_ticket = excluded.notify_new_ticket,
        notify_new_order = excluded.notify_new_order,
        customer_catalog_visible = excluded.customer_catalog_visible
    `;
    const zendeskWarning = await pushEmailSignature(sql, data.emailSignature).catch((error) =>
      error instanceof Error ? error.message : "Zendesk did not update the signature.",
    );
    await audit(sql, actor, "Updated settings", data.brandName, data.supportEmail);
    return { ok: true, zendeskWarning: zendeskWarning || "" };
  });

async function pushEmailSignature(sql: Sql, template: string) {
  const settings = await readZendesk(sql);
  if (!supportConnected(settings)) return "";
  const brands = await zendesk(settings, "/brands.json");
  const list = Array.isArray(brands.brands) ? brands.brands : [];
  const brand = list.find((item) => obj(item).default === true) || list[0];
  const brandId = brand ? obj(brand).id : null;
  if (brandId != null) {
    await zendesk(settings, `/brands/${encodeURIComponent(String(brandId))}.json`, {
      method: "PUT",
      body: JSON.stringify({ brand: { signature_template: signatureHtml(template) } }),
    });
  }
  await zendesk(settings, "/account/settings.json", {
    method: "PUT",
    body: JSON.stringify({
      settings: {
        email: {
          modern_email_template: false,
          gmail_actions: false,
          html_mail_template: htmlMailTemplate(template),
          text_mail_template: textMailTemplate(template),
        },
      },
    }),
  });
  return "";
}

export const saveResend = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const fromEmail = str(raw.fromEmail, 180).replace(/[<>]/g, "");
    if (!fromEmail.includes("@")) throw new Error("Enter the noreply address.");
    return { fromEmail, apiKey: str(raw.apiKey, 200) };
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertAdmin(actor);
    const current = await sql<Row>`select resend_api_key from portal_settings where id = 1`;
    const kept = current[0] ? s(current[0], "resend_api_key") : "";
    const key = data.apiKey || kept;
    const from = `Manage Tech Service <${data.fromEmail}>`;
    await sql`
      insert into portal_settings (id, resend_api_key, email_from)
      values (1, ${key}, ${from})
      on conflict (id) do update set
        resend_api_key = excluded.resend_api_key,
        email_from = excluded.email_from
    `;
    await audit(sql, actor, "Updated Resend", data.fromEmail, key ? "API key saved" : "No API key");
    return { ok: true };
  });

export const testResend = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertAdmin(actor);
    const message = "Order email is sent by Zendesk. The Resend API is not used.";
    await sql`update portal_settings set resend_status = 'off', resend_error = ${message} where id = 1`;
    return { ok: true, message };
  });

export const sendTestEmail = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const to = str(typeof input === "string" ? input : obj(input).to, 180);
    if (!to.includes("@")) throw new Error("Enter the address that should receive the test.");
    return to;
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertAdmin(actor);
    const result = await sendOrderViaZendesk(sql, {
      to: data,
      subject: "Manage Tech Service test email",
      body: "This is a test from the admin desk. Zendesk sends this message.",
    });
    if (!result.ok) throw new Error(result.error || "Zendesk did not send the test.");
    await sql`update portal_settings set resend_status = 'connected', resend_error = ${`Test sent through Zendesk to ${data}`} where id = 1`;
    await audit(sql, actor, "Sent test email", data, "zendesk");
    return { ok: true };
  });

export const saveStaff = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const userId = str(raw.userId, 80);
    const role = asRole(str(raw.role, 32));
    if (!userId) throw new Error("Missing staff member.");
    return {
      userId,
      role,
      active: flag(raw.active, true),
      organizationId: intish(raw.organizationId),
    };
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertAdmin(actor);
    if (data.userId === actor.userId && !data.active) throw new Error("You cannot deactivate yourself.");
    const rows = await sql<Row>`select * from portal_staff where user_id = ${data.userId}`;
    const current = rows[0];
    if (!current) throw new Error("Staff member not found.");
    const touchesOwner = s(current, "role") === "owner" || data.role === "owner";
    if (touchesOwner && actor.role !== "owner") throw new Error("Only an owner can grant or change the owner role.");
    const removingOwner =
      s(current, "role") === "owner" && b(current, "active") && (data.role !== "owner" || !data.active);
    if (removingOwner) {
      const owners = await sql<Row>`
        select count(*)::int as n from portal_staff where role = 'owner' and active = true
      `;
      if ((owners[0] ? n(owners[0], "n") : 0) <= 1) throw new Error("The last owner cannot be removed.");
    }
    await sql`
      update portal_staff set
        role = ${data.role},
        active = ${data.active},
        organization_id = ${data.organizationId}
      where user_id = ${data.userId}
    `;
    await audit(sql, actor, "Updated staff", s(current, "email"), `${data.role}${data.organizationId ? ` · company ${data.organizationId}` : " · all companies"}`);
    return { ok: true };
  });

function envStripe() {
  const secret = (process.env.STRIPE_SECRET_KEY || process.env.STRIPE_API_KEY || "").trim();
  const publishable = (process.env.STRIPE_PUBLISHABLE_KEY || "").trim();
  return { secret, publishable, fromEnv: Boolean(secret) };
}

async function syncAlternativeEnv(sql: Sql, row: Row) {
  const env = envAlternative();
  const storedMode = alternativeMode(s(row, "alternative_environment") || "sandbox");
  if (!env.fromEnv) {
    return {
      status: s(row, "alternative_status") || "portal",
      error: s(row, "alternative_error"),
      mode: storedMode,
    };
  }
  const same =
    s(row, "alternative_status") === "connected" &&
    storedMode === env.mode &&
    s(row, "alternative_client_id") === env.clientId;
  if (same) return { status: "connected", error: "", mode: env.mode };
  try {
    await probeAlternative(env);
    await sql`
      update payment_settings set
        alternative_status = 'connected',
        alternative_error = '',
        alternative_enabled = true,
        alternative_environment = ${env.mode},
        alternative_client_id = ${env.clientId}
      where id = 1
    `;
    return { status: "connected", error: "", mode: env.mode };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Alternative Payments connection failed.";
    await sql`
      update payment_settings set
        alternative_status = 'error',
        alternative_error = ${message},
        alternative_environment = ${env.mode},
        alternative_client_id = ${env.clientId}
      where id = 1
    `;
    return { status: "error", error: message, mode: env.mode };
  }
}

async function readPayments(sql: Sql): Promise<Payments> {
  const env = envStripe();
  const rows = await sql<Row>`select * from payment_settings where id = 1`;
  const row = rows[0] ?? {};
  const cardEnabled = b(row, "card_enabled");
  const invoiceEnabled = rows[0] ? b(row, "invoice_enabled") : true;
  const purchaseOrderEnabled = rows[0] ? b(row, "purchase_order_enabled") : true;
  const alternative = envAlternative();
  const synced = await syncAlternativeEnv(sql, row);
  const alternativeEnabled = synced.status === "connected" ? true : rows[0] ? b(row, "alternative_enabled") : true;
  const methods = [
    alternativeEnabled ? "alternative" : "",
    cardEnabled ? "card" : "",
    invoiceEnabled ? "invoice" : "",
    purchaseOrderEnabled ? "purchase_order" : "",
  ].filter(Boolean);
  let lastStatus = s(row, "last_status") || "not_connected";
  if (env.fromEnv && (lastStatus === "not_connected" || lastStatus === "saved")) lastStatus = "ready";
  let alternativeStatus = synced.status;
  if (alternative.fromEnv && alternativeStatus === "saved") alternativeStatus = "ready";
  return {
    cardEnabled,
    invoiceEnabled,
    purchaseOrderEnabled,
    publishableKey: env.publishable || s(row, "stripe_publishable_key"),
    secretSet: Boolean(env.secret || s(row, "stripe_secret_key")),
    fromEnv: env.fromEnv,
    invoiceTerms: s(row, "invoice_terms") || "Net 30",
    requirePo: b(row, "require_po"),
    lastStatus,
    lastError: s(row, "last_error"),
    accountName: s(row, "account_name"),
    methods,
    alternativeEnabled,
    alternativeClientId: alternative.clientId || s(row, "alternative_client_id"),
    alternativeSecretSet: Boolean(alternative.clientSecret || s(row, "alternative_client_secret")),
    alternativeFromEnv: alternative.fromEnv,
    alternativeStatus,
    alternativeError: synced.error,
    alternativePortalUrl: ALTERNATIVE_PORTAL,
    alternativeEnvironment: synced.mode,
    alternativeEnvironmentLocked: alternative.fromEnv,
  };
}

async function stripeSecret(sql: Sql) {
  const env = envStripe();
  if (env.secret) return env.secret;
  const rows = await sql<Row>`select stripe_secret_key from payment_settings where id = 1`;
  return rows[0] ? s(rows[0], "stripe_secret_key") : "";
}

async function stripeAccount(secret: string) {
  const response = await fetch("https://api.stripe.com/v1/account", {
    headers: { Authorization: `Bearer ${secret}` },
  });
  const text = await response.text();
  if (!response.ok) {
    let detail = "Stripe rejected the key.";
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } };
      if (parsed.error?.message) detail = parsed.error.message.slice(0, 180);
    } catch {
      detail = text.slice(0, 180);
    }
    throw new Error(detail);
  }
  const account = JSON.parse(text) as {
    id?: string;
    business_profile?: { name?: string | null };
    settings?: { dashboard?: { display_name?: string | null } };
  };
  return account.settings?.dashboard?.display_name || account.business_profile?.name || account.id || "Stripe account";
}

export const getPayments = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<Payments> => {
    const sql = await getSql();
    await loadActor(sql, context.userId);
    return readPayments(sql);
  });

export const savePayments = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const terms = str(raw.invoiceTerms, 40);
    const allowed = ["Net 15", "Net 30", "Net 45"];
    return {
      cardEnabled: flag(raw.cardEnabled, false),
      invoiceEnabled: flag(raw.invoiceEnabled, true),
      purchaseOrderEnabled: flag(raw.purchaseOrderEnabled, true),
      publishableKey: str(raw.publishableKey, 120),
      secretKey: str(raw.secretKey, 200),
      clearSecret: flag(raw.clearSecret, false),
      invoiceTerms: allowed.includes(terms) ? terms : "Net 30",
      requirePo: flag(raw.requirePo, false),
      alternativeEnabled: flag(raw.alternativeEnabled, true),
      alternativeClientId: str(raw.alternativeClientId, 120),
      alternativeClientSecret: str(raw.alternativeClientSecret, 200),
      clearAlternativeSecret: flag(raw.clearAlternativeSecret, false),
      alternativeEnvironment: alternativeMode(str(raw.alternativeEnvironment, 16)),
    };
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertAdmin(actor);
    const env = envStripe();
    const alternative = envAlternative();
    const current = await sql<Row>`
      select stripe_secret_key, stripe_publishable_key, alternative_client_id, alternative_client_secret
      from payment_settings where id = 1
    `;
    const storedSecret = current[0] ? s(current[0], "stripe_secret_key") : "";
    const storedAlternativeSecret = current[0] ? s(current[0], "alternative_client_secret") : "";
    if (env.fromEnv && (data.secretKey || data.clearSecret)) {
      throw new Error("The Stripe secret is set with STRIPE_SECRET_KEY. Remove it from the server environment to edit it here.");
    }
    if (alternative.fromEnv && (data.alternativeClientSecret || data.clearAlternativeSecret)) {
      throw new Error("Alternative Payments is set with ALTERNATIVE_CLIENT_ID and ALTERNATIVE_CLIENT_SECRET.");
    }
    const secret = data.clearSecret ? "" : data.secretKey || storedSecret;
    const alternativeSecret = data.clearAlternativeSecret ? "" : data.alternativeClientSecret || storedAlternativeSecret;
    if (data.cardEnabled && !env.secret && !secret) throw new Error("Add a Stripe secret key before turning on card payments.");
    if (data.publishableKey && !data.publishableKey.startsWith("pk_")) throw new Error("The publishable key should start with pk_.");
    if (data.secretKey && !data.secretKey.startsWith("sk_") && !data.secretKey.startsWith("rk_")) {
      throw new Error("The secret key should start with sk_.");
    }
    const publishable = env.publishable || data.publishableKey;
    const clientId = alternative.clientId || data.alternativeClientId;
    await sql`
      insert into payment_settings (
        id, card_enabled, invoice_enabled, purchase_order_enabled,
        stripe_publishable_key, stripe_secret_key, invoice_terms, require_po, last_status, last_error,
        alternative_enabled, alternative_client_id, alternative_client_secret, alternative_environment
      ) values (
        1, ${data.cardEnabled}, ${data.invoiceEnabled}, ${data.purchaseOrderEnabled},
        ${publishable}, ${secret}, ${data.invoiceTerms}, ${data.requirePo}, 'saved', '',
        ${data.alternativeEnabled}, ${clientId}, ${alternativeSecret}, ${alternative.fromEnv ? alternative.mode : data.alternativeEnvironment}
      )
      on conflict (id) do update set
        card_enabled = excluded.card_enabled,
        invoice_enabled = excluded.invoice_enabled,
        purchase_order_enabled = excluded.purchase_order_enabled,
        stripe_publishable_key = excluded.stripe_publishable_key,
        stripe_secret_key = excluded.stripe_secret_key,
        invoice_terms = excluded.invoice_terms,
        require_po = excluded.require_po,
        last_status = 'saved',
        last_error = '',
        alternative_enabled = excluded.alternative_enabled,
        alternative_client_id = excluded.alternative_client_id,
        alternative_client_secret = excluded.alternative_client_secret,
        alternative_environment = excluded.alternative_environment
    `;
    await audit(sql, actor, "Saved payments", data.invoiceTerms, data.alternativeEnabled ? "Alternative Payments on" : "Alternative Payments off");
    return { ok: true };
  });

export const testPayments = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    const secret = await stripeSecret(sql);
    if (!secret) throw new Error("Add a Stripe secret key first. Use STRIPE_SECRET_KEY or the form.");
    try {
      const name = await stripeAccount(secret);
      await sql`
        update payment_settings
        set last_status = 'connected', last_error = '', account_name = ${name}, card_enabled = true
        where id = 1
      `;
      await audit(sql, actor, "Tested Stripe", name, "");
      return { ok: true, name };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Stripe connection failed.";
      await sql`update payment_settings set last_status = 'error', last_error = ${message} where id = 1`;
      throw new Error(message);
    }
  });

export const testAlternative = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    const creds = await loadAlternativeCreds(sql);
    if (!creds) {
      throw new Error("Add an Alternative Payments client id and secret, or set ALTERNATIVE_CLIENT_ID and ALTERNATIVE_CLIENT_SECRET.");
    }
    try {
      const probed = await probeAlternative(creds);
      await sql`
        update payment_settings
        set alternative_status = 'connected', alternative_error = '', alternative_enabled = true,
            alternative_environment = ${creds.mode}, alternative_client_id = ${creds.clientId}
        where id = 1
      `;
      await audit(sql, actor, "Tested Alternative Payments", creds.mode, probed.base);
      return { ok: true, mode: creds.mode };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Alternative Payments connection failed.";
      await sql`update payment_settings set alternative_status = 'error', alternative_error = ${message} where id = 1`;
      throw new Error(message);
    }
  });

export const refreshAlternativeOrder = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((id: number) => {
    const value = intish(id);
    if (!value) throw new Error("Missing order.");
    return value;
  })
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    await orderById(sql, data, actor);
    const creds = await loadAlternativeCreds(sql);
    if (!creds) throw new Error("Alternative Payments is not connected.");
    const row = (await sql<Row>`select alternative_invoice_id, alternative_request_id, payment_url, payment_status from orders where id = ${data}`)[0];
    const refreshed = await refreshAlternativePayment(creds, {
      invoiceId: row ? s(row, "alternative_invoice_id") : "",
      requestId: row ? s(row, "alternative_request_id") : "",
    });
    await sql`
      update orders set
        payment_status = ${refreshed.status || (row ? s(row, "payment_status") : "")},
        payment_url = ${refreshed.url || (row ? s(row, "payment_url") : "")}
      where id = ${data}
    `;
    return orderById(sql, data, actor);
  });

export async function syncStorefrontCatalog(sql: Sql) {
  const settings = await readZendesk(sql);
  if (!supportConnected(settings)) return "local" as const;
  return refreshCustomerCatalog(sql, (path, init) => zendesk(settings, path, init));
}

export const getStorefront = createServerFn({ method: "GET" }).handler(async (): Promise<Storefront> => {
  const sql = await getSql();
  const settings = await sql<Row>`select * from portal_settings where id = 1`;
  const setting = settings[0];
  const brandName = setting ? s(setting, "brand_name") || "Manage Tech Service" : "Manage Tech Service";
  const closed = setting ? !b(setting, "customer_catalog_visible") : false;
  const rows = closed
    ? []
    : await sql<Row>`select * from products where available = true and zendesk_record_id <> '' order by category, name`;
  if (!closed) {
    const refresh = syncStorefrontCatalog(sql).catch(() => "local" as const);
    if (!rows.length) await refresh;
  }
  const products = await attachImages(sql, rows.map(mapProduct));
  return {
    brandName,
    slug: storeSlug(brandName),
    tagline: setting ? s(setting, "tagline") : "",
    supportEmail: setting ? s(setting, "support_email") : "",
    closed,
    products,
  };
});

export const getShopCheckout = createServerFn({ method: "GET" })
  .validator((input: unknown) => (typeof input === "string" ? input : ""))
  .handler(async ({ data }): Promise<ShopCheckoutInfo> => {
    const sql = await getSql();
    const payments = await readPayments(sql);
    const signedIn = await shopByToken(sql, data);
    const access = signedIn ? await accessFor(sql, signedIn) : null;
    return {
      methods: payments.methods.length ? payments.methods : ["invoice"],
      invoiceTerms: payments.invoiceTerms,
      alternativeEnvironment: payments.alternativeEnvironment,
      payLater: Boolean(signedIn && (b(signedIn, "pay_later") || access?.canDefer)),
      sandboxReady: payments.alternativeEnvironment !== "live" && payments.alternativeSecretSet,
      signedIn: Boolean(signedIn),
      canPurchase: Boolean(access?.canPurchase),
      canPayNow: Boolean(access?.canPayNow),
    };
  });

export const getCustomerBilling = createServerFn({ method: "GET" })
  .validator((token: string) => str(token, 80))
  .handler(async ({ data }) => {
    const sql = await getSql();
    const signedIn = await shopByToken(sql, data);
    if (!signedIn) return null;
    const payments = await readPayments(sql);
    const access = await accessFor(sql, signedIn);
    const payLater = Boolean(b(signedIn, "pay_later") || access.canDefer);
    const methods = [
      { id: "card", label: "Debit or credit card", detail: "Charged when the order is placed." },
      ...(payments.methods.includes("alternative") ? [{ id: "alternative", label: "Alternative Payments", detail: "Opens the Alternative Payments page." }] : []),
      ...(payments.methods.includes("invoice") ? [{ id: "invoice", label: "Invoice", detail: payments.invoiceTerms || "Billed on account terms." }] : []),
      ...(payments.methods.includes("purchase_order") ? [{ id: "purchase_order", label: "Purchase order", detail: "A purchase order number is collected at checkout." }] : []),
    ];
    const selected = s(signedIn, "payment_method") || "card";
    return {
      payLater,
      selected: selected === "pay_later" && !payLater ? "card" : selected,
      methods,
      card: s(signedIn, "card_last4")
        ? { brand: s(signedIn, "card_brand") || "Card", last4: s(signedIn, "card_last4"), exp: s(signedIn, "card_exp") }
        : null,
    };
  });

export const saveCustomerBilling = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = obj(input);
    const method = str(raw.method, 32);
    if (!["card", "alternative", "invoice", "purchase_order", "pay_later"].includes(method)) throw new Error("Choose a payment method.");
    return {
      token: str(raw.token, 80),
      method,
      cardNumber: str(raw.cardNumber, 24),
      cardExp: str(raw.cardExp, 5),
      cardCcv: str(raw.cardCcv, 4),
    };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    const signedIn = await shopByToken(sql, data.token);
    if (!signedIn) throw new Error("Sign in again to update billing.");
    const access = await accessFor(sql, signedIn);
    const payLater = Boolean(b(signedIn, "pay_later") || access.canDefer);
    if (data.method === "pay_later" && !payLater) throw new Error("Order now, pay later is not turned on for this account.");
    const digits = data.cardNumber.replace(/\D/g, "");
    const savingCard = data.method === "card" && digits.length > 0;
    if (data.method === "card" && !s(signedIn, "card_last4") && digits.length < 13) throw new Error("Enter the card number, expiry, and CCV.");
    if (savingCard && (!/^\d{2}\/\d{2}$/.test(data.cardExp) || data.cardCcv.replace(/\D/g, "").length < 3)) {
      throw new Error("Enter the card number, expiry, and CCV.");
    }
    const brand = digits.startsWith("4") ? "Visa" : digits.startsWith("5") ? "Mastercard" : digits.startsWith("3") ? "Amex" : "Card";
    if (savingCard) {
      await sql`
        update shop_customers set
          payment_method = ${data.method},
          card_brand = ${brand},
          card_last4 = ${digits.slice(-4)},
          card_exp = ${data.cardExp}
        where id = ${n(signedIn, "id")}
      `;
    } else {
      await sql`update shop_customers set payment_method = ${data.method} where id = ${n(signedIn, "id")}`;
    }
    return { ok: true };
  });

export const setShopPayLater = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const id = intish(raw.id);
    if (!id) throw new Error("Choose a shop customer.");
    return { id, payLater: raw.payLater === true };
  })
  .handler(async ({ data, context }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertAdmin(actor);
    const rows = await sql<Row>`select email from shop_customers where id = ${data.id}`;
    if (!rows[0]) throw new Error("That shop customer was not found.");
    await sql`update shop_customers set pay_later = ${data.payLater} where id = ${data.id}`;
    await audit(sql, actor, data.payLater ? "Allowed pay later" : "Required payment", s(rows[0], "email"), data.payLater ? "Order now, pay later." : "Must pay at checkout.");
    return { ok: true };
  });

const SHIPPING = {
  standard: { label: "Standard", cents: (subtotal: number) => (subtotal >= 50000 ? 0 : 1500) },
  express: { label: "Express", cents: () => 2500 },
} as const;

function shippingChoice(method: string, subtotal: number) {
  const key = method === "express" ? "express" : "standard";
  return { method: key, label: SHIPPING[key].label, cents: SHIPPING[key].cents(subtotal) };
}

async function hashShopPassword(password: string) {
  const { randomBytes, scryptSync } = await import("node:crypto");
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 32).toString("hex");
  return `${salt}:${hash}`;
}

async function shopPasswordMatches(password: string, stored: string) {
  const { scryptSync, timingSafeEqual } = await import("node:crypto");
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const next = scryptSync(password, salt, 32);
  const prev = Buffer.from(hash, "hex");
  if (prev.length !== next.length) return false;
  return timingSafeEqual(prev, next);
}

async function newShopToken() {
  const { randomBytes } = await import("node:crypto");
  return randomBytes(32).toString("hex");
}

function mapShopCustomer(row: Row): ShopCustomer {
  return {
    name: s(row, "name"),
    email: s(row, "email"),
    phone: s(row, "phone"),
    address: s(row, "address"),
    city: s(row, "city"),
    region: s(row, "region"),
    postal: s(row, "postal"),
    country: s(row, "country") || "United States",
    payLater: b(row, "pay_later"),
  };
}

async function shopByToken(sql: Sql, token: string) {
  return customerBySession(sql, token);
}

async function notifyCustomer(sql: Sql, customerId: number | null, title: string, body: string, href: string) {
  if (!customerId) return;
  const existing = await sql<Row>`
    select id from customer_notices
    where shop_customer_id = ${customerId} and href = ${href} and body = ${body} and read_at is null
    limit 1
  `;
  if (existing[0]) return;
  await sql`
    insert into customer_notices (shop_customer_id, title, body, href)
    values (${customerId}, ${title}, ${body}, ${href})
  `;
  publishLive(customerId, { type: "notices" });
}

async function noticeDeskReply(sql: Sql, ticketId: number, authorName: string, authorEmail: string, body: string, isPublic: boolean) {
  if (!isPublic || !body.trim()) return;
  if (!authorEmail && /^(requester|customer)$/i.test(authorName.trim())) return;
  const tickets = await sql<Row>`select subject, requester_email, requester_name from tickets where id = ${ticketId} limit 1`;
  const ticket = tickets[0];
  if (!ticket) return;
  const requesterEmail = s(ticket, "requester_email").trim().toLowerCase();
  const requesterName = s(ticket, "requester_name").trim().toLowerCase();
  if (authorEmail && requesterEmail && authorEmail.trim().toLowerCase() === requesterEmail) return;
  if (!authorEmail && requesterName && authorName.trim().toLowerCase() === requesterName) return;
  if (!requesterEmail) return;
  const customers = await sql<Row>`select id from shop_customers where lower(email) = ${requesterEmail} limit 1`;
  if (!customers[0]) return;
  const subject = s(ticket, "subject") || "your ticket";
  const snippet = body.replace(/\s+/g, " ").trim().slice(0, 180);
  await notifyCustomer(
    sql,
    n(customers[0], "id"),
    `Reply on ${subject}`,
    snippet || `${authorName || "MTS Support"} replied.`,
    `/production/user-portal/tickets/${ticketId}`,
  );
}

let deskOrdersAt = 0;

async function refreshDeskOrders(sql: Sql) {
  if (Date.now() - deskOrdersAt < 20_000) return;
  const settings = await readZendesk(sql);
  if (!supportConnected(settings)) return;
  await importDeskOrders(sql, (path, init) => zendesk(settings, path, init));
  deskOrdersAt = Date.now();
}

async function shopOrders(sql: Sql, customerId: number, email: string): Promise<ShopOrder[]> {
  const accountEmail = email.trim().toLowerCase();
  await refreshDeskOrders(sql).catch(() => undefined);
  if (customerId && accountEmail) {
    await sql`
      update orders set shop_customer_id = ${customerId}
      where shop_customer_id is null and lower(ship_email) = ${accountEmail}
    `;
    const pending = await sql<Row>`
      select id from orders
      where (shop_customer_id = ${customerId} or lower(ship_email) = ${accountEmail})
        and coalesce(zendesk_order_id, '') = ''
      order by id desc
      limit 20
    `;
    for (const row of pending) await mirrorCommerce(sql, "order", n(row, "id"));
  }
  const rows = await sql<Row>`
    select o.*,
      coalesce((
        select sum(oi.quantity * oi.unit_price_cents)::int from order_items oi where oi.order_id = o.id
      ), 0) as goods_cents
    from orders o
    where o.shop_customer_id = ${customerId} or lower(o.ship_email) = ${accountEmail}
    order by o.created_at desc
  `;
  const orders: ShopOrder[] = [];
  for (const row of rows) {
    const items = await sql<Row>`
      select oi.*,
        coalesce(
          (select pi.url from product_images pi where pi.product_id = p.id order by pi.sort_order, pi.id limit 1),
          p.image_url,
          ''
        ) as image_url
      from order_items oi
      left join products p on p.id = coalesce(oi.product_id, (select id from products where sku = oi.sku limit 1))
      where oi.order_id = ${n(row, "id")}
      order by oi.id
    `;
    orders.push({
      id: n(row, "id"),
      number: /^MT-\d+$/.test(s(row, "processing_note")) ? s(row, "processing_note") : `MT-${1000 + n(row, "id")}`,
      createdAt: s(row, "created_at"),
      status: s(row, "status"),
      shipmentStatus: s(row, "shipment_status") || "unfulfilled",
      trackingNumber: s(row, "tracking_number"),
      trackingCarrier: s(row, "tracking_carrier"),
      shippingMethod: s(row, "shipping_method"),
      shippingCents: n(row, "shipping_cents"),
      paymentMethod: s(row, "payment_method"),
      paymentStatus: s(row, "payment_status"),
      paymentUrl: s(row, "payment_url"),
      cardBrand: s(row, "card_brand"),
      cardLast4: s(row, "card_last4"),
      totalCents: n(row, "goods_cents") + n(row, "shipping_cents"),
      shipName: s(row, "ship_name"),
      shipEmail: s(row, "ship_email"),
      shipPhone: s(row, "ship_phone"),
      shipAddress: s(row, "ship_address"),
      shipCity: s(row, "ship_city"),
      shipRegion: s(row, "ship_region"),
      shipPostal: s(row, "ship_postal"),
      shipCountry: s(row, "ship_country"),
      items: items.map((item) => ({
        name: s(item, "product_name"),
        sku: s(item, "sku"),
        quantity: n(item, "quantity"),
        unitPriceCents: n(item, "unit_price_cents"),
        imageUrl: s(item, "image_url"),
      })),
    });
  }
  return orders;
}

export const shopRegister = createServerFn({ method: "POST" })
  .validator((input: unknown) => shopCredentials(input, true))
  .handler(async () => {
    throw new Error("This portal is invite only. An MTS admin adds the person in Zendesk, and that email can then sign in.");
  });


export const shopLogin = createServerFn({ method: "POST" })
  .validator((input: unknown) => shopCredentials(input, false))
  .handler(async ({ data }) => {
    const sql = await getSql();
    const rows = await sql<Row>`select * from shop_customers where email = ${data.email}`;
    const row = rows[0];
    if (!row) {
      const remote = (await lookupZendeskEndUser(sql, data.email).catch(() => null))?.user ?? null;
      if (remote) {
        await acceptZendeskDirectoryUser(sql, remote);
        throw new Error("This email is invited from Zendesk. Sign in from the portal login with that same email.");
      }
      throw new Error("This portal is invite only. Ask MTS to add this email in Zendesk.");
    }
    if (!(await shopPasswordMatches(data.password, s(row, "password_hash")))) {
      if (s(row, "zendesk_user_id")) {
        throw new Error("This email is invited from Zendesk. Sign in from the portal login with that same email.");
      }
      throw new Error("Email or password is wrong.");
    }
    if (!b(row, "email_verified")) throw new Error("Verify your email before signing in.");
    const token = await newShopToken();
    await openCustomerSession(sql, n(row, "id"), token);
    return { token, email: s(row, "email"), name: s(row, "name") };
  });

export const shopLogout = createServerFn({ method: "POST" })
  .validator((input: unknown) => ({ token: str(obj(input).token, 80) }))
  .handler(async ({ data }) => {
    const sql = await getSql();
    if (data.token) await revokeCurrentCustomerSession(sql, data.token);
    return { ok: true };
  });

export const listPortalSessions = createServerFn({ method: "GET" })
  .validator((token: string) => str(token, 80))
  .handler(async ({ data }) => {
    const sql = await getSql();
    return listCustomerSessions(sql, data);
  });

export const revokePortalSession = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = obj(input);
    const token = str(raw.token, 80);
    const sessionId = Math.floor(Number(raw.sessionId));
    if (!token || !Number.isFinite(sessionId) || sessionId < 1) throw new Error("Sign in again.");
    return { token, sessionId };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    return revokeCustomerSession(sql, data.token, data.sessionId);
  });

export const revokeOtherPortalSessions = createServerFn({ method: "POST" })
  .validator((input: unknown) => ({ token: str(obj(input).token, 80) }))
  .handler(async ({ data }) => {
    if (!data.token) throw new Error("Sign in again.");
    const sql = await getSql();
    return revokeOtherCustomerSessions(sql, data.token);
  });

export const getShopAccount = createServerFn({ method: "GET" })
  .validator((token: string) => str(token, 80))
  .handler(async ({ data }): Promise<ShopAccount | null> => {
    const sql = await getSql();
    const row = await shopByToken(sql, data);
    if (!row) return null;
    return { customer: mapShopCustomer(row), orders: await shopOrders(sql, n(row, "id"), s(row, "email")) };
  });

export async function accessFor(sql: Sql, row: Row): Promise<PortalAccess> {
  if (isPortalOwner(s(row, "email")) && b(row, "email_verified")) {
    return {
      roleId: "owner",
      roleLabel: "Super Admin",
      canTicket: true,
      canShop: true,
      canPurchase: true,
      canPayNow: true,
      canOrderIt: true,
      canOrderPhone: true,
      canDefer: true,
    };
  }
  const roleId = s(row, "role_id") || "regular";
  const rows = await sql<Row>`select * from role_policies where id = ${roleId}`;
  const policy = rows[0] ? mapPolicy(rows[0]) : null;
  const canShop = Boolean(policy?.canShop) || b(row, "grant_shop");
  const canDefer = b(row, "grant_invoice");
  return {
    roleId,
    roleLabel: canDefer ? "Account" : canShop ? "Shop" : "Customer",
    canTicket: policy ? policy.canTicket : true,
    canShop,
    canPurchase: Boolean(policy?.canPurchase) || b(row, "grant_shop"),
    canPayNow: Boolean(policy?.canPayNow) || b(row, "grant_shop"),
    canOrderIt: Boolean(policy?.canOrderIt) || b(row, "grant_services"),
    canOrderPhone: Boolean(policy?.canOrderPhone) || b(row, "grant_services"),
    canDefer,
  };
}

function mapPortalTicket(row: Row, comments: Row[] = []): PortalTicket {
  return {
    id: n(row, "id"),
    subject: s(row, "subject"),
    status: s(row, "status"),
    category: s(row, "category"),
    zendeskId: s(row, "zendesk_id"),
    zendeskWarning: "",
    updatedAt: s(row, "updated_at"),
    comments: comments.map((item) => ({
      author: s(item, "author_name"),
      body: s(item, "body"),
      at: s(item, "created_at"),
    })),
  };
}

async function requirePortal(sql: Sql, token: string) {
  const row = await shopByToken(sql, token);
  if (!row) throw new Error("Sign in again.");
  return { row, access: await accessFor(sql, row) };
}

/**
 * requirePortal + the Portal Studio module gate: a module that is hidden for
 * this caller (or not entitled) is refused here, not just hidden in the menu.
 */
async function requirePortalModule(sql: Sql, token: string, moduleId: string) {
  const found = await requirePortal(sql, token);
  // Imported on demand: configuration/service imports this file.
  const { assertModule, workspaceForShopRow } = await import("./configuration/service");
  assertModule(await workspaceForShopRow(sql, found.row), moduleId);
  return found;
}

export async function loadPortalCustomer(token: string) {
  const sql = await getSql();
  const found = await requirePortal(sql, token);
  return { sql, row: found.row, access: found.access };
}

export const getPortalSession = createServerFn({ method: "GET" })
  .validator((token: string) => str(token, 80))
  .handler(async ({ data }): Promise<PortalSession | null> => {
    const sql = await getSql();
    const row = await shopByToken(sql, data);
    if (!row) return null;
    const customerId = n(row, "id");
    const freshAt = portalFresh.get(customerId) ?? 0;
    if (!portalSyncing.has(customerId) && Date.now() > freshAt) {
      portalSyncing.add(customerId);
      const email = s(row, "email");
      void (async () => {
        try {
          const remote = (await lookupZendeskEndUser(sql, email).catch(() => null))?.user ?? null;
          if (remote) await acceptZendeskDirectoryUser(sql, remote);
          const settings = await readZendesk(sql);
          if (supportConnected(settings)) {
            await syncBillingAddress(sql, customerId, (path, init) => zendesk(settings, path, init));
            if (remote?.id && !remote.externalId) {
              const { endUserExternalId } = await import("@/lib/auth/zendesk-end-user-jwt");
              await zendesk(settings, `/users/${remote.id}.json`, {
                method: "PUT",
                body: JSON.stringify({ user: { external_id: endUserExternalId(email) } }),
              }).catch(() => undefined);
            }
          }
          portalFresh.set(customerId, Date.now() + 5 * 60_000);
        } catch {
          portalFresh.set(customerId, Date.now() + 60_000);
        } finally {
          portalSyncing.delete(customerId);
        }
      })();
    }
    const fresh = row;
    const access = await accessFor(sql, fresh);
    const tickets = await sql<Row>`
      select id, subject, status, category, zendesk_id, updated_at
      from tickets
      where lower(requester_email) = lower(${s(fresh, "email")})
        and coalesce(zendesk_id, '') <> ''
      order by updated_at desc
      limit 20
    `;
    const orgId = nid(fresh, "organization_id");
    const orgs = orgId ? await sql<Row>`select name from organizations where id = ${orgId}` : [];
    const { signZendeskEndUser } = await import("@/lib/auth/zendesk-end-user-jwt");
    const zendeskJwt = await signZendeskEndUser({ email: s(fresh, "email"), name: s(fresh, "name") || s(fresh, "email") }).catch(() => "");
    return {
      customer: mapShopCustomer(fresh),
      access,
      tickets: tickets.map((item) => mapPortalTicket(item)),
      business: s(fresh, "business_name"),
      organization: orgs[0] ? s(orgs[0], "name") : "",
      interests: s(fresh, "interests").split(",").map((item) => item.trim()).filter(Boolean),
      verified: b(fresh, "email_verified"),
      zendeskRole: access.roleLabel,
      timeZone: "",
      grants: { shop: b(fresh, "grant_shop"), services: b(fresh, "grant_services"), invoice: b(fresh, "grant_invoice") },
      zendeskJwt,
    };
  });

export const issueAgentHandoff = createServerFn({ method: "POST" })
  .validator((token: string) => str(token, 80))
  .handler(async ({ data }) => {
    const sql = await getSql();
    const row = await shopByToken(sql, data);
    if (!row) throw new Error("Sign in again.");
    const access = await accessFor(sql, row);
    const orgId = nid(row, "organization_id");
    const orgs = orgId ? await sql<Row>`select name from organizations where id = ${orgId}` : [];
    const { randomBytes } = await import("node:crypto");
    const code = randomBytes(24).toString("base64url");
    await sql`
      create table if not exists agent_handoffs (
        code text primary key,
        customer_id integer not null,
        email text not null,
        name text not null default '',
        phone text not null default '',
        business text not null default '',
        organization text not null default '',
        role text not null default '',
        expires_at timestamptz not null,
        used_at timestamptz
      )
    `;
    await sql`
      insert into agent_handoffs (code, customer_id, email, name, phone, business, organization, role, expires_at)
      values (
        ${code},
        ${n(row, "id")},
        ${s(row, "email")},
        ${s(row, "name")},
        ${s(row, "phone")},
        ${s(row, "business_name")},
        ${orgs[0] ? s(orgs[0], "name") : ""},
        ${access.roleLabel},
        now() + interval '15 minutes'
      )
    `;
    return { code };
  });

export const getPortalTicket = createServerFn({ method: "GET" })
  .validator((input: unknown) => {
    const raw = obj(input);
    const token = str(raw.token, 80);
    const id = intish(raw.id);
    if (!token || !id) throw new Error("Missing ticket.");
    return { token, id };
  })
  .handler(async ({ data }): Promise<PortalTicket> => {
    const sql = await getSql();
    const { row } = await requirePortal(sql, data.token);
    const tickets = await sql<Row>`
      select * from tickets where id = ${data.id} and lower(requester_email) = lower(${s(row, "email")})
    `;
    const ticket = tickets[0];
    if (!ticket) throw new Error("That ticket is not on this account.");
    const synced = /^\d+$/.test(s(ticket, "zendesk_id")) ? null : await syncCustomerTicket(sql, s(row, "email"), data.id);
    const fresh = synced
      ? await sql<Row>`select * from tickets where id = ${data.id} limit 1`
      : tickets;
    const comments = await sql<Row>`
      select * from ticket_comments
      where ticket_id = ${data.id} and public_note = true
      order by created_at
    `;
    const current = fresh[0] ?? ticket;
    if (!s(current, "zendesk_id")) throw new Error("That ticket is not on this account.");
    return { ...mapPortalTicket(current, comments), zendeskWarning: synced?.warning ?? "" };
  });

type StoredSmartTicket = {
  formId: string;
  type: string;
  customFields: { id: number; value: unknown }[];
  groupId?: number;
  attachments: SmartAttachment[];
};

function parseSmartIntake(input: unknown): SmartIntake | null {
  if (input == null) return null;
  const raw = obj(input);
  const triage = classifyIntake(raw.category, raw.impact);
  if (!Array.isArray(raw.attachments) || raw.attachments.length > MAX_ATTACHMENTS) throw new Error("Attach up to 3 files.");
  let total = 0;
  const attachments = raw.attachments.map(item => {
    const a = obj(item);
    const type = str(a.type, 80);
    const name = str(a.name, 180).replace(/[^a-zA-Z0-9_. -]/g, "_").replace(/^\.+/, "");
    const content = typeof a.content === "string" ? a.content : "";
    if (!name || !ACCEPTED_ATTACHMENT_TYPES.some(t => t === type) || !content || content.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(content) || content.length % 4) throw new Error("Invalid attachment.");
    const bytes = Buffer.from(content, "base64");
    total += bytes.length;
    if (!bytes.length || total > MAX_ATTACHMENT_BYTES || bytes.toString("base64") !== content) throw new Error("Attachments exceed the 3 MB limit or are invalid.");
    const valid = type === "image/png" ? bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
      : type === "image/jpeg" ? bytes.subarray(0, 3).equals(Buffer.from([255,216,255]))
      : type === "image/webp" ? bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP"
      : type === "application/pdf" && bytes.subarray(0, 5).toString() === "%PDF-";
    if (!valid) throw new Error("An attachment does not match its declared file type.");
    return { name, type, content };
  });
  return { category: triage.category.id, impact: triage.impact.id, callback: str(raw.callback, 60), device: needsDevice(triage.category.id) ? str(raw.device, 120) : "", attachments, contact: validateContact(raw.contact), details: validateIntakeDetails(triage.category.id, raw.details) };
}

function smartGroup(route: string): number | undefined {
  // Only administrator-configured Zendesk group IDs, never browser-supplied IDs.
  const value = process.env[`MTS_ZENDESK_GROUP_${route.toUpperCase()}`] || "";
  const id = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

async function sendStoredSmartTicket(sql: Sql, settings: ZSettings, ticketId: number, ticket: Row, detail: string, meta: StoredSmartTicket) {
  const uploads: string[] = [];
  for (const attachment of meta.attachments) {
    const response = await zendesk(settings, `/uploads.json?filename=${encodeURIComponent(attachment.name)}`, {
      method: "POST", headers: { "Content-Type": "application/binary" }, body: new Uint8Array(Buffer.from(attachment.content, "base64")),
    });
    const token = str(obj(response.upload).token, 500);
    if (!token) throw new Error("Zendesk did not accept an attachment.");
    uploads.push(token);
  }
  const id = await postZendeskTicket(settings, {
    subject: s(ticket, "subject"), body: detail, requesterName: s(ticket, "requester_name") || s(ticket, "requester_email"), requesterEmail: s(ticket, "requester_email"),
    status: "new", priority: s(ticket, "priority"), tags: tagsOf(s(ticket, "tags")), type: meta.type || undefined,
    ticketFormId: /^\d+$/.test(meta.formId) ? Number(meta.formId) : undefined,
    customFields: meta.customFields, groupId: meta.groupId, uploads, strict: true,
  });
  await claimZendeskId(sql, ticketId, id);
  await sql`update tickets set smart_intake_json = '' where id = ${ticketId}`;
  return id;
}

export const submitPortalTicket = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = obj(input);
    const token = str(raw.token, 80);
    const subject = str(raw.subject, 180) || str(obj(raw.fields).subject, 180);
    const body = str(raw.body, 4000) || str(obj(raw.fields).description, 4000);
    const category = str(raw.category, 80) || "IT support";
    const severity = str(raw.severity, 20) || str(obj(raw.fields).priority, 20) || "normal";
    const device = str(raw.device, 120);
    const formId = str(raw.formId, 40);
    const fields = obj(raw.fields);
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(fields)) clean[str(key, 40)] = str(value, 4000);
    if (!token) throw new Error("Sign in again.");
    if (!subject || !body) throw new Error("Subject and details are required.");
    const smart = parseSmartIntake(raw.smart);
    return { token, subject, body, category, severity, device, formId, fields: clean, smart };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    const { row, access } = await requirePortalModule(sql, data.token, "tickets");
    if (!access.canTicket) throw new Error("This account cannot open tickets.");
    const name = s(row, "name");
    const email = s(row, "email");
    const orgId = nid(row, "organization_id");
    const catalog = await readDeskCatalog(sql).catch(() => ({ fields: [] as ReturnType<typeof mapDeskField>[], forms: [] as { id: string; name: string; fieldIds: string[]; conditions: { parentId: string; value: string; children: { id: string; required: boolean }[] }[] }[] }));
    const labels = new Map(catalog.fields.map((field) => [field.id, field.title]));
    const form = catalog.forms.find((item) => item.id === data.formId) || catalog.forms[0];
    const triage = data.smart ? classifyIntake(data.smart.category, data.smart.impact) : null;
    if (triage) {
      data.fields.priority = triage.priority;
      data.fields.tickettype = triage.type;
      for (const field of catalog.fields) {
        if (field.key === "priority") data.fields[field.id] = triage.priority;
        if (field.key === "tickettype") data.fields[field.id] = triage.type;
        if (field.key === "subject") data.fields[field.id] = data.subject;
        if (field.key === "description") data.fields[field.id] = data.body;
      }
    }
    const gate = form ? shownByConditions(catalog.fields.filter((field) => field.visible && (!triage || form.fieldIds.includes(field.id) || ["subject", "description"].includes(field.key))), form.conditions, data.fields) : null;
    if (triage) {
      const available = catalog.fields.filter(field => field.visible && (!form || form.fieldIds.includes(field.id)) && (!gate || gate.shown.has(field.id)));
      for (const field of available) {
        if (field.required && !data.fields[field.id]) throw new Error(`${field.title} is required.`);
      }
    }
    if (gate) {
      for (const id of gate.required) {
        if (!data.fields[id]) throw new Error(`${labels.get(id) || "A required field"} is required.`);
      }
    }
    const systemIds = new Set(catalog.fields.filter(field => ["subject", "description", "priority", "tickettype"].includes(field.key)).map(field => field.id));
    const extras = Object.entries(data.fields)
      .filter(([key, value]) => value && key !== "subject" && key !== "description" && (!triage || (!systemIds.has(key) && !["priority", "tickettype"].includes(key) && catalog.fields.some(field => field.id === key && field.visible && (!form || form.fieldIds.includes(field.id))))) && (!gate || gate.shown.has(key) || !/^\d+$/.test(key)))
      .map(([key, value]) => `${labels.get(key) || key}: ${value}`);
    const priority = triage?.priority || (["low", "normal", "high", "urgent"].includes(data.severity) ? data.severity : "normal");
    const ticketType = triage?.type || (["question", "incident", "problem", "task"].includes(data.fields.tickettype || "") ? data.fields.tickettype : "");
    const tags = triage ? [...triage.tags, ...intakeDetailTags(triage.category.id, data.smart?.details || {})] : ["portal", "customer"];
    const org = orgId ? (await sql<Row>`select name from organizations where id = ${orgId}`)[0] : undefined;
    const facility = org ? s(org, "name") : s(row, "business_name");
    const smartDetails: string[] = [];
    let meta: StoredSmartTicket | null = null;
    if (triage && data.smart) {
      const suggestion = await suggestIntakeRouting(sql, { category: triage.category.rule || triage.category.label, subject: data.subject, description: data.body, facilityGroup: facility }).catch(() => null);
      smartDetails.push(`Issue category: ${triage.category.label}`, `Business impact: ${triage.impact.label}`, `Suggested department: ${triage.category.route.replaceAll("_", " ")}`);
      if (facility) smartDetails.push(`Account organization: ${facility}`);
      const contact = data.smart.contact;
      smartDetails.push(`Full name: ${contact.name}`, `Work email: ${contact.email}`, `Company / Facility: ${contact.facility}`, `Callback number: ${contact.callback}`);
      if (data.smart.device) smartDetails.push(`Computer name or MTS sticker number: ${data.smart.device}`);
      smartDetails.push(...intakeDetailLines(triage.category.id, data.smart.details));
      // AI is advisory; the deterministic impact priority and verified group mapping remain authoritative.
      const ai = await summarizeIntake({category:triage.category.id, impact:triage.impact.id, subject:data.subject, description:data.body});
      if (ai) { smartDetails.push(`AI summary: ${ai.summary}`, `AI routing suggestion: ${ai.route}`); tags.push(`ai_route_${ai.route}`); }
      if (suggestion?.category) smartDetails.push(`Routing classification: ${suggestion.category}`);
      // Keep native field IDs from the synced catalog only, excluding system fields.
      const customFields = catalog.fields.filter(field => /^\d+$/.test(field.id) && field.visible && !["subject", "description", "priority", "tickettype"].includes(field.key) && (!form || form.fieldIds.includes(field.id)) && (!gate || gate.shown.has(field.id)) && data.fields[field.id])
        .map(field => ({ id: Number(field.id), value: data.fields[field.id] === "true" ? true : data.fields[field.id] === "false" ? false : data.fields[field.id] }));
      meta = { formId: form?.id || "", type: ticketType, customFields, groupId: smartGroup(triage.category.route), attachments: data.smart.attachments };
    }
    const detail = [data.body, ...smartDetails, ...extras].filter(Boolean).join("\n");
    const inserted = await sql<Row>`
      insert into tickets (subject, status, priority, category, organization_id, requester_name, requester_email, tags, view_label, smart_intake_json)
      values (${data.subject}, 'new', ${priority}, ${triage?.category.label || data.category}, ${orgId}, ${name}, ${email}, ${tags.join(",")}, '', ${meta ? JSON.stringify(meta) : ""})
      returning id, subject, priority, tags, requester_name, requester_email
    `;
    const ticketId = n(inserted[0], "id");
    await sql`
      insert into ticket_comments (ticket_id, author_name, body, public_note)
      values (${ticketId}, ${name || email}, ${detail}, true)
    `;
    let zendeskId = "";
    let warning = "";
    const settings = await readZendesk(sql);
    if (!supportConnected(settings)) {
      await enqueueJob(sql, "zendesk_ticket", `ticket-${ticketId}`, { ticketId });
      warning = "The ticket is open in the portal. Zendesk will receive it when the desk is connected.";
    } else {
      try {
        const customFields = Object.entries(data.fields)
          .filter(([key, value]) => /^\d+$/.test(key) && value !== "" && (!gate || gate.shown.has(key)))
          .map(([key, value]) => ({ id: Number(key), value: value === "true" ? true : value === "false" ? false : value }));
        zendeskId = meta ? await sendStoredSmartTicket(sql, settings, ticketId, inserted[0], detail, meta) : await postZendeskTicket(settings, {
          subject: data.subject,
          body: detail,
          requesterName: name || email,
          requesterEmail: email,
          status: "new",
          priority,
          tags: ["portal", "customer"],
          type: ticketType || undefined,
          ticketFormId: /^\d+$/.test(data.formId) ? Number(data.formId) : undefined,
          customFields,
        });
        if (zendeskId && !meta) await claimZendeskId(sql, ticketId, zendeskId);
        await upsertZendeskUser(sql, { name, email, kind: "shop" }).catch(() => "");
      } catch (error) {
        warning = error instanceof Error ? error.message : "Zendesk did not accept the ticket.";
        await rememberZendesk(sql, "error", warning, false);
        await enqueueJob(sql, "zendesk_ticket", `ticket-${ticketId}`, { ticketId });
      }
    }
    await publishNotice(
      sql,
      { userId: "", name: name || email, email, role: "viewer", organizationId: null, organizationName: null, active: true },
      "Opened ticket",
      String(ticketId),
      data.subject,
    ).catch(() => undefined);
    await notifyCustomer(sql, n(row, "id"), "Ticket opened", data.subject, `/production/user-portal/tickets/${ticketId}`).catch(() => undefined);
    return { ticketId, zendeskId, warning };
  });

async function supportReplyName(sql: Sql) {
  const rows = await sql<Row>`select reply_name from portal_settings where id = 1`;
  return (rows[0] ? s(rows[0], "reply_name") : "") || "MTS Support";
}

export async function syncCustomerTicket(sql: Sql, email: string, ticketId: number) {
  const tickets = await sql<Row>`
    select * from tickets where id = ${ticketId} and lower(requester_email) = lower(${email})
  `;
  const ticket = tickets[0];
  if (!ticket) return { synced: false, status: "", warning: "That ticket is not on this account." };
  const storedId = s(ticket, "zendesk_id");
  if (storedId.startsWith("sc:") && conversationsConfig().ready) {
    const replyName = await supportReplyName(sql);
    const messages = await listConversationMessages(storedId).catch(() => []);
    for (const message of messages) {
      const existing = await sql<Row>`select id from ticket_comments where zendesk_comment_id = ${message.id} limit 1`;
      if (existing.length) continue;
      const author = message.fromCustomer ? s(ticket, "requester_name") || message.author : replyName;
      const same = await sql<Row>`
        select id from ticket_comments
        where ticket_id = ${ticketId} and zendesk_comment_id is null and body = ${message.text}
        limit 1
      `;
      if (same[0]) {
        await sql`update ticket_comments set zendesk_comment_id = ${message.id}, author_name = ${author} where id = ${n(same[0], "id")}`;
        continue;
      }
      await sql`
        insert into ticket_comments (ticket_id, author_name, body, public_note, zendesk_comment_id)
        values (${ticketId}, ${author}, ${message.text}, true, ${message.id})
      `;
      if (!message.fromCustomer) await noticeDeskReply(sql, ticketId, author, "", message.text, true).catch(() => undefined);
    }
    return { synced: true, status: s(ticket, "status"), warning: "" };
  }
  const zendeskId = /^\d+$/.test(storedId) ? storedId : "";
  const settings = await readZendesk(sql);
  if (!zendeskId) {
    try {
      await pushTicket(sql, ticketId);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Zendesk did not accept the ticket.";
      return { synced: false, status: s(ticket, "status"), warning: message };
    }
    const fresh = await sql<Row>`select zendesk_id, status from tickets where id = ${ticketId}`;
    const createdId = fresh[0] ? s(fresh[0], "zendesk_id") : "";
    if (!createdId) return { synced: false, status: s(ticket, "status"), warning: "Zendesk did not return a ticket number." };
    return { synced: true, status: fresh[0] ? s(fresh[0], "status") : s(ticket, "status"), warning: "" };
  }
  if (!supportConnected(settings)) {
    return { synced: false, status: s(ticket, "status"), warning: "Zendesk is not connected." };
  }
  try {
  const remote = await zendesk(settings, `/tickets/${encodeURIComponent(zendeskId)}.json?include=users`);
  const body = obj(remote.ticket);
  const status = zdStatus(String(body.status || s(ticket, "status")));
  await sql`update tickets set status = ${status}, updated_at = now() where id = ${ticketId}`;
  const requesterId = body.requester_id != null ? String(body.requester_id) : "";
  const users = indexUsers(remote);
  const requesterName = users.get(requesterId)?.name || s(ticket, "requester_name") || "Customer";
  const replyName = await supportReplyName(sql);
  const list: unknown[] = [];
  await eachZendeskPage(settings, `/tickets/${encodeURIComponent(zendeskId)}/comments.json?page[size]=100&include=users`, async (payload) => {
    for (const [id, user] of indexUsers(payload)) users.set(id, user);
    if (Array.isArray(payload.comments)) list.push(...payload.comments);
  });
  for (const item of list) {
    const comment = obj(item);
    const commentId = comment.id != null ? String(comment.id) : "";
    const text = typeof comment.body === "string" ? comment.body.slice(0, 4000) : "";
    if (!commentId || !text) continue;
    const isPublic = commentIsPublic(comment.public);
    const authorId = comment.author_id != null ? String(comment.author_id) : "";
    const fromCustomer = Boolean(requesterId) && authorId === requesterId;
    const author = fromCustomer ? requesterName : replyName;
    const existing = await sql<Row>`select id from ticket_comments where zendesk_comment_id = ${commentId} limit 1`;
    if (existing.length) {
      await sql`update ticket_comments set author_name = ${author} where id = ${n(existing[0], "id")} and author_name in ('Zendesk', 'Requester', '')`;
      continue;
    }
    const same = await sql<Row>`
      select id from ticket_comments
      where ticket_id = ${ticketId} and zendesk_comment_id is null and body = ${text}
      limit 1
    `;
    if (same[0]) {
      await sql`update ticket_comments set zendesk_comment_id = ${commentId} where id = ${n(same[0], "id")}`;
      if (!fromCustomer) {
        await sql`update ticket_comments set author_name = ${replyName} where id = ${n(same[0], "id")} and author_name in ('Zendesk', 'Requester', '')`;
      }
      continue;
    }
    await sql`
      insert into ticket_comments (ticket_id, author_name, body, public_note, zendesk_comment_id)
      values (${ticketId}, ${author}, ${text}, ${isPublic}, ${commentId})
    `;
    const authorEmail = fromCustomer ? s(ticket, "requester_email") : (users.get(authorId)?.email || "");
    await noticeDeskReply(sql, ticketId, author, authorEmail, text, isPublic).catch(() => undefined);
  }
  await sql`update ticket_comments set author_name = ${replyName} where ticket_id = ${ticketId} and author_name = 'Zendesk'`;
  await sql`
    delete from ticket_comments c
    where c.ticket_id = ${ticketId}
      and c.author_name = ${replyName}
      and exists (
        select 1 from ticket_comments other
        where other.ticket_id = c.ticket_id
          and other.id <> c.id
          and other.body = c.body
          and other.author_name <> ${replyName}
      )
  `;
  return { synced: true, status, warning: "" };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Zendesk did not return an update.";
    if (/returned 403/.test(message)) {
      return { synced: false, status: s(ticket, "status"), warning: "Zendesk has not granted this connection access to pull tickets. Replies still appear here when Zendesk sends them." };
    }
    return { synced: false, status: s(ticket, "status"), warning: message.replace(/\{[\s\S]*$/, "").trim() };
  }
}

export const refreshPortalTicket = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = obj(input);
    const token = str(raw.token, 80);
    const id = intish(raw.id);
    if (!token || !id) throw new Error("Missing ticket.");
    return { token, id };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    const { row } = await requirePortal(sql, data.token);
    const result = await syncCustomerTicket(sql, s(row, "email"), data.id);
    if (result.warning === "That ticket is not on this account.") throw new Error(result.warning);
    return { synced: result.synced, warning: result.warning };
  });

const SERVICE_MENU = {
  outlook: { group: "it", name: "Outlook and mailbox setup", cents: 15000 },
  printer: { group: "it", name: "Printer setup", cents: 8000 },
  network: { group: "it", name: "Network visit", cents: 25000 },
  phone: { group: "phone", name: "Business phone line", cents: 4500 },
  internet: { group: "phone", name: "Internet circuit", cents: 8900 },
} as const;

export const orderPortalService = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = obj(input);
    const token = str(raw.token, 80);
    const service = str(raw.service, 20);
    const notes = str(raw.notes, 1000);
    if (!token) throw new Error("Sign in again.");
    if (!(service in SERVICE_MENU)) throw new Error("Choose a service.");
    return { token, service: service as keyof typeof SERVICE_MENU, notes };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    const { row, access } = await requirePortal(sql, data.token);
    const item = SERVICE_MENU[data.service];
    if (item.group === "it" && !access.canOrderIt) throw new Error("This account cannot order IT services.");
    if (item.group === "phone" && !access.canOrderPhone) throw new Error("This account cannot order phone or internet services.");
    if (!access.canDefer) throw new Error("This account cannot take an invoice. Pay-later services are turned off.");
    const organizationId = nid(row, "organization_id") ?? (await ensureDeskOrganization(sql));
    const inserted = await sql<Row>`
      insert into orders (
        organization_id, shop_customer_id, status, notes, approval_note, payment_method, payment_status,
        ship_name, ship_email, ship_phone, shipping_method, shipment_status
      ) values (
        ${organizationId}, ${n(row, "id")}, 'pending', ${data.notes}, 'Service ordered from the customer portal.',
        'invoice', 'pay_later', ${s(row, "name")}, ${s(row, "email")}, ${s(row, "phone")}, 'standard', 'unfulfilled'
      )
      returning id
    `;
    const id = n(inserted[0], "id");
    await sql`
      insert into order_items (order_id, product_id, product_name, sku, quantity, unit_price_cents)
      values (${id}, null, ${item.name}, ${data.service}, 1, ${item.cents})
    `;
    await settleNewOrder(sql, id, "Customer portal");
    return { id, number: `MT-${1000 + id}` };
  });

export const setShopRole = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const id = intish(raw.id);
    const roleId = str(raw.roleId, 40);
    if (!id || !roleId) throw new Error("Choose a customer and a role.");
    return { id, roleId };
  })
  .handler(async ({ data, context }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertAdmin(actor);
    const roles = await sql<Row>`select id from role_policies where id = ${data.roleId}`;
    if (!roles[0]) throw new Error("That role does not exist.");
    const rows = await sql<Row>`select email from shop_customers where id = ${data.id}`;
    if (!rows[0]) throw new Error("That shop customer was not found.");
    const payLater = data.roleId === "authorized";
    const shop = data.roleId === "buyer" || data.roleId === "authorized";
    const services = data.roleId === "authorized";
    await sql`
      update shop_customers set
        role_id = ${data.roleId},
        pay_later = ${payLater},
        grant_shop = ${shop},
        grant_services = ${services},
        grant_invoice = ${payLater}
      where id = ${data.id}
    `;
    await audit(sql, actor, "Set customer role", s(rows[0], "email"), data.roleId);
    return { ok: true };
  });

const INTERESTS = ["Managed IT", "Microsoft 365", "Phone Systems", "Internet Services", "Cloud Services", "Hardware"] as const;

export const portalRegister = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = obj(input);
    const creds = shopCredentials({ email: raw.email, password: raw.password, name: raw.name }, true);
    const business = str(raw.business, 160);
    const phone = str(raw.phone, 40);
    const interests = (Array.isArray(raw.interests) ? raw.interests : [])
      .filter((item): item is string => typeof item === "string" && INTERESTS.includes(item as (typeof INTERESTS)[number]))
      .slice(0, 6);
    if (!business) throw new Error("Enter the business name.");
    if (!phone) throw new Error("Enter a phone number.");
    return { ...creds, business, phone, interests };
  })
  .handler(async () => {
    throw new Error("This portal is invite only. An MTS admin adds the person in Zendesk, and that email can then sign in.");
  });


export const portalVerify = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = obj(input);
    const email = str(raw.email, 160).toLowerCase();
    const code = str(raw.code, 12);
    if (!email || !code) throw new Error("Enter the email and the code.");
    return { email, code };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    const rows = await sql<Row>`select * from shop_customers where email = ${data.email}`;
    const row = rows[0];
    const decision = verificationDecision({
      hasAccount: Boolean(row),
      storedCode: row ? s(row, "verify_code") : "",
      submittedCode: data.code,
      expiresAt: row ? s(row, "verify_expires") : "",
      attempts: row ? n(row, "verify_attempts") : 0,
    });
    if (!decision.ok || !row) {
      if (row && decision.reason === "mismatch") {
        await sql`update shop_customers set verify_attempts = verify_attempts + 1 where id = ${n(row, "id")}`;
      }
      if (decision.reason === "locked") throw new Error("Too many attempts. Ask for a new code.");
      if (decision.reason === "expired") throw new Error("That code has expired.");
      throw new Error("That code is wrong.");
    }
    const token = await newShopToken();
    await sql`
      update shop_customers set
        email_verified = true,
        verify_code = '',
        verify_attempts = 0
      where id = ${n(row, "id")} and verify_code = ${data.code}
    `;
    await openCustomerSession(sql, n(row, "id"), token);
    await upsertZendeskUser(sql, { name: s(row, "name"), email: data.email, kind: "shop" }).catch(() => "");
    return { token, email: data.email };
  });

export const listServiceCatalog = createServerFn({ method: "GET" })
  .handler(async (): Promise<ServiceItem[]> => {
    const sql = await getSql();
    const rows = await sql<Row>`select id, category, name, summary, kind, benefits, scope from service_catalog where active = true order by category, name`;
    return rows.map((row) => ({
      id: n(row, "id"),
      category: s(row, "category"),
      name: s(row, "name"),
      summary: s(row, "summary"),
      kind: s(row, "kind"),
      benefits: s(row, "benefits"),
      scope: s(row, "scope"),
    }));
  });

export const getService = createServerFn({ method: "GET" })
  .validator((id: number) => intish(id))
  .handler(async ({ data }): Promise<ServiceItem | null> => {
    const sql = await getSql();
    const rows = await sql<Row>`select id, category, name, summary, kind, benefits, scope from service_catalog where id = ${data} and active = true`;
    const row = rows[0];
    if (!row) return null;
    return {
      id: n(row, "id"),
      category: s(row, "category"),
      name: s(row, "name"),
      summary: s(row, "summary"),
      kind: s(row, "kind"),
      benefits: s(row, "benefits"),
      scope: s(row, "scope"),
    };
  });

export const listCampaigns = createServerFn({ method: "GET" })
  .validator((token: string) => str(token, 80))
  .handler(async ({ data }) => {
    const sql = await getSql();
    const { access } = data ? await requirePortal(sql, data) : { access: null };
    const rows = await sql<Row>`select * from campaigns where active = true order by id desc`;
    return rows
      .filter((row) => {
        const audience = s(row, "audience");
        if (audience === "shop") return Boolean(access?.canShop);
        if (audience === "business") return Boolean(access?.canOrderIt || access?.canOrderPhone);
        return true;
      })
      .map((row) => ({
        id: n(row, "id"),
        title: s(row, "title"),
        body: s(row, "body"),
        audience: s(row, "audience"),
        ctaLabel: s(row, "cta_label"),
        ctaHref: s(row, "cta_href"),
      }));
  });

export const saveCampaign = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const title = str(raw.title, 140);
    if (!title) throw new Error("Enter a title.");
    const audience = str(raw.audience, 20);
    return {
      title,
      body: str(raw.body, 600),
      audience: audience === "shop" || audience === "business" ? audience : "all",
      ctaLabel: str(raw.ctaLabel, 40),
      ctaHref: str(raw.ctaHref, 180),
    };
  })
  .handler(async ({ data, context }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertAdmin(actor);
    await sql`
      insert into campaigns (title, body, audience, cta_label, cta_href)
      values (${data.title}, ${data.body}, ${data.audience}, ${data.ctaLabel}, ${data.ctaHref})
    `;
    await audit(sql, actor, "Published campaign", data.title, data.audience);
    return { ok: true };
  });

export const listMyComplaints = createServerFn({ method: "GET" })
  .validator((token: string) => str(token, 80))
  .handler(async ({ data }) => {
    const sql = await getSql();
    const { row } = await requirePortalModule(sql, data, "complaints");
    const rows = await sql<Row>`
      select * from complaints where shop_customer_id = ${n(row, "id")} order by id desc limit 30
    `;
    return rows.map((item) => ({
      id: n(item, "id"),
      kind: s(item, "kind"),
      subject: s(item, "subject"),
      body: s(item, "body"),
      status: s(item, "status"),
      ticketId: n(item, "ticket_id"),
      createdAt: s(item, "created_at"),
    }));
  });

export const listCustomerNotices = createServerFn({ method: "GET" })
  .validator((token: string) => str(token, 80))
  .handler(async ({ data }) => {
    const sql = await getSql();
    const { row } = await requirePortal(sql, data);
    const customerId = n(row, "id");
    const email = s(row, "email");
    await pullCustomerReplies(sql, email, customerId).catch(() => undefined);
    const rows = await sql<Row>`
      select * from customer_notices where shop_customer_id = ${customerId} order by id desc limit 40
    `;
    return rows.map((item) => ({
      id: n(item, "id"),
      title: s(item, "title"),
      body: s(item, "body"),
      href: s(item, "href"),
      read: Boolean(s(item, "read_at")),
      createdAt: s(item, "created_at"),
    }));
  });

const replyPullAt = new Map<number, number>();

async function pullCustomerReplies(sql: Sql, email: string, customerId: number) {
  if (!email || !customerId) return;
  const last = replyPullAt.get(customerId) ?? 0;
  if (Date.now() - last < 45_000) return;
  replyPullAt.set(customerId, Date.now());
  const tickets = await sql<Row>`
    select id from tickets
    where lower(requester_email) = lower(${email}) and zendesk_id ~ '^[0-9]+$'
    order by updated_at desc
    limit 6
  `;
  for (const ticket of tickets) {
    await syncCustomerTicket(sql, email, n(ticket, "id")).catch(() => undefined);
  }
}

export const markCustomerNotice = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = obj(input);
    const token = str(raw.token, 80);
    const id = intish(raw.id);
    if (!token || !id) throw new Error("Missing notice.");
    return { token, id };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    const { row } = await requirePortal(sql, data.token);
    await sql`
      update customer_notices set read_at = now()
      where id = ${data.id} and shop_customer_id = ${n(row, "id")} and read_at is null
    `;
    publishLive(n(row, "id"), { type: "notices" });
    return { ok: true };
  });

export const respondToQuote = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = obj(input);
    const token = str(raw.token, 80);
    const id = intish(raw.id);
    const decision = str(raw.decision, 20);
    if (!token || !id) throw new Error("Missing quote.");
    if (decision !== "accepted" && decision !== "rejected") throw new Error("Accept or reject the quote.");
    return { token, id, decision };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    const { row } = await requirePortalModule(sql, data.token, "quotes");
    const rows = await sql<Row>`
      select * from service_requests where id = ${data.id} and shop_customer_id = ${n(row, "id")}
    `;
    const request = rows[0];
    if (!request) throw new Error("That request is not on this account.");
    if (s(request, "status") !== "quoted") throw new Error("Only a quoted request can be accepted or rejected.");
    await sql`update service_requests set status = ${data.decision} where id = ${data.id}`;
    await notifyCustomer(sql, n(row, "id"), data.decision === "accepted" ? "Quote accepted" : "Quote declined", s(request, "service_name"), "/portal/quotes");
    return { status: data.decision };
  });

export const submitComplaint = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = obj(input);
    const token = str(raw.token, 80);
    const kind = str(raw.kind, 40);
    const subject = str(raw.subject, 160);
    const body = str(raw.body, 2000);
    if (!token || !subject || !body) throw new Error("Describe the complaint.");
    return { token, kind: kind || "General feedback", subject, body };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    const { row } = await requirePortalModule(sql, data.token, "complaints");
    const ticket = await filePortalTicket(sql, {
      name: s(row, "name"),
      email: s(row, "email"),
      organizationId: nid(row, "organization_id"),
      subject: `Complaint: ${data.subject}`,
      category: data.kind,
      body: data.body,
    });
    const inserted = await sql<Row>`
      insert into complaints (shop_customer_id, organization_id, kind, subject, body, status, ticket_id)
      values (${n(row, "id")}, ${nid(row, "organization_id")}, ${data.kind}, ${data.subject}, ${data.body}, 'open', ${ticket.ticketId})
      returning id
    `;
    await notifyCustomer(sql, n(row, "id"), "Complaint received", data.subject, "/portal/complaints").catch(() => undefined);
    return { id: n(inserted[0], "id"), ticketId: ticket.ticketId, zendeskId: ticket.zendeskId };
  });

export const replyPortalTicket = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = obj(input);
    const token = str(raw.token, 80);
    const id = intish(raw.id);
    const body = str(raw.body, 4000);
    if (!token || !id || !body) throw new Error("Write a reply.");
    return { token, id, body };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    const { row } = await requirePortalModule(sql, data.token, "tickets");
    const tickets = await sql<Row>`
      select * from tickets where id = ${data.id} and lower(requester_email) = lower(${s(row, "email")})
    `;
    const ticket = tickets[0];
    if (!ticket) throw new Error("That ticket is not on this account.");
    await sql`
      insert into ticket_comments (ticket_id, author_name, body, public_note)
      values (${data.id}, ${s(row, "name") || "Customer"}, ${data.body}, true)
    `;
    const zendeskId = s(ticket, "zendesk_id");
    const settings = await readZendesk(sql);
    if (zendeskId.startsWith("sc:") && conversationsConfig().ready) {
      const userId = await upsertConversationUser({
        externalId: `portal:${s(row, "email").toLowerCase()}`,
        name: s(row, "name") || s(row, "email"),
        email: s(row, "email"),
      });
      const messageId = await postConversationMessage(zendeskId, userId, data.body).catch(() => "");
      if (messageId) {
        await sql`update ticket_comments set zendesk_comment_id = ${messageId} where ticket_id = ${data.id} and zendesk_comment_id is null and body = ${data.body}`;
      }
    } else if (/^\d+$/.test(zendeskId) && supportConnected(settings)) {
      await zendesk(settings, `/tickets/${encodeURIComponent(zendeskId)}.json`, {
        method: "PUT",
        body: JSON.stringify({ ticket: { comment: { body: data.body, public: true } } }),
      }).catch(() => undefined);
    }
    return { ok: true };
  });

export const saveCustomerSignup = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const interests = (Array.isArray(raw.interests) ? raw.interests : [])
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.slice(0, 40))
      .slice(0, 6);
    return {
      business: str(raw.business, 160),
      phone: str(raw.phone, 40),
      address: str(raw.address, 160),
      city: str(raw.city, 80),
      interests,
    };
  })
  .handler(async ({ data, context }) => {
    const sql = await getSql();
    const users = await sql<Row>`select name, email, "emailVerified" as verified from "user" where id = ${context.userId} limit 1`;
    const user = users[0];
    if (!user || !s(user, "email")) throw new Error("Sign in again.");
    const email = s(user, "email").toLowerCase();
    const name = s(user, "name") || email;
    const existing = await sql<Row>`select id, organization_id from shop_customers where email = ${email}`;
    let organizationId = existing[0] ? nid(existing[0], "organization_id") : null;
    const company = data.business || name;
    if (!organizationId) {
      const org = await sql<Row>`
        insert into organizations (name, phone, address, portal_access, ordering_enabled, notes)
        values (${company}, ${data.phone}, ${data.address}, true, false, 'Registered as a customer.')
        returning id
      `;
      organizationId = n(org[0], "id");
    } else if (data.business) {
      await sql`update organizations set name = ${data.business}, phone = ${data.phone}, address = ${data.address} where id = ${organizationId}`;
    }
    if (!existing[0]) {
      await sql`
        insert into shop_customers (
          email, name, password_hash, phone, address, city, organization_id, business_name, interests,
          role_id, email_verified, grant_shop, grant_services, grant_invoice, pay_later
        ) values (
          ${email}, ${name}, ${await hashShopPassword(crypto.randomUUID())}, ${data.phone}, ${data.address}, ${data.city},
          ${organizationId}, ${data.business}, ${data.interests.join(", ")}, 'regular', ${b(user, "verified")},
          false, false, false, false
        )
      `;
    } else {
      await sql`
        update shop_customers set
          phone = ${data.phone},
          address = ${data.address},
          city = ${data.city},
          business_name = ${data.business},
          interests = ${data.interests.join(", ")},
          organization_id = ${organizationId}
        where email = ${email}
      `;
    }
    return { ok: true };
  });

export const requestPortalService = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = obj(input);
    const token = str(raw.token, 80);
    const serviceId = intish(raw.serviceId);
    const details = str(raw.details, 2000);
    const severity = str(raw.severity, 20) || "normal";
    if (!token || !serviceId) throw new Error("Choose a service.");
    if (!details) throw new Error("Tell us what you need.");
    return { token, serviceId, details, severity };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    const { row, access } = await requirePortalModule(sql, data.token, "services");
    const items = await sql<Row>`select * from service_catalog where id = ${data.serviceId} and active = true`;
    const item = items[0];
    if (!item) throw new Error("That service is not in the catalog.");
    const kind = s(item, "kind");
    if (kind === "phone") {
      if (!access.canOrderPhone) throw new Error("Phone and internet ordering is not approved for this account.");
    } else if (!access.canOrderIt) {
      throw new Error("IT service ordering is not approved for this account.");
    }
    const inserted = await sql<Row>`
      insert into service_requests (shop_customer_id, organization_id, category, service_name, details, severity, status)
      values (${n(row, "id")}, ${nid(row, "organization_id")}, ${s(item, "category")}, ${s(item, "name")}, ${data.details}, ${data.severity}, 'requested')
      returning id
    `;
    await filePortalTicket(sql, {
      name: s(row, "name"),
      email: s(row, "email"),
      organizationId: nid(row, "organization_id"),
      subject: `Service request: ${s(item, "name")}`,
      category: s(item, "category"),
      body: `${s(row, "name")} asked for ${s(item, "name")} (${s(item, "category")}).\nSeverity: ${data.severity}\n${data.details}`,
    }).catch(() => undefined);
    await notifyCustomer(sql, n(row, "id"), "Service request sent", s(item, "name"), "/portal/quotes").catch(() => undefined);
    return { id: n(inserted[0], "id"), status: "requested" };
  });

const ORDER_OFFERINGS = {
  network: { name: "Connect an office to the network", category: "Network" },
  "voip-line": { name: "VoIP phone line", category: "Phone" },
  "voip-ext": { name: "VoIP extension", category: "Phone" },
  "fax-physical": { name: "Physical fax", category: "Fax" },
  "fax-efax": { name: "eFax", category: "Fax" },
  "internet-spectrum": { name: "Spectrum cable", category: "Internet" },
  "internet-att": { name: "AT&T Fiber", category: "Internet" },
  "internet-frontier": { name: "Frontier Fiber", category: "Internet" },
  "internet-fixed": { name: "Fixed wireless", category: "Internet" },
  wiring: { name: "Wiring drop", category: "Wiring" },
} as const;

export const orderCatalogService = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = obj(input);
    const token = str(raw.token, 80);
    const name = str(raw.name, 180);
    const site = str(raw.site, 200);
    const notes = str(raw.notes, 1000);
    if (!token) throw new Error("Sign in again.");
    if (!name) throw new Error("Choose a service.");
    return { token, name, site, notes };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    const { row } = await requirePortalModule(sql, data.token, "order");
    const organizationId = nid(row, "organization_id") ?? (await ensureDeskOrganization(sql));
    const body = [data.name, data.site, data.notes].filter(Boolean).join("\n");
    const ticket = await filePortalTicket(sql, {
      name: s(row, "name"),
      email: s(row, "email"),
      organizationId,
      subject: data.name,
      category: "Service",
      body,
    });
    return { id: ticket.ticketId };
  });

export const orderPortalOffering = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = obj(input);
    const token = str(raw.token, 80);
    const offering = str(raw.offering, 40);
    const site = str(raw.site, 200);
    const notes = str(raw.notes, 1000);
    const recipientEmail = str(raw.recipientEmail, 160).toLowerCase();
    const drops = intish(raw.drops) ?? 1;
    const shipPhone = Boolean(raw.shipPhone);
    const confirmMonthly = Boolean(raw.confirmMonthly);
    if (!token) throw new Error("Sign in again.");
    if (!(offering in ORDER_OFFERINGS)) throw new Error("Choose a service.");
    return {
      token,
      offering: offering as keyof typeof ORDER_OFFERINGS,
      site,
      notes,
      recipientEmail,
      drops: Math.min(50, Math.max(1, drops)),
      shipPhone,
      confirmMonthly,
    };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    const { row } = await requirePortalModule(sql, data.token, "order");
    const item = ORDER_OFFERINGS[data.offering];
    if (data.offering === "voip-ext" && !data.confirmMonthly) {
      throw new Error("Confirm the $18 monthly extension before this can be sent to Telxent.");
    }
    if (data.offering === "fax-efax" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.recipientEmail)) {
      throw new Error("Enter the email address that should receive incoming faxes.");
    }
    if ((data.offering === "network" || data.offering.startsWith("internet")) && !data.site) {
      throw new Error("Enter the office address.");
    }
    const monthly = data.offering === "voip-ext" ? 18 : 0;
    const wiringCents = data.offering === "wiring" ? data.drops * 17500 : 0;
    const lines = [
      `Service: ${item.name}`,
      data.site ? `Site: ${data.site}` : "",
      data.offering === "fax-efax" ? `Incoming fax email: ${data.recipientEmail}` : "",
      data.offering === "voip-ext" ? "Customer confirmed $18 per month added to the Telxent VoIP bill." : "",
      data.offering === "voip-ext" ? "Telxent confirmation is still required before the extension is billed." : "",
      data.shipPhone ? "Ship a desk phone with this extension." : "",
      data.offering === "wiring" ? `Drops: ${data.drops}. Wiring is $175 per drop ($${(wiringCents / 100).toFixed(2)}).` : "",
      monthly ? `Monthly add-on: $${monthly}.` : "",
      data.notes,
    ].filter(Boolean);
    const details = lines.join("\n");
    const inserted = await sql<Row>`
      insert into service_requests (shop_customer_id, organization_id, category, service_name, details, severity, status)
      values (${n(row, "id")}, ${nid(row, "organization_id")}, ${item.category}, ${item.name}, ${details}, 'normal', 'requested')
      returning id
    `;
    const ticket = await filePortalTicket(sql, {
      name: s(row, "name"),
      email: s(row, "email"),
      organizationId: nid(row, "organization_id"),
      subject: `Order: ${item.name}`,
      category: item.category,
      body: details,
    });
    await notifyCustomer(sql, n(row, "id"), "Order sent", item.name, "/portal/orders").catch(() => undefined);
    return { id: n(inserted[0], "id"), ticketId: ticket.ticketId };
  });

export const listPortalServices = createServerFn({ method: "GET" })
  .validator((token: string) => str(token, 80))
  .handler(async ({ data }): Promise<ServiceRequest[]> => {
    const sql = await getSql();
    const { row } = await requirePortalModule(sql, data, "services");
    const rows = await sql<Row>`
      select * from service_requests
      where shop_customer_id = ${n(row, "id")}
        and exists (
          select 1 from tickets t
          where lower(t.requester_email) = lower(${s(row, "email")})
            and coalesce(t.zendesk_id, '') <> ''
            and t.subject = service_requests.service_name
        )
      order by created_at desc
    `;
    return rows.map((item) => ({
      id: n(item, "id"),
      category: s(item, "category"),
      serviceName: s(item, "service_name"),
      details: s(item, "details"),
      severity: s(item, "severity"),
      status: s(item, "status"),
      quoteNote: s(item, "quote_note"),
      customer: s(row, "name"),
      email: s(row, "email"),
      organization: "",
      createdAt: s(item, "created_at"),
    }));
  });

export const listServiceDesk = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<ServiceRequest[]> => {
    const sql = await getSql();
    await loadActor(sql, context.userId);
    const rows = await sql<Row>`
      select r.*, c.name as customer_name, c.email as customer_email, o.name as organization_name
      from service_requests r
      left join shop_customers c on c.id = r.shop_customer_id
      left join organizations o on o.id = r.organization_id
      where exists (
        select 1 from tickets t
        where lower(t.requester_email) = lower(c.email)
          and coalesce(t.zendesk_id, '') <> ''
          and t.subject = r.service_name
      )
      order by r.created_at desc
      limit 100
    `;
    return rows.map((item) => ({
      id: n(item, "id"),
      category: s(item, "category"),
      serviceName: s(item, "service_name"),
      details: s(item, "details"),
      severity: s(item, "severity"),
      status: s(item, "status"),
      quoteNote: s(item, "quote_note"),
      customer: s(item, "customer_name"),
      email: s(item, "customer_email"),
      organization: s(item, "organization_name"),
      createdAt: s(item, "created_at"),
    }));
  });

export const setServiceStatus = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const id = intish(raw.id);
    const status = str(raw.status, 20);
    const quoteNote = str(raw.quoteNote, 500);
    if (!id) throw new Error("Choose a request.");
    if (!["requested", "quoted", "approved", "provisioning", "active", "declined"].includes(status)) throw new Error("Unknown status.");
    return { id, status, quoteNote };
  })
  .handler(async ({ data, context }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertWrite(actor);
    await sql`update service_requests set status = ${data.status}, quote_note = ${data.quoteNote}, updated_at = now() where id = ${data.id}`;
    await audit(sql, actor, "Updated service request", String(data.id), data.status);
    return { ok: true };
  });

export const listPortalCustomers = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    await loadActor(sql, context.userId);
    const rows = await sql<Row>`
      select c.id, c.name, c.email, c.business_name, c.phone, c.interests, c.email_verified,
        c.grant_shop, c.grant_services, c.grant_invoice, c.role_id, o.name as organization_name
      from shop_customers c
      left join organizations o on o.id = c.organization_id
      order by c.created_at desc
    `;
    return rows.map((row) => ({
      id: n(row, "id"),
      name: s(row, "name"),
      email: s(row, "email"),
      business: s(row, "business_name"),
      phone: s(row, "phone"),
      interests: s(row, "interests"),
      verified: b(row, "email_verified"),
      shop: b(row, "grant_shop"),
      services: b(row, "grant_services"),
      invoice: b(row, "grant_invoice"),
      roleId: s(row, "role_id") || "regular",
      organization: s(row, "organization_name"),
    }));
  });

export const setPortalGrants = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const id = intish(raw.id);
    if (!id) throw new Error("Choose a customer.");
    return {
      id,
      shop: flag(raw.shop),
      services: flag(raw.services),
      invoice: flag(raw.invoice),
    };
  })
  .handler(async ({ data, context }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertAdmin(actor);
    const roleId = data.services || data.invoice ? "authorized" : data.shop ? "buyer" : "regular";
    await sql`
      update shop_customers set
        grant_shop = ${data.shop || data.services},
        grant_services = ${data.services},
        grant_invoice = ${data.invoice},
        pay_later = ${data.invoice},
        role_id = ${roleId}
      where id = ${data.id}
    `;
    await audit(sql, actor, "Updated customer access", String(data.id), `${roleId} shop:${data.shop} services:${data.services} invoice:${data.invoice}`);
    return { ok: true };
  });

export const listDeskAccounts = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    await loadActor(sql, context.userId);
    const rows = await sql<Row>`
      select u.id, u.name, u.email, s.role as staff_role, s.active as staff_active
      from "user" u
      left join portal_staff s on s.user_id = u.id
      order by u.email
    `;
    return rows.map((row) => ({
      id: s(row, "id"),
      name: s(row, "name"),
      email: s(row, "email"),
      role: row.staff_active === false || !s(row, "staff_role") ? "customer" : s(row, "staff_role"),
    }));
  });

export const setDeskRole = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const raw = obj(input);
    const userId = str(raw.userId, 80);
    const role = str(raw.role, 32);
    if (!userId) throw new Error("Choose an account.");
    if (!["customer", "viewer", "agent", "admin", "owner"].includes(role)) throw new Error("Unknown role.");
    return { userId, role };
  })
  .handler(async ({ data, context }) => {
    const sql = await getSql();
    const actor = await loadActor(sql, context.userId);
    assertAdmin(actor);
    const users = await sql<Row>`select id, name, email from "user" where id = ${data.userId}`;
    const user = users[0];
    if (!user) throw new Error("That person has not registered yet.");
    const current = await sql<Row>`select role, active from portal_staff where user_id = ${data.userId}`;
    const wasOwner = Boolean(current[0] && s(current[0], "role") === "owner" && b(current[0], "active"));
    if ((wasOwner || data.role === "owner") && actor.role !== "owner") throw new Error("Only an owner can grant or change the owner role.");
    if (wasOwner && data.role !== "owner") {
      const owners = await sql<Row>`select count(*)::int as n from portal_staff where role = 'owner' and active = true`;
      if ((owners[0] ? n(owners[0], "n") : 0) <= 1) throw new Error("The last owner has to stay on the desk.");
    }
    if (data.role === "customer") {
      // Keep the row, inactive: deleting it would let Zendesk auto-provisioning restore desk access on next sign-in.
      await sql`update portal_staff set active = false where user_id = ${data.userId}`;
      await audit(sql, actor, "Made customer", s(user, "email"), "Desk access removed.");
      return { ok: true };
    }
    await sql`
      insert into portal_staff (user_id, name, email, role, active)
      values (${data.userId}, ${s(user, "name")}, ${s(user, "email")}, ${data.role}, true)
      on conflict (user_id) do update set
        role = ${data.role},
        active = true,
        name = ${s(user, "name")},
        email = ${s(user, "email")}
    `;
    await audit(sql, actor, "Set desk role", s(user, "email"), data.role);
    return { ok: true };
  });

export const saveShopProfile = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = obj(input);
    const token = str(raw.token, 80);
    if (!token) throw new Error("Sign in again.");
    return {
      token,
      name: str(raw.name, 120),
      phone: str(raw.phone, 40),
      address: str(raw.address, 160),
      city: str(raw.city, 80),
      region: str(raw.region, 80),
      postal: str(raw.postal, 20),
      country: str(raw.country, 80) || "United States",
    };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    const row = await shopByToken(sql, data.token);
    if (!row) throw new Error("Sign in again.");
    if (!data.name) throw new Error("Enter your name.");
    await sql`
      update shop_customers set
        name = ${data.name},
        phone = ${data.phone},
        address = ${data.address},
        city = ${data.city},
        region = ${data.region},
        postal = ${data.postal},
        country = ${data.country}
      where id = ${n(row, "id")}
    `;
    const settings = await readZendesk(sql);
    if (supportConnected(settings)) {
      const call = (path: string, init?: RequestInit) => zendesk(settings, path, init);
      await pushBillingAddress(sql, n(row, "id"), call).catch(() => undefined);
      await zendesk(settings, "/users/create_or_update.json", {
        method: "POST",
        body: JSON.stringify({
          user: {
            email: s(row, "email"),
            name: data.name,
            phone: data.phone,
            skip_verify_email: true,
          },
        }),
      }).catch(() => undefined);
    }
    return { ok: true };
  });

function shopCredentials(input: unknown, named: boolean) {
  const raw = obj(input);
  const email = str(raw.email, 160).toLowerCase();
  const password = str(raw.password, 80);
  const name = str(raw.name, 120);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Enter a valid email.");
  if (password.length < 8) throw new Error("Use at least 8 characters.");
  if (named && !name) throw new Error("Enter your name.");
  return { email, password, name };
}

export const placeStorefrontOrder = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const raw = obj(input);
    const name = str(raw.name, 120);
    const email = str(raw.email, 160).toLowerCase();
    const address = str(raw.address, 160);
    const city = str(raw.city, 80);
    const region = str(raw.region, 80);
    const postal = str(raw.postal, 20);
    if (!name) throw new Error("Enter your name.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Enter a valid email.");
    if (!address || !city || !postal) throw new Error("Enter a shipping address.");
    const itemsRaw = Array.isArray(raw.items) ? raw.items : [];
    const items = itemsRaw
      .map((item) => {
        const row = obj(item);
        return { sku: str(row.sku, 160), productId: intish(row.productId) ?? 0, quantity: intish(row.quantity) ?? 0 };
      })
      .filter((item) => item.sku && item.quantity > 0 && item.quantity <= 99);
    if (!items.length) throw new Error("Your cart is empty.");
    const shippingMethod = str(raw.shippingMethod, 20) === "express" ? "express" : "standard";
    return {
      name,
      email,
      phone: str(raw.phone, 40),
      company: str(raw.company, 120),
      address,
      city,
      region,
      postal,
      country: str(raw.country, 80) || "United States",
      shippingMethod,
      paymentMethod: str(raw.paymentMethod, 32),
      notes: str(raw.notes, 1000),
      password: str(raw.password, 80),
      token: str(raw.token, 80),
      mockCard: raw.mockCard === true,
      cardBrand: str(raw.cardBrand, 16) === "debit" ? "debit" : "credit",
      cardLast4: str(raw.cardLast4, 4).replace(/\D/g, "").slice(-4),
      cardExp: str(raw.cardExp, 5),
      items,
    };
  })
  .handler(async ({ data }) => {
    const sql = await getSql();
    const signedIn = await shopByToken(sql, data.token);
    if (!signedIn || s(signedIn, "email") !== data.email) {
      throw new Error("Sign in to the customer portal with the same email before placing an order.");
    }
    const access = await accessFor(sql, signedIn);
    if (!access.canPurchase) throw new Error("This account cannot purchase products.");
    const payLater = data.paymentMethod === "pay_later";
    const mockCard = !payLater && data.mockCard;
    if (payLater && !(access.canDefer || b(signedIn, "pay_later"))) {
      throw new Error("This account has to pay before the order is placed.");
    }
    if (!payLater && !mockCard && !access.canPayNow) throw new Error("This account cannot pay immediately.");
    if (mockCard && !/^\d{4}$/.test(data.cardLast4)) throw new Error("Enter the card number.");
    const method = payLater ? "pay_later" : "card";
    await ensureSellableStock(sql);
    const resolved: Row[] = [];
    for (const item of data.items) {
      const byId = item.productId
        ? await sql<Row>`select * from products where id = ${item.productId} limit 1`
        : [];
      const byText = byId[0]
        ? []
        : await sql<Row>`
            select * from products
            where lower(sku) = lower(${item.sku}) or lower(name) = lower(${item.sku})
            order by available desc, id
            limit 1
          `;
      const product = byId[0] || byText[0];
      if (!product) throw new Error("A product in your cart is no longer available.");
      resolved.push(product);
    }
    const bySku = new Map(data.items.map((item, index) => [item.sku.toLowerCase(), resolved[index]!]));
    const subtotal = data.items.reduce((sum, _item, index) => sum + n(resolved[index], "price_cents") * data.items[index]!.quantity, 0);
    const shipping = shippingChoice(data.shippingMethod, subtotal);
    let customerId: number | null = signedIn && s(signedIn, "email") === data.email ? n(signedIn, "id") : null;
    let token = "";
    if (!customerId && data.password.length >= 8) {
      const existing = await sql<Row>`select id from shop_customers where email = ${data.email}`;
      if (!existing[0]) {
        token = await newShopToken();
        const insertedCustomer = await sql<Row>`
          insert into shop_customers (email, name, password_hash, phone, address, city, region, postal, country, session_token)
          values (
            ${data.email}, ${data.name}, ${await hashShopPassword(data.password)}, ${data.phone},
            ${data.address}, ${data.city}, ${data.region}, ${data.postal}, ${data.country}, ${token}
          )
          returning id
        `;
        customerId = n(insertedCustomer[0], "id");
        if (customerId) await openCustomerSession(sql, customerId, token);
        const shopOrgId = nid(signedIn, "organization_id") ?? (await ensureDeskOrganization(sql));
        await openWelcomeTicket(sql, {
          name: data.name,
          email: data.email,
          organizationId: shopOrgId,
          source: "Checkout account",
          detail: "Customer created an account while placing an order.",
          actorName: "Online shop",
        }).catch(() => undefined);
        await upsertZendeskUser(sql, { name: data.name, email: data.email, kind: "shop" })
          .then(async (zendeskUserId) => {
            if (zendeskUserId) await sql`update shop_customers set zendesk_user_id = ${zendeskUserId} where id = ${customerId}`;
          })
          .catch(() => undefined);
      }
    }
    if (!customerId) {
      const byEmail = await sql<Row>`select id from shop_customers where email = ${data.email}`;
      if (byEmail[0]) customerId = n(byEmail[0], "id");
    }
    const note = [data.company, data.notes].filter(Boolean).join(" · ");
    const organizationId = nid(signedIn, "organization_id") ?? (await ensureDeskOrganization(sql));
    const inserted = await sql<Row>`
      insert into orders (
        organization_id, customer_user_id, shop_customer_id, status, notes, approval_note, payment_method,
        ship_name, ship_email, ship_phone, ship_address, ship_city, ship_region, ship_postal, ship_country,
        shipping_method, shipping_cents, shipment_status
      ) values (
        ${organizationId}, null, ${customerId}, 'pending', ${note}, 'Placed from the online shop.', ${method},
        ${data.name}, ${data.email}, ${data.phone}, ${data.address}, ${data.city}, ${data.region}, ${data.postal}, ${data.country},
        ${shipping.method}, ${shipping.cents}, 'unfulfilled'
      )
      returning id
    `;
    const id = n(inserted[0], "id");
    const lines = data.items.map((item) => {
      const product = bySku.get(item.sku.toLowerCase());
      return {
        description: product ? s(product, "name") : item.sku,
        amount: product ? n(product, "price_cents") / 100 : 0,
        quantity: item.quantity,
        product,
      };
    });
    for (const line of lines) {
      if (!line.product) continue;
      await sql`
        insert into order_items (order_id, product_id, product_name, sku, quantity, unit_price_cents)
        values (${id}, ${n(line.product, "id")}, ${s(line.product, "name")}, ${s(line.product, "sku")}, ${line.quantity}, ${n(line.product, "price_cents")})
      `;
    }
    await filePortalTicket(sql, {
      name: data.name,
      email: data.email,
      organizationId,
      subject: `Shop order MT-${1000 + id}`,
      category: "Hardware & Software",
      body: `${data.name} placed ${data.items.map((item) => `${item.quantity} × ${item.sku}`).join(", ")} from the online shop.`,
    }).catch(() => undefined);
    let paymentUrl = "";
    await sql`
      update orders set
        card_brand = ${mockCard ? "visa" : ""},
        card_last4 = ${mockCard ? data.cardLast4 : ""},
        card_exp = ${mockCard ? data.cardExp : ""},
        payment_status = ${payLater ? "pay_later" : mockCard ? "paid" : unpaidCardStatus()}
      where id = ${id}
    `;
    if (method === "card" && !mockCard) {
      const creds = await loadAlternativeCreds(sql);
      if (creds) {
        try {
          const due = new Date();
          due.setDate(due.getDate() + 30);
          const checkout = await createAlternativeCheckout(creds, {
            reference: `MT-${1000 + id}`,
            returnUrl: ALTERNATIVE_PORTAL,
            externalId: `mts-shop-${data.email}`,
            name: data.name,
            email: data.email,
            existingCustomerId: "",
            dueDate: due.toISOString().slice(0, 10),
            lines: lines.map((line) => ({ description: line.description, amount: line.amount, quantity: line.quantity })),
          });
          paymentUrl = checkout.url;
          await sql`
            update orders set payment_url = ${paymentUrl}, alternative_invoice_id = ${checkout.invoiceId},
              alternative_request_id = ${checkout.requestId}, payment_status = ${checkout.paymentStatus}
            where id = ${id}
          `;
        } catch {
          paymentUrl = ALTERNATIVE_PORTAL;
          await sql`update orders set payment_url = ${paymentUrl} where id = ${id}`;
        }
      }
    }
    await sql`
      insert into audit_logs (actor_user_id, actor_name, action, target, detail)
      values ('', 'Online shop', 'Created order', ${`MT-${1000 + id}`}, ${data.email})
    `;
    await settleNewOrder(sql, id, "Online shop");
    await notifyCustomer(sql, customerId, payLater ? "Order invoiced" : mockCard ? "Payment approved" : "Order received", `MT-${1000 + id} is ${payLater ? "on invoice" : mockCard ? "paid with the test card" : "waiting for payment"}.`, `/portal/orders/${id}`).catch(() => undefined);
    return { id, number: `MT-${1000 + id}`, paymentUrl, token, totalCents: subtotal + shipping.cents, mockPaid: mockCard };
  });


