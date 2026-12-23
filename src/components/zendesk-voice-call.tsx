import { Loader2, PhoneOff, Volume2 } from "lucide-react";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useSyncExternalStore } from "react";
import {
  allowCallAudio,
  callSnapshot,
  clearCallError,
  hangUpCall,
  resumeCall,
  setCallNavigator,
  startCall,
  subscribeCall,
  type CallSnapshot,
} from "@/lib/portal/voice-call";
import {
  AGENT_DRIVING,
  controlSnapshot,
  humanOverride,
  subscribeControl,
} from "@/lib/portal/voice-control";

const SERVER_SNAPSHOT: CallSnapshot = {
  phase: "idle",
  error: "",
  levels: [],
  needsTap: false,
  rejoined: false,
};

export function openZendeskVoice() {
  void startCall();
}

/**
 * The call widget. The call itself lives in `voice-call.ts`, so it keeps going
 * across portal pages and in a background tab, and rejoins after a reload.
 * Mounted once at the root of the app.
 */
export function ZendeskVoiceCall() {
  const call = useSyncExternalStore(subscribeCall, callSnapshot, () => SERVER_SNAPSHOT);
  const control = useSyncExternalStore(subscribeControl, controlSnapshot, controlSnapshot);
  const router = useRouter();

  useEffect(() => {
    setCallNavigator((path) => router.navigate({ to: path }));
  }, [router]);

  useEffect(() => {
    // Older buttons still announce a call with this event.
    const onStart = () => void startCall();
    window.addEventListener("mts-voice-start", onStart);
    void resumeCall();
    return () => window.removeEventListener("mts-voice-start", onStart);
  }, []);

  useEffect(() => {
    if (call.phase !== "live" || !AGENT_DRIVING.has(control.state)) return;
    const onKey = (event: KeyboardEvent) => {
      if (!event.isTrusted || event.key !== "Escape") return;
      event.preventDefault();
      humanOverride();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [call.phase, control.state]);

  if (call.phase === "idle" && !call.error) return null;
  return (
    <>
      <div
        className="fixed bottom-24 left-4 z-[2147483644] flex items-center gap-3 rounded-full bg-ink px-4 py-3 text-white shadow-[0_16px_40px_rgba(0,57,112,0.28)] md:bottom-8"
        role="status"
        aria-label="MTS Agent call"
      >
        {call.phase === "idle" ? (
          <>
            <span className="max-w-64 text-sm">{call.error}</span>
            <button
              type="button"
              className="rounded-full px-2 py-1 text-sm font-semibold underline"
              onClick={() => clearCallError()}
            >
              Close
            </button>
          </>
        ) : (
          <>
            {call.phase === "connecting" ? (
              <span className="flex h-8 w-40 items-center gap-2 text-sm">
                <Loader2 className="size-4 animate-spin" />{" "}
                {call.rejoined ? "Reconnecting" : "Calling"}
              </span>
            ) : call.needsTap ? (
              <button
                type="button"
                className="flex h-8 w-40 items-center gap-2 text-sm font-semibold"
                onClick={() => void allowCallAudio()}
              >
                <Volume2 className="size-4" /> Tap to hear Sarah
              </button>
            ) : (
              <span className="flex h-8 w-40 items-center gap-1" aria-hidden="true">
                {call.levels.map((level, index) => (
                  <span
                    key={index}
                    className="block w-full flex-1 rounded-full bg-accent"
                    style={{ height: `${Math.max(4, Math.round(level * 32))}px` }}
                  />
                ))}
              </span>
            )}
            <button
              type="button"
              className="grid size-9 place-items-center rounded-full bg-[#8e1f0b]"
              aria-label="End call"
              onClick={() => hangUpCall()}
            >
              <PhoneOff className="size-4" />
            </button>
          </>
        )}
      </div>
    </>
  );
}
