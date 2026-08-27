/**
 * Kombine — touch-first control widgets.
 *
 * Every control speaks pointer events exclusively (Safari 17+ unifies touch,
 * pen and mouse there) and tracks exactly one pointer per widget, so two hands
 * can work two controls at once — the whole point of a DJ mixer. All DOM
 * writes go through cached references and compare against the last written
 * value, because `JogWheel.render` runs every animation frame.
 */

import type {
  ChangeHandler,
  DeckId,
  FaderOptions,
  JogOptions,
  JogState,
  KnobOptions,
  PadOptions,
  PadState,
  SegmentedOptions,
  Tint,
} from "../types";
import type { Palette } from "./tokens";
import { fitCanvas, palette } from "./tokens";

const SVG_NS = "http://www.w3.org/2000/svg";
const TWO_PI = Math.PI * 2;
const HALF_PI = Math.PI / 2;
/** Two pointerdowns inside this window reset a slider to its default. */
const DOUBLE_TAP_MS = 280;
/** Full slider range corresponds to this much pointer travel. */
const DRAG_RANGE_PX = 180;
/** Shift or a second finger scales knob sensitivity by this factor. */
const FINE_FACTOR = 0.25;
/** One platter revolution equals this much audio time (33⅓-style feel). */
const SECONDS_PER_REV = 1.8;
/** Platter (scratch) region ends at this fraction of the wheel radius. */
const PLATTER_FRACTION = 0.78;

/*
 * Knob gauge geometry, agreed with the stylesheet: the CSS rotates both
 * r=42 circles by 135°, so the dash run starts at 7:30 and sweeps 270°
 * clockwise. We only ever write `stroke-dasharray` on `.knob__arc`;
 * rotation, widths and colours belong to the CSS.
 */
const KNOB_CIRC_STR = "263.894"; // 2π·42
const KNOB_SWEEP_LEN = 197.9203; // 270° of that circumference
const KNOB_HALF_SWEEP = KNOB_SWEEP_LEN / 2; // 12 o'clock, for bipolar arcs
const KNOB_HALF_SWEEP_STR = KNOB_HALF_SWEEP.toFixed(3);
/** Cap rotation span: `--angle` runs −135°..+135°, 0° = notch straight up. */
const KNOB_CAP_SWEEP_DEG = 270;

const reduceMotionQuery: MediaQueryList | null =
  typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;

function prefersReducedMotion(): boolean {
  return reduceMotionQuery !== null && reduceMotionQuery.matches;
}

function div(className: string): HTMLDivElement {
  const el = document.createElement("div");
  el.className = className;
  return el;
}

function span(className: string, text = ""): HTMLSpanElement {
  const el = document.createElement("span");
  el.className = className;
  if (text) el.textContent = text;
  return el;
}

