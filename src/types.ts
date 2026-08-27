/**
 * Kombine — shared contracts.
 *
 * Every module in the app talks through these types. They are the integration
 * boundary: audio DSP, canvas renderers, touch widgets and the app shell are
 * written against this file and nothing else.
 */

export type DeckId = "a" | "b";

/** Semantic tints, expressed as CSS custom property names from tokens.css. */
export type Tint =
  | "hazard"
  | "cyan"
  | "yellow"
  | "green"
  | "red"
  | "magenta"
  | "bone";

/* ───────────────────────────── analysis ───────────────────────────── */

/**
 * Pre-computed waveform envelope, split into three frequency bands so the
 * renderer can draw a Rekordbox-style coloured waveform without any per-frame
 * DSP. All magnitude arrays share `count` and are normalised to 0..1.
 */
export interface BandPeaks {
  /** Number of buckets in each band array. */
  count: number;
  /** Source samples represented by one bucket. */
  samplesPerBucket: number;
  /** Bucket duration in seconds (`samplesPerBucket / sampleRate`). */
  secondsPerBucket: number;
  /** Low band (< ~200 Hz) magnitude, 0..1. */
  low: Float32Array;
  /** Mid band (~200 Hz – 2 kHz) magnitude, 0..1. */
  mid: Float32Array;
  /** High band (> ~2 kHz) magnitude, 0..1. */
  high: Float32Array;
  /** Full-band absolute peak, 0..1. Used for the overview strip. */
  peak: Float32Array;
}

export interface TrackAnalysis {
  /** Detected tempo in beats per minute, constrained to 70..180. */
  bpm: number;
  /** 0..1 — how strongly the tempo estimate stood out from its rivals. */
  bpmConfidence: number;
  /** Seconds from the start of the file to the first detected downbeat. */
  beatOffset: number;
  peaks: BandPeaks;
}

/** A decoded, analysed, playable track. Raw PCM lives in the audio worklet. */
export interface Track {
  id: string;
  title: string;
  origin: "demo" | "file";
  duration: number;
  sampleRate: number;
  analysis: TrackAnalysis;
}

/* ───────────────────────────── deck state ───────────────────────────── */

export interface LoopState {
  enabled: boolean;
  /** Loop bounds in seconds. */
  start: number;
  end: number;
  /** Loop length in beats, or null for a manual loop. */
  beats: number | null;
}

/** Snapshot of a deck, published every animation frame. */
export interface DeckState {
  id: DeckId;
  track: Track | null;
  /** Playhead in seconds. */
  position: number;
  /** True while the transport is running (rate ramped up). */
  playing: boolean;
  /** Playback rate multiplier actually applied to the audio (1 = original). */
  rate: number;
  /** Pitch slider position, -8..8 percent. */
  pitch: number;
  /** Effective tempo = track.bpm * rate, or 0 with no track. */
  bpm: number;
  /** 0..1 position within the current beat, derived from the beat grid. */
  beatPhase: number;
  /** Beat index since the first downbeat. */
  beat: number;
  loop: LoopState;
  /** Four hot cue positions in seconds; null = unset. */
  cues: (number | null)[];
  /** Temporary cue point set by the CUE button. */
  cuePoint: number;
  synced: boolean;
  scratching: boolean;
  /** Peak level after the channel chain, 0..1, for the VU meter. */
  level: { peak: number; rms: number };
}

/* ───────────────────────────── demo audio ───────────────────────────── */

export interface DemoTrackSpec {
  id: string;
  title: string;
  bpm: number;
  /** Total length in bars (4/4). */
  bars: number;
  /** Renders the track offline. Called once, lazily. */
  render(sampleRate: number): Promise<AudioBuffer>;
}

export type SampleId =
  | "kick"
  | "snare"
  | "clap"
  | "hat"
  | "cowbell"
  | "airhorn"
  | "vox"
  | "riser";

export interface SamplePad {
  id: SampleId;
  label: string;
  tint: Tint;
  buffer: AudioBuffer;
  /** True for long samples that should stop when the pad is released. */
  gated: boolean;
}

