/**
 * Canvas renderers: scrolling 3-band waveform, full-track overview strip,
 * segmented VU meter and the phase/beatmatch meter.
 *
 * Hot-path discipline: palettes are read at construction and `resize()` only,
 * offscreen caches and scratch buffers are (re)built in `resize()` only, and
 * steady-state `render()` calls allocate nothing but numbers — paths are
 * batched with `beginPath`/`fill`, never one fill per column.
 */

import type {
  BandPeaks,
  DeckId,
  LevelFrame,
  PhaseFrame,
  Tint,
  WaveFrame,
} from "../types";
import type { Palette } from "./tokens";
import { fitCanvas, palette, tintColor } from "./tokens";

const MONO_9 = '600 9px "JetBrains Mono", monospace';
const MONO_10 = '600 10px "JetBrains Mono", monospace';
const MONO_11 = '700 11px "JetBrains Mono", monospace';

/** Pre-built digit strings so the beat grid and cue flags never allocate text. */
const NUMS = ["1", "2", "3", "4", "5", "6", "7", "8"] as const;

/** Hot cue colours by slot index, cycling. */
const CUE_TINTS: Tint[] = ["hazard", "cyan", "yellow", "green"];

function deckTint(p: Palette, deck: DeckId): string {
  return deck === "a" ? p.deckA : p.deckB;
}

/**
 * Max of `arr` over integer buckets [i0, i1]; linear interpolation when the
 * range collapses below one bucket, so a zoomed-in waveform stays smooth
 * instead of going blocky.
 */
function sampleBand(arr: Float32Array, b0: number, b1: number, count: number): number {
  if (b1 < 0 || b0 >= count) return 0;
  if (b1 - b0 >= 1) {
    const i0 = Math.max(0, Math.floor(b0));
    const i1 = Math.min(count - 1, Math.floor(b1));
    let v = 0;
    for (let i = i0; i <= i1; i++) {
      const s = arr[i] ?? 0;
      if (s > v) v = s;
    }
    return v;
  }
  const b = Math.max(0, Math.min(count - 1.001, (b0 + b1) / 2));
  const i = Math.floor(b);
  const frac = b - i;
  const a = arr[i] ?? 0;
  const n = arr[i + 1] ?? a;
  return a + (n - a) * frac;
}

/* ───────────────────────────── ScrollWave ───────────────────────────── */

/** Relative band heights: lows dominate so a kick reads as a red pillar. */
const LOW_SCALE = 1;
const MID_SCALE = 0.78;
const HIGH_SCALE = 0.55;

export class ScrollWave {
  private readonly canvas: HTMLCanvasElement;
  private readonly deck: DeckId;
  private p: Palette;
  /** Strided scratch: [low × cap | mid × cap | high × cap], device-pixel columns. */
  private cols: Float32Array;
  private capacity: number;
  private pastShade: CanvasGradient | null = null;
  private shadeWidth = 0;

  constructor(canvas: HTMLCanvasElement, deck: DeckId) {
    this.canvas = canvas;
    this.deck = deck;
    this.p = palette();
    this.capacity = 0;
    this.cols = new Float32Array(0);
    this.resize();
  }

  resize(): void {
    this.p = palette();
    const fit = fitCanvas(this.canvas);
    if (!fit) return;
    const pw = Math.round(fit.width * fit.dpr);
    if (pw > this.capacity) {
      this.capacity = pw;
      this.cols = new Float32Array(pw * 3);
    }
    // The past-side shade always spans exactly the left half (playhead is fixed
    // at 50%), so the gradient only depends on width.
    this.pastShade = fit.ctx.createLinearGradient(0, 0, fit.width / 2, 0);
    this.pastShade.addColorStop(0, "rgba(5,7,6,0.55)");
    this.pastShade.addColorStop(1, "rgba(5,7,6,0)");
    this.shadeWidth = fit.width;
  }

