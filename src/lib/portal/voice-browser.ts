/**
 * What the voice agent may do in the caller's browser during a call: read the
 * page, open portal pages, point at things, click, type, search and scroll. It
 * may submit a support request only after the customer explicitly asks.
 */

import {
  acquireControl,
  controlSnapshot,
  ensureAgentControl,
  finishTask,
  humanOverride,
  moveCursorTo,
  pauseControl,
  releaseControl,
  reportProgress,
} from "./voice-control";
import {
  isSupportRequestPath,
  PORTAL,
  VOICE_PAGES,
  resolveVoicePagePath,
} from "./voice-pages";
/** RPC answers are capped at 15 KB; stay well below. */
const MAX_ANSWER = 12_000;
const REF = "data-mts-ref";
const INTERACTIVE =
  'a[href], button, input, select, textarea, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="switch"], [contenteditable="true"]';

/** Buttons only the customer presses. */
const CUSTOMER_ONLY =
  /\b(confirm|place (the )?order|order now|pay( now)?|checkout|check out|submit (support request|ticket|order)|buy|purchase|cancel order|delete|remove|accept|decline|sign out|log ?out|save password)\b/i;

type Answer = Record<string, unknown>;
type Navigate = (path: string) => void | Promise<void>;

function clip(value: string, max: number) {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function findSupportSubmitButton(form: HTMLFormElement) {
  return Array.from(form.querySelectorAll<HTMLButtonElement>('button[type="submit"]')).find(
    (button) => {
      const label = clip(labelOf(button), 80).toLowerCase();
      return label === "submit support request" || /^submitting(?:…|\.\.\.)?$/.test(label);
    },
  );
}

function findSupportRequestForm() {
  if (!isSupportRequestPath(location.pathname))
    throw new Error("I can only submit a support request on the New Support Request page.");
  const form = Array.from(document.querySelectorAll<HTMLFormElement>("form")).find((candidate) =>
    findSupportSubmitButton(candidate),
  );
  if (!form) throw new Error("The support request form is not ready on this page.");
  const button = findSupportSubmitButton(form);
  if (!button) throw new Error("The support request submit button is not available.");
  return { form, button };
}

function missingSupportFields(form: HTMLFormElement) {
  const invalid = Array.from(
    form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
      "input, textarea, select",
    ),
  ).filter((element) => element.willValidate && !element.validity.valid);
  if (invalid[0]) {
    point(invalid[0]);
    invalid[0].reportValidity();
  }
  return invalid.map((element) => clip(labelOf(element), 80)).filter(Boolean);
}

function supportRequestReceived() {
  return Array.from(document.querySelectorAll("main h1, h1")).some(
    (heading) => clip(heading.textContent || "", 80).toLowerCase() === "request received",
  );
}

function insideCallWidget(element: Element) {
  return Boolean(element.closest('[aria-label="MTS Agent call"], [data-mts-voice-ignore]'));
}

function visible(element: Element) {
  const box = element.getBoundingClientRect();
  if (box.width === 0 && box.height === 0) return false;
  const style = getComputedStyle(element);
  return style.visibility !== "hidden" && style.display !== "none";
}

function labelOf(element: Element): string {
  const html = element as HTMLElement;
  const aria = element.getAttribute("aria-label") || "";
  if (aria) return aria;
  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy) {
    const text = labelledBy
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent || "")
      .join(" ");
    if (text.trim()) return text;
  }
  if (
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement
  ) {
    const forLabel = element.id
      ? document.querySelector(`label[for="${CSS.escape(element.id)}"]`)?.textContent
      : "";
    const wrapped = element.closest("label")?.textContent;
    const placeholder = "placeholder" in element ? element.placeholder : "";
    return forLabel || wrapped || placeholder || element.name || "";
  }
  return html.innerText || element.textContent || element.getAttribute("title") || "";
}

function roleOf(element: Element) {
  const explicit = element.getAttribute("role");
  if (explicit) return explicit;
  if (element instanceof HTMLInputElement)
    return element.type === "search" ? "search" : `input:${element.type || "text"}`;
  if (element instanceof HTMLTextAreaElement) return "textarea";
  if (element instanceof HTMLSelectElement) return "select";
  if (element instanceof HTMLAnchorElement) return "link";
  return element.tagName.toLowerCase();
}

