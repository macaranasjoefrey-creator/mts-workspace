import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/gemini-live/$")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleGeminiLiveWebRtcRequest } =
          await import("@/lib/portal/gemini-live-call.server");
        return handleGeminiLiveWebRtcRequest(request);
      },
    },
  },
});
