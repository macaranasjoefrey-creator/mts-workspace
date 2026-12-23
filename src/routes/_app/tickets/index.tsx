import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useState } from "react";
import { listTickets } from "@/lib/portal/api";
import { ago, day } from "@/lib/portal/format";
import { listTicketScheduleSummary } from "@/lib/portal/schedule";
import { newDraft, type ScheduleDraft } from "@/lib/portal/schedule-drafts";
import { laDate } from "@/lib/portal/schedule-rules";
import { ticketSearch } from "@/lib/portal/ticket-search";
import { ALL_STATUS_VIEWS, TICKET_VIEWS } from "@/lib/portal/ticket-views";
import type { Ticket } from "@/lib/portal/types";
import { ScheduleEventDialog } from "@/components/schedule-event-dialog";
import { TicketScheduleStatus } from "@/components/ticket-schedule-status";
import { ErrorNote, Loading, PageHeader, Select, StatusBadge, ViewSwitch, useViewMode } from "@/components/ui";

const VIEWS = TICKET_VIEWS;

export const Route = createFileRoute("/_app/tickets/")({
  validateSearch: (search: Record<string, unknown>) => ticketSearch({
    q: typeof search.q === "string" ? search.q : "",
    status: typeof search.status === "string" ? search.status : "unresolved",
    org: typeof search.org === "string" ? search.org : "",
    category: typeof search.category === "string" ? search.category : "",
    assignee: typeof search.assignee === "string" ? search.assignee : "",
    view: typeof search.view === "string" ? search.view : "",
  }),
  component: TicketsPage,
});

