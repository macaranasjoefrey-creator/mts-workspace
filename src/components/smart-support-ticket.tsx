import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { Laptop, Mail, Wifi, Printer, Cloud, Phone, LockKeyhole, Monitor, ShieldAlert, UserPlus, Package, Ellipsis, UploadCloud, X, FileText, ShoppingCart, ZoomIn } from "lucide-react";
import { getPortalSession, listPortalTicketSchema, submitPortalTicket } from "@/lib/portal/api";
import { useShopToken } from "@/lib/portal/shop-session";
import { Field, Input, Textarea } from "@/components/ui";
import { applyConditions, control } from "@/routes/portal/tickets/new";
import { SUPPORT_CATEGORIES, BUSINESS_IMPACTS, MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, ACCEPTED_ATTACHMENT_TYPES, classifyIntake, type SupportCategory, type BusinessImpact, type SmartAttachment } from "@/lib/portal/smart-ticket";

import { intakeFields, validateContact, validateIntakeDetails, type IntakeField } from "@/lib/portal/smart-ticket-fields";

const icons = [Laptop, Mail, Wifi, Printer, Cloud, Phone, LockKeyhole, Monitor, ShieldAlert, UserPlus, Package, Ellipsis];
const selectClass = "h-11 w-full rounded-xl border border-line bg-surface px-3 text-sm";
function encodeFile(file: File): Promise<SmartAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
    reader.onload = () => resolve({ name: file.name, type: file.type, content: String(reader.result).split(",")[1] || "" });
    reader.readAsDataURL(file);
  });
}

function AttachmentPreview({ file, remove }: { file: File; remove: () => void }) {
  const [url, setUrl] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const objectUrl = URL.createObjectURL(file);
    setUrl(objectUrl);
    setFailed(false);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file]);
  return <div className="min-w-0 overflow-hidden rounded-xl border border-line bg-surface">
    {file.type.startsWith("image/") && url && !failed ? <>
      <button type="button" className="relative block w-full cursor-zoom-in bg-black/5 p-2" aria-expanded={expanded} aria-label={`${expanded ? "Collapse" : "Enlarge"} ${file.name}`} onClick={() => setExpanded(v => !v)}>
        <img src={url} alt={file.name} onError={() => setFailed(true)} className={`mx-auto w-full object-contain ${expanded ? "max-h-[70vh]" : "max-h-56"}`} />
        <span className="absolute bottom-3 right-3 rounded-md bg-black/70 p-1.5 text-white"><ZoomIn className="size-4" /></span>
      </button>
      {expanded && <p className="px-3 text-xs text-muted">Click the screenshot to collapse it.</p>}
    </> : <div className="flex min-h-24 items-center justify-center gap-2 text-sm text-muted"><FileText className="size-7" />{file.type.startsWith("image/") ? (failed ? "Image preview unavailable" : "Loading image preview…") : "PDF document"}</div>}
    <div className="flex items-center justify-between gap-3 p-3"><div className="min-w-0"><p className="break-all text-sm font-medium">{file.name}</p><p className="text-xs text-muted">{(file.size / 1024).toFixed(1)} KB · Attached</p></div><button type="button" className="rounded-lg border border-line p-2" aria-label={`Remove ${file.name}`} onClick={remove}><X className="size-4" /></button></div>
  </div>;
}

function CategoryField({field,value,set}: {field:IntakeField;value:string;set:(value:string)=>void}) {
  const label = `${field.label}${field.required ? " *" : ""}`;
  if (field.kind === "choice") return <fieldset className="grid gap-2"><legend className="mb-2 text-sm font-medium">{label}</legend>{field.options?.map(option=><label key={option} className="flex cursor-pointer items-center gap-2 rounded-lg border border-line p-3 text-sm"><input type="radio" name={`smart-${field.key}`} checked={value===option} required={field.required} onChange={()=>set(option)} />{option}</label>)}</fieldset>;
  if (field.kind === "checks") return <fieldset className="grid gap-2"><legend className="mb-2 text-sm font-medium">{label}</legend>{field.options?.map(option=>{const selected=value.split("\n").filter(Boolean);return <label key={option} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={selected.includes(option)} onChange={e=>set((e.target.checked?[...selected,option]:selected.filter(v=>v!==option)).join("\n"))}/>{option}</label>;})}</fieldset>;
  return <Field label={label}>{field.kind === "textarea" ? <Textarea value={value} required={field.required} maxLength={1200} onChange={e=>set(e.target.value)} /> : <Input value={value} required={field.required} type={field.kind === "date" ? "date" : field.key === "quantity" ? "number" : field.key === "fax" ? "tel" : "text"} min={field.key === "quantity" ? 1 : undefined} max={field.key === "quantity" ? 1000 : undefined} maxLength={200} placeholder={field.placeholder} onChange={e=>set(e.target.value)}/>}</Field>;
}