/** Attribute write that never touches the DOM when the value is unchanged. */
function setAttr(el: Element, name: string, value: string): void {
  if (el.getAttribute(name) !== value) el.setAttribute(name, value);
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/* ───────────────────────────── pointer helper ───────────────────────────── */

interface DragHandlers {
  /** Return false to reject the gesture (disabled control, dead zone). */
  start(e: PointerEvent): boolean | void;
  move?(e: PointerEvent): void;
  end?(): void;
  /** A second finger landed on an already-active widget (knob fine mode). */
  extraDown?(e: PointerEvent): void;
  extraUp?(): void;
}

/**
 * Single-pointer gesture tracker shared by all five widgets. Captures the
 * first pointer, mirrors activity into `data-active`, and ignores extra
 * pointers so a stray finger never hijacks a live control — except when the
 * widget opts into a second-finger hook (knob fine mode).
 */
class PointerDrag {
  private pointerId = -1;
  private extraId = -1;

  constructor(
    private readonly el: HTMLElement,
    private readonly h: DragHandlers,
  ) {
    el.addEventListener("pointerdown", this.onDown);
    el.addEventListener("pointermove", this.onMove);
    el.addEventListener("pointerup", this.onUp);
    el.addEventListener("pointercancel", this.onUp);
    el.addEventListener("lostpointercapture", this.onLost);
  }

  /** True while a second finger rests on the widget. */
  get fine(): boolean {
    return this.extraId !== -1;
  }

  destroy(): void {
    this.el.removeEventListener("pointerdown", this.onDown);
    this.el.removeEventListener("pointermove", this.onMove);
    this.el.removeEventListener("pointerup", this.onUp);
    this.el.removeEventListener("pointercancel", this.onUp);
    this.el.removeEventListener("lostpointercapture", this.onLost);
    this.pointerId = -1;
    this.extraId = -1;
  }

  private capture(id: number): void {
    // Safari can throw for a pointer that vanished between down and capture;
    // the gesture then simply continues uncaptured.
    try {
      this.el.setPointerCapture(id);
    } catch {
      /* noop */
    }
  }

  private onDown = (e: PointerEvent): void => {
    e.preventDefault();
    if (this.pointerId !== -1) {
      if (this.h.extraDown && this.extraId === -1 && e.pointerId !== this.pointerId) {
        this.extraId = e.pointerId;
        this.capture(e.pointerId);
        this.h.extraDown(e);
      }
      return;
    }
    if (this.h.start(e) === false) return;
    this.pointerId = e.pointerId;
    this.capture(e.pointerId);
    setAttr(this.el, "data-active", "true");
  };

  private onMove = (e: PointerEvent): void => {
    if (e.pointerId !== this.pointerId) return;
    this.h.move?.(e);
  };

  private onUp = (e: PointerEvent): void => {
    if (e.pointerId === this.extraId) {
      this.extraId = -1;
      this.h.extraUp?.();
      return;
    }
    if (e.pointerId !== this.pointerId) return;
    this.finish();
  };

  private onLost = (e: PointerEvent): void => {
    // Fires after a normal pointerup too; `finish` already cleared the id
    // then, so this only acts when capture was genuinely torn away.
    this.onUp(e);
  };

  private finish(): void {
    this.pointerId = -1;
    if (this.extraId !== -1) {
      this.extraId = -1;
      this.h.extraUp?.();
    }
    setAttr(this.el, "data-active", "false");
    this.h.end?.();
  }
}

/* ───────────────────────────── slider base ───────────────────────────── */

interface SliderInit {
  value: number;
  min?: number;
  max?: number;
  defaultValue?: number;
  step?: number;
  format?: (value: number) => string;
  onChange: ChangeHandler;
}

/**
 * Shared value/ARIA/keyboard/double-tap machinery for Knob and Fader.
 * Subclasses build their DOM, then call `initSlider()` once fields are ready.
 * Nothing here animates in JS, so there is no motion to reduce.
 */
abstract class SliderBase {
  readonly el: HTMLElement;
  protected readonly min: number;
  protected readonly max: number;
  protected readonly step: number | undefined;
  protected readonly defaultValue: number;
  protected readonly formatValue: (value: number) => string;
  protected _value: number;
  protected valueEl: HTMLElement | null = null;
  protected drag: PointerDrag | null = null;
  private readonly onChangeFn: ChangeHandler;
  private lastValueNow = "";
  private lastValueText = "";
  private lastDownAt = -1e9;

  protected constructor(el: HTMLElement, o: SliderInit, fallbackFormat: (value: number) => string) {
    this.el = el;
    this.min = o.min ?? 0;
    this.max = o.max ?? 1;
    this.step = o.step;
    this.defaultValue = o.defaultValue ?? o.value;
    this.formatValue = o.format ?? fallbackFormat;
    this.onChangeFn = o.onChange;
    this._value = 0;
    this._value = this.quantize(o.value);
  }

  get value(): number {
    return this._value;
  }

  setValue(v: number, silent = false): void {
    const q = this.quantize(v);
    if (q === this._value) return;
    this._value = q;
    this.paint();
    this.syncAria();
    if (!silent) this.onChangeFn(q, true);
  }

  destroy(): void {
    this.drag?.destroy();
    this.el.removeEventListener("keydown", this.onKey);
    this.el.remove();
  }

  protected abstract paint(): void;
  protected abstract dragStart(e: PointerEvent): boolean | void;
  protected abstract dragMove(e: PointerEvent): void;
  protected dragEnd(): void {
    /* subclasses may clean up gesture state */
  }

  protected initSlider(fine?: { extraDown(e: PointerEvent): void; extraUp(): void }): void {
    const el = this.el;
    el.setAttribute("role", "slider");
    el.tabIndex = 0;
    el.setAttribute("aria-valuemin", String(this.min));
    el.setAttribute("aria-valuemax", String(this.max));
    el.addEventListener("keydown", this.onKey);
    const handlers: DragHandlers = {
      start: this.handleStart,
      move: this.handleMove,
      end: this.handleEnd,
    };
    if (fine) {
      handlers.extraDown = fine.extraDown;
      handlers.extraUp = fine.extraUp;
    }
    this.drag = new PointerDrag(el, handlers);
    this.syncAria();
    this.paint();
  }

  protected quantize(v: number): number {
    const s = this.step;
    if (s !== undefined && s > 0) v = this.min + Math.round((v - this.min) / s) * s;
    // Kill float noise so aria-valuenow strings stay readable and stable.
    v = Math.round(v * 1e9) / 1e9;
    return clamp(v, this.min, this.max);
  }

  /** Live (non-commit) update while a pointer drags. */
  protected applyDrag(raw: number): void {
    const q = this.quantize(raw);
    if (q === this._value) return;
    this._value = q;
    this.paint();
    this.syncAria();
    this.onChangeFn(q, false);
  }

  protected syncAria(): void {
    const now = String(this._value);
    if (now !== this.lastValueNow) {
      this.el.setAttribute("aria-valuenow", now);
      this.lastValueNow = now;
    }
    const text = this.formatValue(this._value);
    if (text !== this.lastValueText) {
      this.el.setAttribute("aria-valuetext", text);
      if (this.valueEl) this.valueEl.textContent = text;
      this.lastValueText = text;
    }
  }

  private resetToDefault(): void {
    const q = this.quantize(this.defaultValue);
    if (q !== this._value) {
      this._value = q;
      this.paint();
      this.syncAria();
    }
    this.onChangeFn(q, true);
  }

  private handleStart = (e: PointerEvent): boolean | void => {
    // Double-tap is the sole reset affordance, so it must work on touch.
    if (e.timeStamp - this.lastDownAt < DOUBLE_TAP_MS) {
      this.lastDownAt = -1e9;
      this.resetToDefault();
    } else {
      this.lastDownAt = e.timeStamp;
    }
    return this.dragStart(e);
  };

  private handleMove = (e: PointerEvent): void => {
    this.dragMove(e);
  };

  private handleEnd = (): void => {
    this.dragEnd();
    this.onChangeFn(this._value, true);
  };

  private onKey = (e: KeyboardEvent): void => {
    const range = this.max - this.min;
    const step = this.step !== undefined && this.step > 0 ? this.step : range / 100;
    let v: number;
    switch (e.key) {
      case "ArrowUp":
      case "ArrowRight":
        v = this._value + step;
        break;
      case "ArrowDown":
      case "ArrowLeft":
        v = this._value - step;
        break;
      case "PageUp":
        v = this._value + range * 0.1;
        break;
      case "PageDown":
        v = this._value - range * 0.1;
        break;
      case "Home":
        v = this.min;
        break;
      case "End":
        v = this.max;
        break;
      default:
        return;
    }
    e.preventDefault();
    const q = this.quantize(v);
    if (q === this._value) return;
    this._value = q;
    this.paint();
    this.syncAria();
    this.onChangeFn(q, true);
  };
}

/* ───────────────────────────── Knob ───────────────────────────── */

export class Knob extends SliderBase {
  private readonly capEl: HTMLDivElement;
  private readonly arcEl: SVGCircleElement;
  private readonly labelEl: HTMLSpanElement;
  private readonly bipolar: boolean;
  private lastAngleStr = "";
  private lastDashStr = "";
  private raw = 0;
  private startX = 0;
  private startY = 0;
  private lastX = 0;
  private lastY = 0;
  private axis: "x" | "y" | null = null;

  constructor(o: KnobOptions) {
    const el = div(`knob knob--${o.size ?? "md"}`);
    super(el, o, (v) => v.toFixed(1));
    this.bipolar = o.bipolar ?? false;

    el.setAttribute("data-tint", o.tint ?? "bone");
    el.setAttribute("data-active", "false");
    el.setAttribute("data-modified", "false");
    el.setAttribute("data-fine", "false");
    el.setAttribute("aria-label", o.label);

    const well = div("knob__well");
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "knob__gauge");
    svg.setAttribute("viewBox", "0 0 100 100");
    svg.setAttribute("aria-hidden", "true");
    const track = document.createElementNS(SVG_NS, "circle");
    track.setAttribute("class", "knob__track");
    track.setAttribute("cx", "50");
    track.setAttribute("cy", "50");
    track.setAttribute("r", "42");
    const arc = document.createElementNS(SVG_NS, "circle");
    arc.setAttribute("class", "knob__arc");
    arc.setAttribute("cx", "50");
    arc.setAttribute("cy", "50");
    arc.setAttribute("r", "42");
    arc.setAttribute("stroke-dashoffset", "0");
    svg.append(track, arc);
    const cap = div("knob__cap");
    cap.style.setProperty("--angle", "0deg");
    cap.appendChild(span("knob__notch"));
    well.append(svg, cap);
    const label = span("knob__label", o.label);
    const value = span("knob__value mono");
    el.append(well, label, value);

    this.capEl = cap;
    this.arcEl = arc;
    this.labelEl = label;
    this.valueEl = value;

    this.initSlider({
      extraDown: () => setAttr(this.el, "data-fine", "true"),
      extraUp: () => setAttr(this.el, "data-fine", "false"),
    });
    o.mount.appendChild(el);
  }

  setLabel(s: string): void {
    this.labelEl.textContent = s;
    this.el.setAttribute("aria-label", s);
  }

  setTint(t: Tint): void {
    setAttr(this.el, "data-tint", t);
  }

  protected dragStart(e: PointerEvent): void {
    this.raw = this._value;
    this.startX = this.lastX = e.clientX;
    this.startY = this.lastY = e.clientY;
    this.axis = null;
  }

  protected dragMove(e: PointerEvent): void {
    const x = e.clientX;
    const y = e.clientY;
    if (this.axis === null) {
      const dx = x - this.startX;
      const dy = y - this.startY;
      // 4 px dead zone, then lock to the dominant axis for the whole gesture
      // so a knob in a tight row forgives sideways drags.
      if (dx * dx + dy * dy < 16) return;
      this.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
      this.lastX = this.startX;
      this.lastY = this.startY;
    }
    const fine = e.shiftKey || (this.drag !== null && this.drag.fine);
    setAttr(this.el, "data-fine", fine ? "true" : "false");
    const delta = this.axis === "x" ? x - this.lastX : this.lastY - y;
    this.lastX = x;
    this.lastY = y;
    if (delta === 0) return;
    const range = this.max - this.min;
    this.raw = clamp(
      this.raw + (delta / DRAG_RANGE_PX) * range * (fine ? FINE_FACTOR : 1),
      this.min,
      this.max,
    );
    this.applyDrag(this.raw);
  }

  protected override dragEnd(): void {
    setAttr(this.el, "data-fine", "false");
  }

  protected paint(): void {
    const range = this.max - this.min;
    const t = range > 0 ? (this._value - this.min) / range : 0;

    const angle = ((t - 0.5) * KNOB_CAP_SWEEP_DEG).toFixed(1) + "deg";
    if (angle !== this.lastAngleStr) {
      this.capEl.style.setProperty("--angle", angle);
      this.lastAngleStr = angle;
    }

    // CSS rotates the circle so its dash run starts at the −135° end of the
    // sweep. A leading zero-length dash plus a gap positions the bipolar run
    // so it grows outward from 12 o'clock in either direction.
    let dash: string;
    if (this.bipolar) {
      if (t >= 0.5) {
        const len = (t - 0.5) * 2 * KNOB_HALF_SWEEP;
        dash = "0 " + KNOB_HALF_SWEEP_STR + " " + len.toFixed(3) + " " + KNOB_CIRC_STR;
      } else {
        const len = (0.5 - t) * 2 * KNOB_HALF_SWEEP;
        const lead = KNOB_HALF_SWEEP - len;
        dash = "0 " + lead.toFixed(3) + " " + len.toFixed(3) + " " + KNOB_CIRC_STR;
      }
    } else {
      dash = (t * KNOB_SWEEP_LEN).toFixed(3) + " " + KNOB_CIRC_STR;
    }
    if (dash !== this.lastDashStr) {
      this.arcEl.setAttribute("stroke-dasharray", dash);
      this.lastDashStr = dash;
    }

    // Half a step of tolerance keeps the detent LED from flickering on
    // continuous knobs that hover around their default.
    const halfStep = (this.step !== undefined && this.step > 0 ? this.step : range / 100) / 2;
    setAttr(
      this.el,
      "data-modified",
      Math.abs(this._value - this.defaultValue) > halfStep ? "true" : "false",
    );
  }
}