function find(ref: unknown): HTMLElement {
  const value = String(ref ?? "").trim();
  const element = value
    ? document.querySelector<HTMLElement>(`[${REF}="${CSS.escape(value)}"]`)
    : null;
  if (!element || !document.contains(element))
    throw new Error("That item is no longer on screen. Read the screen again.");
  if (insideCallWidget(element))
    throw new Error("That is the call control, which the customer uses.");
  return element;
}

/** A soft ring and pointer on the element, so the customer sees where to look. */
function point(element: HTMLElement) {
  element.scrollIntoView({ behavior: "smooth", block: "center" });
  for (const type of ["pointerover", "mouseover", "mouseenter"]) {
    element.dispatchEvent(
      new MouseEvent(type, { bubbles: type !== "mouseenter", cancelable: true, view: window }),
    );
  }
  const ring = document.createElement("div");
  ring.setAttribute("data-mts-voice-ignore", "");
  ring.setAttribute("aria-hidden", "true");
  Object.assign(ring.style, {
    position: "fixed",
    pointerEvents: "none",
    zIndex: "2147483646",
    borderRadius: "12px",
    boxShadow: "0 0 0 3px #127e86, 0 0 0 9px rgba(18,126,134,0.25)",
    transition: "opacity 0.4s ease",
  });
  const place = () => {
    const box = element.getBoundingClientRect();
    Object.assign(ring.style, {
      left: `${box.left - 4}px`,
      top: `${box.top - 4}px`,
      width: `${box.width + 8}px`,
      height: `${box.height + 8}px`,
    });
  };
  place();
  document.body.append(ring);
  moveCursorTo(element);
  const timer = window.setInterval(place, 100);
  window.setTimeout(() => {
    ring.style.opacity = "0";
  }, 3600);
  window.setTimeout(() => {
    window.clearInterval(timer);
    ring.remove();
  }, 4200);
}

/** An open dialog takes over the page; the agent works inside it. */
function openDialog(): HTMLElement | null {
  const dialogs = Array.from(
    document.querySelectorAll<HTMLElement>(
      '[role="dialog"], [role="alertdialog"], dialog[open], [aria-modal="true"]',
    ),
  ).filter((element) => !insideCallWidget(element) && visible(element));
  return dialogs[dialogs.length - 1] || null;
}

function busy() {
  return Array.from(
    document.querySelectorAll('[aria-busy="true"], [role="progressbar"], .animate-spin'),
  ).some((element) => !insideCallWidget(element) && visible(element));
}

function problems(root: ParentNode) {
  const found = new Set<string>();
  for (const element of root.querySelectorAll(
    '[role="alert"], [aria-invalid="true"], [data-error], .text-red-600, .text-red-700, .text-danger',
  )) {
    if (insideCallWidget(element) || !visible(element)) continue;
    const field =
      element.getAttribute("aria-invalid") === "true"
        ? `${clip(labelOf(element), 60)}: invalid`
        : clip(element.textContent || "", 160);
    if (field) found.add(field);
    if (found.size >= 8) break;
  }
  return Array.from(found);
}

function tables(root: ParentNode) {
  return Array.from(root.querySelectorAll("table"))
    .filter((table) => !insideCallWidget(table) && visible(table))
    .slice(0, 3)
    .map((table) => {
      const header = Array.from(table.querySelectorAll("thead th, tr:first-child th")).map((cell) =>
        clip(cell.textContent || "", 40),
      );
      const rows = Array.from(table.querySelectorAll("tbody tr"))
        .slice(0, 15)
        .map((row) =>
          Array.from(row.querySelectorAll("td, th")).map((cell) =>
            clip(cell.textContent || "", 60),
          ),
        );
      return { header, rows, totalRows: table.querySelectorAll("tbody tr").length };
    });
}

/** Wait until the page stops loading (up to a few seconds) after an action. */
async function settle(limit = 5000) {
  const started = Date.now();
  await pause(250);
  while (busy() && Date.now() - started < limit) await pause(200);
}

