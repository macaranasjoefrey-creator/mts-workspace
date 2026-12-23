import type { SupportCategory } from "./smart-ticket.ts";

export type IntakeField = { key: string; label: string; required?: boolean; kind?: "text" | "date" | "choice" | "checks" | "textarea"; options?: readonly string[]; placeholder?: string };
export const EHR_SYSTEMS = ["PointClickCare (PCC)", "August Health", "ECP", "Other software"] as const;
export const PHONE_TYPES = ["Phone", "Physical fax", "eFax"] as const;
export const SECURITY_TYPES = ["Spam email", "Phishing email", "Suspicious activity", "Malware / virus", "Suspected account compromise", "Other security issue"] as const;
export const ONBOARDING_ACCESS = ["Microsoft 365 / Outlook", "PointClickCare (PCC)", "August Health", "ECP", "Other EHR access", "Cloud Desktop", "Network access", "Phone extension"] as const;
export const ONBOARDING_EQUIPMENT = ["Computer / Laptop", "Monitor", "Keyboard / Mouse", "Desk phone", "Other equipment"] as const;
const issueOptions: Partial<Record<SupportCategory, readonly string[]>> = {
  computer_laptop: ["Computer will not start", "Computer is slow", "Screen / monitor issue", "Keyboard / mouse issue", "Computer freezes or crashes", "Other"],
  email_outlook: ["Unable to open Outlook", "Cannot send or receive email", "Outlook keeps crashing", "Mailbox or calendar issue", "Other"],
  internet_wifi: ["No internet connection", "Wi-Fi connection issue", "Slow internet", "Intermittent connection", "Other"],
  printer_scanner: ["Unable to print", "Unable to scan", "Paper jam", "Printer offline", "Scan to PCC", "Other"],
  cloud_desktop: ["Cannot connect", "Cloud desktop is slow", "Disconnected session", "Application unavailable", "Other"],
  password_login: ["Forgot password", "Account locked", "MFA / authentication issue", "Unable to log in", "Other"],
  software_ehr: ["Unable to log in", "Application error", "Access / permissions", "Application not responding", "Other"],
};
export function intakeFields(category: SupportCategory | "", values: Record<string, string>): IntakeField[] {
  const f: IntakeField[] = [];
  if (category === "printer_scanner") f.push({ key:"printer", label:"Printer name or location", required:true, placeholder:"Example: Nursing station, second floor" });
  if (category === "internet_wifi") f.push({ key:"networkLocation", label:"Affected location", placeholder:"Building, floor, room or department" });
  if (category === "phone_fax") {
    f.push({ key:"phoneType", label:"What type of service is affected?", kind:"choice", required:true, options:PHONE_TYPES });
    if (values.phoneType === "Phone") f.push({key:"extension",label:"Phone extension number",required:true,placeholder:"Example: 105"}, {key:"issue",label:"What is the issue?",kind:"choice",options:["Cannot make calls","Cannot receive calls","Phone not working","Audio / call quality issue","Other"]});
    if (values.phoneType === "Physical fax" || values.phoneType === "eFax") f.push({key:"fax",label:"Fax number",required:true}, {key:"issue",label:"What is the issue?",kind:"choice",options:["Cannot send fax","Cannot receive fax","Fax delivery failed","Other"]});
  }
  if (category === "software_ehr") {
    f.push({key:"ehr",label:"Which EHR system?",kind:"choice",required:true,options:EHR_SYSTEMS});
    if (values.ehr === "Other software") f.push({key:"software",label:"Software / Application name",required:true});
  }
  if (category === "security_issue") f.push({key:"security",label:"What kind of security issue?",kind:"choice",required:true,options:SECURITY_TYPES});
  if (category === "new_employee") f.push(
    {key:"firstName",label:"Employee first name",required:true}, {key:"lastName",label:"Employee last name",required:true}, {key:"jobTitle",label:"Job title",required:true}, {key:"department",label:"Department",required:true}, {key:"employeeFacility",label:"Facility",required:true}, {key:"manager",label:"Manager / Supervisor"}, {key:"startDate",label:"Employee start date",kind:"date",required:true}, {key:"access",label:"Required accounts and access",kind:"checks",options:ONBOARDING_ACCESS}, {key:"equipment",label:"Required equipment",kind:"checks",options:ONBOARDING_EQUIPMENT}, {key:"onboarding",label:"Additional onboarding instructions",kind:"textarea"});
  if (category === "equipment_request") f.push({key:"equipmentName",label:"Requested equipment",required:true}, {key:"quantity",label:"Quantity",required:true}, {key:"specifications",label:"Equipment specifications",kind:"textarea"});
  const options = category && issueOptions[category];
  if (options) f.push({key:"issue",label:"What is the issue?",kind:"choice",options});
  return f;
}
const clean = (v: unknown, max=200) => typeof v === "string" ? v.trim().slice(0,max) : "";
export type IntakeContact = { name: string; email: string; facility: string; callback: string };
export function validateContact(raw: unknown): IntakeContact {
  const x = raw && typeof raw === "object" ? raw as Record<string,unknown> : {};
  const contact = {name:clean(x.name,160),email:clean(x.email,254),facility:clean(x.facility,160),callback:clean(x.callback,60)};
  if (!contact.name || !contact.facility || !contact.callback || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.email)) throw new Error("Enter your full name, work email, company / facility and callback number.");
  return contact;
}
export function validateIntakeDetails(category: SupportCategory, raw: unknown): Record<string,string> {
  const x = raw && typeof raw === "object" ? raw as Record<string,unknown> : {};
  const values = Object.fromEntries(Object.entries(x).map(([k,v])=>[k,clean(v,1200)]));
  const out: Record<string,string> = {};
  for (const f of intakeFields(category,values)) {
    const v = values[f.key] || "";
    if (f.required && !v) throw new Error(`${f.label} is required.`);
    if (v && f.kind === "choice" && !f.options?.includes(v)) throw new Error(`Invalid ${f.label}.`);
    if (v && f.kind === "checks" && v.split("\n").some(item=>!f.options?.includes(item))) throw new Error(`Invalid ${f.label}.`);
    if (v && f.kind === "date" && (!/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(v)) || new Date(v).toISOString().slice(0,10)!==v)) throw new Error(`Invalid ${f.label}.`);
    if (v && f.key === "quantity" && (!/^\d+$/.test(v) || Number(v)<1 || Number(v)>1000)) throw new Error("Quantity must be between 1 and 1000.");
    if (v) out[f.key] = v;
  }
  return out;
}
export function intakeDetailLines(category:SupportCategory,values:Record<string,string>) {
  return intakeFields(category,values).filter(f=>values[f.key]).map(f=>`${f.label}: ${values[f.key].replaceAll("\n", ", ")}`);
}
export function intakeDetailTags(category:SupportCategory,values:Record<string,string>) {
  const keys = category === "phone_fax" ? ["phoneType"] : category === "software_ehr" ? ["ehr"] : category === "security_issue" ? ["security"] : [];
  return keys.filter(k=>values[k]).map(k=>`sub_${values[k].toLowerCase().replace(/[^a-z0-9]+/g,"_").replace(/_+$/g,"")}`);
}