/* ───────────────────────────── Fader ───────────────────────────── */

export class Fader extends SliderBase {
  private readonly trackEl: HTMLDivElement;
  private readonly capEl: HTMLDivElement;
  private readonly orient: "v" | "h";
  private readonly centred: boolean;
  private trackStart = 0;
  private trackSize = 0;
  private grabOffset = 0;
  private lastPosStr = "";
  private lastFillStr = "";

  constructor(o: FaderOptions) {
    const el = div(`fader fader--${o.orient}`);
    const min = o.min ?? 0;
    const max = o.max ?? 1;
    const range = max - min;
    super(el, o, (v) => Math.round(range > 0 ? ((v - min) / range) * 100 : 0) + "%");
    this.orient = o.orient;
    this.centred = o.centred ?? false;

    el.setAttribute("data-tint", o.tint ?? "bone");
    el.setAttribute("data-centred", this.centred ? "true" : "false");
    el.setAttribute("data-active", "false");
    el.setAttribute("aria-label", o.label ?? "LEVEL");

    if (o.label) el.appendChild(span("fader__label", o.label));
    const track = div("fader__track");
    const scale = div("fader__scale");
    scale.setAttribute("aria-hidden", "true");
    const fill = div("fader__fill");
    const cap = div("fader__cap");
    cap.appendChild(span("fader__grip"));
    track.append(scale, fill, cap);
    const value = span("fader__value mono");
    el.append(track, value);

    this.trackEl = track;
    this.capEl = cap;
    this.valueEl = value;

    this.initSlider();
    o.mount.appendChild(el);
  }