  timeAtClientX(clientX: number, f: WaveFrame): number {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width < 1) return f.position;
    const ratio = (clientX - rect.left) / rect.width;
    return f.position + (ratio - 0.5) * f.secondsPerScreen;
  }

  render(f: WaveFrame): void {
    const fit = fitCanvas(this.canvas);
    if (!fit) return;
    const { ctx, width, height, dpr } = fit;
    const p = this.p;

    // Recessed substrate.
    ctx.fillStyle = p.recess;
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = p.edge;
    ctx.fillRect(0, 0, width, 1);
    ctx.fillRect(0, height - 1, width, 1);

    if (!f.peaks) {
      ctx.fillStyle = p.edge;
      ctx.fillRect(0, height / 2, width, 1);
      ctx.fillStyle = p.textFaint;
      ctx.font = MONO_10;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("LOAD A TRACK", width / 2, height / 2 - 10);
      return;
    }

    const sps = f.secondsPerScreen;
    const tLeft = f.position - sps / 2;
    const tRight = f.position + sps / 2;
    const pxPerSec = width / sps;

    // Beat grid, under the waveform so the "lighter" bands glow over it.
    if (f.bpm > 0) {
      const beatDur = 60 / f.bpm;
      const beatPx = beatDur * pxPerSec;
      if (beatPx >= 4) {
        const first = Math.ceil((tLeft - f.beatOffset) / beatDur);
        const last = Math.floor((tRight - f.beatOffset) / beatDur);
        const showNums = beatPx > 24;
        if (showNums) {
          ctx.font = MONO_9;
          ctx.textAlign = "left";
          ctx.textBaseline = "top";
        }
        for (let n = first; n <= last; n++) {
          const t = f.beatOffset + n * beatDur;
          const x = Math.round((t - tLeft) * pxPerSec);
          const inBar = ((n % 4) + 4) % 4;
          if (inBar === 0) {
            ctx.fillStyle = p.gridBar;
            ctx.fillRect(x, 0, 1, height);
          } else {
            ctx.fillStyle = p.gridBeat;
            ctx.fillRect(x, height * 0.18, 1, height * 0.64);
          }
          if (showNums) {
            ctx.fillStyle = inBar === 0 ? p.textDim : p.textFaint;
            const label = NUMS[inBar];
            if (label) ctx.fillText(label, x + 3, 2);
          }
        }
      }
    }

    // ── Bands, in device pixels for a crisp 1-px column raster ──
    const pk = f.peaks;
    const pw = this.canvas.width;
    const ph = this.canvas.height;
    const cap = this.capacity;
    const cols = this.cols;
    const nCols = Math.min(pw, cap);
    const tPerCol = sps / pw;
    const spb = pk.secondsPerBucket;
    for (let x = 0; x < nCols; x++) {
      const t = tLeft + (x + 0.5) * tPerCol;
      if (t < 0 || t > f.duration) {
        cols[x] = 0;
        cols[cap + x] = 0;
        cols[cap * 2 + x] = 0;
        continue;
      }
      const b0 = (t - tPerCol / 2) / spb;
      const b1 = (t + tPerCol / 2) / spb;
      cols[x] = sampleBand(pk.low, b0, b1, pk.count);
      cols[cap + x] = sampleBand(pk.mid, b0, b1, pk.count);
      cols[cap * 2 + x] = sampleBand(pk.high, b0, b1, pk.count);
    }

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    // 12 CSS px of headroom keeps beat numbers and cue flags off the peaks.
    const amp = ph / 2 - 12 * dpr;
    const cy = ph / 2;
    ctx.globalCompositeOperation = "lighter";
    this.drawBand(ctx, cols, 0, nCols, cy, amp * LOW_SCALE, p.bandLow);
    this.drawBand(ctx, cols, cap, nCols, cy, amp * MID_SCALE, p.bandMid);
    this.drawBand(ctx, cols, cap * 2, nCols, cy, amp * HIGH_SCALE, p.bandHigh);
    ctx.globalCompositeOperation = "source-over";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Loop region.
    if (f.loop.enabled) {
      const x0 = (f.loop.start - tLeft) * pxPerSec;
      const x1 = (f.loop.end - tLeft) * pxPerSec;
      if (x1 > 0 && x0 < width) {
        ctx.globalAlpha = 0.12;
        ctx.fillStyle = p.yellow;
        ctx.fillRect(Math.max(0, x0), 0, Math.min(width, x1) - Math.max(0, x0), height);
        ctx.globalAlpha = 1;
        ctx.fillStyle = p.yellow;
        if (x0 >= -2 && x0 <= width) ctx.fillRect(Math.round(x0) - 1, 0, 2, height);
        if (x1 >= 0 && x1 <= width + 2) ctx.fillRect(Math.round(x1) - 1, 0, 2, height);
      }
    }

    // Hot cue markers with numbered flags.
    ctx.font = MONO_9;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (let i = 0; i < f.cues.length; i++) {
      const cue = f.cues[i];
      if (cue == null) continue;
      const x = Math.round((cue - tLeft) * pxPerSec);
      if (x < -6 || x > width + 6) continue;
      const colour = tintColor(CUE_TINTS[i % CUE_TINTS.length], p.bone);
      ctx.fillStyle = colour;
      ctx.globalAlpha = 0.9;
      ctx.fillRect(x - 1, 0, 2, height);
      ctx.globalAlpha = 1;
      ctx.fillRect(x - 1, 0, 11, 11);
      const label = NUMS[i];
      if (label) {
        ctx.fillStyle = p.bgDeep;
        ctx.fillText(label, x + 4.5, 6);
      }
    }

    // Past-side shade, then the fixed playhead.
    if (this.pastShade && this.shadeWidth === width) {
      ctx.fillStyle = this.pastShade;
      ctx.fillRect(0, 0, width / 2, height);
    }
    const cx = width / 2;
    ctx.fillStyle = deckTint(p, this.deck);
    ctx.fillRect(cx - 1, 0, 2, height);
    ctx.fillStyle = p.bone;
    ctx.fillRect(cx - 0.5, 0, 1, height);
    if (f.master) {
      // Tempo master: square caps on the playhead, an LED-like accent.
      ctx.fillStyle = deckTint(p, this.deck);
      ctx.fillRect(cx - 3, 0, 6, 3);
      ctx.fillRect(cx - 3, height - 3, 6, 3);
    }

    // Second ticks along the bottom edge — orientation without label churn.
    if (pxPerSec >= 6) {
      const s0 = Math.max(0, Math.ceil(tLeft));
      const s1 = Math.min(Math.ceil(f.duration), Math.floor(tRight));
      for (let s = s0; s <= s1; s++) {
        const x = Math.round((s - tLeft) * pxPerSec);
        const major = s % 5 === 0;
        ctx.fillStyle = major ? p.edgeStrong : p.edge;
        ctx.fillRect(x, height - (major ? 7 : 4), 1, major ? 7 : 4);
      }
    }
  }

  private drawBand(
    ctx: CanvasRenderingContext2D,
    cols: Float32Array,
    offset: number,
    nCols: number,
    cy: number,
    amp: number,
    colour: string,
  ): void {
    ctx.fillStyle = colour;
    ctx.beginPath();
    for (let x = 0; x < nCols; x++) {
      const v = cols[offset + x] ?? 0;
      if (v < 0.004) continue;
      const h = Math.max(0.5, v * amp);
      ctx.rect(x, cy - h, 1, h * 2);
    }
    ctx.fill();
  }

  destroy(): void {
    this.cols = new Float32Array(0);
    this.capacity = 0;
    this.pastShade = null;
  }
}

