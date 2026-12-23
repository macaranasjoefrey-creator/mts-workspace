import type { InteractionWebRTCConnection, ServerEvent } from "@google/genai";
import type { RemoteAudioTrack, Room } from "livekit-client";
import { startSarahCall } from "./livekit-call";
import { shopToken } from "./shop-session";
import { VOICE_BROWSER_METHODS, voiceBrowser } from "./voice-browser";
import { PORTAL, resolveVoicePortalUrl } from "./voice-pages";
import { releaseControl } from "./voice-control";

/**
 * The voice call lives here, outside any page, so it keeps going while the
 * person moves around the portal or the tab is in the background. A reload
 * rejoins the same room: the agent waits a couple of minutes for the caller.
 */

export type CallPhase = "idle" | "connecting" | "live";
export type CallSnapshot = {
  phase: CallPhase;
  error: string;
  levels: number[];
  needsTap: boolean;
  rejoined: boolean;
};

const BARS = 16;
/** How long to wait for the voice agent before giving up. */
const ANSWER_MS = 20_000;
const SAVED = "mts-voice-call";
/** LiveKit admits with a call's token for 15 minutes; stay inside that. */
const REJOIN_MS = 14 * 60_000;

type LiveKitCall = { provider: "livekit"; serverUrl: string; token: string; savedAt: number };
type GeminiCall = {
  provider: "gemini";
  interactionId: string;
  authToken: string;
  apiVersion: string;
  savedAt: number;
};
type Saved = LiveKitCall | GeminiCall;
type ActiveCall = {
  room?: Room;
  hangup: (message?: string) => void;
  allowAudio?: () => Promise<boolean>;
};

let snapshot: CallSnapshot = {
  phase: "idle",
  error: "",
  levels: Array.from({ length: BARS }, () => 0.12),
  needsTap: false,
  rejoined: false,
};
const listeners = new Set<() => void>();
let current: ActiveCall | null = null;
let callGeneration = 0;
let navigateTo: (path: string) => void | Promise<void> = (path) => {
  window.location.assign(path);
};
let leavingPage = false;

export function callSnapshot() {
  return snapshot;
}

export function subscribeCall(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publish(next: Partial<CallSnapshot>) {
  snapshot = { ...snapshot, ...next };
  listeners.forEach((listener) => listener());
}

/** The page tells the call how to move around the portal without reloading. */
export function setCallNavigator(navigate: (path: string) => void | Promise<void>) {
  navigateTo = navigate;
}

function saved(): Saved | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(SAVED) || "null") as Saved | null;
    if (!value || Date.now() - value.savedAt > REJOIN_MS) return null;
    if (value.provider === "livekit" && (!value.serverUrl || !value.token)) return null;
    if (
      value.provider === "gemini" &&
      (!value.interactionId || !value.authToken || !value.apiVersion)
    )
      return null;
    return value;
  } catch {
    return null;
  }
}

function save(value: Saved | null) {
  try {
    if (value) sessionStorage.setItem(SAVED, JSON.stringify(value));
    else sessionStorage.removeItem(SAVED);
  } catch {
    // Private mode: the call still works, it just will not survive a reload.
  }
}

if (typeof window !== "undefined") {
  // A reload or a link out leaves the room; the saved call lets the next page rejoin.
  const leaving = () => {
    leavingPage = true;
  };
  window.addEventListener("beforeunload", leaving);
  window.addEventListener("pagehide", leaving);
  // Back to the page after a cancelled unload, or from the back-forward cache.
  window.addEventListener("pageshow", () => {
    leavingPage = false;
  });
}

export function hangUpCall() {
  if (current) {
    current.hangup();
    return;
  }
  if (snapshot.phase !== "idle") {
    callGeneration += 1;
    if (!leavingPage) save(null);
    publish({ phase: "idle", error: "", needsTap: false, rejoined: false });
  }
}