export function TicketsPage() {
  const raw = useSearch({ strict: false }) as Partial<Record<"q" | "status" | "org" | "category" | "assignee" | "view", string>>;
  const search = ticketSearch({
    q: raw.q ?? "",
    status: raw.status ?? "unresolved",
    org: raw.org ?? "",
    category: raw.category ?? "",
    assignee: raw.assignee ?? "",
    view: raw.view ?? "",
  });
  const navigate = useNavigate();
  const query = useQuery({
    queryKey: ["tickets", search],
    queryFn: () =>
      listTickets({
        data: {
          q: search.q,
          status: search.status,
          orgId: search.org ? Number(search.org) : null,
          category: search.category,
          assignee: search.assignee,
          view: search.view,
        },
      }),
  });

  const [layout, setLayout] = useViewMode("mts-tickets-view");
  // Schedule state per ticket; hidden entirely for roles without operations access.
  const schedules = useQuery({ queryKey: ["ticket-schedule", "summary"], queryFn: () => listTicketScheduleSummary(), retry: false });
  const [scheduleFilter, setScheduleFilter] = useState<"" | "scheduled" | "unscheduled">("");
  const [draft, setDraft] = useState<ScheduleDraft | null>(null);
  const showSchedule = Boolean(schedules.data);
  const canSchedule = Boolean(schedules.data?.canWrite);
  const summaryOf = (ticket: Ticket) => schedules.data?.byTicket[ticket.id];
  const scheduleTicket = (ticket: Ticket) =>
    setDraft(newDraft(schedules.data?.today ?? laDate(new Date().toISOString()), { id: ticket.id, zendeskId: ticket.zendeskId, subject: ticket.subject }));
  const tickets = (query.data?.tickets ?? []).filter((ticket) => {
    if (!showSchedule || !scheduleFilter) return true;
    const scheduled = Boolean(summaryOf(ticket)?.next);
    return scheduleFilter === "scheduled" ? scheduled : !scheduled;
  });

  function setSearch(partial: Partial<typeof search>) {
    void navigate({ to: ".", search: { ...search, ...partial } } as never);
  }

  return (
    <div className="grid gap-4">
      <PageHeader
        eyebrow="Zendesk"
        title="Tickets"
        description="Unresolved work, saved views, and the conversation stay tied to Zendesk when the account is connected."
      />
      <div className="flex flex-wrap items-center justify-center gap-2 md:justify-between">
      <div className="flex flex-wrap justify-center gap-2 md:justify-start">
        {VIEWS.map((view) => (
          <button
            key={view || "all-views"}
            type="button"
            onClick={() => setSearch(ALL_STATUS_VIEWS.includes(view) ? { view, status: "all" } : { view })}
            className={
              search.view === view || (view === "Orders" && search.view === "Pending Orders")
                ? "h-9 rounded-md bg-accent px-3 text-sm text-accent-fg"
                : "h-9 rounded-md border border-line bg-surface px-3 text-sm"
            }
          >
            {view || "All views"}
          </button>
        ))}
      </div>
      <ViewSwitch mode={layout} onChange={setLayout} />
      </div>
      <div className={showSchedule ? "grid gap-2 sm:grid-cols-2 lg:grid-cols-5" : "grid gap-2 sm:grid-cols-2 lg:grid-cols-4"}>
        <Select value={search.status} onChange={(event) => setSearch({ status: event.target.value })} aria-label="Status">
          <option value="unresolved">Unresolved</option>
          <option value="new">New</option>
          <option value="open">Open</option>
          <option value="pending">Pending</option>
          <option value="solved">Solved and closed</option>
          <option value="all">Every status</option>
        </Select>
        <Select value={search.org} onChange={(event) => setSearch({ org: event.target.value })} aria-label="Company">
          <option value="">All companies</option>
          {query.data?.orgs.map((org) => (
            <option key={org.id} value={org.id}>
              {org.name}
            </option>
          ))}
        </Select>
        <Select value={search.category} onChange={(event) => setSearch({ category: event.target.value })} aria-label="Category">
          <option value="">All categories</option>
          {query.data?.categories.map((category) => (
            <option key={category}>{category}</option>
          ))}
        </Select>
        <Select value={search.assignee} onChange={(event) => setSearch({ assignee: event.target.value })} aria-label="Assignee">
          <option value="">Anyone</option>
          {query.data?.assignees.map((assignee) => (
            <option key={assignee}>{assignee}</option>
          ))}
        </Select>
        {showSchedule ? (
          <Select value={scheduleFilter} onChange={(event) => setScheduleFilter(event.target.value as typeof scheduleFilter)} aria-label="Schedule">
            <option value="">Any schedule</option>
            <option value="scheduled">Scheduled</option>
            <option value="unscheduled">Not scheduled</option>
          </Select>
        ) : null}
      </div>
      {query.isPending ? <Loading /> : null}
      {query.isError ? <ErrorNote message={query.error.message} /> : null}
      {query.data ? (
        layout === "grid" ? (
          <div className="grid justify-items-center gap-3 sm:grid-cols-2 sm:justify-items-stretch xl:grid-cols-3">
            {tickets.length === 0 ? <p className="text-sm text-muted sm:col-span-2 xl:col-span-3">No tickets match this view.</p> : null}
            {tickets.map((ticket) => (
              <div key={ticket.id} className="grid w-full max-w-md content-start gap-3 rounded-2xl border border-line bg-surface p-4 sm:max-w-none">
                <Link to="/tickets/$ticketId" params={{ ticketId: String(ticket.id) }} className="grid justify-items-center gap-2 text-center sm:justify-items-start sm:text-left">
                  <StatusBadge value={ticket.status} />
                  <p className="font-semibold">{ticket.subject}</p>
                  <p className="text-xs text-muted">{ticket.organizationName || "No company"} · {ticket.assignee || "Unassigned"}</p>
                  <p className="text-xs text-muted">{ticket.zendeskId ? `#${ticket.zendeskId}` : `P-${ticket.id}`} · {ago(ticket.updatedAt)}</p>
                </Link>
                {showSchedule ? <TicketScheduleStatus summary={summaryOf(ticket)} canWrite={canSchedule} onSchedule={() => scheduleTicket(ticket)} align="center" /> : null}
              </div>
            ))}
          </div>
        ) : (
        <>
        <ul className="grid gap-2 md:hidden">
          {tickets.map((ticket) => (
            <li key={ticket.id} className="grid gap-2 rounded-2xl border border-line bg-surface px-4 py-3">
              <Link to="/tickets/$ticketId" params={{ ticketId: String(ticket.id) }} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
                <span>
                  <span className="block font-semibold">{ticket.subject}</span>
                  <span className="mt-0.5 block text-xs text-muted">{ticket.organizationName || "No company"} · {ago(ticket.updatedAt)}</span>
                </span>
                <StatusBadge value={ticket.status} />
              </Link>
              {showSchedule ? <TicketScheduleStatus summary={summaryOf(ticket)} canWrite={canSchedule} onSchedule={() => scheduleTicket(ticket)} /> : null}
            </li>
          ))}
          {tickets.length === 0 ? <li className="py-6 text-center text-sm text-muted">No tickets match this view.</li> : null}
        </ul>
        <div className="hidden overflow-x-auto rounded-2xl border border-line bg-surface md:block">
          <table className="w-full min-w-[72rem] text-left text-sm">
            <thead className="text-xs text-muted">
              <tr>
                <th className="px-4 py-3 font-medium">ID</th>
                <th className="px-4 py-3 font-medium">Subject</th>
                <th className="px-4 py-3 font-medium">Requester</th>
                <th className="px-4 py-3 font-medium">Requested</th>
                <th className="px-4 py-3 font-medium">Updated</th>
                <th className="px-4 py-3 font-medium">Channel</th>
                <th className="px-4 py-3 font-medium">Group</th>
                <th className="px-4 py-3 font-medium">Assignee</th>
                <th className="px-4 py-3 font-medium">Type</th>
                <th className="px-4 py-3 font-medium">Priority</th>
                <th className="px-4 py-3 font-medium">Status</th>
                {showSchedule ? <th className="px-4 py-3 font-medium">Schedule</th> : null}
              </tr>
            </thead>
            <tbody>
              {tickets.length === 0 ? (
                <tr>
                  <td className="stack-empty px-4 py-8 text-muted" colSpan={showSchedule ? 12 : 11}>
                    No tickets match this view.
                  </td>
                </tr>
              ) : null}
              {tickets.map((ticket) => (
                <tr key={ticket.id} className="border-t border-line">
                  <td className="px-4 py-3 font-mono text-xs" data-label="ID">{ticket.zendeskId ? `#${ticket.zendeskId}` : `P-${ticket.id}`}</td>
                  <td className="px-4 py-3" data-label="Subject">
                    <Link to="/tickets/$ticketId" params={{ ticketId: String(ticket.id) }} className="font-medium hover:underline">
                      {ticket.subject}
                    </Link>
                    {ticket.category ? <p className="mt-1 text-xs text-muted">{ticket.category}</p> : null}
                  </td>
                  <td className="px-4 py-3" data-label="Requester">
                    <p>{ticket.requesterName || "—"}</p>
                    <p className="text-xs text-muted">{ticket.requesterEmail}</p>
                  </td>
                  <td className="px-4 py-3 text-muted" data-label="Requested">{day(ticket.createdAt)}</td>
                  <td className="px-4 py-3 text-muted" data-label="Updated">{ago(ticket.updatedAt)}</td>
                  <td className="px-4 py-3 capitalize" data-label="Channel">{ticket.channel || "—"}</td>
                  <td className="px-4 py-3" data-label="Group">{ticket.groupName || ticket.viewLabel || "—"}</td>
                  <td className="px-4 py-3" data-label="Assignee">{ticket.assignee || "Unassigned"}</td>
                  <td className="px-4 py-3 capitalize" data-label="Type">{ticket.ticketType || "—"}</td>
                  <td className="px-4 py-3 capitalize" data-label="Priority">{ticket.priority || "—"}</td>
                  <td className="px-4 py-3" data-label="Status">
                    <StatusBadge value={ticket.status} />
                  </td>
                  {showSchedule ? (
                    <td className="px-4 py-3" data-label="Schedule">
                      <TicketScheduleStatus summary={summaryOf(ticket)} canWrite={canSchedule} onSchedule={() => scheduleTicket(ticket)} />
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        </>
        )
      ) : null}
      <ScheduleEventDialog draft={draft} onClose={() => setDraft(null)} lockTicket />
    </div>
  );
}
