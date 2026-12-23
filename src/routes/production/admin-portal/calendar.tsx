import { createFileRoute } from "@tanstack/react-router";
import { CalendarPage } from "@/routes/_app/calendar";

export const Route = createFileRoute("/production/admin-portal/calendar")({ component: CalendarPage });
