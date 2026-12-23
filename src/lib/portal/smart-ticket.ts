import type { IntakeContact } from "./smart-ticket-fields.ts";
export const SUPPORT_CATEGORIES = [
  { id: "computer_laptop", label: "Computer / Laptop", route: "onsite", rule: "pc-laptop-hardware" },
  { id: "email_outlook", label: "Email / Outlook", route: "help_desk", rule: "email-outlook-teams" },
  { id: "internet_wifi", label: "Internet / Wi-Fi", route: "onsite", rule: "network-wifi-cabling" },
  { id: "printer_scanner", label: "Printer / Scanner", route: "onsite", rule: "printer-scanner-hardware" },
  { id: "cloud_desktop", label: "Cloud Desktop", route: "help_desk", rule: "" },
  { id: "phone_fax", label: "Phone / Fax", route: "onsite", rule: "desk-phone-hardware" },
  { id: "password_login", label: "Password / Login", route: "help_desk", rule: "password-reset" },
  { id: "software_ehr", label: "Software / EHR", route: "help_desk", rule: "" },
  { id: "security_issue", label: "Security Issue", route: "security", rule: "" },
  { id: "new_employee", label: "New Employee", route: "onboarding", rule: "m365-onboarding" },
  { id: "equipment_request", label: "Equipment Request", route: "purchasing", rule: "hardware-procurement" },
  { id: "other", label: "Other", route: "help_desk", rule: "" },
] as const;
export const BUSINESS_IMPACTS = [
  { id: "can_continue", label: "I can continue working.", priority: "low" },
  { id: "cannot_work", label: "I cannot perform my work.", priority: "normal" },
  { id: "multiple_affected", label: "Multiple employees are affected.", priority: "high" },
  { id: "critical_outage", label: "The entire facility or a critical service is down.", priority: "urgent" },
] as const;
export type SupportCategory = typeof SUPPORT_CATEGORIES[number]["id"];
export type BusinessImpact = typeof BUSINESS_IMPACTS[number]["id"];
export const MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024;
export const MAX_ATTACHMENTS = 3;
export const ACCEPTED_ATTACHMENT_TYPES = ["image/png", "image/jpeg", "image/webp", "application/pdf"] as const;
export type SmartAttachment = { name: string; type: string; content: string };
export type SmartIntake = { category: SupportCategory; impact: BusinessImpact; callback: string; device: string; attachments: SmartAttachment[]; contact: IntakeContact; details: Record<string,string> };
export function classifyIntake(categoryId: unknown, impactId: unknown) {
  const category = SUPPORT_CATEGORIES.find(c => c.id === categoryId);
  const impact = BUSINESS_IMPACTS.find(i => i.id === impactId);
  if (!category || !impact) throw new Error("Select an issue category and business impact.");
  const priority = category.id === "security_issue" && (impact.priority === "low" || impact.priority === "normal") ? "high" : impact.priority;
  const type = category.id === "new_employee" || category.id === "equipment_request" ? "task" : "incident";
  return { category, impact, priority, type, tags: ["portal", "customer", "smart_intake", `issue_${category.id}`, `impact_${impact.id}`, `route_${category.route}`, ...(priority === "urgent" ? ["critical_escalation"] : [])] };
}
export function needsDevice(category: string) { return SUPPORT_CATEGORIES.some(item => item.id === category); }
