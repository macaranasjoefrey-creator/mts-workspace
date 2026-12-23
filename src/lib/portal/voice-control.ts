/**
 * Tracks the agent's browser task during a voice call. The person can continue
 * using the page while the agent works, or stop it with Escape or a spoken
 * request; the task state resets when work ends or the call drops.
 */

export type ControlState =
  | "USER_CONTROLLED"
  | "AGENT_ACQUIRING_CONTROL"
  | "AGENT_CONTROLLED"
  | "AGENT_PAUSED"
  | "HUMAN_OVERRIDE"
  | "TASK_COMPLETED"
  | "TASK_FAILED";

export type ControlSnapshot = {
  state: ControlState;
  task: string;
  progress: string;
  since: number;
};

/** States in which the agent is actively working on a browser task. */
export const AGENT_DRIVING: ReadonlySet<ControlState> = new Set([
  "AGENT_ACQUIRING_CONTROL",
  "AGENT_CONTROLLED",
]);
/** States in which the agent must not act until the person lets it. */
export const PERSON_HOLDS: ReadonlySet<ControlState> = new Set(["AGENT_PAUSED", "HUMAN_OVERRIDE"]);

const ALLOWED: Record<ControlState, ControlState[]> = {
  USER_CONTROLLED: ["AGENT_ACQUIRING_CONTROL"],
  AGENT_ACQUIRING_CONTROL: ["AGENT_CONTROLLED", "HUMAN_OVERRIDE", "TASK_FAILED", "USER_CONTROLLED"],
  AGENT_CONTROLLED: [
    "AGENT_PAUSED",
    "HUMAN_OVERRIDE",
    "TASK_COMPLETED",
    "TASK_FAILED",
    "USER_CONTROLLED",
  ],
  AGENT_PAUSED: ["AGENT_ACQUIRING_CONTROL", "HUMAN_OVERRIDE", "TASK_FAILED", "USER_CONTROLLED"],
  HUMAN_OVERRIDE: ["AGENT_ACQUIRING_CONTROL", "USER_CONTROLLED"],
  TASK_COMPLETED: ["USER_CONTROLLED", "AGENT_ACQUIRING_CONTROL"],
  TASK_FAILED: ["USER_CONTROLLED", "AGENT_ACQUIRING_CONTROL"],
};

/** Whether the machine may move from one state to another. Pure, for tests. */
export function canMove(from: ControlState, to: ControlState) {
  return from === to || ALLOWED[from].includes(to);
}

let snapshot: ControlSnapshot = {
  state: "USER_CONTROLLED",
  task: "",
  progress: "",
  since: Date.now(),
};
const listeners = new Set<() => void>();
let settleTimer = 0;

export function controlSnapshot() {
  return snapshot;
}