/* ───────────────────────────── OverviewWave ───────────────────────────── */

export class OverviewWave {
  private readonly canvas: HTMLCanvasElement;
  private readonly deck: DeckId;
  private p: Palette;
  private cache: HTMLCanvasElement | null;
  private cachedPeaks: BandPeaks | null = null;
  private cacheW = 0;
  private cacheH = 0;

  constructor(canvas: HTMLCanvasElement, deck: DeckId) {
    this.canvas = canvas;
    this.deck = deck;
    this.p = palette();
    this.cache = document.createElement("canvas");
    this.resize();
  }

  resize(): void {
    this.p = palette();
    // Force an envelope rebuild on the next render at the new size/palette.
    this.cachedPeaks = null;
    this.cacheW = 0;
    this.cacheH = 0;
    fitCanvas(this.canvas);
  }

  ratioAtClientX(clientX: number): number {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width < 1) return 0;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  }

  render(f: WaveFrame): void {
    const fit = fitCanvas(this.canvas);
    if (!fit) return;
    const { ctx, width, height, dpr } = fit;
    const p = this.p;
    const pw = this.canvas.width;
    const ph = this.canvas.height;

    ctx.fillStyle = p.recess;
    ctx.fillRect(0, 0, width, height);

    if (f.peaks) {
      if (this.cachedPeaks !== f.peaks || this.cacheW !== pw || this.cacheH !== ph) {
        this.buildCache(f.peaks, pw, ph);
      }
      const cache = this.cache;
      if (cache && f.duration > 0) {
        const playedRatio = Math.min(1, Math.max(0, f.position / f.duration));
        const playedPx = Math.round(playedRatio * pw);
        ctx.imageSmoothingEnabled = false;
        // Unplayed: dimmed envelope. Played: the same cache at full strength.
        ctx.globalAlpha = 0.55;
        ctx.drawImage(cache, 0, 0, width, height);
        if (playedPx > 0) {
          ctx.globalAlpha = 1;
          ctx.drawImage(cache, 0, 0, playedPx, ph, 0, 0, playedPx / dpr, height);
        }
        ctx.globalAlpha = 1;

        // Loop bounds and cues as 1-px ticks.
        if (f.loop.enabled) {
          ctx.fillStyle = p.yellow;
          ctx.fillRect(Math.round((f.loop.start / f.duration) * width), 0, 1, height);
          ctx.fillRect(Math.round((f.loop.end / f.duration) * width), 0, 1, height);
        }
        for (let i = 0; i < f.cues.length; i++) {
          const cue = f.cues[i];
          if (cue == null) continue;
          ctx.fillStyle = tintColor(CUE_TINTS[i % CUE_TINTS.length], p.bone);
          ctx.fillRect(Math.round((cue / f.duration) * width), 0, 1, height * 0.4);
        }

        ctx.fillStyle = p.bone;
        ctx.fillRect(Math.round(playedRatio * width), 0, 1, height);
      }
    } else {
      ctx.fillStyle = p.edge;
      ctx.fillRect(4, height / 2, width - 8, 1);
    }

    // Hairline frame with corner ticks.
    ctx.strokeStyle = p.edge;
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, width - 1, height - 1);
    ctx.fillStyle = p.edgeStrong;
    const t = 5;
    ctx.fillRect(0, 0, t, 1);
    ctx.fillRect(0, 0, 1, t);
    ctx.fillRect(width - t, 0, t, 1);
    ctx.fillRect(width - 1, 0, 1, t);
    ctx.fillRect(0, height - 1, t, 1);
    ctx.fillRect(0, height - t, 1, t);
    ctx.fillRect(width - t, height - 1, t, 1);
    ctx.fillRect(width - 1, height - t, 1, t);
  }

  /** Rasterises the full-track envelope once per (peaks, size) pair. */
  private buildCache(pk: BandPeaks, pw: number, ph: number): void {
    if (!this.cache) this.cache = document.createElement("canvas");
    const cache = this.cache;
    cache.width = pw;
    cache.height = ph;
    const c = cache.getContext("2d");
    if (!c) return;
    const tint = deckTint(this.p, this.deck);
    const cy = ph / 2;
    const amp = ph / 2 - 2;
    const bucketsPerCol = pk.count / pw;
    c.fillStyle = tint;
    c.beginPath();
    for (let x = 0; x < pw; x++) {
      const v = sampleBand(pk.peak, x * bucketsPerCol, (x + 1) * bucketsPerCol, pk.count);
      if (v < 0.004) continue;
      const h = Math.max(0.5, v * amp);
      c.rect(x, cy - h, 1, h * 2);
    }
    c.fill();
    this.cachedPeaks = pk;
    this.cacheW = pw;
    this.cacheH = ph;
  }

  destroy(): void {
    if (this.cache) {
      this.cache.width = 0;
      this.cache.height = 0;
      this.cache = null;
    }
    this.cachedPeaks = null;
  }
}

