import { CalendarCheck, CalendarPlus, CalendarX } from "lucide-react";
import type { TicketScheduleSummary } from "@/lib/portal/schedule-form";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function shortDay(day: string) {
  const [y, m, d] = day.split("-").map(Number);
  if (!y || !m || !d) return day;
  return `${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${MONTHS[m - 1]} ${d}`;
}

/**
 * "Scheduled · Thu Dec 3 · 09:00" or "Not scheduled", plus a Schedule button.
 * Used on every ticket in the tickets list.
 */
export function TicketScheduleStatus({
  summary,
  canWrite,
  onSchedule,
  align = "start",
}: {
  summary: TicketScheduleSummary | undefined;
  canWrite: boolean;
  onSchedule: () => void;
  align?: "start" | "center";
}) {
  const next = summary?.next;
  const more = summary && summary.upcoming > 1 ? ` +${summary.upcoming - 1} more` : "";
  return (
    <div className={`flex flex-wrap items-center gap-2 ${align === "center" ? "justify-center sm:justify-start" : ""}`}>
      {next ? (
        <span className="inline-flex items-center gap-1 rounded-full bg-good-soft px-2.5 py-1 text-xs font-medium text-good" title={next.technicians.length ? `With ${next.technicians.join(", ")}` : undefined}>
          <CalendarCheck className="size-3.5" aria-hidden="true" />
          Scheduled · {shortDay(next.day)} · {next.start}{more}
        </span>
      ) : (
        <span className="inline-flex items-center gap-1 rounded-full bg-bg px-2.5 py-1 text-xs text-muted" title={summary?.lastDay ? `Last visit ${shortDay(summary.lastDay)}` : undefined}>
          <CalendarX className="size-3.5" aria-hidden="true" />
          Not scheduled{summary?.lastDay ? ` · last ${shortDay(summary.lastDay)}` : ""}
        </span>
      )}
      {canWrite ? (
        <button
          type="button"
          onClick={onSchedule}
          className="inline-flex items-center gap-1 rounded-full border border-line bg-surface px-2.5 py-1 text-xs font-semibold text-ink hover:bg-bg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <CalendarPlus className="size-3.5" aria-hidden="true" /> Schedule
        </button>
      ) : null}
    </div>
  );
}
