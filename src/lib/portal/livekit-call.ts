import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";

/**
 * Open a room for the signed-in customer and ask the voice agent to join it. The
 * agent acts on that customer's account with its own tools, not the portal
 * assistant's, so per-tool switches in Portal Studio do not reach it; turning
 * voice off does.
 */
export const startSarahCall = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const token = typeof input === "object" && input && "token" in input ? String((input as { token?: unknown }).token || "") : "";
    if (token.length < 16) throw new Error("Sign in first. I can only work on the account that is signed in.");
    return { token: token.slice(0, 80) };
  })
  .handler(async ({ data, context }) => {
    const [{ liveKitCallConfigured, mintSarahCall }, { mintGeminiLiveCall }, { getSql }, { assertAiSurface, workspaceForUser }] = await Promise.all([
      import("./livekit-call.server"),
      import("./gemini-live-call.server"),
      import("@/lib/db"),
      import("./configuration/service"),
    ]);
    assertAiSurface(await workspaceForUser(await getSql(), context.userId), "voice");
    if (liveKitCallConfigured()) {
      return { provider: "livekit" as const, ...(await mintSarahCall(data.token)) };
    }
    return {
      provider: "gemini" as const,
      ...(await mintGeminiLiveCall(data.token, context.userId)),
    };
  });