/* ───────────────────────────── VuMeter ───────────────────────────── */

const SEGMENTS = 24;
/** Segment fractions where green turns yellow, and yellow turns red. */
const ZONE_YELLOW = 0.7;
const ZONE_RED = 0.88;
/** Peak-hold fall rate, in segments per second. */
const HOLD_FALL = 12;
const CLIP_HOLD_MS = 600;

export class VuMeter {
  private readonly canvas: HTMLCanvasElement;
  private readonly orient: "v" | "h";
  private readonly tint: Tint | undefined;
  private p: Palette;
  private greenColour: string;
  private hold = 0;
  private lastNow = 0;
  private clipUntil = 0;

  constructor(canvas: HTMLCanvasElement, opts: { orient: "v" | "h"; tint?: Tint }) {
    this.canvas = canvas;
    this.orient = opts.orient;
    this.tint = opts.tint;
    this.p = palette();
    this.greenColour = tintColor(this.tint, this.p.green);
    this.resize();
  }

  resize(): void {
    this.p = palette();
    this.greenColour = tintColor(this.tint, this.p.green);
    fitCanvas(this.canvas);
  }

  render(f: LevelFrame): void {
    const fit = fitCanvas(this.canvas);
    if (!fit) return;
    const { ctx, width, height } = fit;
    const p = this.p;

    const now = performance.now();
    const dt = this.lastNow > 0 ? Math.min(0.1, (now - this.lastNow) / 1000) : 0;
    this.lastNow = now;

    const rms = Math.min(1, Math.max(0, f.rms));
    const peak = Math.min(1, Math.max(0, f.peak));
    const lit = Math.round(rms * SEGMENTS);

    // Peak-hold marker: snaps up to the peak, falls at a fixed rate.
    this.hold = Math.max(this.hold - HOLD_FALL * dt, peak * SEGMENTS);
    if (f.clip) this.clipUntil = now + CLIP_HOLD_MS;
    const clipping = now < this.clipUntil;
    const holdSeg = Math.min(SEGMENTS - 1, Math.ceil(this.hold) - 1);

    ctx.fillStyle = p.recess;
    ctx.fillRect(0, 0, width, height);

    const vertical = this.orient === "v";
    const pad = 2;
    const span = (vertical ? height : width) - pad * 2;
    const pitch = span / SEGMENTS;
    const segSize = Math.max(1, pitch - Math.max(1, pitch * 0.35));

    for (let i = 0; i < SEGMENTS; i++) {
      const frac = (i + 1) / SEGMENTS;
      const isTop = i === SEGMENTS - 1;
      let colour: string;
      if (isTop && clipping) colour = p.red;
      else if (i < lit || i === holdSeg) {
        colour =
          frac <= ZONE_YELLOW ? this.greenColour : frac <= ZONE_RED ? p.yellow : p.red;
      } else colour = p.ledOff;
      if (vertical) {
        const y = height - pad - (i + 1) * pitch + (pitch - segSize) / 2;
        ctx.fillStyle = colour;
        ctx.fillRect(pad, y, width - pad * 2, segSize);
      } else {
        const x = pad + i * pitch + (pitch - segSize) / 2;
        ctx.fillStyle = colour;
        ctx.fillRect(x, pad, segSize, height - pad * 2);
      }
    }
  }

