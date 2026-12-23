import { createFileRoute } from "@tanstack/react-router";
import { SmartSupportTicket } from "@/components/smart-support-ticket";

export const Route = createFileRoute("/production/user-portal/tickets/new")({
  component: SmartSupportTicket,
});
