/**
 * Bridge between `tokens.css` and the canvas renderers.
 *
 * Canvas cannot use CSS custom properties, so every renderer reads the palette
 * through here once at construction (and again on `resize`). The fallbacks are
 * the authored values from tokens.css; they exist so a canvas is never blank if
 * a stylesheet has not applied yet, not as a second source of truth.
 */

import type { Tint } from "../types";

export interface Palette {
  bg: string;
  bgDeep: string;
  panel: string;
  panel2: string;
  raised: string;
  recess: string;
  edge: string;
  edgeStrong: string;
  bone: string;
  boneDim: string;
  text: string;
  textDim: string;
  textFaint: string;
  hazard: string;
  cyan: string;
  red: string;
  yellow: string;
  green: string;
  magenta: string;
  deckA: string;
  deckB: string;
  bandLow: string;
  bandMid: string;
  bandHigh: string;
  ledOff: string;
  gridBeat: string;
  gridBar: string;
}

const FALLBACK: Palette = {
  bg: "#0A0C0B",
  bgDeep: "#050706",
  panel: "#121614",
  panel2: "#181D1B",
  raised: "#242A27",
  recess: "#0C0F0E",
  edge: "rgba(232,230,222,0.14)",
  edgeStrong: "rgba(232,230,222,0.32)",
  bone: "#E8E6DE",
  boneDim: "#B9B7AC",
  text: "#E8E6DE",
  textDim: "#9AA09B",
  textFaint: "#5E6663",
  hazard: "#FF6A17",
  cyan: "#22E0E0",
  red: "#FF3B2F",
  yellow: "#F2D200",
  green: "#3DE04A",
  magenta: "#F048C6",
  deckA: "#FF6A17",
  deckB: "#22E0E0",
  bandLow: "#FF3B2F",
  bandMid: "#F2D200",
  bandHigh: "#22E0E0",
  ledOff: "#2A302D",
  gridBeat: "rgba(232,230,222,0.10)",
  gridBar: "rgba(232,230,222,0.28)",
};

const VAR_NAMES: Record<keyof Palette, string> = {
  bg: "--bg",
  bgDeep: "--bg-deep",
  panel: "--panel",
  panel2: "--panel-2",
  raised: "--raised",
  recess: "--recess",
  edge: "--edge",
  edgeStrong: "--edge-strong",
  bone: "--bone",
  boneDim: "--bone-dim",
  text: "--text",
  textDim: "--text-dim",
  textFaint: "--text-faint",
  hazard: "--hazard",
  cyan: "--cyan",
  red: "--red",
  yellow: "--yellow",
  green: "--green",
  magenta: "--magenta",
  deckA: "--deck-a",
  deckB: "--deck-b",
  bandLow: "--band-low",
  bandMid: "--band-mid",
  bandHigh: "--band-high",
  ledOff: "--led-off",
  gridBeat: "--grid-beat",
  gridBar: "--grid-bar",
};

let cached: Palette | null = null;

/** Reads the live palette. Cached; call `invalidatePalette()` after a theme change. */
export function palette(): Palette {
  if (cached) return cached;
  const style = getComputedStyle(document.documentElement);
  const out = {} as Palette;
  for (const key of Object.keys(VAR_NAMES) as (keyof Palette)[]) {
    const raw = style.getPropertyValue(VAR_NAMES[key]).trim();
    out[key] = raw || FALLBACK[key];
  }
  cached = out;
  return out;
}

export function invalidatePalette(): void {
  cached = null;
}

export function tintColor(tint: Tint | undefined, fallback: string): string {
  if (!tint) return fallback;
  const p = palette();
  switch (tint) {
    case "hazard":
      return p.hazard;
    case "cyan":
      return p.cyan;
    case "red":
      return p.red;
    case "yellow":
      return p.yellow;
    case "green":
      return p.green;
    case "magenta":
      return p.magenta;
    case "bone":
      return p.bone;
    default:
      return fallback;
  }
}

/**
 * Bumped whenever the layout could have changed, so the next `fitCanvas` call
 * re-derives each canvas box from CSS instead of trusting its pinned size.
 */
let layoutEpoch = 0;
const pinnedAt = new WeakMap<HTMLCanvasElement, number>();

window.addEventListener("resize", () => void layoutEpoch++, { passive: true });
window.addEventListener("orientationchange", () => void layoutEpoch++, { passive: true });

/**
 * Syncs a canvas backing store to its CSS box at device pixel ratio and returns
 * a context whose units are CSS pixels. Returns null when the canvas has no
 * usable box.
 *
 * A canvas's `width`/`height` attributes are also its *intrinsic* size, so the
 * naive "measure the element, write rect × devicePixelRatio" helper is a
 * feedback loop the moment a stylesheet leaves the box indefinite: on a retina
 * iPad it doubles the element every frame until the mixer walks off-screen.
 * Two defences here, because a control surface must never deform:
 *
 * 1. The measured box is pinned inline, so the backing store can no longer
 *    participate in layout at all. Steady-state frames are then a fixed point.
 * 2. When the layout epoch moves, the attributes are collapsed to 1×1 *before*
 *    re-measuring. If CSS really does size the canvas, that measurement is
 *    exact; if CSS does not, the result is a blank canvas rather than an
 *    amplifier — a visible bug instead of a catastrophic one.
 */
export function fitCanvas(
  canvas: HTMLCanvasElement,
): { ctx: CanvasRenderingContext2D; width: number; height: number; dpr: number } | null {
  if (pinnedAt.get(canvas) !== layoutEpoch) {
    pinnedAt.set(canvas, layoutEpoch);
    canvas.width = 1;
    canvas.height = 1;
    canvas.style.width = "";
    canvas.style.height = "";
  }
  const rect = canvas.getBoundingClientRect();
  const width = Math.round(rect.width);
  const height = Math.round(rect.height);
  if (width < 2 || height < 2) return null;
  const style = canvas.style;
  const cssWidth = `${width}px`;
  const cssHeight = `${height}px`;
  if (style.width !== cssWidth) style.width = cssWidth;
  if (style.height !== cssHeight) style.height = cssHeight;
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const pw = Math.round(width * dpr);
  const ph = Math.round(height * dpr);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  const ctx = canvas.getContext("2d", { alpha: true });
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, width, height, dpr };
}
