import type { Tint } from "../types";

/**
 * Looks up a node from the DOM shell in `index.html`.
 *
 * The shell is the integration contract, so a missing id is a build error, not
 * a runtime condition to recover from — failing loudly here beats a control
 * that silently never gets wired.
 */
export function el<T extends HTMLElement = HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing element #${id} — index.html is out of sync with main.ts`);
  // HTML carries no type information; the call site names the expected element.
  return found as T;
}

/** Writes text only when it changed. Called for every readout, every frame. */
export function setText(node: HTMLElement, value: string): void {
  if (node.textContent !== value) node.textContent = value;
}

export function setAttr(node: HTMLElement, name: string, value: string): void {
  if (node.getAttribute(name) !== value) node.setAttribute(name, value);
}

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins < 10 ? "0" : ""}${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

export function formatBpm(bpm: number): string {
  return bpm > 0 ? bpm.toFixed(1) : "---.-";
}

export function formatSigned(value: number, digits = 1): string {
  const sign = value > 0.0499 ? "+" : value < -0.0499 ? "−" : "";
  return `${sign}${Math.abs(value).toFixed(digits)}`;
}

const TOAST_LIFETIME = 2600;
const TOAST_FADE = 200;

let toastHost: HTMLElement | null = null;

/** `lifetime` is worth raising for anything the user has to read and act on. */
export function toast(message: string, tint: Tint = "bone", lifetime = TOAST_LIFETIME): void {
  toastHost ??= el("toasts");
  const node = document.createElement("div");
  node.className = "toast";
  node.dataset.tint = tint;
  const text = document.createElement("span");
  text.className = "toast__text";
  text.textContent = message;
  node.append(text);
  toastHost.append(node);
  // Keep the stack short; a flood of messages must not push the UI around.
  while (toastHost.children.length > 3) toastHost.firstElementChild?.remove();
  window.setTimeout(() => {
    node.dataset.leaving = "true";
    window.setTimeout(() => node.remove(), TOAST_FADE);
  }, Math.max(TOAST_FADE * 2, lifetime));
}