  protected dragStart(e: PointerEvent): boolean | void {
    const rect = this.trackEl.getBoundingClientRect();
    this.trackStart = this.orient === "v" ? rect.top : rect.left;
    this.trackSize = this.orient === "v" ? rect.height : rect.width;
    if (this.trackSize <= 0) return false;
    const target = e.target;
    if (target instanceof Node && this.capEl.contains(target)) {
      // Grabbing the cap drags with an offset so it never jumps under the
      // finger; tapping the bare track jumps the cap there (DJ behaviour).
      const capRect = this.capEl.getBoundingClientRect();
      const capCentre =
        this.orient === "v"
          ? capRect.top + capRect.height / 2
          : capRect.left + capRect.width / 2;
      this.grabOffset = (this.orient === "v" ? e.clientY : e.clientX) - capCentre;
    } else {
      this.grabOffset = 0;
      this.moveTo(e);
    }
  }

  protected dragMove(e: PointerEvent): void {
    this.moveTo(e);
  }

  private moveTo(e: PointerEvent): void {
    const p = (this.orient === "v" ? e.clientY : e.clientX) - this.grabOffset;
    let norm = (p - this.trackStart) / this.trackSize;
    if (this.orient === "v") norm = 1 - norm; // screen Y grows downward
    norm = clamp(norm, 0, 1);
    // Audible-detent snap DJs expect on pitch and crossfader centres.
    if (this.centred && Math.abs(norm - 0.5) < 0.03) norm = 0.5;
    this.applyDrag(this.min + norm * (this.max - this.min));
  }

