// Form drafts for the add/edit schedule dialog. No React, so pages and the
// dialog can share them without breaking fast refresh.
import type { ScheduledVisit } from "./schedule";

export type LinkedTicket = { id: number; zendeskId: string; subject: string };

export type ScheduleDraft = {
  id?: number;
  day: string;
  start: string;
  end: string;
  title: string;
  kind: string;
  technicians: string[];
  siteAddress: string;
  status?: string;
  ticket: LinkedTicket | null;
};

export const SCHEDULE_KINDS = [
  { id: "onsite", label: "On-site visit", lane: "help_desk" },
  { id: "remote", label: "Remote session", lane: "help_desk" },
  { id: "delivery", label: "Delivery / install", lane: "order" },
  { id: "project", label: "Project work", lane: "project" },
] as const;

export function plusHour(time: string) {
  const [h, m] = time.split(":").map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return "10:00";
  return `${String(Math.min(23, h + 1)).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function newDraft(day: string, ticket: LinkedTicket | null = null, start = "09:00"): ScheduleDraft {
  return { day, start, end: plusHour(start), title: ticket?.subject ?? "", kind: "onsite", technicians: [], siteAddress: "", ticket };
}

/** Edit draft for a portal visit (numeric id); null for read-only Zendesk entries. */
export function draftFromVisit(visit: ScheduledVisit): ScheduleDraft | null {
  const id = typeof visit.id === "number" ? visit.id : Number(visit.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  return {
    id,
    day: visit.laDay,
    start: visit.laStart || "09:00",
    end: visit.laEnd || plusHour(visit.laStart || "09:00"),
    title: visit.title,
    kind: SCHEDULE_KINDS.some((kind) => kind.id === visit.kind) ? visit.kind : "onsite",
    technicians: visit.technicians,
    siteAddress: visit.siteAddress,
    status: visit.status,
    ticket: visit.ticketId ? { id: visit.ticketId, zendeskId: visit.zendeskId, subject: visit.ticketSubject ?? "" } : null,
  };
}

/**
 * Opening a calendar entry: a portal visit opens for editing; a Zendesk ticket
 * date ("Opened" / "Due") opens a new slot already linked to that ticket.
 */
export function draftForEntry(visit: ScheduledVisit, selectedDay: string): ScheduleDraft {
  const existing = draftFromVisit(visit);
  if (existing) return existing;
  const ticket = visit.ticketId ? { id: visit.ticketId, zendeskId: visit.zendeskId, subject: visit.ticketSubject ?? "" } : null;
  return newDraft(selectedDay, ticket);
}