/* ───────────────────────────── effects ───────────────────────────── */

export type FxId = "echo" | "reverb" | "flange" | "crush";

export interface FxDescriptor {
  id: FxId;
  label: string;
  /** What the macro knob does, shown under the pad. */
  hint: string;
  tint: Tint;
}

/* ───────────────────────────── renderers ───────────────────────────── */

/** Everything the waveform renderers need for one frame. */
export interface WaveFrame {
  deck: DeckId;
  peaks: BandPeaks | null;
  position: number;
  duration: number;
  /** Tempo after pitch, used to space the beat grid. */
  bpm: number;
  /** Beat grid origin in seconds, already rate-compensated. */
  beatOffset: number;
  /** Seconds of audio visible across the full canvas width. */
  secondsPerScreen: number;
  loop: LoopState;
  cues: (number | null)[];
  playing: boolean;
  /** True when this deck is the tempo master, for the accent colour. */
  master: boolean;
}

export interface LevelFrame {
  peak: number;
  rms: number;
  /** True when the channel is clipping; the meter shows a red hold. */
  clip: boolean;
}

export interface PhaseFrame {
  bpm: number;
  phase: number;
  playing: boolean;
  /** Signed beat offset from the other deck, in beats. Null when unknowable. */
  drift: number | null;
}

/* ───────────────────────────── widgets ───────────────────────────── */

export type ChangeHandler = (value: number, commit: boolean) => void;

export interface KnobOptions {
  mount: HTMLElement;
  label: string;
  value: number;
  min?: number;
  max?: number;
  /** Value restored by double-tap. Defaults to the initial `value`. */
  defaultValue?: number;
  step?: number;
  /** Renders the arc from the centre outward (EQ, filter). */
  bipolar?: boolean;
  tint?: Tint;
  size?: "sm" | "md" | "lg";
  /** Formats the numeric readout. Defaults to one decimal place. */
  format?: (value: number) => string;
  onChange: ChangeHandler;
}

export interface FaderOptions {
  mount: HTMLElement;
  label?: string;
  orient: "v" | "h";
  value: number;
  min?: number;
  max?: number;
  defaultValue?: number;
  step?: number;
  /** Draws a centre detent and fills from the middle (pitch, crossfader). */
  centred?: boolean;
  tint?: Tint;
  format?: (value: number) => string;
  onChange: ChangeHandler;
}

export type PadState = "empty" | "idle" | "armed" | "active" | "disabled";

export interface PadOptions {
  mount: HTMLElement;
  label: string;
  sub?: string;
  tint?: Tint;
  /** When true, `onUp` fires on release (momentary FX, gated samples). */
  momentary?: boolean;
  state?: PadState;
  onDown: () => void;
  onUp?: () => void;
  /** Long-press (500 ms) — used to clear a hot cue. */
  onHold?: () => void;
}

export interface SegmentedOptions<T extends string = string> {
  mount: HTMLElement;
  label?: string;
  options: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  tint?: Tint;
  onChange: (value: T) => void;
}

export interface JogState {
  loaded: boolean;
  playing: boolean;
  /** Platter rotation in radians, accumulated by the caller. */
  angle: number;
  position: number;
  duration: number;
  /** -1..1 pitch-bend amount, drawn as a deflection ring. */
  bend: number;
  scratching: boolean;
}

export interface JogOptions {
  mount: HTMLElement;
  deck: DeckId;
  /** Finger touched the platter. Deck should enter scratch mode. */
  onGrab: () => void;
  /**
   * Called while a finger drags the platter.
   * @param deltaSeconds audio time the platter moved since the last event
   * @param velocity     signed rate estimate, 1 = nominal forward speed
   */
  onDrag: (deltaSeconds: number, velocity: number) => void;
  /** Finger left the platter. Deck should resume normal transport. */
  onRelease: () => void;
  /** Drag on the outer ring: temporary pitch bend, -1..1. */
  onBend: (amount: number) => void;
}