/** Start a call, unless one is already running. */
export async function startCall() {
  if (current || snapshot.phase !== "idle") return;
  const generation = ++callGeneration;
  publish({ phase: "connecting", error: "", needsTap: false, rejoined: false });
  try {
    const credentials = await startSarahCall({ data: { token: shopToken() } });
    if (generation !== callGeneration) return;
    await join({ ...credentials, savedAt: Date.now() }, false, generation);
  } catch (cause) {
    if (generation !== callGeneration) return;
    publish({
      phase: "idle",
      error:
        cause instanceof Error && cause.message ? cause.message : "The call could not connect.",
      needsTap: false,
      rejoined: false,
    });
  }
}

/** After a reload, rejoin the call that was running in this tab. */
export async function resumeCall() {
  const value = saved();
  if (!value || current || snapshot.phase !== "idle") return;
  const generation = ++callGeneration;
  publish({ phase: "connecting", error: "", needsTap: false, rejoined: true });
  await join(value, true, generation);
}

async function join(call: Saved, rejoining: boolean, generation: number) {
  if (generation !== callGeneration) return;
  if (call.provider === "gemini") return joinGemini(call, rejoining);
  return joinLiveKit(call, rejoining, generation);
}

async function joinLiveKit(call: LiveKitCall, rejoining: boolean, generation: number) {
  let over = false;
  const cleanups: (() => void)[] = [];
  const hangup = (message = "") => {
    if (over) return;
    over = true;
    current = null;
    cleanups.forEach((cleanup) => cleanup());
    // Leaving the page is not hanging up: keep the call for the next page.
    if (!leavingPage) save(null);
    publish({ phase: "idle", error: message, needsTap: false, rejoined: false });
  };
  publish({ phase: "connecting", error: "", rejoined: rejoining });

  try {
    const { Room, RoomEvent, RpcError, Track, createAudioAnalyser } =
      await import("livekit-client");
    if (generation !== callGeneration) return;
    const room = new Room({
      audioCaptureDefaults: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    });
    current = { room, hangup };
    cleanups.push(() => void room.disconnect());
    // The page is always the person's again when the call ends.
    cleanups.push(() => releaseControl());

    // The agent guides the person on this screen. Buttons that charge stay theirs.
    for (const method of VOICE_BROWSER_METHODS) {
      room.registerRpcMethod(method, async ({ payload }) => {
        try {
          return JSON.stringify(await voiceBrowser(method, payload, (path) => navigateTo(path)));
        } catch (cause) {
          throw new RpcError(
            1500,
            cause instanceof Error ? cause.message.slice(0, 200) : "The page could not do that.",
          );
        }
      });
    }

    const unanswered = window.setTimeout(
      () =>
        hangup(
          rejoining
            ? "The call ended while the page reloaded. Call again."
            : "The agent did not answer. Try again in a moment.",
        ),
      ANSWER_MS,
    );
    cleanups.push(() => window.clearTimeout(unanswered));

    // The agent sends its voice and quiet office sound as separate tracks.
    const analysers: AnalyserNode[] = [];
    let frame = 0;
    let painted = 0;
    const paint = () => {
      frame = requestAnimationFrame(paint);
      if (performance.now() - painted < 66) return;
      painted = performance.now();
      const next = Array.from({ length: BARS }, () => 0);
      for (const analyser of analysers) {
        const bins = new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteFrequencyData(bins);
        next.forEach((level, index) => {
          next[index] = Math.max(
            level,
            (bins[Math.floor((index / BARS) * bins.length)] || 0) / 255,
          );
        });
      }
      const quiet = next.every((level) => level < 0.04);
      publish({
        levels: quiet
          ? next.map(
              (_, index) => 0.16 + Math.abs(Math.sin(Date.now() / 320 + index * 0.55)) * 0.22,
            )
          : next,
      });
    };
    cleanups.push(() => cancelAnimationFrame(frame));

    room.on(RoomEvent.TrackSubscribed, (track) => {
      if (track.kind !== Track.Kind.Audio) return;
      window.clearTimeout(unanswered);
      const speaker = track.attach();
      speaker.setAttribute("data-mts-voice-ignore", "");
      const sound = createAudioAnalyser(track as RemoteAudioTrack, {
        fftSize: 64,
        smoothingTimeConstant: 0.72,
      });
      cleanups.push(() => {
        speaker.remove();
        void sound.cleanup();
      });
      analysers.push(sound.analyser);
      if (!frame) paint();
      publish({ phase: "live" });
    });
    // A browser may hold the agent's voice back after a reload until the person taps.
    room.on(RoomEvent.AudioPlaybackStatusChanged, () =>
      publish({ needsTap: !room.canPlaybackAudio }),
    );
    // The caller is the one who hangs up, so either of these is a fault.
    room.on(RoomEvent.ParticipantDisconnected, (participant) => {
      if (participant.identity.startsWith("agent"))
        hangup("The agent had to leave the call. Try again in a moment.");
    });
    room.on(RoomEvent.Disconnected, () => {
      if (!leavingPage) hangup("The call was cut off. Try again in a moment.");
    });

    await room.connect(call.serverUrl, call.token);
    if (over) return;
    save(call);
    await room.localParticipant.setMicrophoneEnabled(true);
    await room.startAudio().catch(() => undefined);
    publish({ needsTap: !room.canPlaybackAudio });
  } catch (cause) {
    const name = cause instanceof Error ? cause.name : "";
    if (name === "NotAllowedError") hangup("Allow the microphone for this site, then call again.");
    else if (name === "NotFoundError") hangup("No microphone was found.");
    else
      hangup(
        cause instanceof Error && cause.message ? cause.message : "The call could not connect.",
      );
  }
}

