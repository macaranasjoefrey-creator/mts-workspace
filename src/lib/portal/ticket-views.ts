// Ticket list views (the tabs on Admin → Tickets) and the SQL each one filters by.
// Pure: shared by the server query, the page and the tests.

export const ORDERS_VIEW = "Orders";
export const INVOICE_SENT_VIEW = "Invoice sent";

/** Tabs in display order ("" = All views). */
export const TICKET_VIEWS = ["", "Pending Projects", ORDERS_VIEW, "Need Invoice", INVOICE_SENT_VIEW] as const;

/** Views that are a history across every status, so their tab opens with "Every status". */
export const ALL_STATUS_VIEWS: readonly string[] = [ORDERS_VIEW, INVOICE_SENT_VIEW];

/** Internal (agent-only) note on the ticket that mentions "invoice sent", any case. */
const INVOICE_SENT_SQL =
  "exists (select 1 from ticket_comments c where c.ticket_id = t.id and c.public_note = false and c.body ilike '%invoice sent%')";

/**
 * WHERE clause for a view, against `tickets t`. `?` is the single parameter
 * placeholder when `param` is set. Orders = has or ever had a bill/order tag
 * (`tickets.ever_order`, kept by migration 0091); the old "Pending Orders" tab
 * name maps to it so saved links keep working.
 */
export function ticketViewClause(view: string): { sql: string; param?: string } | null {
  if (!view) return null;
  if (view === ORDERS_VIEW || view === "Pending Orders") return { sql: "t.ever_order" };
  if (view === INVOICE_SENT_VIEW) return { sql: INVOICE_SENT_SQL };
  return { sql: "t.view_label = ?", param: view };
}