export function subscribeControl(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publish(next: Partial<ControlSnapshot> & { state: ControlState }) {
  if (!canMove(snapshot.state, next.state)) {
    throw new Error(`Control cannot go from ${snapshot.state} to ${next.state}.`);
  }
  window.clearTimeout(settleTimer);
  snapshot = {
    ...snapshot,
    ...next,
    since: next.state === snapshot.state ? snapshot.since : Date.now(),
  };
  listeners.forEach((listener) => listener());
  if (!AGENT_DRIVING.has(snapshot.state)) hideCursor();
  // A finished task shows its result briefly, then the page is the person's again.
  if (snapshot.state === "TASK_COMPLETED" || snapshot.state === "TASK_FAILED") {
    settleTimer = window.setTimeout(
      () => publish({ state: "USER_CONTROLLED", task: "", progress: "" }),
      4000,
    );
  }
}

/**
 * The agent takes the page for a task. Called explicitly only after the person
 * asked for it, so it also resumes after a pause or an override.
 */
export async function acquireControl(task: string) {
  if (AGENT_DRIVING.has(snapshot.state)) {
    if (task) publish({ state: snapshot.state, task });
    return snapshot;
  }
  publish({
    state: "AGENT_ACQUIRING_CONTROL",
    task: task || snapshot.task || "Working on your request",
    progress: "",
  });
  await new Promise((resolve) => window.setTimeout(resolve, 350));
  if (snapshot.state !== "AGENT_ACQUIRING_CONTROL") throw new Error("The customer kept control.");
  publish({ state: "AGENT_CONTROLLED" });
  return snapshot;
}

/** The agent may act while its task is active, unless the person paused or stopped it. */
export async function ensureAgentControl(task = "") {
  if (PERSON_HOLDS.has(snapshot.state)) {
    throw new Error(
      snapshot.state === "HUMAN_OVERRIDE"
        ? "The customer has taken control. Stop, and ask whether they want you to continue."
        : "You paused. Ask the customer before continuing.",
    );
  }
  if (!AGENT_DRIVING.has(snapshot.state)) await acquireControl(task);
}

export function reportProgress(progress: string) {
  if (!AGENT_DRIVING.has(snapshot.state)) return snapshot;
  publish({ state: snapshot.state, progress: progress.slice(0, 160) });
  return snapshot;
}

export function pauseControl(note = "") {
  if (AGENT_DRIVING.has(snapshot.state))
    publish({ state: "AGENT_PAUSED", progress: note.slice(0, 160) });
  return snapshot;
}

export function finishTask(outcome: "completed" | "failed", summary = "") {
  if (snapshot.state === "USER_CONTROLLED") return snapshot;
  if (snapshot.state === "HUMAN_OVERRIDE") return releaseControl();
  publish({
    state: outcome === "completed" ? "TASK_COMPLETED" : "TASK_FAILED",
    progress: summary.slice(0, 160),
  });
  return snapshot;
}

/** The person explicitly stops the agent: Escape or asking it to stop. */
export function humanOverride() {
  if (snapshot.state === "USER_CONTROLLED" || snapshot.state === "HUMAN_OVERRIDE") return snapshot;
  publish({ state: "HUMAN_OVERRIDE", progress: "You have control." });
  return snapshot;
}

/** Hand the page back without a result: the agent let go, or the call ended. */
export function releaseControl() {
  if (snapshot.state === "USER_CONTROLLED") return snapshot;
  publish({ state: "USER_CONTROLLED", task: "", progress: "" });
  return snapshot;
}

// The agent's cursor: one pointer that glides between the things it works on.
let cursor: HTMLDivElement | null = null;

export function moveCursorTo(element: Element) {
  if (typeof document === "undefined") return;
  if (!cursor) {
    cursor = document.createElement("div");
    cursor.setAttribute("data-mts-voice-ignore", "");
    cursor.setAttribute("aria-hidden", "true");
    cursor.innerHTML =
      '<svg width="26" height="26" viewBox="0 0 24 24"><path d="M4 2l16 9.5-7 1.6-3.6 6.4z" fill="#127e86" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>';
    Object.assign(cursor.style, {
      position: "fixed",
      left: `${window.innerWidth / 2}px`,
      top: `${window.innerHeight / 2}px`,
      zIndex: "2147483647",
      pointerEvents: "none",
      transition:
        "left 0.55s cubic-bezier(.2,.8,.2,1), top 0.55s cubic-bezier(.2,.8,.2,1), opacity 0.3s ease",
      filter: "drop-shadow(0 2px 4px rgba(0,0,0,0.3))",
    });
    document.body.append(cursor);
  }
  const box = element.getBoundingClientRect();
  cursor.style.opacity = "1";
  cursor.style.left = `${Math.round(box.left + Math.min(box.width * 0.6, box.width - 4))}px`;
  cursor.style.top = `${Math.round(box.top + Math.min(box.height * 0.6, box.height - 4))}px`;
}

function hideCursor() {
  if (cursor) cursor.style.opacity = "0";
}