const ACTION_METHODS: Record<string, string> = {
  read_screen: "mts.readScreen",
  point: "mts.point",
  click: "mts.click",
  submit_support_request: "mts.submitSupportRequest",
  type: "mts.type",
  search: "mts.search",
  scroll: "mts.scroll",
  control: "mts.control",
};

async function runBrowserUse(payload: Record<string, unknown>) {
  const action = typeof payload.action === "string" ? payload.action : "";
  if (action === "read") {
    return {
      baseUrl: `${window.location.origin}${PORTAL}`,
      screen: await voiceBrowser("mts.readScreen", "", (path) => navigateTo(path)),
    };
  }
  if (action !== "open") throw new Error("Use browser_use to open or read an MTS portal page.");

  const path = resolveVoicePortalUrl(String(payload.url ?? ""), window.location.origin);
  if (!path) throw new Error("I can only open known pages in this MTS portal.");
  return voiceBrowser(
    "mts.openPage",
    JSON.stringify({ path, task: "Open the page the customer requested" }),
    (nextPath) => navigateTo(nextPath),
  );
}

async function runPortalAction(
  session: InteractionWebRTCConnection,
  event: Extract<ServerEvent, { event_type: "function_call" }>,
) {
  const callId = event.call_id;
  const name = event.name;
  if (!callId || !name) throw new Error("Gemini returned an incomplete portal action.");
  try {
    if (name === "end_call") {
      hangUpCall();
      return;
    }

    const payload: Record<string, unknown> = { ...(event.arguments || {}) };
    let result: unknown;
    if (name === "browser_use") {
      result = await runBrowserUse(payload);
    } else {
      if (name !== "portal_action") throw new Error("That portal action is not available.");
      const action = typeof payload.action === "string" ? payload.action : "";
      const method = ACTION_METHODS[action];
      if (!method) throw new Error("Use browser_use for page navigation.");
      delete payload.action;
      if (action === "control") {
        payload.action = payload.control;
        delete payload.control;
      }
      result = await voiceBrowser(method, JSON.stringify(payload), (path) => navigateTo(path));
    }
    await session.send({
      event_type: "function_result",
      call_id: callId,
      name,
      is_error: false,
      result,
    });
  } catch (cause) {
    await session.send({
      event_type: "function_result",
      call_id: callId,
      name,
      is_error: true,
      result: { error: cause instanceof Error ? cause.message.slice(0, 200) : "The portal action failed." },
    });
  }
}