function readScreen(): Answer {
  document.querySelectorAll(`[${REF}]`).forEach((element) => element.removeAttribute(REF));
  const items: Answer[] = [];
  let next = 1;
  const dialog = openDialog();
  const scope: ParentNode = dialog || document;
  for (const element of scope.querySelectorAll(INTERACTIVE)) {
    if (items.length >= 70) break;
    if (insideCallWidget(element) || !visible(element)) continue;
    const label = clip(labelOf(element), 80);
    const role = roleOf(element);
    if (!label && !role.startsWith("input")) continue;
    const ref = String(next++);
    element.setAttribute(REF, ref);
    const item: Answer = { ref, role, label };
    if (
      (element instanceof HTMLInputElement && element.type !== "password") ||
      element instanceof HTMLTextAreaElement
    ) {
      if (element.value) item.value = clip(element.value, 60);
    }
    if (element instanceof HTMLSelectElement)
      item.value = clip(element.selectedOptions[0]?.textContent || "", 60);
    if ((element as HTMLButtonElement).disabled) item.disabled = true;
    if (role.startsWith("button") || role === "button" || element.tagName === "BUTTON") {
      if (CUSTOMER_ONLY.test(label)) item.customerPresses = true;
    }
    items.push(item);
  }
  const main = dialog || document.querySelector("main") || document.body;
  const headings = Array.from(main.querySelectorAll("h1, h2, h3"))
    .filter((element) => !insideCallWidget(element) && visible(element))
    .map((element) => clip(element.textContent || "", 80))
    .filter(Boolean)
    .slice(0, 20);
  const answer: Answer = {
    url: location.pathname + location.search,
    title: document.title,
    headings,
    items,
    text: clip((main as HTMLElement).innerText || "", 4000),
    loading: busy(),
    problems: problems(main),
    tables: tables(main),
    control: controlSnapshot().state,
  };
  if (dialog)
    answer.dialog = clip(
      dialog.getAttribute("aria-label") ||
        dialog.querySelector("h1, h2, h3")?.textContent ||
        "open",
      80,
    );
  let json = JSON.stringify(answer);
  while (json.length > MAX_ANSWER && Array.isArray(answer.tables) && answer.tables.length) {
    (answer.tables as unknown[]).pop();
    json = JSON.stringify(answer);
  }
  while (json.length > MAX_ANSWER && String(answer.text).length > 200) {
    answer.text = clip(String(answer.text), Math.floor(String(answer.text).length * 0.7));
    json = JSON.stringify(answer);
  }
  return answer;
}

function setValue(element: HTMLElement, text: string) {
  if (element instanceof HTMLInputElement && element.type === "password")
    throw new Error("The customer types passwords themselves.");
  if (element instanceof HTMLSelectElement) {
    const option = Array.from(element.options).find(
      (item) =>
        item.textContent?.trim().toLowerCase() === text.trim().toLowerCase() || item.value === text,
    );
    if (!option)
      throw new Error(
        `No option "${text}". Options: ${Array.from(element.options)
          .map((item) => item.textContent?.trim())
          .join(", ")}`,
      );
    element.value = option.value;
  } else if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    const proto =
      element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, text);
  } else if (element.isContentEditable) {
    element.textContent = text;
  } else {
    throw new Error("That item does not take text.");
  }
  element.focus();
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

const pause = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

