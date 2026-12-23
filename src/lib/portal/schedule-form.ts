// Pure helpers for the add/edit schedule form and the Zendesk note it writes.
// No I/O, so they run in the browser, on the server and in node tests.
import { SCHEDULE_TIMEZONE, laOffsetMinutes, laTime, toMs } from "./schedule-rules.ts";

function pad(n: number) {
  return String(n).padStart(2, "0");
}

/**
 * Turns a Los Angeles wall-clock date and time (`YYYY-MM-DD`, `HH:mm`) into an
 * exact ISO instant with the right offset (-08:00 or -07:00), DST-correct.
 * Naive `YYYY-MM-DDTHH:mm` strings are read as UTC by the schedule rules, so the
 * form must send this instead. Returns "" for an invalid date or time.
 */
export function laLocalToIso(day: string, time: string): string {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const t = /^(\d{2}):(\d{2})$/.exec(time);
  if (!d || !t) return "";
  const [year, month, date] = d.slice(1).map(Number);
  const [hour, minute] = t.slice(1).map(Number);
  if (hour > 23 || minute > 59) return "";
  const naive = Date.UTC(year, month - 1, date, hour, minute);
  const check = new Date(naive);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== date) return "";
  let offset = laOffsetMinutes(new Date(naive).toISOString());
  const second = laOffsetMinutes(new Date(naive - offset * 60000).toISOString());
  if (second !== offset) offset = second;
  const abs = Math.abs(offset);
  return `${day}T${time}:00${offset < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** Why a slot can't be saved, or "" when it is fine. */
export function slotProblem(startsAt: string, endsAt: string): string {
  const start = toMs(startsAt);
  const end = toMs(endsAt);
  if (!startsAt || Number.isNaN(start)) return "Choose a start date and time.";
  if (!endsAt || Number.isNaN(end)) return "Choose an end time.";
  if (end <= start) return "The end time has to be after the start time.";
  return "";
}

export type TicketScheduleSummary = {
  /** Earliest slot from today on that isn't done or cancelled. */
  next: { day: string; start: string; end: string; technicians: string[] } | null;
  upcoming: number;
  /** Latest LA day of a past or done slot ("" when none). */
  lastDay: string;
};

type SummaryVisit = { ticketId?: number | null; laDay: string; laStart: string; laEnd: string; startsAt: string; status: string; technicians: string[] };

/** Per-ticket schedule state for the tickets list. Cancelled slots are ignored. */
export function summarizeTicketSchedules(visits: SummaryVisit[], today: string): Record<number, TicketScheduleSummary> {
  const out: Record<number, TicketScheduleSummary> = {};
  const sorted = visits.slice().sort((a, b) => toMs(a.startsAt) - toMs(b.startsAt));
  for (const visit of sorted) {
    if (!visit.ticketId || visit.status === "cancelled") continue;
    const entry = (out[visit.ticketId] ??= { next: null, upcoming: 0, lastDay: "" });
    const upcoming = visit.laDay >= today && visit.status !== "done";
    if (upcoming) {
      entry.upcoming += 1;
      entry.next ??= { day: visit.laDay, start: visit.laStart, end: visit.laEnd, technicians: visit.technicians };
    } else if (visit.laDay > entry.lastDay) {
      entry.lastDay = visit.laDay;
    }
  }
  return out;
}

export type NoteSlot ={ title: string; startsAt: string; endsAt: string; technicians: string[]; siteAddress: string; by: string };

function laDayLabel(iso: string) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: SCHEDULE_TIMEZONE, weekday: "short", month: "short", day: "numeric", year: "numeric" }).formatToParts(new Date(toMs(iso)));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("weekday")} ${get("month")} ${get("day")}, ${get("year")}`;
}

/** Internal-note text for a Zendesk ticket when its visit is booked, moved or cancelled. */
export function scheduleNote(kind: "scheduled" | "rescheduled" | "cancelled", slot: NoteSlot): string {
  const heading = { scheduled: "Scheduled", rescheduled: "Rescheduled", cancelled: "Cancelled" }[kind];
  const lines = [
    `${heading}: ${slot.title.trim() || "visit"}`,
    `${laDayLabel(slot.startsAt)} · ${laTime(slot.startsAt)}–${laTime(slot.endsAt)} (${SCHEDULE_TIMEZONE})`,
  ];
  const technicians = slot.technicians.map((name) => name.trim()).filter(Boolean);
  if (technicians.length) lines.push(`Technicians: ${technicians.join(", ")}`);
  if (slot.siteAddress.trim()) lines.push(`Site: ${slot.siteAddress.trim()}`);
  lines.push(`By ${slot.by || "MTS staff"} in the MTS portal.`);
  return lines.join("\n");
}