  protected paint(): void {
    const range = this.max - this.min;
    const norm = range > 0 ? (this._value - this.min) / range : 0;
    const pos = norm.toFixed(4);
    if (pos !== this.lastPosStr) {
      this.trackEl.style.setProperty("--pos", pos);
      this.lastPosStr = pos;
    }
    const fill = (this.centred ? Math.abs(norm - 0.5) * 2 : norm).toFixed(4);
    if (fill !== this.lastFillStr) {
      this.trackEl.style.setProperty("--fill", fill);
      this.lastFillStr = fill;
    }
  }
}

/* ───────────────────────────── Pad ───────────────────────────── */

export class Pad {
  readonly el: HTMLButtonElement;
  private readonly labelEl: HTMLSpanElement;
  private readonly subEl: HTMLSpanElement;
  private readonly drag: PointerDrag;
  private readonly momentary: boolean;
  private readonly onDownFn: () => void;
  private readonly onUpFn: (() => void) | undefined;
  private readonly onHoldFn: (() => void) | undefined;
  private holdTimer = 0;
  private held = false;
  private flashUntil = 0;
  private flashRaf = 0;

  constructor(o: PadOptions) {
    const el = document.createElement("button");
    el.className = "pad";
    el.type = "button";
    el.setAttribute("data-tint", o.tint ?? "bone");
    el.setAttribute("data-flash", "false");
    el.setAttribute("data-active", "false");
    const led = span("pad__led");
    led.setAttribute("aria-hidden", "true");
    const label = span("pad__label", o.label);
    const sub = span("pad__sub mono", o.sub ?? "");
    el.append(led, label, sub);

    this.el = el;
    this.labelEl = label;
    this.subEl = sub;
    this.momentary = o.momentary ?? false;
    this.onDownFn = o.onDown;
    this.onUpFn = o.onUp;
    this.onHoldFn = o.onHold;

    this.setState(o.state ?? "idle");
    el.addEventListener("click", this.onClick);
    this.drag = new PointerDrag(el, {
      start: () => {
        if (this.el.disabled) return false;
        this.held = false;
        // Fire immediately on pointerdown — waiting for `click` is audible.
        if (this.onHoldFn) this.holdTimer = window.setTimeout(this.fireHold, 500);
        this.onDownFn();
      },
      end: () => {
        if (this.holdTimer !== 0) {
          clearTimeout(this.holdTimer);
          this.holdTimer = 0;
        }
        if (this.momentary && !this.held) this.onUpFn?.();
      },
    });
    o.mount.appendChild(el);
  }

  setState(s: PadState): void {
    setAttr(this.el, "data-state", s);
    setAttr(this.el, "aria-pressed", s === "active" || s === "armed" ? "true" : "false");
    this.el.disabled = s === "disabled";
  }

  setLabel(s: string): void {
    this.labelEl.textContent = s;
  }

  setSub(s: string): void {
    this.subEl.textContent = s;
  }

  flash(): void {
    // The blink is decorative; the LED state (`data-state`) carries meaning.
    if (prefersReducedMotion()) return;
    this.flashUntil = performance.now() + 90;
    setAttr(this.el, "data-flash", "true");
    if (this.flashRaf === 0) this.flashRaf = requestAnimationFrame(this.flashTick);
  }

  destroy(): void {
    if (this.holdTimer !== 0) clearTimeout(this.holdTimer);
    if (this.flashRaf !== 0) cancelAnimationFrame(this.flashRaf);
    this.drag.destroy();
    this.el.removeEventListener("click", this.onClick);
    this.el.remove();
  }

  private fireHold = (): void => {
    this.holdTimer = 0;
    this.held = true; // suppresses the momentary onUp and the trailing click
    this.onHoldFn?.();
  };

  private flashTick = (now: number): void => {
    if (now >= this.flashUntil) {
      this.flashRaf = 0;
      setAttr(this.el, "data-flash", "false");
    } else {
      this.flashRaf = requestAnimationFrame(this.flashTick);
    }
  };

  private onClick = (e: MouseEvent): void => {
    // detail 0 = keyboard activation; pointer paths already ran on pointerdown.
    if (e.detail !== 0) return;
    this.onDownFn();
    if (this.momentary) this.onUpFn?.();
  };
}

/* ───────────────────────────── Segmented ───────────────────────────── */

export class Segmented<T extends string = string> {
  readonly el: HTMLElement;
  private readonly optsEl: HTMLDivElement;
  private readonly buttons: HTMLButtonElement[] = [];
  private readonly values: T[] = [];
  private readonly onChangeFn: (value: T) => void;
  private _value: T;
  private index = -1;
  private disabled = false;