/** Run one agent request. Throws with text the agent can say back. */
export async function voiceBrowser(
  method: string,
  payload: string,
  navigate: Navigate,
): Promise<Answer> {
  let data: Record<string, unknown> = {};
  try {
    data = payload ? (JSON.parse(payload) as Record<string, unknown>) : {};
  } catch {
    throw new Error("The request was not readable.");
  }
  switch (method) {
    case "mts.readScreen":
      return readScreen();
    case "mts.control": {
      const action = String(data.action ?? "");
      const note = String(data.note ?? data.task ?? "").slice(0, 160);
      if (action === "take") return { control: (await acquireControl(note)).state };
      if (action === "progress") return { control: reportProgress(note).state };
      if (action === "pause") return { control: pauseControl(note).state };
      if (action === "complete") return { control: finishTask("completed", note).state };
      if (action === "fail") return { control: finishTask("failed", note).state };
      if (action === "release") return { control: releaseControl().state };
      if (action === "override") return { control: humanOverride().state };
      return { control: controlSnapshot().state };
    }
    case "mts.openPage":
    case "mts.openWebsite": {
      await ensureAgentControl(String(data.task ?? ""));
      let path = resolveVoicePagePath(String(data.page ?? "")) || "";
      const extra = String(data.path ?? "").trim();
      if (!path && extra.startsWith(`${PORTAL}`) && !extra.includes("..")) path = extra;
      if (!path) throw new Error(`Unknown page. Pages: ${Object.keys(VOICE_PAGES).join(", ")}`);
      await navigate(path);
      await settle();
      return { opened: path, screen: readScreen() };
    }
    case "mts.point": {
      const element = find(data.ref);
      point(element);
      return { pointed: clip(labelOf(element), 80) };
    }
    case "mts.click": {
      await ensureAgentControl();
      const element = find(data.ref);
      const label = clip(labelOf(element), 80);
      if (CUSTOMER_ONLY.test(label) && element.tagName !== "A") {
        point(element);
        return {
          pressed: false,
          label,
          note: "The customer presses this one themselves. It is highlighted; ask them to press it when they are ready.",
        };
      }
      point(element);
      await pause(400);
      element.click();
      await settle();
      return { clicked: label, screen: readScreen() };
    }
    case "mts.submitSupportRequest": {
      let { form, button } = findSupportRequestForm();
      await ensureAgentControl("Submit the support request");
      ({ form, button } = findSupportRequestForm());
      const missing = missingSupportFields(form);
      if (missing.length)
        return {
          submitted: false,
          missing,
          screen: readScreen(),
        };

      form.requestSubmit(button);
      const started = Date.now();
      await pause(300);
      while (Date.now() - started < 20_000 && !supportRequestReceived()) {
        const submitButton = Array.from(document.querySelectorAll<HTMLFormElement>("form"))
          .map(findSupportSubmitButton)
          .find((candidate) => candidate);
        if (
          !submitButton ||
          !submitButton.disabled ||
          !/^\s*submitting/i.test(submitButton.textContent || "")
        )
          break;
        await pause(200);
      }

      if (!supportRequestReceived()) {
        const error = Array.from(document.querySelectorAll<HTMLElement>('[role="alert"]'))
          .filter((element) => visible(element) && !insideCallWidget(element))
          .map((element) => clip(element.textContent || "", 200))
          .find(Boolean);
        throw new Error(
          error || "The page did not confirm the support request. Ask the customer to review the form.",
        );
      }
      return { submitted: true, screen: readScreen() };
    }
    case "mts.type": {
      await ensureAgentControl();
      const element = find(data.ref);
      moveCursorTo(element);
      await pause(350);
      setValue(element, String(data.text ?? "").slice(0, 2000));
      point(element);
      await settle(1500);
      return {
        typed: true,
        into: clip(labelOf(element), 80),
        problems: problems(element.closest("form") || document),
      };
    }
    case "mts.search": {
      const query = String(data.query ?? "")
        .trim()
        .slice(0, 120);
      if (!query) throw new Error("Say what to search for.");
      await ensureAgentControl();
      const box = Array.from(
        document.querySelectorAll<HTMLInputElement>(
          'input[type="search"], input[placeholder], input[aria-label]',
        ),
      )
        .filter((element) => !insideCallWidget(element) && visible(element))
        .find(
          (element) =>
            element.type === "search" ||
            /search|find|look/i.test(
              `${element.placeholder} ${element.getAttribute("aria-label") || ""}`,
            ),
        );
      if (!box)
        throw new Error("This page has no search box. Open the shop or tickets page first.");
      setValue(box, query);
      box.form?.requestSubmit?.();
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      point(box);
      await settle();
      return { searched: query, screen: readScreen() };
    }
    case "mts.scroll": {
      await ensureAgentControl();
      const direction = String(data.direction ?? "down");
      const amount = Math.round(window.innerHeight * 0.8);
      if (direction === "top") window.scrollTo({ top: 0, behavior: "smooth" });
      else if (direction === "bottom")
        window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
      else window.scrollBy({ top: direction === "up" ? -amount : amount, behavior: "smooth" });
      await pause(500);
      return { scrolled: direction, screen: readScreen() };
    }
    default:
      throw new Error("The page does not support that.");
  }
}

export const VOICE_BROWSER_METHODS = [
  "mts.control",
  "mts.readScreen",
  "mts.openPage",
  "mts.openWebsite",
  "mts.point",
  "mts.click",
  "mts.submitSupportRequest",
  "mts.type",
  "mts.search",
  "mts.scroll",
];