export function SmartSupportTicket() {
  const token = useShopToken();
  const client = useQueryClient();
  const navigate = useNavigate();
  const session = useQuery({ queryKey: ["portal-session", token], queryFn: () => getPortalSession({ data: token }), enabled: Boolean(token) });
  const schema = useQuery({ queryKey: ["ticket-schema", token], queryFn: () => listPortalTicketSchema({ data: token }), enabled: Boolean(token) });
  const [category, setCategory] = useState<SupportCategory | "">("");
  const [impact, setImpact] = useState<BusinessImpact | "">("");
  const [callback, setCallback] = useState<string | null>(null);
  const [contactName, setContactName] = useState<string | null>(null);
  const [contactEmail, setContactEmail] = useState<string | null>(null);
  const [contactFacility, setContactFacility] = useState<string | null>(null);
  const [categoryValues, setCategoryValues] = useState<Record<string,string>>({});
  const [device, setDevice] = useState("");
  const [subject, setSubject] = useState("");
  const [description, setDescription] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [formId, setFormId] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");
  const [saved, setSaved] = useState<number | null>(null);
  const forms = schema.data?.forms ?? [];
  const selected = forms.find(f => f.id === formId) || forms[0];
  const fields = useMemo(() => schema.data?.fields ?? [], [schema.data?.fields]);
  const triage = category && impact ? classifyIntake(category, impact) : null;
  const priority = triage?.priority || "";
  const tickettype = triage?.type || "";
  const effective = { ...values };
  for (const field of fields) {
    if (field.key === "subject") effective[field.id] = subject;
    if (field.key === "description") effective[field.id] = description;
    if (field.key === "priority") effective[field.id] = priority;
    if (field.key === "tickettype") effective[field.id] = tickettype;
  }
  const shown = applyConditions(fields, selected, effective);
  const extras = shown.filter(f => !["subject", "description", "priority", "tickettype"].includes(f.key));
  const send = useMutation({
    mutationFn: async () => {
      if (!category || !impact || !triage) throw new Error("Select an issue category and business impact.");
      const contact = validateContact({ name: contactName ?? session.data?.customer.name, email: contactEmail ?? session.data?.customer.email, facility: contactFacility ?? (session.data?.organization || session.data?.business), callback: callback ?? session.data?.customer.phone });
      const details = validateIntakeDetails(category, categoryValues);
      return submitPortalTicket({ data: {
        token, subject, body: description, category: triage.category.label, severity: triage.priority,
        formId: selected?.id || "", fields: Object.fromEntries(shown.map(f => [f.id, effective[f.id] || ""])),
        smart: { category, impact, callback: callback ?? session.data?.customer.phone ?? "", device, contact, details, attachments: await Promise.all(files.map(encodeFile)) },
      } });
    },
    onSuccess: result => {
      void client.invalidateQueries({ queryKey: ["portal-session", token] });
      setSaved(result.ticketId);
      if (!result.zendeskId) { setNotice("Your request has been saved. Zendesk synchronization is pending. Please do not submit it again."); return; }
      void navigate({ to: "/production/user-portal/tickets/$ticketId", params: { ticketId: String(result.ticketId) } });
    },
    onError: error => setNotice(error instanceof Error ? error.message : "Could not submit your request."),
  });
  function addFiles(incoming: File[]) {
    if (send.isPending) return;
    const combined = [...files, ...incoming].filter((f, i, all) => all.findIndex(x => x.name === f.name && x.size === f.size && x.lastModified === f.lastModified) === i);
    if (combined.length > MAX_ATTACHMENTS || combined.reduce((sum, f) => sum + f.size, 0) > MAX_ATTACHMENT_BYTES) { setNotice("Attach up to 3 files, 3 MB total."); return; }
    if (combined.some(f => !f.size || !ACCEPTED_ATTACHMENT_TYPES.some(t => t === f.type))) { setNotice("Only PNG, JPEG, WebP and PDF files are accepted."); return; }
    setFiles(combined); setNotice("");
  }
  if (!token || session.isPending || schema.isPending) return <p className="text-sm text-muted">Loading your support form…</p>;
  if (session.isError || !session.data) return <p role="alert" className="text-sm text-bad">Could not load your account. Please sign in again.</p>;
  if (!session.data.access.canTicket) return <p role="alert" className="text-sm text-bad">This account cannot open support tickets.</p>;
  if (schema.isError) return <div role="alert" className="grid gap-3 text-sm"><p>Could not load the support form.</p><button type="button" onClick={() => void schema.refetch()} className="underline">Retry</button></div>;
  if (saved !== null) return <section className="grid gap-4 rounded-2xl border border-line bg-surface p-6" aria-live="polite"><h1 className="text-2xl font-medium">Request received</h1><p>Reference: {saved}</p>{notice && <p>{notice}</p>}<Link to="/production/user-portal/tickets" className="underline">Back to my tickets</Link></section>;
  const customer = session.data.customer;
  return <form className="mx-auto grid w-full max-w-4xl gap-6" onSubmit={event => { event.preventDefault(); setNotice(""); if (!category || !impact) { setNotice("Select an issue category and business impact."); return; } send.mutate(); }}>
    <header><h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">How can we help you?</h1><p className="mt-1 text-sm text-muted">Submit a support request and our IT team will assist you.</p></header>
    <fieldset disabled={send.isPending} className="grid gap-6 disabled:opacity-70">
      <section className="grid gap-3 rounded-2xl border border-line bg-surface p-4 sm:p-5">
        <h2 className="font-medium">Your information</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Full name *"><Input value={contactName ?? customer.name} onChange={e=>setContactName(e.target.value)} required maxLength={160} placeholder="First and last name" /></Field>
          <Field label="Work email *"><Input type="email" value={contactEmail ?? customer.email} onChange={e=>setContactEmail(e.target.value)} required maxLength={254} placeholder="you@company.com" /></Field>
          <Field label="Company / Facility *"><Input value={contactFacility ?? (session.data.organization || session.data.business || "")} onChange={e=>setContactFacility(e.target.value)} required maxLength={160} placeholder="Enter your facility name" /></Field>
          <Field label="Callback number *"><Input required type="tel" value={callback ?? customer.phone} onChange={e => setCallback(e.target.value)} maxLength={60} /></Field>
        </div>
      </section>
      <fieldset className="grid gap-3"><legend className="mb-3 font-medium">What do you need help with? *</legend>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
          {SUPPORT_CATEGORIES.map((item, index) => { const Icon = icons[index]; return <label key={item.id} className={`relative flex min-h-24 cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border p-3 text-center text-sm transition-colors focus-within:ring-2 focus-within:ring-blue-500 ${category === item.id ? "border-blue-500 bg-blue-500/10 text-blue-600" : "border-line bg-surface hover:border-blue-400"}`}><input type="radio" name="support-category" value={item.id} checked={category === item.id} required className="sr-only" onChange={() => { setCategory(item.id); setCategoryValues(item.id === "equipment_request" ? {quantity:"1"} : {}); }} /><Icon className="size-6" aria-hidden="true"/><span>{item.label}</span></label>; })}
        </div>
      </fieldset>
      <section className="grid gap-3 rounded-2xl border border-line bg-surface p-4 sm:p-5">
        <h2 className="font-medium">{SUPPORT_CATEGORIES.find(item=>item.id===category)?.label || "Tell us what happened"}</h2>
        {category && <Field label="Computer name or MTS sticker number" hint="Enter the name or identification number of your computer, if known."><Input value={device} onChange={e => setDevice(e.target.value)} maxLength={120} placeholder="Computer name or MTS sticker number" /></Field>}
        {category === "equipment_request" && <div className="grid gap-2 rounded-xl border border-line p-4"><div className="flex items-center gap-2 font-medium"><ShoppingCart className="size-5"/> MTS Equipment Store</div><p className="text-sm text-muted">Browse available products, or submit a support request for equipment below.</p>{session.data.access.canShop ? <Link to="/production/user-portal/shop" className="rounded-lg bg-ink px-4 py-2 text-center text-sm text-white">Browse equipment store</Link> : <p className="text-xs text-muted">Your account does not have store access. Submit your request below.</p>}</div>}
        {intakeFields(category,categoryValues).map(field=><CategoryField key={field.key} field={field} value={categoryValues[field.key] || ""} set={value=>setCategoryValues(old=>({...old,...(field.key === "phoneType" ? {issue:"",extension:"",fax:""} : field.key === "ehr" ? {software:""} : {}),[field.key]:value}))}/>)}
        <Field label="Brief summary of the issue *"><Input value={subject} onChange={e => setSubject(e.target.value)} required maxLength={180} placeholder="Example: Unable to open Outlook" /></Field>
        <Field label="Please describe the problem *"><Textarea value={description} onChange={e => setDescription(e.target.value)} required maxLength={4000} placeholder="Tell us what happened and any error messages you received." /></Field>
      </section>
      <fieldset className="grid gap-2"><legend className="mb-3 font-medium">How is this affecting your work? *</legend>
        {BUSINESS_IMPACTS.map(item => <label key={item.id} className={`flex cursor-pointer items-center gap-3 rounded-xl border p-3 text-sm ${impact === item.id ? "border-blue-500 bg-blue-500/10" : "border-line bg-surface"}`}><input type="radio" name="impact" required checked={impact === item.id} onChange={() => setImpact(item.id)} value={item.id} /><span>{item.label}</span></label>)}
        <p className="text-xs text-muted">Our team uses this information to prioritize your request.</p>
      </fieldset>
      {(forms.length > 1 || extras.length > 0 || schema.data?.warning) && <section className="grid gap-3 rounded-2xl border border-line bg-surface p-4 sm:p-5"><h2 className="font-medium">Additional support details</h2>
        {schema.data?.warning && <p className="text-xs text-muted">The support catalog may be temporarily out of date.</p>}
        {forms.length > 1 && <Field label="Support form"><select className={selectClass} value={selected?.id || ""} onChange={e => { setFormId(e.target.value); setValues({}); }}>{forms.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}</select></Field>}
        {extras.map(field => <Field key={`${selected?.id || ""}:${field.id}`} label={field.type === "checkbox" ? "" : field.title} hint={field.description || undefined}>{control(field, values[field.id] || "", next => setValues(old => ({ ...old, [field.id]: next })))}</Field>)}
      </section>}
      <section className="grid gap-3"><h2 className="font-medium">Attachments (optional)</h2>
        <div className="grid gap-3 rounded-xl border border-dashed border-line bg-surface p-4" onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); addFiles(Array.from(e.dataTransfer.files)); }}><label className="grid cursor-pointer justify-items-center gap-2 rounded-lg p-4 text-center focus-within:ring-2 focus-within:ring-blue-500"><UploadCloud className="size-8 text-muted"/><span className="text-sm font-medium">Drag and drop files here</span><span className="text-xs text-muted">Screenshot, photo or supporting document</span><span className="rounded-lg border border-line px-4 py-2 text-sm">Browse files</span><span className="text-xs text-muted">PNG, JPEG, WebP or PDF · up to 3 files, 3 MB total</span><input type="file" aria-label="Browse attachments" className="sr-only" multiple accept={ACCEPTED_ATTACHMENT_TYPES.join(",")} onChange={e => { addFiles(Array.from(e.target.files || [])); e.target.value = ""; }} /></label>
        {files.length > 0 && <div className="grid gap-3">{files.map((file, index) => <AttachmentPreview key={`${file.name}-${file.size}-${file.lastModified}`} file={file} remove={()=>setFiles(old=>old.filter((_,i)=>i!==index))}/>)}</div>}
        <p className="text-xs text-muted" aria-live="polite">{files.length} of {MAX_ATTACHMENTS} files attached · Click a screenshot to enlarge.</p></div>
        <p className="text-xs text-muted">Please do not include passwords or confidential patient information.</p>
      </section>
      {notice && <p role="alert" className="text-sm text-bad">{notice}</p>}
      <button type="submit" className="h-12 rounded-xl bg-ink text-sm font-medium text-white disabled:opacity-50" disabled={send.isPending}>{send.isPending ? "Submitting…" : "Submit support request"}</button>
    </fieldset>
  </form>;
}