async function joinGemini(call: GeminiCall, rejoining: boolean) {
  let over = false;
  let session: InteractionWebRTCConnection | null = null;
  let media: MediaStream | null = null;
  const cleanups: (() => void)[] = [];
  const audio = document.createElement("audio");
  audio.autoplay = true;
  audio.setAttribute("data-mts-voice-ignore", "");
  audio.setAttribute("aria-hidden", "true");
  document.body.append(audio);
  cleanups.push(() => media?.getTracks().forEach((track) => track.stop()));
  cleanups.push(() => {
    audio.pause();
    audio.srcObject = null;
    audio.remove();
  });
  cleanups.push(() => releaseControl());

  const allowAudio = async () => {
    try {
      await audio.play();
      return true;
    } catch {
      return false;
    }
  };
  const hangup = (message = "") => {
    if (over) return;
    over = true;
    current = null;
    cleanups.forEach((cleanup) => cleanup());
    if (!leavingPage) save(null);
    publish({ phase: "idle", error: message, needsTap: false, rejoined: false });
  };
  current = { hangup, allowAudio };
  publish({ phase: "connecting", error: "", rejoined: rejoining });
  const unanswered = window.setTimeout(
    () =>
      hangup(
        rejoining
          ? "The call ended while the page reloaded. Call again."
          : "Sarah did not answer. Try again in a moment.",
      ),
    ANSWER_MS,
  );
  cleanups.push(() => window.clearTimeout(unanswered));

  try {
    const { GoogleGenAI, InteractionWebRTCTransport } = await import("@google/genai");
    media = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    });
    if (over) {
      media.getTracks().forEach((track) => track.stop());
      return;
    }
    const ai = new GoogleGenAI({
      apiKey: call.authToken,
      httpOptions: {
        apiVersion: call.apiVersion,
        baseUrl: `${window.location.origin}/api/gemini-live`,
      },
    });
    const transport = new InteractionWebRTCTransport({ mediaStream: media, audioElement: audio });
    session = await ai.interactions.connect(
      call.interactionId,
      { transport, api_version: call.apiVersion },
      { timeout_ms: 30_000 },
    );
    if (over) {
      await session.cancel().catch(() => undefined);
      return;
    }
    cleanups.push(() => {
      if (session) void session.cancel().catch(() => undefined);
    });
    save(call);
    void allowAudio().then((allowed) => publish({ needsTap: !allowed }));

    void (async () => {
      try {
        for await (const event of session!.receive()) {
          if (over) return;
          if (event.event_type === "function_call") {
            await runPortalAction(session!, event);
          } else if (event.event_type === "output.audio.start" || event.event_type === "media.active") {
            window.clearTimeout(unanswered);
            publish({ phase: "live" });
          } else if (event.event_type === "interaction.completed") {
            hangup();
            return;
          } else if (event.event_type === "error") {
            const error = "error" in event ? event.error : undefined;
            const message =
              error && typeof error === "object" && "message" in error
                ? String(error.message)
                : "Gemini ended the call unexpectedly.";
            hangup(message);
            return;
          }
        }
        if (!over) hangup("The call ended. Call Sarah again to continue.");
      } catch (cause) {
        if (!over) hangup(cause instanceof Error ? cause.message : "The call was interrupted.");
      }
    })();

    await session.send("Greet the customer as Sarah and ask how you can help.");
  } catch (cause) {
    const name = cause instanceof Error ? cause.name : "";
    if (name === "NotAllowedError") hangup("Allow the microphone for this site, then call again.");
    else if (name === "NotFoundError") hangup("No microphone was found.");
    else
      hangup(
        cause instanceof Error && cause.message ? cause.message : "The Gemini call could not connect.",
      );
  }
}

/** The tap a browser may need before it plays the agent's voice again. */
export async function allowCallAudio() {
  if (!current) return;
  if (current.room) {
    await current.room.startAudio().catch(() => undefined);
    publish({ needsTap: !current.room.canPlaybackAudio });
  } else if (current.allowAudio) {
    publish({ needsTap: !(await current.allowAudio()) });
  }
}

export function clearCallError() {
  publish({ error: "" });
}
