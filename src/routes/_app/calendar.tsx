import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { Loading, PageHeader } from "@/components/ui";
import { ScheduleCalendar } from "@/components/schedule-calendar";
import { ScheduleEventDialog } from "@/components/schedule-event-dialog";
import { draftForEntry, newDraft, type ScheduleDraft } from "@/lib/portal/schedule-drafts";
import { getCalendarEvents } from "@/lib/portal/schedule";
import { SCHEDULE_TIMEZONE, laDate } from "@/lib/portal/schedule-rules";

export const Route = createFileRoute("/_app/calendar")({ component: CalendarPage });

export function CalendarPage() {
  const q = useQuery({ queryKey: ["calendar-events"], queryFn: () => getCalendarEvents() });
  const todayLA = laDate(new Date().toISOString());
  const [selectedDay, setSelectedDay] = useState(todayLA);
  const [draft, setDraft] = useState<ScheduleDraft | null>(null);
  const visits = useMemo(() => q.data ?? [], [q.data]);
  return (
    <div className="mx-auto grid w-full max-w-7xl gap-4 p-3 sm:p-4 lg:gap-6 lg:p-6">
      <PageHeader eyebrow="Dispatch" title="Calendar" description={`Pick a date, then Add to schedule a visit or link a ticket. Click an entry to edit it · ${SCHEDULE_TIMEZONE}.`} />
      {q.isLoading ? <Loading /> : null}
      <ScheduleCalendar
        visits={visits}
        selectedDay={selectedDay}
        onSelectDay={setSelectedDay}
        todayLA={todayLA}
        loading={q.isLoading}
        title="Calendar"
        onAddSchedule={() => setDraft(newDraft(selectedDay))}
        onSelectEvent={(visit) => setDraft(draftForEntry(visit, selectedDay))}
      />
      <ScheduleEventDialog draft={draft} onClose={() => setDraft(null)} />
    </div>
  );
}