  constructor(o: SegmentedOptions<T>) {
    const el = div("seg");
    el.setAttribute("data-tint", o.tint ?? "bone");
    el.setAttribute("role", "radiogroup");
    if (o.label) {
      el.setAttribute("aria-label", o.label);
      el.appendChild(span("seg__label", o.label));
    }
    const opts = div("seg__opts");
    for (const opt of o.options) {
      const btn = document.createElement("button");
      btn.className = "seg__opt";
      btn.type = "button";
      btn.setAttribute("role", "radio");
      btn.setAttribute("aria-checked", "false");
      btn.setAttribute("data-value", opt.value);
      btn.tabIndex = -1;
      btn.textContent = opt.label;
      opts.appendChild(btn);
      this.buttons.push(btn);
      this.values.push(opt.value);
    }
    el.appendChild(opts);

    this.el = el;
    this.optsEl = opts;
    this.onChangeFn = o.onChange;
    this._value = o.value;
    const initial = this.values.indexOf(o.value);
    this.applyIndex(initial === -1 ? 0 : initial);

    opts.addEventListener("pointerdown", this.onPointerDown);
    opts.addEventListener("click", this.onClick);
    opts.addEventListener("keydown", this.onKey);
    o.mount.appendChild(el);
  }

  get value(): T {
    return this._value;
  }

  setValue(v: T, silent = false): void {
    const i = this.values.indexOf(v);
    if (i === -1 || i === this.index) return;
    this.applyIndex(i);
    if (!silent) this.onChangeFn(this._value);
  }

  setDisabled(d: boolean): void {
    this.disabled = d;
    setAttr(this.el, "aria-disabled", d ? "true" : "false");
    for (const btn of this.buttons) btn.disabled = d;
  }

  destroy(): void {
    this.optsEl.removeEventListener("pointerdown", this.onPointerDown);
    this.optsEl.removeEventListener("click", this.onClick);
    this.optsEl.removeEventListener("keydown", this.onKey);
    this.el.remove();
  }

  private applyIndex(i: number): void {
    const v = this.values[i];
    if (v === undefined) return;
    this.index = i;
    this._value = v;
    for (let k = 0; k < this.buttons.length; k++) {
      const btn = this.buttons[k];
      if (!btn) continue;
      const checked = k === i;
      setAttr(btn, "aria-checked", checked ? "true" : "false");
      btn.tabIndex = checked ? 0 : -1; // roving tabindex
    }
  }

  private select(i: number, focus: boolean): void {
    if (this.disabled || i === this.index) {
      if (focus) this.buttons[i]?.focus();
      return;
    }
    this.applyIndex(i);
    if (focus) this.buttons[i]?.focus();
    this.onChangeFn(this._value);
  }

  private onPointerDown = (e: PointerEvent): void => {
    const i = this.buttons.indexOf(e.target as HTMLButtonElement);
    if (i === -1) return;
    e.preventDefault();
    this.select(i, false);
  };

  private onClick = (e: MouseEvent): void => {
    if (e.detail !== 0) return; // keyboard Space/Enter only
    const i = this.buttons.indexOf(e.target as HTMLButtonElement);
    if (i === -1) return;
    this.select(i, false);
  };

  private onKey = (e: KeyboardEvent): void => {
    const n = this.buttons.length;
    if (n === 0) return;
    let next: number;
    switch (e.key) {
      case "ArrowRight":
      case "ArrowDown":
        next = (this.index + 1) % n;
        break;
      case "ArrowLeft":
      case "ArrowUp":
        next = (this.index - 1 + n) % n;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = n - 1;
        break;
      default:
        return;
    }
    e.preventDefault();
    this.select(next, true);
  };
}

/* ───────────────────────────── JogWheel ───────────────────────────── */

export class JogWheel {
  readonly el: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly timeEl: HTMLSpanElement;
  private readonly stateEl: HTMLSpanElement;
  private readonly staticLayer: HTMLCanvasElement;
  private readonly deck: DeckId;
  private readonly drag: PointerDrag;
  private readonly onGrabFn: () => void;
  private readonly onDragFn: (deltaSeconds: number, velocity: number) => void;
  private readonly onReleaseFn: () => void;
  private readonly onBendFn: (amount: number) => void;

  private ctx: CanvasRenderingContext2D | null = null;
  private pal: Palette;
  private tint: string;
  private width = 0;
  private height = 0;
  private cx = 0;
  private cy = 0;
  private rw = 0;
  private platterR = 0;

  // gesture state
  private mode: 0 | 1 | 2 = 0; // 0 idle, 1 scratch, 2 bend
  private gCx = 0;
  private gCy = 0;
  private lastPointerAngle = 0;
  private lastMoveT = 0;
  private vel = 0;
  private bendTotal = 0;

  // last-written DOM values (render runs every frame)
  private lastSec = 0;
  private lastStateText: string;
  private lastScratchAttr = "false";
  private lastPlayAttr = "false";

