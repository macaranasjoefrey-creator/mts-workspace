import { useQuery } from "@tanstack/react-query";
import { CalendarPlus, Clock, Users } from "lucide-react";
import { useState } from "react";
import { ScheduleEventDialog } from "@/components/schedule-event-dialog";
import { draftFromVisit, newDraft, type ScheduleDraft } from "@/lib/portal/schedule-drafts";
import { getTicketSchedule } from "@/lib/portal/schedule";
import { laDate } from "@/lib/portal/schedule-rules";
import type { Ticket } from "@/lib/portal/types";
import { Badge, Button, Panel } from "@/components/ui";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function dayLabel(day: string) {
  const [y, m, d] = day.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${WEEKDAYS[dow] ?? ""} ${day}`;
}

/** "Schedule" box on the admin ticket page: this ticket's time slots + Schedule time. */
export function TicketSchedulePanel({ ticket }: { ticket: Pick<Ticket, "id" | "zendeskId" | "subject"> }) {
  const [draft, setDraft] = useState<ScheduleDraft | null>(null);
  const query = useQuery({ queryKey: ["ticket-schedule", ticket.id], queryFn: () => getTicketSchedule({ data: ticket.id }), retry: false });
  const today = laDate(new Date().toISOString());
  const visits = (query.data?.visits ?? []).slice().sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  const upcoming = visits.filter((visit) => visit.laDay >= today);
  const past = visits.filter((visit) => visit.laDay < today);
  const linked = { id: ticket.id, zendeskId: ticket.zendeskId, subject: ticket.subject };

  if (query.isError) return null; // no operations access for this role: hide the box
  return (
    <Panel>
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Schedule</h2>
        {query.data?.canWrite ? (
          <Button type="button" size="sm" onClick={() => setDraft(newDraft(today, linked))}>
            <CalendarPlus className="mr-1 size-4" aria-hidden="true" /> Schedule time
          </Button>
        ) : null}
      </div>
      {query.isPending ? <p className="mt-3 text-sm text-muted">Loading…</p> : null}
      {query.data && visits.length === 0 ? <p className="mt-3 text-sm text-muted">No time slots for this ticket yet.</p> : null}
      {[{ label: "Upcoming", items: upcoming }, { label: "Past", items: past }].map((group) =>
        group.items.length ? (
          <div key={group.label} className="mt-3">
            <p className="text-xs font-medium uppercase tracking-wide text-muted">{group.label}</p>
            <ul className="mt-2 grid gap-2">
              {group.items.map((visit) => {
                const edit = draftFromVisit(visit);
                return (
                  <li key={visit.id}>
                    <button
                      type="button"
                      disabled={!edit || !query.data?.canWrite}
                      onClick={() => edit && setDraft(edit)}
                      className="block w-full rounded-lg border border-line p-2 text-left text-xs transition enabled:hover:bg-bg disabled:cursor-default"
                    >
                      <span className="flex items-center justify-between gap-2">
                        <span className="font-medium text-ink">{dayLabel(visit.laDay)}</span>
                        <Badge tone={visit.status === "done" ? "good" : visit.status === "blocked" ? "bad" : "neutral"}>{visit.status}</Badge>
                      </span>
                      <span className="mt-1 flex items-center gap-1 text-muted"><Clock className="size-3" aria-hidden="true" /> {visit.laStart}–{visit.laEnd}{visit.title ? ` · ${visit.title}` : ""}</span>
                      {visit.technicians.length ? <span className="mt-0.5 flex items-center gap-1 text-muted"><Users className="size-3" aria-hidden="true" /> {visit.technicians.join(", ")}</span> : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null,
      )}
      <ScheduleEventDialog draft={draft} onClose={() => setDraft(null)} lockTicket />
    </Panel>
  );
}