  destroy(): void {
    this.hold = 0;
    this.clipUntil = 0;
  }
}

/* ───────────────────────────── PhaseMeter ───────────────────────────── */

/** Drift under this many beats counts as locked. */
const LOCK_EPSILON = 0.02;
/** Drift display saturates at half a beat off. */
const DRIFT_RANGE = 0.5;

export class PhaseMeter {
  private readonly canvas: HTMLCanvasElement;
  private p: Palette;
  private chrome: HTMLCanvasElement | null;
  private chromeW = 0;
  private chromeH = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.p = palette();
    this.chrome = document.createElement("canvas");
    this.resize();
  }

  resize(): void {
    this.p = palette();
    const fit = fitCanvas(this.canvas);
    if (!fit) return;
    this.buildChrome(fit.width, fit.height, fit.dpr);
  }

  render(a: PhaseFrame, b: PhaseFrame): void {
    const fit = fitCanvas(this.canvas);
    if (!fit) return;
    const { ctx, width, height, dpr } = fit;
    const p = this.p;

    // A resize can land between our resize() and this render.
    if (this.chromeW !== this.canvas.width || this.chromeH !== this.canvas.height) {
      this.buildChrome(width, height, dpr);
    }

    ctx.fillStyle = p.panel;
    ctx.fillRect(0, 0, width, height);
    if (this.chrome) {
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(this.chrome, 0, 0, width, height);
    }

    const laneX = 18;
    const laneW = width - laneX - 6;
    const laneH = Math.max(6, height * 0.24);
    const laneAY = 4;
    const laneBY = height - 4 - laneH;

    this.drawLane(ctx, a, p.deckA, laneX, laneAY, laneW, laneH);
    this.drawLane(ctx, b, p.deckB, laneX, laneBY, laneW, laneH);

    // ── Centre lock readout ──
    const midY = height / 2;
    const barW = laneW * 0.55;
    const barX = laneX + (laneW - barW) / 2;
    const drift = a.drift;
    const live = a.playing && b.playing && drift !== null;

    // Track and target notch.
    ctx.fillStyle = p.recess;
    ctx.fillRect(barX, midY - 3, barW, 6);
    ctx.fillStyle = p.edgeStrong;
    ctx.fillRect(barX + barW / 2 - 0.5, midY - 5, 1, 10);

    ctx.font = MONO_11;
    ctx.textBaseline = "middle";
    if (!live) {
      ctx.fillStyle = p.textFaint;
      ctx.textAlign = "center";
      ctx.fillText("\u2014", barX + barW / 2, midY);
      return;
    }

    const locked = Math.abs(drift) < LOCK_EPSILON;
    const norm = Math.max(-1, Math.min(1, drift / DRIFT_RANGE));
    const offset = norm * (barW / 2);
    // On short canvases the label would collide with lane A; the bar alone
    // still shows direction and magnitude.
    const showText = height >= 56;
    if (locked) {
      ctx.fillStyle = p.green;
      ctx.fillRect(barX + barW / 2 - 2, midY - 3, 4, 6);
      if (showText) {
        ctx.textAlign = "center";
        ctx.fillText("LOCKED", barX + barW / 2, midY - 12);
      }
    } else {
      // Signed fill from the centre notch toward the late side.
      ctx.fillStyle = p.hazard;
      if (offset >= 0) ctx.fillRect(barX + barW / 2, midY - 3, offset, 6);
      else ctx.fillRect(barX + barW / 2 + offset, midY - 3, -offset, 6);
      if (showText) {
        ctx.fillStyle = p.text;
        ctx.textAlign = "center";
        // The one unavoidable per-frame string: the live drift value.
        ctx.fillText(
          (drift > 0 ? "> " : "< ") + Math.abs(drift).toFixed(2),
          barX + barW / 2,
          midY - 12,
        );
      }
    }
  }

  private drawLane(
    ctx: CanvasRenderingContext2D,
    f: PhaseFrame,
    tint: string,
    x: number,
    y: number,
    w: number,
    h: number,
  ): void {
    if (!f.playing) {
      ctx.fillStyle = "rgba(5,7,6,0.5)";
      ctx.fillRect(x, y, w, h);
      return;
    }
    const phase = f.phase - Math.floor(f.phase);
    // Current beat cell gets a faint wash so the pulse reads peripherally.
    const cell = Math.min(3, Math.floor(phase * 4));
    ctx.globalAlpha = 0.14;
    ctx.fillStyle = tint;
    ctx.fillRect(x + (cell / 4) * w, y, w / 4, h);
    ctx.globalAlpha = 1;
    ctx.fillStyle = tint;
    ctx.fillRect(x + phase * w - 1.5, y, 3, h);
  }

  /** Static ruler, lane cells, deck labels and frame — rebuilt on resize only. */
  private buildChrome(width: number, height: number, dpr: number): void {
    if (!this.chrome) this.chrome = document.createElement("canvas");
    const chrome = this.chrome;
    chrome.width = Math.round(width * dpr);
    chrome.height = Math.round(height * dpr);
    const c = chrome.getContext("2d");
    if (!c) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const p = this.p;

    const laneX = 18;
    const laneW = width - laneX - 6;
    const laneH = Math.max(6, height * 0.24);
    const laneAY = 4;
    const laneBY = height - 4 - laneH;

    c.font = MONO_9;
    c.textBaseline = "middle";
    c.textAlign = "left";
    for (const [y, label, tint] of [
      [laneAY, "A", p.deckA],
      [laneBY, "B", p.deckB],
    ] as const) {
      c.fillStyle = p.recess;
      c.fillRect(laneX, y, laneW, laneH);
      c.strokeStyle = p.edge;
      c.lineWidth = 1;
      c.strokeRect(laneX + 0.5, y + 0.5, laneW - 1, laneH - 1);
      // Shared 4-beat ruler: cell dividers, downbeat edge stronger.
      for (let i = 1; i < 4; i++) {
        c.fillStyle = p.edge;
        c.fillRect(laneX + Math.round((i / 4) * laneW), y + 1, 1, laneH - 2);
      }
      c.fillStyle = tint;
      c.fillText(label, 4, y + laneH / 2);
    }

    // Frame with corner ticks.
    c.strokeStyle = p.edge;
    c.strokeRect(0.5, 0.5, width - 1, height - 1);
    c.fillStyle = p.edgeStrong;
    const t = 5;
    c.fillRect(0, 0, t, 1);
    c.fillRect(0, 0, 1, t);
    c.fillRect(width - t, 0, t, 1);
    c.fillRect(width - 1, 0, 1, t);
    c.fillRect(0, height - 1, t, 1);
    c.fillRect(0, height - t, 1, t);
    c.fillRect(width - t, height - 1, t, 1);
    c.fillRect(width - 1, height - t, 1, t);

    this.chromeW = chrome.width;
    this.chromeH = chrome.height;
  }

  destroy(): void {
    if (this.chrome) {
      this.chrome.width = 0;
      this.chrome.height = 0;
      this.chrome = null;
    }
  }
}