  constructor(o: JogOptions) {
    const el = div("jog");
    el.setAttribute("data-deck", o.deck);
    el.setAttribute("data-scratching", "false");
    el.setAttribute("data-playing", "false");
    const canvas = document.createElement("canvas");
    canvas.className = "jog__canvas";
    const hud = div("jog__hud");
    const time = span("jog__time mono", "0:00");
    const state = span("jog__state", "— —");
    hud.append(time, state);
    el.append(canvas, hud);

    this.el = el;
    this.canvas = canvas;
    this.timeEl = time;
    this.stateEl = state;
    this.deck = o.deck;
    this.onGrabFn = o.onGrab;
    this.onDragFn = o.onDrag;
    this.onReleaseFn = o.onRelease;
    this.onBendFn = o.onBend;
    this.lastStateText = "— —";
    this.staticLayer = document.createElement("canvas");
    this.pal = palette();
    this.tint = o.deck === "a" ? this.pal.deckA : this.pal.deckB;

    this.drag = new PointerDrag(el, {
      start: this.gestureStart,
      move: this.gestureMove,
      end: this.gestureEnd,
    });
    o.mount.appendChild(el);
    this.resize();
  }

  resize(): void {
    const fit = fitCanvas(this.canvas);
    if (!fit) return;
    this.ctx = fit.ctx;
    this.width = fit.width;
    this.height = fit.height;
    this.pal = palette();
    this.tint = this.deck === "a" ? this.pal.deckA : this.pal.deckB;
    this.cx = this.width / 2;
    this.cy = this.height / 2;
    this.rw = Math.min(this.width, this.height) / 2 - 2;
    this.platterR = this.rw * PLATTER_FRACTION;
    // The ring, ticks and platter shading never change between resizes, so
    // they are pre-rendered once and blitted per frame.
    this.staticLayer.width = this.canvas.width;
    this.staticLayer.height = this.canvas.height;
    const s = this.staticLayer.getContext("2d");
    if (!s) return;
    s.setTransform(fit.dpr, 0, 0, fit.dpr, 0, 0);
    this.paintStatic(s);
  }

