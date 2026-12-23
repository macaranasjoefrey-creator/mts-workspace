import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Ticket as TicketIcon, X } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { listTickets } from "@/lib/portal/api";
import { cancelScheduleVisit, listSchedulePeople, saveScheduleVisit } from "@/lib/portal/schedule";
import { laLocalToIso, slotProblem } from "@/lib/portal/schedule-form";
import { SCHEDULE_TIMEZONE } from "@/lib/portal/schedule-rules";
import { Button, ConfirmDialog, Field, Input, Modal, Select, errorText } from "@/components/ui";
import { SCHEDULE_KINDS as KINDS, plusHour, type LinkedTicket, type ScheduleDraft } from "@/lib/portal/schedule-drafts";

function ticketLabel(ticket: LinkedTicket) {
  return `${/^\d+$/.test(ticket.zendeskId) ? `#${ticket.zendeskId}` : `P-${ticket.id}`} · ${ticket.subject || "(no subject)"}`;
}

/**
 * Add / edit / cancel one calendar entry. Used by the calendar (from a date) and
 * by the ticket page (with `lockTicket`, so the slot stays on that ticket).
 */
export function ScheduleEventDialog({ draft, onClose, lockTicket = false }: { draft: ScheduleDraft | null; onClose: () => void; lockTicket?: boolean }) {
  const client = useQueryClient();
  const [form, setForm] = useState<ScheduleDraft | null>(draft);
  const [other, setOther] = useState("");
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  const [confirmCancel, setConfirmCancel] = useState(false);

  useEffect(() => {
    setForm(draft);
    setOther("");
    setSearch("");
    setTerm("");
  }, [draft]);

  useEffect(() => {
    const timer = setTimeout(() => setTerm(search.trim()), 350);
    return () => clearTimeout(timer);
  }, [search]);

  const people = useQuery({ queryKey: ["schedule-people"], queryFn: () => listSchedulePeople(), enabled: Boolean(draft) });
  const found = useQuery({
    queryKey: ["schedule-ticket-search", term],
    queryFn: () => listTickets({ data: { q: term, status: "all" } }),
    enabled: Boolean(draft) && !lockTicket && !form?.ticket && term.length >= 2,
  });

  const refresh = () => {
    client.invalidateQueries({ queryKey: ["calendar-events"] });
    client.invalidateQueries({ queryKey: ["schedule"] });
    client.invalidateQueries({ queryKey: ["ticket-schedule"] });
    client.invalidateQueries({ queryKey: ["schedule-people"] });
  };

  const save = useMutation({
    mutationFn: async () => {
      if (!form) throw new Error("Nothing to save.");
      const startsAt = laLocalToIso(form.day, form.start);
      const endsAt = laLocalToIso(form.day, form.end);
      const problem = slotProblem(startsAt, endsAt);
      if (problem) throw new Error(problem);
      const lane = KINDS.find((kind) => kind.id === form.kind)?.lane ?? "help_desk";
      return saveScheduleVisit({
        data: {
          id: form.id,
          ticketId: form.ticket?.id ?? null,
          lane,
          kind: form.kind,
          title: form.title.trim() || form.ticket?.subject || "",
          startsAt,
          endsAt,
          technician: form.technicians[0] ?? "",
          technicians: form.technicians,
          siteAddress: form.siteAddress,
          status: form.status,
        },
      });
    },
    onSuccess: (result) => {
      toast.success(form?.id ? "Schedule updated" : "Added to the calendar");
      if (result.conflicts.length) {
        const names = [...new Set(result.conflicts.map((conflict) => conflict.technician))].join(", ");
        toast.warning(`Double-booked: ${names} already has something at that time.`);
      }
      if (result.warning) toast.error(result.warning);
      refresh();
      onClose();
    },
    onError: (error) => toast.error(errorText(error)),
  });

  const cancel = useMutation({
    mutationFn: () => cancelScheduleVisit({ data: { id: form?.id ?? 0 } }),
    onSuccess: (result) => {
      toast.success("Schedule cancelled");
      if (result.warning) toast.error(result.warning);
      setConfirmCancel(false);
      refresh();
      onClose();
    },
    onError: (error) => toast.error(errorText(error)),
  });

  if (!form) return null;
  const set = (patch: Partial<ScheduleDraft>) => setForm((current) => (current ? { ...current, ...patch } : current));
  const toggle = (name: string) =>
    set({ technicians: form.technicians.some((t) => t.toLowerCase() === name.toLowerCase()) ? form.technicians.filter((t) => t.toLowerCase() !== name.toLowerCase()) : [...form.technicians, name] });
  const roster = [...new Set([...(people.data?.people ?? []), ...form.technicians])];
  const readOnly = people.data ? !people.data.canWrite : false;

  return (
    <>
      <Modal
        open={Boolean(draft)}
        onOpenChange={(open) => { if (!open && !save.isPending) onClose(); }}
        title={form.id ? "Edit schedule" : "Add to calendar"}
        description={`Times are ${SCHEDULE_TIMEZONE}.${form.ticket ? " A linked Zendesk ticket gets an internal note." : ""}`}
      >
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <Field label="Ticket">
            {form.ticket ? (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-line bg-bg px-3 py-2 text-[13px]">
                <span className="flex min-w-0 items-center gap-2"><TicketIcon className="size-4 shrink-0 text-muted" aria-hidden="true" /><span className="truncate">{ticketLabel(form.ticket)}</span></span>
                {lockTicket ? null : (
                  <button type="button" className="text-muted hover:text-ink" aria-label="Unlink ticket" onClick={() => set({ ticket: null })}>
                    <X className="size-4" aria-hidden="true" />
                  </button>
                )}
              </div>
            ) : (
              <div className="grid gap-1">
                <Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search tickets by number or subject (optional)" aria-label="Search tickets" />
                {term.length >= 2 ? (
                  <ul className="max-h-44 overflow-y-auto rounded-lg border border-line bg-surface text-[13px]">
                    {found.isFetching ? <li className="px-3 py-2 text-muted">Searching…</li> : null}
                    {!found.isFetching && found.data?.tickets.length === 0 ? <li className="px-3 py-2 text-muted">No tickets match.</li> : null}
                    {(found.data?.tickets ?? []).slice(0, 8).map((ticket) => (
                      <li key={ticket.id}>
                        <button
                          type="button"
                          className="w-full truncate px-3 py-2 text-left hover:bg-bg"
                          onClick={() => {
                            const linked = { id: ticket.id, zendeskId: ticket.zendeskId, subject: ticket.subject };
                            set({ ticket: linked, title: form.title.trim() ? form.title : ticket.subject });
                            setSearch("");
                          }}
                        >
                          {ticketLabel({ id: ticket.id, zendeskId: ticket.zendeskId, subject: ticket.subject })}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            )}
          </Field>
          <Field label="Title">
            <Input value={form.title} onChange={(event) => set({ title: event.target.value })} placeholder={form.ticket?.subject || "What is this visit for?"} maxLength={200} />
          </Field>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label="Date"><Input type="date" value={form.day} onChange={(event) => set({ day: event.target.value })} required /></Field>
            <Field label="Start"><Input type="time" value={form.start} onChange={(event) => set({ start: event.target.value, end: form.end <= event.target.value ? plusHour(event.target.value) : form.end })} required /></Field>
            <Field label="End"><Input type="time" value={form.end} onChange={(event) => set({ end: event.target.value })} required /></Field>
          </div>
          <Field label="Type">
            <Select value={form.kind} onChange={(event) => set({ kind: event.target.value })}>
              {KINDS.map((kind) => <option key={kind.id} value={kind.id}>{kind.label}</option>)}
            </Select>
          </Field>
          <Field label="Technicians">
            <div className="grid gap-2">
              <div className="flex flex-wrap gap-1.5">
                {roster.length === 0 ? <span className="text-xs text-muted">{people.isPending ? "Loading staff…" : "No staff yet. Add a name below."}</span> : null}
                {roster.map((name) => {
                  const on = form.technicians.some((t) => t.toLowerCase() === name.toLowerCase());
                  return (
                    <button
                      key={name}
                      type="button"
                      aria-pressed={on}
                      onClick={() => toggle(name)}
                      className={on ? "rounded-full bg-ink px-3 py-1 text-xs font-semibold text-white" : "rounded-full border border-line bg-surface px-3 py-1 text-xs text-muted hover:text-ink"}
                    >
                      {name}
                    </button>
                  );
                })}
              </div>
              <div className="flex gap-2">
                <Input value={other} onChange={(event) => setOther(event.target.value)} placeholder="Add another name" aria-label="Add another technician" maxLength={160} />
                <Button type="button" variant="secondary" disabled={!other.trim()} onClick={() => { if (other.trim()) { toggle(other.trim()); setOther(""); } }}>Add</Button>
              </div>
            </div>
          </Field>
          <Field label="Site address">
            <Input value={form.siteAddress} onChange={(event) => set({ siteAddress: event.target.value })} placeholder="Optional" maxLength={400} />
          </Field>
          {readOnly ? <p className="text-xs text-bad">Your role can view the schedule but not change it.</p> : null}
          <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
            {form.id ? (
              <Button type="button" variant="danger" disabled={readOnly || cancel.isPending} onClick={() => setConfirmCancel(true)}>Cancel this slot</Button>
            ) : <span />}
            <div className="flex gap-2">
              <Button type="button" variant="secondary" disabled={save.isPending} onClick={onClose}>Close</Button>
              <Button type="submit" disabled={readOnly || save.isPending}>{save.isPending ? "Saving" : form.id ? "Save changes" : "Add to calendar"}</Button>
            </div>
          </div>
        </form>
      </Modal>
      <ConfirmDialog
        open={confirmCancel}
        title="Cancel this slot?"
        description={`It's marked cancelled and removed from the calendar.${form.ticket ? " The ticket gets an internal note." : ""}`}
        confirmLabel="Cancel slot"
        pendingLabel="Cancelling"
        cancelLabel="Keep it"
        pending={cancel.isPending}
        onCancel={() => setConfirmCancel(false)}
        onConfirm={() => cancel.mutate()}
      />
    </>
  );
}
