import { createFileRoute } from "@tanstack/react-router";
import { getSql } from "@/lib/db";
import { runPortalJobs } from "@/lib/portal/api";
import { jobRequestAllowed } from "@/lib/portal/job-auth";

/** Called by `mts-jobs.timer` over loopback (see deploy/systemd). */
async function run(request: Request) {
  if (!jobRequestAllowed(request.headers.get("authorization"), process.env.CRON_SECRET)) {
    return Response.json({ ok: false, error: "Unauthorized." }, { status: 401 });
  }
  try {
    const sql = await getSql();
    await runPortalJobs(sql);
    return Response.json({ ok: true });
  } catch (error) {
    console.error("[jobs] run failed:", error instanceof Error ? error.message : error);
    return Response.json({ ok: false, error: "Jobs failed." }, { status: 500 });
  }
}

export const Route = createFileRoute("/api/jobs/run")({
  server: {
    handlers: {
      POST: ({ request }) => run(request),
    },
  },
});