  render(state: JogState): void {
    // Lazily size the canvas once layout exists (mount may start hidden).
    if (this.ctx === null) this.resize();
    const ctx = this.ctx;
    if (ctx !== null && this.rw > 0) {
      const { cx, cy, rw, platterR } = this;
      ctx.clearRect(0, 0, this.width, this.height);
      ctx.globalAlpha = state.loaded ? 1 : 0.35;
      ctx.drawImage(this.staticLayer, 0, 0, this.width, this.height);

      // Rotating platter marker; angle 0 points at 12 o'clock.
      const a = state.angle - HALF_PI;
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      const tipR = platterR - 6;
      ctx.beginPath();
      ctx.moveTo(cx + cos * platterR * 0.25, cy + sin * platterR * 0.25);
      ctx.lineTo(cx + cos * tipR, cy + sin * tipR);
      ctx.strokeStyle = this.tint;
      ctx.lineWidth = 4;
      ctx.lineCap = "round";
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx + cos * tipR, cy + sin * tipR, 3.5, 0, TWO_PI);
      ctx.fillStyle = this.tint;
      ctx.fill();

      if (state.loaded && state.duration > 0) {
        const p = clamp(state.position / state.duration, 0, 1);
        ctx.beginPath();
        ctx.arc(cx, cy, rw - 3, -HALF_PI, -HALF_PI + p * TWO_PI);
        ctx.strokeStyle = this.tint;
        ctx.lineWidth = 2.5;
        ctx.lineCap = "butt";
        ctx.stroke();
      }

      if (state.bend !== 0) {
        const sweep = clamp(state.bend, -1, 1) * (Math.PI / 3);
        const r = (platterR + rw) / 2;
        ctx.beginPath();
        if (sweep >= 0) ctx.arc(cx, cy, r, -HALF_PI, -HALF_PI + sweep);
        else ctx.arc(cx, cy, r, -HALF_PI + sweep, -HALF_PI);
        ctx.strokeStyle = this.pal.yellow;
        ctx.lineWidth = 5;
        ctx.lineCap = "butt";
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    // HUD text and attributes — written only when they actually change.
    const sec = state.position > 0 ? Math.floor(state.position) : 0;
    if (sec !== this.lastSec) {
      this.lastSec = sec;
      const m = (sec / 60) | 0;
      const s = sec % 60;
      this.timeEl.textContent = m + (s < 10 ? ":0" : ":") + s;
    }
    const label = !state.loaded
      ? "— —"
      : state.scratching
        ? "SCRATCH"
        : state.playing
          ? "PLAY"
          : "STOP";
    if (label !== this.lastStateText) {
      this.lastStateText = label;
      this.stateEl.textContent = label;
    }
    this.setScratchAttr(state.scratching);
    const playing = state.playing ? "true" : "false";
    if (playing !== this.lastPlayAttr) {
      this.lastPlayAttr = playing;
      this.el.setAttribute("data-playing", playing);
    }
  }

  destroy(): void {
    this.drag.destroy();
    this.ctx = null;
    this.el.remove();
  }

  private paintStatic(s: CanvasRenderingContext2D): void {
    const { cx, cy, rw, platterR } = this;
    const pal = this.pal;
    s.clearRect(0, 0, this.width, this.height);

    // Outer ring body with a chamfer read: light catches the upper-left
    // bevel, the lower-right edge falls into shadow.
    s.beginPath();
    s.arc(cx, cy, rw, 0, TWO_PI);
    s.fillStyle = pal.panel2;
    s.fill();
    s.lineWidth = 2;
    s.beginPath();
    s.arc(cx, cy, rw - 1, Math.PI * 0.75, Math.PI * 1.75);
    s.strokeStyle = pal.edgeStrong;
    s.stroke();
    s.beginPath();
    s.arc(cx, cy, rw - 1, Math.PI * -0.25, Math.PI * 0.75);
    s.strokeStyle = pal.bgDeep;
    s.stroke();

    // Tick marks every 15°, brighter on the quadrants.
    const tickInner = platterR + 3;
    const tickOuter = rw - 5;
    for (let i = 0; i < 24; i++) {
      const a = (i * 15 * Math.PI) / 180;
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      const major = i % 6 === 0;
      s.beginPath();
      s.moveTo(cx + cos * tickInner, cy + sin * tickInner);
      s.lineTo(cx + cos * tickOuter, cy + sin * tickOuter);
      s.strokeStyle = pal.bone;
      s.globalAlpha = major ? 0.55 : 0.16;
      s.lineWidth = major ? 2 : 1;
      s.stroke();
    }
    s.globalAlpha = 1;

    // Platter: worn matte disc, lit from the upper left.
    const g = s.createRadialGradient(
      cx - platterR * 0.3,
      cy - platterR * 0.3,
      platterR * 0.1,
      cx,
      cy,
      platterR,
    );
    g.addColorStop(0, pal.raised);
    g.addColorStop(1, pal.recess);
    s.beginPath();
    s.arc(cx, cy, platterR, 0, TWO_PI);
    s.fillStyle = g;
    s.fill();
    s.beginPath();
    s.arc(cx, cy, platterR, 0, TWO_PI);
    s.strokeStyle = pal.edge;
    s.lineWidth = 1;
    s.stroke();
    s.beginPath();
    s.arc(cx, cy, platterR * 0.18, 0, TWO_PI);
    s.fillStyle = pal.recess;
    s.fill();
  }

  private setScratchAttr(on: boolean): void {
    const v = on ? "true" : "false";
    if (v !== this.lastScratchAttr) {
      this.lastScratchAttr = v;
      this.el.setAttribute("data-scratching", v);
    }
  }

  private gestureStart = (e: PointerEvent): boolean | void => {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    this.gCx = rect.left + rect.width / 2;
    this.gCy = rect.top + rect.height / 2;
    const wheelR = Math.min(rect.width, rect.height) / 2;
    const dx = e.clientX - this.gCx;
    const dy = e.clientY - this.gCy;
    const r = Math.hypot(dx, dy);
    if (r > wheelR) return false;
    this.lastPointerAngle = Math.atan2(dy, dx);
    this.lastMoveT = e.timeStamp;
    if (r < wheelR * PLATTER_FRACTION) {
      this.mode = 1;
      this.vel = 0;
      this.setScratchAttr(true);
      this.onGrabFn();
    } else {
      this.mode = 2;
      this.bendTotal = 0;
    }
  };

  private gestureMove = (e: PointerEvent): void => {
    if (this.mode === 0) return;
    const a = Math.atan2(e.clientY - this.gCy, e.clientX - this.gCx);
    let d = a - this.lastPointerAngle;
    if (d > Math.PI) d -= TWO_PI;
    else if (d < -Math.PI) d += TWO_PI;
    this.lastPointerAngle = a;
    if (this.mode === 1) {
      // Clockwise finger motion (atan2 grows with y-down screen coords) is
      // forward audio, exactly like a record.
      const seconds = (d / TWO_PI) * SECONDS_PER_REV;
      const dt = (e.timeStamp - this.lastMoveT) / 1000;
      this.lastMoveT = e.timeStamp;
      if (dt > 0) {
        // Audio-seconds per real-second is already the signed ratio to
        // nominal speed; smooth it so jittery touches don't zipper.
        const raw = seconds / dt;
        this.vel += (raw - this.vel) * 0.35;
      }
      this.onDragFn(seconds, this.vel);
    } else {
      this.bendTotal += d;
      this.onBendFn(clamp(this.bendTotal / (Math.PI / 3), -1, 1));
    }
  };

  private gestureEnd = (): void => {
    if (this.mode === 1) {
      this.setScratchAttr(false);
      this.onReleaseFn();
    } else if (this.mode === 2) {
      this.onBendFn(0);
    }
    this.mode = 0;
  };
}
